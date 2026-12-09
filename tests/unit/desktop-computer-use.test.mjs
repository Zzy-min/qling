import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DesktopComputerUseService } from "../../dist/desktop/computer-use-service.js";
import { DesktopSessionSupervisor } from "../../dist/desktop/session-supervisor.js";

// Valid 1x1 transparent PNG (67 bytes)
const VALID_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
// Distinct valid 1x1 white PNG
const VALID_PNG_2_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeMockDriver(frames = [VALID_PNG_B64]) {
  let frameIdx = 0;
  let connected = false;
  let closed = false;
  return {
    get isClosed() { return closed; },
    generation: 1,
    async connect() { connected = true; },
    async close() { closed = true; connected = false; },
    async call(name, args) {
      if (!connected) throw new Error("not connected");
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [
              { pid: 4242, window_id: 1001, title: "Qling Test Harness", app_name: "notepad.exe", width: 800, height: 600 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        const b64 = frames[Math.min(frameIdx++, frames.length - 1)];
        return {
          structuredContent: {
            ok: true,
            pid: args.pid,
            window_id: args.window_id,
            title: "Qling Test Harness",
            width: 800,
            height: 600,
            snapshot_id: `snap-${frameIdx}`,
            elements: [{ id: 1, label: "OK", role: "button" }],
          },
          content: [{ type: "image", data: b64, mimeType: "image/png" }],
        };
      }
      return { isError: true, structuredContent: { ok: false, message: "unsupported" } };
    },
  };
}

test("DesktopComputerUseService does not claim input stopped when no run was canceled", async () => {
  const driver = makeMockDriver([VALID_PNG_B64]);
  const svc = new DesktopComputerUseService({
    driver,
    driverPath: "C:\\mock\\cua-driver.exe",
    onPushEvent: () => {},
    // Nothing was running, so cancellation cannot confirm the driver stopped input.
    onTakeoverCancelActiveRun: () => false,
  });
  try {
    await svc.captureWindow({ pid: 4242, windowId: 1001 });
    const status = svc.takeover();
    assert.equal(status.mode, "takeover");
    assert.equal(status.inputStoppedConfirmed, false, "unconfirmed input must not be reported as stopped");
    assert.match(status.lastAction, /无法确认/);
  } finally {
    await svc.close();
  }
});

test("DesktopComputerUseService resets streaming state when the first capture fails", async () => {
  const svc = new DesktopComputerUseService({
    driver: {
      listWindows: async () => ({ windows: [] }),
      capture: async () => {
        throw new Error("window disappeared");
      },
      close: async () => {},
    },
    driverPath: "C:\\mock\\cua-driver.exe",
    onPushEvent: () => {},
  });
  try {
    await assert.rejects(() => svc.startStream({ pid: 4242, windowId: 1001 }));
    const status = svc.getStatus();
    assert.equal(status.streaming, false, "a failed first capture must not leave streaming on");
    assert.equal(status.mode, "paused");
  } finally {
    await svc.close();
  }
});

test("DesktopComputerUseService validates PNG frames, deduplicates unchanged stream frames, and confirms takeover", async () => {
  const events = [];
  let cancelCalled = false;
  const driver = makeMockDriver([VALID_PNG_B64, VALID_PNG_B64, VALID_PNG_2_B64]);
  const svc = new DesktopComputerUseService({
    driver,
    driverPath: "C:\\mock\\cua-driver.exe",
    onPushEvent: (ev) => events.push(ev),
    onTakeoverCancelActiveRun: () => {
      cancelCalled = true;
      return true;
    },
  });

  try {
    const initial = svc.getStatus();
    assert.equal(initial.driverAvailable, true);
    assert.equal(initial.mode, "idle");

    const listed = await svc.listWindows();
    assert.equal(listed.windows.length, 1);
    assert.equal(listed.windows[0].windowId, 1001);

    const first = await svc.captureWindow({ pid: 4242, windowId: 1001, windowTitle: "Qling Test Harness" });
    assert.equal(first.unchanged, false);
    assert.match(first.frame.dataUrl, /^data:image\/png;base64,/);
    assert.equal(first.frame.width, 800);
    assert.equal(first.frame.elementCount, 1);

    // Same frameHash during stream must be deduplicated without emitting duplicate frame event
    const frameEventsBefore = events.filter((e) => e.type === "computerUse.frame").length;
    const dup = await svc.captureWindow({ pid: 4242, windowId: 1001, fromStream: true });
    assert.equal(dup.unchanged, true);
    assert.equal(events.filter((e) => e.type === "computerUse.frame").length, frameEventsBefore);

    // New frameHash emits a fresh computerUse.frame event
    const next = await svc.captureWindow({ pid: 4242, windowId: 1001, fromStream: true });
    assert.equal(next.unchanged, false);
    assert.equal(events.filter((e) => e.type === "computerUse.frame").length, frameEventsBefore + 1);

    // Takeover cancels active run and sets inputStoppedConfirmed=true
    const taken = svc.takeover("sess-1");
    assert.equal(cancelCalled, true);
    assert.equal(taken.mode, "takeover");
    assert.equal(taken.streaming, false);
    assert.equal(taken.inputStoppedConfirmed, true);
  } finally {
    await svc.close();
    assert.equal(driver.isClosed, true);
  }
});

test("DesktopSessionSupervisor exposes computerUse.* JSON-RPC methods and cleans up on shutdown", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cua-rpc-"));
  const events = [];
  const driver = makeMockDriver([VALID_PNG_B64]);
  let runCanceled = false;

  const supervisor = new DesktopSessionSupervisor({
    workspaceDir: tmpDir,
    stateDir: path.join(tmpDir, ".qling"),
    envFile: path.join(tmpDir, ".qling", ".env"),
    onPushEvent: (ev) => events.push(ev),
    computerUseDriver: driver,
    computerUseDriverPath: "C:\\mock\\cua-driver.exe",
    agentFactory: async () => ({
      waitForInit: async () => {},
      getSessionId: () => "sess-cua-1",
      getModel: () => "deepseek-flash",
      getProvider: () => "deepseek",
      getEndpoint: () => "https://api.deepseek.com",
      getApiKey: () => "sk-test",
      getPermissionMode: () => "ask",
      setPermissionMode: () => {},
      isPlanMode: () => false,
      setPlanMode: () => {},
      setChannel: () => {},
      getToolCount: () => 4,
      getMessagesSnapshot: () => [],
      addUserMessage: () => {},
      runDetailed: async () => ({ status: "succeeded", text: "ok" }),
      cancelActiveRun: () => { runCanceled = true; return true; },
      pauseActiveRun: () => true,
      getRecoveryState: () => null,
      applyRecoveryAction: () => ({ state: null }),
      applyLlmSession: () => ({ provider: "deepseek", endpoint: "https://api.deepseek.com", model: "deepseek-flash" }),
      validateLlmSessionPatch: () => {},
      getSessionStats: () => ({ sessionId: "sess-cua-1", turnCount: 0, tokens: 0, promptTokens: 0, completionTokens: 0, compactions: 0 }),
      getRecentRunTrace: async () => [],
      saveSession: async () => "sess-cua-1",
      restoreSession: async () => null,
      listSessionsDetailed: async () => [],
      forkSession: async () => ({ sessionId: "sess-cua-1", name: "sess-cua-1", title: "t", workspaceDir: tmpDir, createdAt: "", updatedAt: "", turnCount: 0, messageCount: 0, sessionTokens: 0, compactionCount: 0 }),
      rewindTurns: async () => ({ removedTurns: 0, remainingTurns: 0 }),
      compactSessionNow: async () => ({ compacted: false, beforeCount: 0, afterCount: 0 }),
      subscribeExecutionEvents: () => () => {},
      on: () => () => {},
      shutdown: async () => {},
    }),
  });

  try {
    await supervisor.init();
    const status = await supervisor.dispatch("computerUse.status");
    assert.equal(status.driverAvailable, true);

    const listed = await supervisor.dispatch("computerUse.listWindows");
    assert.equal(listed.windows.length, 1);

    const streamState = await supervisor.dispatch("computerUse.startStream", {
      pid: 4242,
      windowId: 1001,
      windowTitle: "Qling Test Harness",
      intervalMs: 1200,
    });
    assert.equal(streamState.streaming, true);
    assert.equal(streamState.mode, "streaming");
    assert.ok(streamState.latestFrame?.dataUrl.startsWith("data:image/png;base64,"));

    const paused = await supervisor.dispatch("computerUse.pause");
    assert.equal(paused.mode, "paused");
    assert.equal(paused.streaming, false);

    const taken = await supervisor.dispatch("computerUse.takeover", { sessionId: "sess-cua-1" });
    assert.equal(taken.mode, "takeover");
    assert.equal(taken.inputStoppedConfirmed, true);
    assert.equal(runCanceled, true);
  } finally {
    await supervisor.shutdown();
    assert.equal(driver.isClosed, true);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("DesktopComputerUseService ingests live agent frames and actions for Doubao-style background preview", async () => {
  const events = [];
  const driver = makeMockDriver([VALID_PNG_B64]);
  const svc = new DesktopComputerUseService({
    driver,
    driverPath: "C:\\mock\\cua-driver.exe",
    onPushEvent: (ev) => events.push(ev),
  });

  try {
    svc.ingestAgentFrame({
      sessionId: "sess-live",
      runId: "run-live",
      snapshotId: "snap-agent-1",
      pid: 4242,
      windowId: 1001,
      windowTitle: "Paint",
      width: 800,
      height: 600,
      capturedAt: Date.now(),
      frameHash: "abc123",
      pngBase64: VALID_PNG_B64,
      elementCount: 3,
    });

    const afterFrame = svc.getStatus();
    assert.equal(afterFrame.mode, "streaming");
    assert.equal(afterFrame.activeExecution?.active, true);
    assert.equal(afterFrame.activeExecution?.deliveryMode, "background");
    assert.equal(afterFrame.latestFrame?.windowTitle, "Paint");
    assert.equal(events.filter((e) => e.type === "computerUse.frame").length, 1);

    svc.ingestAgentAction({
      id: "act-1",
      sessionId: "sess-live",
      runId: "run-live",
      action: "drag",
      phase: "start",
      status: "running",
      deliveryMode: "background",
      pid: 4242,
      windowId: 1001,
      windowTitle: "Paint",
      x: 100,
      y: 120,
      toX: 400,
      toY: 360,
      timestamp: Date.now(),
    });
    svc.ingestAgentAction({
      id: "act-1",
      sessionId: "sess-live",
      runId: "run-live",
      action: "drag",
      phase: "end",
      status: "succeeded",
      deliveryMode: "background",
      pid: 4242,
      windowId: 1001,
      windowTitle: "Paint",
      x: 100,
      y: 120,
      toX: 400,
      toY: 360,
      verdict: "confirmed",
      durationMs: 42,
      timestamp: Date.now(),
    });

    const afterAct = svc.getStatus();
    assert.equal(afterAct.activeExecution?.recentActions.length, 1);
    assert.equal(afterAct.activeExecution?.recentActions[0].status, "succeeded");
    assert.match(afterAct.lastAction ?? "", /后台拖拽/);
    assert.equal(events.filter((e) => e.type === "computerUse.action").length, 2);

    svc.markRunFinished("sess-live");
    const afterDone = svc.getStatus();
    assert.equal(afterDone.activeExecution?.active, false);
    assert.equal(afterDone.mode, "observing");
    assert.ok(afterDone.latestFrame, "final frame remains visible after run finishes");
  } finally {
    await svc.close();
  }
});

function makeRejectingDriver(rejections) {
  const windowList = {
    windows: [{ pid: 4242, window_id: 1001, title: "Qling Test Harness", app_name: "notepad.exe", width: 800, height: 600 }],
  };
  let calls = 0;
  let connects = 0;
  let closes = 0;
  return {
    get calls() { return calls; },
    get connects() { return connects; },
    get closes() { return closes; },
    generation: 1,
    async connect() { connects += 1; },
    async close() { closes += 1; },
    async call(name) {
      assert.equal(name, "list_windows");
      calls += 1;
      if (calls <= rejections) {
        return {
          isError: true,
          structuredContent: { ok: false, code: "os_permission_denied", message: "无法枚举窗口：UI Automation 会话已失效" },
        };
      }
      return { structuredContent: { ok: true, ...windowList } };
    },
  };
}

test("listWindows retries once on a fresh driver connection when the driver rejects", async () => {
  const driver = makeRejectingDriver(1);
  const svc = new DesktopComputerUseService({ driver, driverPath: "C:\mock\cua-driver.exe", onPushEvent: () => {} });

  try {
    const listed = await svc.listWindows();
    assert.equal(listed.windows.length, 1);
    assert.equal(listed.windows[0].windowId, 1001);
    assert.equal(driver.calls, 2);
    assert.ok(driver.closes >= 1, "rejected session is rebuilt before retrying");
    assert.equal(listed.state.lastError, null);
    assert.equal(listed.state.mode, "idle");
  } finally {
    await svc.close();
  }
});

test("listWindows surfaces the driver reason and marks the mode as error when rejections persist", async () => {
  const driver = makeRejectingDriver(2);
  const svc = new DesktopComputerUseService({ driver, driverPath: "C:\mock\cua-driver.exe", onPushEvent: () => {} });

  try {
    await assert.rejects(() => svc.listWindows(), (err) => {
      assert.match(err.message, /驱动拒绝了 list_windows 请求/);
      assert.match(err.message, /UI Automation 会话已失效/);
      assert.match(err.message, /os_permission_denied/);
      return true;
    });
    assert.equal(driver.calls, 2);
    const status = svc.getStatus();
    assert.equal(status.mode, "error");
    assert.match(status.lastError ?? "", /UI Automation 会话已失效/);
  } finally {
    await svc.close();
  }
});
