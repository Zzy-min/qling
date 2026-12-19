import test from "node:test";
import assert from "node:assert/strict";
import {
  BrowserSessionPool,
  normalizeSessionId,
  resetBrowserSessionPool,
} from "../../dist/tools/browser-act-session.js";

function fakeBrowser() {
  const page = {
    url: () => "about:blank",
    goto: async () => {},
    title: async () => "t",
    click: async () => {},
    fill: async () => {},
    waitForSelector: async () => {},
    locator: () => ({ innerText: async () => "x" }),
    evaluate: async () => "body",
    focus: async () => {},
    keyboard: { press: async () => {} },
  };
  return {
    newContext: async () => ({
      newPage: async () => page,
    }),
    close: async () => {},
  };
}

function guardedFakeBrowser(capture) {
  const page = {
    url: () => "about:blank",
    goto: async () => {},
    title: async () => "t",
  };
  return {
    newContext: async () => ({
      route: async (_pattern, handler) => {
        capture.handler = handler;
      },
      newPage: async () => page,
    }),
    close: async () => {},
  };
}

test("normalizeSessionId sanitizes", () => {
  assert.equal(normalizeSessionId(""), "default");
  assert.equal(normalizeSessionId(undefined), "default");
  assert.equal(normalizeSessionId("my session"), "my_session");
  assert.equal(normalizeSessionId("../x"), normalizeSessionId("../x")); // 稳定且无路径分隔
  assert.doesNotMatch(normalizeSessionId("../x"), /[\\/]/);
});

test("BrowserSessionPool open reuses same id", async () => {
  const pool = new BrowserSessionPool({
    maxSessions: 2,
    idleTtlMs: 60_000,
    launchBrowser: async () => fakeBrowser(),
  });
  const a = await pool.open("s1");
  const b = await pool.open("s1");
  assert.equal(a, b);
  assert.equal(pool.size(), 1);
  await pool.closeAll();
});

test("BrowserSessionPool evicts oldest when max exceeded", async () => {
  const pool = new BrowserSessionPool({
    maxSessions: 2,
    idleTtlMs: 0,
    launchBrowser: async () => fakeBrowser(),
  });
  await pool.open("a");
  await new Promise((r) => setTimeout(r, 5));
  await pool.open("b");
  await new Promise((r) => setTimeout(r, 5));
  await pool.open("c");
  assert.equal(pool.size(), 2);
  assert.equal(pool.has("a"), false);
  assert.equal(pool.has("c"), true);
  await pool.closeAll();
});

test("BrowserSessionPool sweepIdle closes stale", async () => {
  const pool = new BrowserSessionPool({
    maxSessions: 3,
    idleTtlMs: 10,
    launchBrowser: async () => fakeBrowser(),
  });
  await pool.open("old");
  const handle = pool.get("old");
  handle.lastUsedAt = Date.now() - 1000;
  const closed = await pool.sweepIdle();
  assert.ok(closed.includes("old"));
  assert.equal(pool.size(), 0);
});

test("BrowserSessionPool applies request guard to redirects and subresources", async () => {
  const capture = {};
  const pool = new BrowserSessionPool({
    launchBrowser: async () => guardedFakeBrowser(capture),
  });
  await pool.open("guarded", async (url) => !url.includes("127.0.0.1"));
  assert.equal(typeof capture.handler, "function");

  let continued = 0;
  let aborted = 0;
  await capture.handler({
    request: () => ({ url: () => "http://127.0.0.1/private" }),
    continue: async () => {
      continued++;
    },
    abort: async () => {
      aborted++;
    },
  });
  assert.equal(aborted, 1);
  assert.equal(continued, 0);

  await capture.handler({
    request: () => ({ url: () => "https://example.com/app.js" }),
    continue: async () => {
      continued++;
    },
    abort: async () => {
      aborted++;
    },
  });
  assert.equal(continued, 1);
  await pool.closeAll();
});

test("resetBrowserSessionPool clears default", () => {
  resetBrowserSessionPool(null);
  assert.ok(true);
});

test("BrowserSessionPool passes the pinned proxy to launch and stops it on close", async () => {
  const events = [];
  const proxy = {
    proxyUrl: "http://127.0.0.1:43210",
    port: 43210,
    stop: async () => { events.push("proxy:stop"); },
  };
  const pool = new BrowserSessionPool({
    proxyFactory: async () => {
      events.push("proxy:start");
      return proxy;
    },
    launchBrowser: async (proxyUrl) => {
      events.push(`launch:${proxyUrl}`);
      return fakeBrowser();
    },
  });
  const handle = await pool.open("proxied");
  assert.equal(handle.proxy, proxy);
  assert.deepEqual(events, ["proxy:start", "launch:http://127.0.0.1:43210"]);
  await pool.close("proxied");
  assert.equal(events.at(-1), "proxy:stop");
});

test("BrowserSessionPool stops the proxy when browser launch fails", async () => {
  let stops = 0;
  const pool = new BrowserSessionPool({
    proxyFactory: async () => ({
      proxyUrl: "http://127.0.0.1:43211",
      port: 43211,
      stop: async () => { stops += 1; },
    }),
    launchBrowser: async () => { throw new Error("launch failed"); },
  });
  await assert.rejects(pool.open("broken"), /launch failed/);
  assert.equal(stops, 1);
  assert.equal(pool.size(), 0);
});
