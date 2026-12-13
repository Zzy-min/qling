import test from "node:test";
import assert from "node:assert/strict";

import {
  runBrowserAct,
  setSidebarBrowserDriver,
  SidebarBridgeUnavailableError,
} from "../../dist/tools/browser-act.js";

function makeDriver(overrides = {}) {
  const calls = [];
  const driver = {
    kind: "sidebar",
    available: true,
    isAvailable() {
      return this.available;
    },
    async run(action, params, options) {
      calls.push({ action, params, options });
      const handler = overrides[action];
      if (handler) return handler(params, options);
      return { url: "https://example.com/", title: "Example" };
    },
  };
  return { driver, calls };
}

async function withSidebarEnv(fn) {
  const prevAct = process.env.QLING_BROWSER_ACT;
  const prevPrefixes = process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES;
  process.env.QLING_BROWSER_ACT = "1";
  process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES = JSON.stringify(["https://example.com/"]);
  try {
    return await fn();
  } finally {
    setSidebarBrowserDriver(null);
    if (prevAct === undefined) delete process.env.QLING_BROWSER_ACT;
    else process.env.QLING_BROWSER_ACT = prevAct;
    if (prevPrefixes === undefined) delete process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES;
    else process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES = prevPrefixes;
  }
}

test("snapshot reads layout before touching refs and starts tab title reads together", async t => {
  const { getBrowserSessionPool } = await import("../../dist/tools/browser-act-session.js");
  const { runInNewContext } = await import("node:vm");
  const order = [];
  const nodes = [1, 2].map(id => ({
    tagName: "button", innerText: "button" + id, getAttribute: () => null,
    getBoundingClientRect: () => { order.push("read"); return { width: 1, height: 1 }; },
    setAttribute: (_, value) => order.push(value),
  }));
  let active = 0, peak = 0;
  const pages = nodes.map((_, i) => ({
    url: () => "https://example.com/" + i,
    title: async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return "tab" + i;
    },
    evaluate: (fn, limit) => runInNewContext("(" + fn + ")(limit)", {
      limit, document: { querySelectorAll: q => q.startsWith("[data-") ? [] : nodes },
      window: { getComputedStyle: () => ({}) },
    }),
  }));
  const handle = { pages, page: pages[0], activePageIndex: 1, consoleErrors: [] };
  const { snapshotScript } = await import("../../dist/tools/browser-page.js");
  runInNewContext(snapshotScript(2), {
    document: { querySelectorAll: q => q.startsWith("[data-") ? [] : nodes },
    window: { getComputedStyle: () => ({}) },
  });
  assert.deepEqual(order.splice(0), ["read", "read", "e1", "e2"]);
  const pool = getBrowserSessionPool();
  t.mock.method(pool, "get", () => handle);
  t.mock.method(pool, "open", async () => handle);
  await withSidebarEnv(async () => {
    const snap = await runBrowserAct({ action: "snapshot", session: "perf" });
    assert.match(snap.output, /button2/);
    const tabs = await runBrowserAct({ action: "tabs", session: "perf" });
    assert.match(tabs.output, /tab0[\s\S]*tab1/);
    assert.deepEqual(order, ["read", "read", "e1", "e2"]);
    assert.equal(peak, 2);
  });
});

test("dispatcher cancellation retires the pending sidebar command and ignores late receipts", async () => {
  const { SidebarBrowserBridge } = await import("../../dist/desktop/browser-bridge.js");
  const { createToolDispatcher } = await import("../../dist/tools/index.js");
  await withSidebarEnv(async () => {
    const controller = new AbortController();
    let requestId;
    const bridge = new SidebarBrowserBridge({ push(event) { requestId = event.requestId; controller.abort(); } });
    bridge.attach();
    setSidebarBrowserDriver(bridge);
    const dispatch = createToolDispatcher({ signal: () => controller.signal });
    const result = dispatch({ name: "browser_act", id: "click1", arguments: { action: "click", selector: "#button" } });
    try {
      assert.equal((await result).error.code, "TOOL_CANCELED");
      assert.ok(requestId);
      assert.equal(bridge.pendingCount(), 0);
      assert.equal(bridge.handleResult({ requestId, ok: true }).delivered, false);
    } finally { bridge.detach(); }
  });
});

