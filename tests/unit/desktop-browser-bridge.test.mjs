import test from "node:test";
import assert from "node:assert/strict";

import {
  SidebarBrowserBridge,
  SidebarBridgeUnavailableError,
  SidebarCommandError,
} from "../../dist/desktop/browser-bridge.js";

test("a dispatched click with unknown outcome cannot be replayed by Playwright", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const end of ["timeout", "detach", "abort"]) {
    const { bridge } = makeBridge();
    const controller = new AbortController();
    bridge.attach();
    const pending = bridge.run("click", {}, { signal: controller.signal, timeoutMs: 5000 });
    if (end === "timeout") t.mock.timers.tick(5000);
    if (end === "detach") bridge.detach();
    if (end === "abort") controller.abort();
    await assert.rejects(pending, SidebarCommandError);
    assert.equal(bridge.pendingCount(), 0);
  }
});

test("a failed push cleans up immediately", async () => {
  const bridge = new SidebarBrowserBridge({ push() { throw new Error("offline"); } });
  bridge.attach();
  await assert.rejects(bridge.run("click", {}), /offline/);
  assert.equal(bridge.pendingCount(), 0);
});

function makeBridge() {
  const pushed = [];
  const bridge = new SidebarBrowserBridge({ push: (event) => pushed.push(event) });
  return { bridge, pushed };
}

test("sidebar bridge pushes browser.command and resolves with the renderer result", async () => {
  const { bridge, pushed } = makeBridge();
  assert.equal(bridge.isAvailable(), false, "未 attach 时不可用");

  bridge.attach();
  assert.equal(bridge.isAvailable(), true);

  const pending = bridge.run("goto", { url: "https://example.com/" }, { sessionId: "s1", timeoutMs: 6000 });
  assert.equal(pushed.length, 1);
  const event = pushed[0];
  assert.equal(event.type, "browser.command");
  assert.equal(event.action, "goto");
  assert.equal(event.sessionId, "s1");
  assert.deepEqual(event.params, { url: "https://example.com/" });
  assert.equal(event.timeoutMs, 6000);
  assert.match(event.requestId, /^br-/);

  const delivered = bridge.handleResult({
    requestId: event.requestId,
    ok: true,
    result: { url: "https://example.com/", title: "Example" },
  });
  assert.deepEqual(delivered, { delivered: true });
  assert.deepEqual(await pending, { url: "https://example.com/", title: "Example" });
  assert.equal(bridge.pendingCount(), 0);
});

test("sidebar bridge surfaces page failures without degrading to Playwright", async () => {
  const { bridge, pushed } = makeBridge();
  bridge.attach();

  const pending = bridge.run("click", { selector: "#missing" }, { timeoutMs: 6000 });
  const requestId = pushed[0].requestId;
  bridge.handleResult({ requestId, ok: false, error: "element not found: #missing" });

  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SidebarCommandError, "页面级失败不应触发降级");
    assert.match(err.message, /element not found/);
    return true;
  });
});

test("sidebar bridge rejects pending work when the renderer detaches", async () => {
  const { bridge } = makeBridge();
  bridge.attach();

  const pending = bridge.run("snapshot", {}, { timeoutMs: 6000 });
  bridge.detach("渲染进程已断开");

  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SidebarBridgeUnavailableError);
    assert.match(err.message, /渲染进程已断开/);
    return true;
  });
  assert.equal(bridge.isAvailable(), false);
  assert.deepEqual(bridge.handleResult({ requestId: "unknown", ok: true }), { delivered: false });
});

test("sidebar bridge times out a silent renderer and reports unavailable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge } = makeBridge();
  bridge.attach();

  const pending = bridge.run("snapshot", {}, { timeoutMs: 6000 });
  assert.equal(bridge.pendingCount(), 1);
  t.mock.timers.tick(6000);

  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SidebarBridgeUnavailableError);
    assert.match(err.message, /响应超时/);
    return true;
  });
  assert.equal(bridge.pendingCount(), 0);
});

test("renderer takeover prevents fallback input", async () => {
  const { bridge, pushed } = makeBridge();
  bridge.attach();

  const pending = bridge.run("type", { selector: "#a", text: "hi" }, { timeoutMs: 6000 });
  bridge.handleResult({ requestId: pushed[0].requestId, ok: false, cancelled: true, error: "用户已接管" });

  await assert.rejects(pending, SidebarCommandError);
});
