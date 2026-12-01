import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  CANONICAL_AGENT_STATES,
  canTransitionState,
  getAllowedStateControls,
  mapDesktopStatusToCanonicalState,
  sanitizeDiagnosticPayload,
  transitionAgentState,
} from "../../dist/desktop/state-machine.js";
import { DesktopSessionSupervisor } from "../../dist/desktop/session-supervisor.js";
import { SessionRegistry } from "../../dist/session/session-registry.js";

test("9-state machine enforces legal transitions, blocks illegal jumps, and models cancel vs complete race", () => {
  assert.equal(CANONICAL_AGENT_STATES.length, 9);
  assert.equal(mapDesktopStatusToCanonicalState("awaiting_approval"), "WaitingApproval");
  assert.equal(mapDesktopStatusToCanonicalState("retrying"), "Recovering");
  assert.equal(mapDesktopStatusToCanonicalState("canceled"), "Cancelled");

  // Legal flow: Idle -> Planning -> Running -> WaitingApproval -> Running -> Completed
  assert.equal(canTransitionState("Idle", "Planning"), true);
  assert.equal(canTransitionState("Planning", "Running"), true);
  assert.equal(canTransitionState("Running", "WaitingApproval"), true);
  assert.equal(canTransitionState("WaitingApproval", "Running"), true);
  assert.equal(canTransitionState("Running", "Completed"), true);

  // Illegal jump: Idle -> WaitingApproval or Completed -> WaitingApproval
  const bad1 = transitionAgentState("Idle", "WaitingApproval", "unexpected");
  assert.equal(bad1.ok, false);
  assert.equal(bad1.state, "Idle");

  // Cancel vs Complete race: once Cancelled, cannot transition directly to Completed
  const race = transitionAgentState("Cancelled", "Completed", "late_tool_finish");
  assert.equal(race.ok, false);
  assert.equal(race.state, "Cancelled");

  // Control permissions per state
  assert.equal(getAllowedStateControls("WaitingApproval").canApprove, true);
  assert.equal(getAllowedStateControls("WaitingApproval").canSend, false);
  assert.equal(getAllowedStateControls("Paused").canResume, true);
  assert.equal(getAllowedStateControls("Idle").canSend, true);
});

test("diagnostic sanitizer redacts secret keys and bearer/api-key patterns recursively", () => {
  const dirty = {
    apiKey: "sk-live-secret-1234567890",
    nested: {
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef",
      message: "failed using sk-proj-9999999999 and ghp_abcdefghijklmno",
      safeCount: 42,
    },
  };
  const clean = sanitizeDiagnosticPayload(dirty);
  assert.equal(clean.apiKey, "[REDACTED]");
  assert.equal(clean.nested.authorization, "[REDACTED]");
  assert.equal(clean.nested.message.includes("sk-proj-"), false);
  assert.equal(clean.nested.message.includes("ghp_"), false);
  assert.equal(clean.nested.safeCount, 42);
});