test("browser_act drives the sidebar bridge for goto -> snapshot -> click by ref", async () => {
  await withSidebarEnv(async () => {
    const { driver, calls } = makeDriver({
      snapshot: () => ({
        snapshotId: "sb-1",
        url: "https://example.com/",
        title: "Example",
        scrollY: 0,
        scrollHeight: 2000,
        viewportWidth: 1280,
        viewportHeight: 800,
        activeIndex: 0,
        tabs: [{ url: "https://example.com/", title: "Example" }],
        elements: [
          { ref: "e1", role: "link", name: "More information", tag: "a" },
          { ref: "e2", role: "textbox", name: "Search", tag: "input" },
        ],
      }),
    });
    setSidebarBrowserDriver(driver);

    const goto = await runBrowserAct({ action: "goto", url: "https://example.com/", session: "sb" });
    assert.equal(goto.is_error, undefined);
    assert.match(goto.output, /backend: sidebar/);
    assert.equal(calls[0].action, "goto");
    assert.equal(calls[0].params.url, "https://example.com/");
    assert.equal(calls[0].options.sessionId, "sb");

    const snap = await runBrowserAct({ action: "snapshot", session: "sb" });
    assert.match(snap.output, /snapshot ok/);
    assert.match(snap.output, /\[ref=e1\] link "More information"/);
    assert.match(snap.output, /tabs=1 active_tab=0/, "快照头沿用 Playwright 同构格式");

    const click = await runBrowserAct({ action: "click", session: "sb", ref: "e1" });
    assert.match(click.output, /click ok/);
    const clickCall = calls.at(-1);
    assert.equal(clickCall.action, "click");
    assert.equal(clickCall.params.selector, '[data-qling-ref="e1"]');
  });
});

test("browser_act rejects stale sidebar refs and accepts snapshot_id guards", async () => {
  await withSidebarEnv(async () => {
    const { driver } = makeDriver({
      snapshot: () => ({
        url: "https://example.com/",
        title: "Example",
        elements: [{ ref: "e1", role: "link", name: "Home", tag: "a" }],
        tabs: [{ url: "https://example.com/", title: "Example" }],
      }),
    });
    setSidebarBrowserDriver(driver);

    const noSnapshot = await runBrowserAct({ action: "click", session: "sb2", ref: "e1" });
    assert.equal(noSnapshot.is_error, true);
    assert.match(noSnapshot.output, /No active snapshot/);

    await runBrowserAct({ action: "snapshot", session: "sb2" });
    const staleMiss = await runBrowserAct({ action: "click", session: "sb2", ref: "e9" });
    assert.equal(staleMiss.is_error, true);
    assert.match(staleMiss.output, /Ref "e9" not found/);

    const staleSnap = await runBrowserAct({
      action: "click",
      session: "sb2",
      ref: "e1",
      snapshot_id: "other",
    });
    assert.equal(staleSnap.is_error, true);
    assert.match(staleSnap.output, /is stale/);

    // 导航动作应清空侧边栏快照，避免跨页面误用旧 ref
    await runBrowserAct({ action: "goto", session: "sb2", url: "https://example.com/" });
    const afterNav = await runBrowserAct({ action: "click", session: "sb2", ref: "e1" });
    assert.equal(afterNav.is_error, true);
    assert.match(afterNav.output, /No active snapshot/);
  });
});

test("browser_act degrades to Playwright when the sidebar bridge is unavailable", async () => {
  await withSidebarEnv(async () => {
    const { driver } = makeDriver();
    setSidebarBrowserDriver(driver);

    // attach 之前 isAvailable()=false：动作不应打到桥，而是回落到 Playwright 池
    driver.available = false;
    const status = await runBrowserAct({ action: "status" });
    assert.match(status.output, /browser_act sessions/);

    // 桥中途超时/断开：同样降级，而不是把桥错误抛给模型
    driver.available = true;
    driver.run = async () => {
      throw new SidebarBridgeUnavailableError("侧边栏网页响应超时（6000ms）");
    };
    const afterTimeout = await runBrowserAct({ action: "status" });
    assert.match(afterTimeout.output, /browser_act sessions/);
  });
});

test("browser_act reports sidebar page failures without falling back", async () => {
  await withSidebarEnv(async () => {
    const { driver } = makeDriver({
      click: () => {
        throw new Error("element not found: #missing");
      },
    });
    setSidebarBrowserDriver(driver);

    const res = await runBrowserAct({ action: "click", session: "sb3", selector: "#missing" });
    assert.equal(res.is_error, true);
    assert.match(res.output, /failed on sidebar backend/);
    assert.match(res.output, /element not found/);
  });
});

test("browser_act backend=playwright bypasses the sidebar bridge", async () => {
  await withSidebarEnv(async () => {
    const { driver, calls } = makeDriver();
    setSidebarBrowserDriver(driver);

    const res = await runBrowserAct({ action: "status", backend: "playwright" });
    assert.match(res.output, /browser_act sessions/);
    assert.equal(calls.length, 0, "显式 playwright 后端不应触碰侧边栏驱动");
  });
});
