import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";

import { PinnedBrowserProxy } from "../../dist/guard/browser-proxy.js";

test("browser proxy smoke: Chromium sends loopback HTTP through the pinned proxy", async (t) => {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<title>proxied</title><body>proxy-ok</body>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const calls = [];
  const proxy = new PinnedBrowserProxy({
    authorize: async (url, kind) => {
      calls.push({ url: url.toString(), kind });
      return { allowed: true, allowLoopback: true, allowPrivateNetwork: true };
    },
  });
  await proxy.start();
  const launch = chromium.launch.bind(chromium);
  if (process.platform === "win32") {
    t.mock.method(chromium, "launch", (options) => launch({ ...options, channel: "msedge" }));
  }
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      proxy: { server: proxy.proxyUrl, bypass: "<-loopback>" },
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(await page.title(), "proxied");
    assert.ok(calls.length > 0, "Chromium bypassed the proxy and connected directly");
    assert.ok(calls.some((call) => call.kind === "http" && call.url.includes("/index.html")));
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    await proxy.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});