test("fault injection: a failing session-list broadcast never becomes an unhandled rejection", async () => {
  // Regression: the supervisor pushes a session list after chat.send via a fire-and-forget call.
  // `SessionRegistry.list` does mkdir + readdir on `<stateDir>/sessions`, so any fs error there
  // rejects the scheduled promise. It used to be a bare `void broadcastSessionList()`, turning
  // that rejection into an unhandled one that CI observed as
  // "ENOENT ... scandir '/tmp/qling-fi-*/sessions'".
  //
  // To make the failure deterministic instead of racing a cleanup, `<stateDir>/sessions` is
  // replaced with a regular file, so SessionRegistry.list always fails with EEXIST/ENOTDIR.
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "qling-fi-bc-"));
  const pushed = [];
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  let seq = 0;
  const supervisor = new DesktopSessionSupervisor({
    workspaceDir: stateDir,
    stateDir,
    agentFactory: async () =>
      createSharedAgent({
        sessionId: `fi-bc-${++seq}`,
        stateDir,
        getMode: () => "tool_error",
      }),
    onPushEvent: (ev) => pushed.push(ev),
  });

  try {
    await supervisor.init();
    const boot = await supervisor.dispatch("app.bootstrap");
    const sid = boot.activeSession.sessionId;

    // Poison the sessions directory, then confirm the listed failure is real. Note this explicit
    // call is awaited and caught by the test: the RPC path is allowed to report errors, while the
    // background broadcast must swallow them.
    await rm(path.join(stateDir, "sessions"), { recursive: true, force: true });
    await writeFile(path.join(stateDir, "sessions"), "not a directory");
    await assert.rejects(() => supervisor.listSessions());

    // chat.send schedules a session-list broadcast that now always fails.
    await supervisor
      .dispatch("chat.send", { sessionId: sid, text: "trigger broadcast failure" })
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(unhandled, [], "broadcast failure must not become an unhandled rejection");
  } finally {
    await supervisor.shutdown().catch(() => undefined);
    process.off("unhandledRejection", onUnhandled);
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// Shared fake agent covering the full surface DesktopSessionSupervisor binds to. `getMode`
// returns the fault to inject on each run; the original timeout/tool-error test drives it through
// a mutable variable, and the broadcast test just needs the interface to exist.
function createSharedAgent({ sessionId, stateDir, getMode }) {
  const workspaceDir = stateDir;
  const registry = new SessionRegistry({ stateDir });
  const handlers = new Map();
  const execListeners = new Set();
  const messages = [];
  let turnCount = 0;
  const emit = (e, ...a) => { for (const h of handlers.get(e) ?? []) h(...a); };
  const emitExec = (ev) => { for (const l of execListeners) l(ev); };
  return {
    async waitForInit() {},
    getSessionId: () => sessionId,
    getWorkspaceDir: () => workspaceDir,
    getModel: () => "deepseek-flash",
    getProvider: () => "deepseek",
    getEndpoint: () => "https://api.deepseek.com",
    getApiKey: () => "sk-hidden-test-key-0000",
    getToolCount: () => 5,
      getPermissionMode: () => "ask",
      setPermissionMode() {},
      isPlanMode: () => false,
      setPlanMode() {},
      applyLlmSession: () => ({ provider: "deepseek", endpoint: "https://api.deepseek.com", model: "deepseek-flash" }),
      setChannel() {},
      addUserMessage(c) { turnCount++; messages.push({ role: "user", content: c }); },
      async runDetailed() {
        if (getMode() === "timeout") {
          emitExec({ eventId: "e-to", runId: "r-to", sessionId, type: "run_failed", status: "failed", category: "provider_transient", timestamp: Date.now() });
          throw new Error("ETIMEDOUT: upstream model request timed out");
        }
        emit("tool_start", "bash", { command: "false" });
        emit("tool_result", "bash", JSON.stringify({ error: "exit code 1" }), true);
        messages.push({ role: "assistant", content: "工具执行失败，已记录错误。" });
        return { status: "failed", runId: "r-tool-err", text: "工具执行失败，已记录错误。" };
      },
      cancelActiveRun: () => true,
      pauseActiveRun: () => true,
      applyRecoveryAction: () => ({ state: null }),
      getRecoveryState: () => null,
      getMessagesSnapshot: () => messages.map((m) => ({ ...m })),
      getSessionStats: () => ({ sessionId, turnCount, tokens: 0, promptTokens: 0, completionTokens: 0, compactions: 0 }),
      async getRecentRunTrace() { return []; },
      async saveSession(name) {
        return registry.save({
          name: name || sessionId,
          sessionId,
          workspaceDir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messages,
        });
      },
      async loadSession() { return true; },
      async compactNow() { return { compacted: false, summary: "" }; },
      rewindLastTurn() { return { removed: 0 }; },
      on(e, fn) { if (!handlers.has(e)) handlers.set(e, new Set()); handlers.get(e).add(fn); },
      off(e, fn) { handlers.get(e)?.delete(fn); },
      subscribeExecutionEvents(fn) { execListeners.add(fn); return () => execListeners.delete(fn); },
      getMissionManager() { return { async refresh() {}, listMissions: () => [], getMission: () => null, async getMissionLogs() { return []; } }; },
      async dispose() {},
  };
}

test("fault injection: model timeout and tool failure propagate cleanly without corrupting session", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "qling-fi-"));
  const workspaceDir = stateDir;
  const pushed = [];
  let mode = "timeout";

  let seq = 0;
  const supervisor = new DesktopSessionSupervisor({
    workspaceDir,
    stateDir,
    agentFactory: async () => createSharedAgent({ sessionId: `fi-sess-${++seq}`, stateDir, getMode: () => mode }),
    onPushEvent: (ev) => pushed.push(ev),
  });

  // The run settles asynchronously; a fixed sleep races the runner on slower machines and makes the
  // next send collide with a still-active run. Wait for the pushed failure evidence instead, which
  // is what the assertions below actually depend on.
  const waitForPush = async (needle, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (JSON.stringify(pushed).includes(needle)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return JSON.stringify(pushed).includes(needle);
  };
  /**
   * startChatRun rejects while `managed.activeRunId` is set, and that flag is cleared inside the
   * async run settle path — after runStatus already reads "failed". `chat.run_finished` is pushed
   * only after the flag is cleared, so waiting for one per run is the reliable "can send again"
   * signal. Counting events (not just checking membership) keeps this correct across both turns.
   */
  const waitForRunFinished = async (count, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    const seen = () => pushed.filter((e) => e.type === "chat.run_finished").length;
    while (Date.now() < deadline) {
      if (seen() >= count) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `expected ${count} chat.run_finished, saw ${seen()}: ${JSON.stringify(pushed.map((e) => e.type))}`
    );
  };

  try {
    await supervisor.init();
    const boot = await supervisor.dispatch("app.bootstrap");
    const sid = boot.activeSession.sessionId;

    // 1. Model timeout fault injection
    await supervisor.dispatch("chat.send", { sessionId: sid, text: "trigger timeout" });
    const sawTimeout = await waitForPush("ETIMEDOUT");
    // A failed run publishes runStatus=failed before the supervisor clears activeRunId, and
    // startChatRun rejects on activeRunId. Wait for chat.run_finished, which is pushed after the
    // flag is cleared, otherwise the next send races the cleanup and fails with
    // "当前会话已有任务正在执行".
    await waitForRunFinished(1);
    const afterTimeout = await supervisor.dispatch("session.load", { sessionId: sid });
    assert.equal(afterTimeout.runStatus, "failed");
    assert.ok(sawTimeout, `expected ETIMEDOUT in pushed events: ${JSON.stringify(pushed.map((e) => e.type))}`);

    // 2. Subsequent turn still works (session not bricked) and handles tool error cleanly
    mode = "tool_error";
    await supervisor.dispatch("chat.send", { sessionId: sid, text: "trigger tool error" });
    await waitForRunFinished(2);
    const afterToolErr = await supervisor.dispatch("session.load", { sessionId: sid });
    assert.equal(afterToolErr.turnCount, 2);
  } finally {
    await supervisor.shutdown();
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
