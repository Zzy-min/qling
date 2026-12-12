import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  getWorkspaceGitDiff,
  isSensitiveWorkspaceFile,
  listWorkspaceTree,
  readWorkspaceFileSafe,
  resolveSafeWorkspacePath,
} from "../../dist/desktop/workspace-service.js";
import {
  buildSanitizedSettingsSnapshot,
  maskSecret,
  persistProviderEnvFile,
} from "../../dist/desktop/env-settings.js";
import {
  DesktopSessionSupervisor,
  hydrateDesktopMessagesFromRaw,
  mapExecutionEventToTimelineStatus,
} from "../../dist/desktop/session-supervisor.js";
import { SessionRegistry } from "../../dist/session/session-registry.js";
import { isDesktopMainSession } from "../../dist/desktop/session-history.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function createFakeAgent(sessionId, workspaceDir, stateDir, behavior = {}) {
  const registry = new SessionRegistry({ stateDir });
  const handlers = new Map();
  const execListeners = new Set();
  let channel = null;
  let model = "deepseek-flash";
  let provider = "deepseek";
  let endpoint = "https://api.deepseek.com";
  let apiKey = "sk-super-secret-do-not-leak-1234";
  let permissionMode = "ask";
  let planMode = false;
  let messages = [];
  let turnCount = 0;
  let tokens = 0;
  let canceled = false;
  let recoveryState = null;

  const emit = (event, ...args) => {
    for (const h of handlers.get(event) ?? []) h(...args);
  };
  const emitExec = (ev) => {
    for (const l of execListeners) l(ev);
  };

  return {
    emit,
    emitExec,
    async waitForInit() {},
    getSessionId() { return sessionId; },
    getWorkspaceDir() { return workspaceDir; },
    getModel() { return model; },
    getProvider() { return provider; },
    getEndpoint() { return endpoint; },
    getApiKey() { return apiKey; },
    getToolCount() { return 18; },
    getPermissionMode() { return permissionMode; },
    setPermissionMode(m) { permissionMode = m; },
    isPlanMode() { return planMode; },
    setPlanMode(v) { planMode = v; },
    validateLlmSessionPatch() {},
    applyLlmSession(patch) {
      if (patch.provider) provider = patch.provider;
      if (patch.endpoint) endpoint = patch.endpoint;
      if (patch.model) model = patch.model;
      if (patch.apiKey) apiKey = patch.apiKey;
      return { provider, endpoint, model };
    },
    setChannel(ch) { channel = ch; },
    addUserMessage(content) {
      turnCount++;
      messages.push({ role: "user", content });
    },
    async runDetailed() {
      canceled = false;
      if (behavior.onRun) {
        return behavior.onRun({
          sessionId,
          channel,
          emit,
          emitExec,
          messages,
          isCanceled: () => canceled,
          setRecoveryState: (s) => { recoveryState = s; },
          addTokens: (n) => { tokens += n; },
        });
      }
      emitExec({
        eventId: `ev-start-${sessionId}`,
        runId: `r-${sessionId}`,
        sessionId,
        type: "run_started",
        status: "running",
        decisionStage: "plan_decide",
        timestamp: Date.now(),
      });
      emit("thinking", "正在分析任务并检查文件。");
      emit("tool_start", "read", { path: "README.md" });
      emit("tool_result", "read", JSON.stringify({ tool: "read", output: "# Hello", duration: 12 }), false);
      emit("response_delta", "已完成");
      emit("response_delta", "处理。");
      tokens += 240;
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc-1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "README.md" }) } }],
      });
      messages.push({ role: "tool", tool_call_id: "tc-1", content: "# Hello" });
      messages.push({ role: "assistant", content: "已完成处理。" });
      return { status: "succeeded", runId: `r-${sessionId}`, text: "已完成处理。" };
    },
    cancelActiveRun() {
      canceled = true;
      behavior.onCancel?.();
      return true;
    },
    pauseActiveRun() { return true; },
    applyRecoveryAction(action) {
      recoveryState = recoveryState
        ? { ...recoveryState, status: action === "cancel" ? "canceled" : "running" }
        : {
            runId: "r-rec",
            sessionId,
            originalTask: "task",
            status: action === "cancel" ? "canceled" : "running",
            strategyAttempts: 1,
            remainingStrategyAttempts: 2,
            attemptedStrategies: [],
          };
      return { state: recoveryState };
    },
    getRecoveryState() { return recoveryState; },
    getMessagesSnapshot() { return messages.map((m) => ({ ...m })); },
    getSessionStats() {
      return {
        sessionId,
        turnCount,
        tokens,
        promptTokens: Math.floor(tokens * 0.6),
        completionTokens: Math.ceil(tokens * 0.4),
        compactions: 0,
      };
    },
    async getRecentRunTrace() { return []; },
    async saveSession(name) {
      return registry.save({
        name: name || sessionId,
        sessionId,
        workspaceDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages,
        turnCount,
        sessionTokens: tokens,
        compactionCount: 0,
      });
    },
    async restoreSession(idOrName) {
      const snap = await registry.load(idOrName);
      if (!snap) return null;
      sessionId = snap.sessionId;
      messages = snap.messages;
      turnCount = snap.turnCount;
      tokens = snap.sessionTokens;
      return {
        name: snap.name,
        title: snap.name,
        sessionId: snap.sessionId,
        workspaceDir: snap.workspaceDir,
        createdAt: snap.createdAt,
        updatedAt: snap.updatedAt,
        turnCount: snap.turnCount,
        messageCount: snap.messages.length,
        sessionTokens: snap.sessionTokens,
        compactionCount: snap.compactionCount,
      };
    },
    async listSessionsDetailed() { return registry.list(); },
    async forkSession() {
      const forkId = `${sessionId}-fork`;
      await registry.save({
        name: forkId,
        sessionId: forkId,
        workspaceDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages,
        turnCount,
        sessionTokens: tokens,
        compactionCount: 0,
      });
      return {
        name: forkId,
        title: forkId,
        sessionId: forkId,
        workspaceDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turnCount,
        messageCount: messages.length,
        sessionTokens: tokens,
        compactionCount: 0,
      };
    },
    async rewindTurns(n = 1) {
      let removed = 0;
      while (removed < n && messages.length > 0) {
        const last = messages.pop();
        if (last?.role === "user") removed++;
      }
      turnCount = Math.max(0, turnCount - removed);
      return { removedTurns: removed, remainingTurns: turnCount };
    },
    async compactSessionNow() {
      return { compacted: true, beforeCount: messages.length, afterCount: Math.max(1, messages.length - 1) };
    },
    subscribeExecutionEvents(listener) {
      execListeners.add(listener);
      return () => execListeners.delete(listener);
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
      return () => handlers.get(event)?.delete(handler);
    },
    async shutdown() {},
  };
}

test("workspace-service redacts managed auth credential files and bounds large previews", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-secrets-"));
  try {
    // Managed auth writes `credential-<uuid>.json` next to `connections.json`. When the state dir
    // sits inside the workspace these must never surface in the tree or a preview.
    const authDir = path.join(tmpDir, ".qling", "auth");
    await mkdir(authDir, { recursive: true });
    const credentialName = "credential-0f8e6f0a-1111-4c2d-9a3b-7d5e2b1c9f44.json";
    await writeFile(path.join(authDir, credentialName), JSON.stringify({ payload: "private-file:eyJzZWNyZXQiOiJza" }), "utf8");

    assert.equal(isSensitiveWorkspaceFile(credentialName), true);
    assert.equal(isSensitiveWorkspaceFile(`.qling/auth/${credentialName}`), true);
    assert.equal(isSensitiveWorkspaceFile(".qling-auth"), true);
    assert.equal(isSensitiveWorkspaceFile("credential-notes.md"), false);
    await assert.rejects(
      () => readWorkspaceFileSafe(tmpDir, `.qling/auth/${credentialName}`),
      /敏感凭据文件/,
    );
    const tree = await listWorkspaceTree(tmpDir);
    const flatten = (entries) => entries.flatMap((e) => [e, ...(e.children ? flatten(e.children) : [])]);
    const credentialNode = flatten(tree).find((e) => e.name === credentialName);
    assert.equal(credentialNode?.sensitive, true);

    // A large text file must be previewed from a bounded prefix instead of the whole file.
    const bigPath = path.join(tmpDir, "big.log");
    await writeFile(bigPath, "x".repeat(2 * 1024 * 1024), "utf8");
    const big = await readWorkspaceFileSafe(tmpDir, "big.log");
    assert.equal(big.kind, "text");
    assert.equal(big.truncated, true);
    assert.equal(big.size, 2 * 1024 * 1024);
    assert.equal(big.content.length, 512 * 1024);

    // A binary blob shorter than the sniff window is still classified as binary, not truncated text.
    const binPath = path.join(tmpDir, "blob.bin");
    await writeFile(binPath, Buffer.from([0, 1, 2, 3, 0, 255]));
    const bin = await readWorkspaceFileSafe(tmpDir, "blob.bin");
    assert.equal(bin.kind, "binary");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("workspace-service blocks path traversal and sensitive credential files while returning real git diff", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-ws-"));
  try {
    await writeFile(path.join(tmpDir, "README.md"), "# Qling Desktop\nline 1\n", "utf8");
    await writeFile(path.join(tmpDir, ".env"), "OPENAI_API_KEY=sk-secret\n", "utf8");
    await mkdir(path.join(tmpDir, "src"), { recursive: true });
    await writeFile(path.join(tmpDir, "src", "app.ts"), "export const x = 1;\n", "utf8");

    assert.equal(isSensitiveWorkspaceFile(".env"), true);
    assert.equal(isSensitiveWorkspaceFile("certs/private.pem"), true);
    assert.equal(isSensitiveWorkspaceFile("src/app.ts"), false);

    assert.throws(() => resolveSafeWorkspacePath(tmpDir, "../outside.txt"), /禁止访问工作区目录之外/);
    await assert.rejects(() => readWorkspaceFileSafe(tmpDir, ".env"), /敏感凭据文件/);

    const readme = await readWorkspaceFileSafe(tmpDir, "README.md");
    assert.equal(readme.kind, "markdown");
    assert.match(readme.content, /# Qling Desktop/);

    const tree = await listWorkspaceTree(tmpDir);
    assert.ok(tree.some((e) => e.name === "README.md"));
    const envNode = tree.find((e) => e.name === ".env");
    assert.equal(envNode?.sensitive, true);

    // Initialize real git repo and verify diff
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@qling.local"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Qling Test"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["add", "README.md", "src/app.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });
    await writeFile(path.join(tmpDir, "src", "app.ts"), "export const x = 42;\nexport const y = 2;\n", "utf8");

    const diff = await getWorkspaceGitDiff(tmpDir);
    assert.equal(diff.isGitRepo, true);
    assert.equal(diff.branch, "main");
    assert.ok(diff.files.some((f) => f.relativePath === "src/app.ts" && f.additions >= 2 && f.deletions >= 1));
    assert.match(diff.diffByPath["src/app.ts"], /\+export const x = 42;/);
    // Sensitive .env must never appear in git diff list
    assert.equal(diff.files.some((f) => f.relativePath === ".env"), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("env-settings masks secrets and persists provider updates without leaking plaintext", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-env-"));
  const envFile = path.join(tmpDir, ".env");
  try {
    assert.equal(maskSecret("sk-1234567890abcdef"), "sk-1••••cdef");
    assert.equal(maskSecret(""), null);

    await persistProviderEnvFile(envFile, {
      provider: "deepseek",
      model: "deepseek-flash",
      endpoint: "https://api.deepseek.com",
      apiKey: "sk-secret-key-99887766",
    });

    const raw = await readFile(envFile, "utf8");
    assert.match(raw, /QLING_LLM_PROVIDER=deepseek/);
    assert.match(raw, /DEEPSEEK_API_KEY=sk-secret-key-99887766/);

    const snapshot = buildSanitizedSettingsSnapshot({
      provider: "deepseek",
      model: "deepseek-flash",
      endpoint: "https://api.deepseek.com",
      apiKey: "sk-secret-key-99887766",
      permissionMode: "ask",
      workspaceDir: tmpDir,
      stateDir: tmpDir,
      envFile,
    });
    assert.equal(snapshot.hasApiKey, true);
    assert.equal(snapshot.apiKeyMasked, "sk-s••••7766");
    assert.equal(JSON.stringify(snapshot).includes("sk-secret-key-99887766"), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("settings.testConnection resolves a managed account marker into a real bearer token", async () => {
  // The Desktop host must never send the `qling-auth:<id>` marker to /models: a saved account has to
  // be exchanged for its stored access token, and provider-specific headers, first. Assert on the
  // resolver the supervisor now uses; the HTTP layer is covered by the managed-provider suite.
  const { createAuthService } = await import("../../dist/auth/service.js");
  const { CHATGPT_ENDPOINT } = await import("../../dist/auth/types.js");
  const { managedRequestHeaders } = await import("../../dist/providers/managed-auth.js");
  const { mkdtemp: mkd, rm: rmd } = await import("node:fs/promises");

  const dir = await mkd(path.join(os.tmpdir(), "qling-desktop-testconn-"));
  try {
    const authService = createAuthService();
    await authService.saveConnection(
      dir,
      { id: "acct1", provider: "chatgpt", method: "chatgpt_oauth", endpoint: CHATGPT_ENDPOINT, model: "gpt-5" },
      {
        accessToken: "resolved-access-token",
        scopes: ["chatgpt.tokens.use.direct", "resource.invoke"],
        expiresAt: Date.now() + 3600_000,
      },
    );

    const headers = await managedRequestHeaders({
      provider: "chatgpt",
      endpoint: CHATGPT_ENDPOINT,
      apiKey: "qling-auth:acct1",
      authStateDir: dir,
    });
    assert.equal(headers.Authorization, "Bearer resolved-access-token");
    assert.ok(!JSON.stringify(headers).includes("qling-auth:"));

    // An account whose stored profile no longer matches the marker must fail closed, not send the marker.
    await assert.rejects(
      managedRequestHeaders({
        provider: "chatgpt",
        endpoint: CHATGPT_ENDPOINT,
        apiKey: "qling-auth:stale-account",
        authStateDir: dir,
      }),
      /run qling login/,
    );
  } finally {
    await rmd(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionSupervisor handles approval loop, multi-session isolation, cancel, recovery, mission CRUD, and restart hydration", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-sup-"));
  const workspaceDir = path.join(tmpRoot, "workspace");
  const stateDir = path.join(tmpRoot, "state");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const pushed = [];
  let seq = 0;
  let releaseSessionARun;
  async function until(description, ready) {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  const supervisor = new DesktopSessionSupervisor({
    workspaceDir,
    stateDir,
    onPushEvent: (ev) => pushed.push(ev),
    agentFactory: async ({ workspaceDir: ws, stateDir: st }) => {
      seq++;
      const id = `sess-test-${seq}`;
      if (seq === 1) {
        return createFakeAgent(id, ws, st, {
          onRun: async ({ channel, emit, emitExec, messages, addTokens }) => {
            emitExec({
              eventId: "ev-a-1",
              runId: "run-a",
              sessionId: id,
              type: "run_started",
              status: "running",
              decisionStage: "plan_decide",
              timestamp: Date.now(),
            });
            emit("tool_start", "bash", { cmd: "npm test" });
            const decision = await channel.requestApproval({
              id: "appr-1",
              toolName: "bash",
              arguments: { cmd: "npm test" },
              reason: "执行 shell 命令需要确认",
              timestamp: Date.now(),
            });
            if (decision.decision !== "allow") {
              emit("tool_result", "bash", "[Approval Denied]", true);
              return { status: "canceled", runId: "run-a", text: "已拒绝", reason: "approval_denied" };
            }
            // Wait until test confirms session B switch does not cross-wire!
            await new Promise((r) => { releaseSessionARun = r; });
            emit("tool_result", "bash", JSON.stringify({ tool: "bash", output: "all passed", duration: 55 }), false);
            emit("tool_start", "read", { path: "a" }, "aa");
            emit("tool_start", "read", { path: "b" }, "bb");
            emit("tool_result", "read", "first", false, "aa", 12);
            emit("tool_result", "read", "second", true, "bb", 17);
            emit("response_delta", "Session A 完成");
            addTokens(512);
            messages.push({
              role: "assistant",
              content: "",
              tool_calls: [{ id: "appr-1", type: "function", function: { name: "bash", arguments: JSON.stringify({ cmd: "npm test" }) } }],
            });
            messages.push({ role: "tool", tool_call_id: "appr-1", content: "all passed" });
            messages.push({ role: "assistant", content: "Session A 完成" });
            return { status: "succeeded", runId: "run-a", text: "Session A 完成" };
          },
        });
      }
      return createFakeAgent(id, ws, st);
    },
  });

  try {
    await supervisor.init();
    const boot = await supervisor.dispatch("app.bootstrap");
    assert.equal(boot.activeSession.sessionId, "sess-test-1");
    assert.equal(JSON.stringify(boot).includes("sk-super-secret"), false);

    // 1. Start Session A run -> should block on real approval request
    const starts = await Promise.allSettled([
      supervisor.dispatch("chat.send", { sessionId: "sess-test-1", text: "运行测试" }),
      supervisor.dispatch("chat.send", { sessionId: "sess-test-1", text: "重复发送" }),
    ]);
    assert.deepEqual(starts.map((item) => item.status), ["fulfilled", "rejected"]);
    await until("session A approval", () => pushed.some(e => e.type === "approval.request"));

    const pending = await supervisor.dispatch("approval.list");
    assert.equal(pending.pending.length, 1);
    assert.equal(pending.pending[0].toolName, "bash");
    assert.equal(pending.pending[0].riskLevel, "high");

    // 2. Approve it -> Session A proceeds to waiting gate
    const resolved = await supervisor.dispatch("approval.resolve", { requestId: "appr-1", decision: "allow" });
    assert.equal(resolved.resolved.status, "allowed");

    // 3. While Session A is still running, create Session B and send a prompt in Session B
    const sessB = await supervisor.dispatch("session.create");
    assert.equal(sessB.sessionId, "sess-test-2");
    const runB = await supervisor.dispatch("chat.send", { sessionId: "sess-test-2", text: "在会话 B 执行任务" });
    await until("session B completion while A is held", () => releaseSessionARun &&
      pushed.some(e => e.type === "chat.run_finished" && e.runId === runB.runId));

    // 4. Release Session A and verify zero event cross-wiring between Session A and Session B
    releaseSessionARun();
    await until("session A completion", () =>
      pushed.some(e => e.type === "chat.run_finished" && e.sessionId === "sess-test-1"));

    const detailA = await supervisor.dispatch("session.load", { sessionId: "sess-test-1" });
    const detailB = await supervisor.dispatch("session.load", { sessionId: "sess-test-2" });
    assert.equal(detailA.messages.at(-1).content, "Session A 完成");
    assert.deepEqual(detailA.messages.at(-1).toolCalls.filter(t => t.args.path)
      .map(t => [t.args.path, t.output, t.status, t.durationMs]),
      [["a", "first", "succeeded", 12], ["b", "second", "failed", 17]]);
    assert.equal(detailB.messages.at(-1).content, "已完成处理。");
    assert.equal(detailB.messages.at(-1).progressText, "正在分析任务并检查文件。");
    assert.ok(pushed.some((event) =>
      event.type === "execution.event" && event.sessionId === sessB.sessionId &&
      event.runId === runB.runId && event.rawEvent.runId !== runB.runId
    ));
    assert.equal(detailA.messages.some((m) => m.content.includes("会话 B")), false);
    assert.equal(detailB.messages.some((m) => m.content.includes("Session A")), false);

    // Verify approval audit persisted
    const audit = await supervisor.dispatch("approval.audit");
    assert.ok(audit.items.some((i) => i.requestId === "appr-1" && i.status === "allowed"));

    // 5. Mission lifecycle CRUD
    const created = await supervisor.dispatch("mission.create", {
      name: "重构验证任务",
      description: "运行回归测试并输出报告",
      sessionId: "sess-test-1",
    });
    assert.equal(created.mission.status, "queued");
    const paused = await supervisor.dispatch("mission.action", { id: created.mission.id, action: "pause" });
    assert.equal(paused.mission.status, "paused");
    const resumed = await supervisor.dispatch("mission.action", { id: created.mission.id, action: "resume" });
    assert.equal(resumed.mission.status, "queued");
    const canceled = await supervisor.dispatch("mission.action", { id: created.mission.id, action: "cancel" });
    assert.equal(canceled.mission.status, "canceled");
    const detail = await supervisor.dispatch("mission.detail", { id: created.mission.id });
    assert.ok(detail.events.length >= 4);

    await supervisor.shutdown();

    // 6. Restart recovery: create brand-new supervisor instance on same stateDir
    const supervisor2 = new DesktopSessionSupervisor({
      workspaceDir,
      stateDir,
      onPushEvent: () => {},
      agentFactory: async ({ workspaceDir: ws, stateDir: st }) =>
        createFakeAgent("sess-fresh-after-restart", ws, st),
    });
    await supervisor2.init();
    const listAfterRestart = await supervisor2.dispatch("session.list");
    assert.ok(listAfterRestart.sessions.some((s) => s.sessionId === "sess-test-1"));
    const restoredA = await supervisor2.dispatch("session.load", { sessionId: "sess-test-1" });
    assert.ok(restoredA.messages.some((m) => m.role === "assistant" && m.content === "Session A 完成"));
    assert.ok(restoredA.messages.some((m) => m.toolCalls?.some((tc) => tc.toolName === "bash" && tc.output === "all passed")));
    await supervisor2.shutdown();
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("timeline mapper covers all 9 canonical statuses and raw message hydration pairs tool calls cleanly", () => {
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "1", runId: "r", type: "x", status: "queued", timestamp: 1 }), "queued");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "2", runId: "r", type: "x", status: "running", decisionStage: "plan_decide", timestamp: 1 }), "planning");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "3", runId: "r", type: "x", status: "running", timestamp: 1 }), "running");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "4", runId: "r", type: "x", status: "awaiting_approval", timestamp: 1 }), "awaiting_approval");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "5", runId: "r", type: "x", status: "paused", timestamp: 1 }), "paused");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "6", runId: "r", type: "x", status: "recovering", timestamp: 1 }), "retrying");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "7", runId: "r", type: "x", status: "failed", timestamp: 1 }), "failed");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "8", runId: "r", type: "x", status: "succeeded", timestamp: 1 }), "succeeded");
  assert.equal(mapExecutionEventToTimelineStatus({ eventId: "9", runId: "r", type: "x", status: "canceled", timestamp: 1 }), "canceled");

  const hydrated = hydrateDesktopMessagesFromRaw([
    { role: "system", content: "secret sys" },
    { role: "user", content: "internal noise", synthetic_reason: "runtime_environment" },
    { role: "user", content: "检查代码\n附加内容：PRIVATE_ATTACHMENT_TEXT", display_text: "检查代码" },
    {
      role: "assistant",
      content: "先读文件",
      reasoning_content: "PRIVATE_REASONING_TRACE",
      tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }],
    },
    { role: "tool", tool_call_id: "t1", content: "const a = 1;" },
    { role: "assistant", content: "LEGACY_PRIVATE_FALLBACK", reasoning_content: "LEGACY_PRIVATE_FALLBACK" },
    { role: "assistant", content: "", reasoning_content: "PRIVATE_ONLY" },
    { role: "assistant", content: "检查完毕，代码正常。" },
  ]);
  assert.equal(hydrated.length, 2);
  assert.equal(hydrated[0].role, "user");
  assert.equal(hydrated[0].content, "检查代码");
  assert.equal(hydrated[1].progressText, "先读文件");
  assert.doesNotMatch(JSON.stringify(hydrated), /PRIVATE_REASONING_TRACE|LEGACY_PRIVATE_FALLBACK|PRIVATE_ONLY|PRIVATE_ATTACHMENT_TEXT/);
  assert.equal(hydrated[1].toolCalls?.length, 1);
  assert.equal(hydrated[1].toolCalls?.[0].output, "const a = 1;");
  assert.equal(hydrated[1].content, "检查完毕，代码正常。");
});

test("desktop history hides child agents and test fixtures but restores real main sessions", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-history-"));
  const stateDir = path.join(root, "state");
  const registry = new SessionRegistry({ stateDir });
  const save = (name, day, prompts, extra = {}) => registry.save({
    name,
    sessionId: name,
    workspaceDir: root,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: `2026-01-${day}T00:00:00Z`,
    messages: prompts.map((content) => ({ role: "user", content })),
    turnCount: prompts.length,
    sessionTokens: 0,
    compactionCount: 0,
    ...extra,
  });
  const supervisor = new DesktopSessionSupervisor({
    workspaceDir: root,
    stateDir,
    onPushEvent: () => {},
    agentFactory: ({ workspaceDir }) => createFakeAgent("active-empty", workspaceDir, stateDir),
  });
  t.after(async () => {
    await supervisor.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  await save("main", "04", ["请检查这个项目的测试"]);
  await save("greeting", "02", ["你好"]);
  await save("continued", "03", ["run smoke", "请继续修复程序"]);
  await save("main-alias", "01", ["旧快照"], { sessionId: "main" });
  await save("child", "10", ["被压缩后的子任务"], { kind: "subagent" });
  await save("legacy-child", "09", ["【子代理角色: explore / 探索】\n说明\n\n[子任务]\n检查代码"]);
  await save("test", "08", ["任意测试数据"], { kind: "test" });
  await save("legacy-smoke", "07", ["run smoke"]);
  await save("legacy-verify", "06", ["验证回归"], { workspaceDir: path.join(root, "qling-verify-20261025-4140eb33") });
  await save("abandoned-empty", "05", []);

  await supervisor.init();
  const boot = await supervisor.dispatch("app.bootstrap");
  assert.equal(boot.activeSession.sessionId, "main");
  assert.deepEqual(boot.sessions.map((session) => session.sessionId), ["main", "continued", "greeting"]);
  assert.equal(boot.sessions[0].title, "请检查这个项目的测试");
  await assert.rejects(supervisor.dispatch("session.load", { sessionId: "child" }), /未找到会话/);
  await assert.rejects(supervisor.dispatch("chat.send", { sessionId: "child", text: "Do not send" }), /未找到会话/);
  await supervisor.dispatch("session.create");
  const { sessions } = await supervisor.dispatch("session.list");
  assert.ok(sessions.some((session) => session.sessionId === "active-empty"));
  assert.equal((await registry.list()).length, 11, "original snapshots remain accessible to the unfiltered registry");
});

test("legacy fixtures need both a single matching prompt and their fixed tool call", () => {
  for (const [prompt, id, name] of [
    ["run a bash command", "tc-bash-1", "bash"],
    ["read a file with PII", "tc-read-1", "read"],
    ["read package.json and summarize", "tc-read-1", "read"],
    ["run a command that requires approval", "tc-headless-bash", "bash"],
  ]) {
    const user = { role: "user", content: prompt };
    const toolCall = (callId, toolName = name) => ({
      role: "assistant",
      content: "",
      tool_calls: [{ id: callId, type: "function", function: { name: toolName, arguments: "{}" } }],
    });
    assert.equal(isDesktopMainSession({ messages: [user, toolCall(id)] }), false, prompt);
    assert.equal(isDesktopMainSession({ messages: [user, toolCall("real-tool-call")] }), true, prompt);
    assert.equal(isDesktopMainSession({ messages: [user, toolCall(id, "different-tool")] }), true, prompt);
    assert.equal(isDesktopMainSession({ messages: [user, toolCall(id), { role: "user", content: "继续" }] }), true, prompt);
  }
});

test("real Desktop Host starts without credentials and allows first-run configuration", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "qling-desktop-stdio-"));
  const workspaceDir = path.join(tmpRoot, "ws");
  const stateDir = path.join(tmpRoot, "state");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(workspaceDir, "hello.md"), "# Hi from Qling\n", "utf8");
  await writeFile(path.join(workspaceDir, ".env"), "QLING_LLM_MODEL=workspace-model\n", "utf8");
  const stateEnv = path.join(stateDir, ".env");
  const savedConfig = "QLING_LLM_MODEL=deepseek-chat\n";
  await writeFile(stateEnv, savedConfig, "utf8");

  const hostPath = path.join(ROOT, "dist", "desktop", "host.js");
  const child = spawn(process.execPath, [hostPath, "--workspace", workspaceDir, "--state-dir", stateDir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC)$/i.test(key)
      )),
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      APPDATA: tmpRoot,
      QLING_METRICS_ENABLED: "false",
    },
  });

  const pending = new Map();
  const notifications = [];
  let parseErrors = 0;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.method === "desktop.event") notifications.push(msg.params);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    } catch {
      parseErrors++;
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const boot = await rpc("app.bootstrap");
    assert.equal(boot.cursor.schemaVersion, 1);
    assert.match(boot.cursor.hostId, /^[a-f0-9-]{36}$/);
    assert.equal(boot.cursor.sequence, notifications.at(-1)?.cursor.sequence);
    assert.equal(boot.workspaceDir, path.resolve(workspaceDir));
    assert.ok(boot.activeSession.sessionId);
    assert.ok(Array.isArray(boot.settings.presets) && boot.settings.presets.length > 5);
    assert.equal(boot.settings.hasApiKey, false);
    assert.equal(boot.settings.model, "deepseek-chat");
    const created = await rpc("session.create");
    const preserved = await rpc("app.bootstrap", { sessionId: boot.activeSession.sessionId });
    assert.notEqual(created.sessionId, boot.activeSession.sessionId);
    assert.equal(preserved.activeSession.sessionId, boot.activeSession.sessionId);
    assert.equal(preserved.cursor.sequence, notifications.at(-1)?.cursor.sequence);
    assert.ok(preserved.cursor.sequence > boot.cursor.sequence);
    assert.ok(notifications.every((notice, index) =>
      notice.cursor.hostId === boot.cursor.hostId &&
      notice.cursor.schemaVersion === 1 &&
      notice.cursor.sequence === index + 1
    ));
    await assert.rejects(
      rpc("chat.send", { sessionId: boot.activeSession.sessionId, text: "Do not send" }),
      /请先在设置中配置模型连接/
    );
    const unchanged = await rpc("app.bootstrap");
    assert.deepEqual(unchanged.activeSession.messages, boot.activeSession.messages);
    await assert.rejects(rpc("settings.saveProvider", {
      provider: "deepseek",
      endpoint: "https://alternate.invalid",
      model: "deepseek-chat",
    }), /destination-scoped credential/);
    assert.equal(await readFile(stateEnv, "utf8"), savedConfig);

    const fixtureKey = "desktop-first-run-test-credential";
    const settings = await rpc("settings.saveProvider", {
      provider: "deepseek",
      endpoint: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: fixtureKey,
    });
    assert.equal(settings.hasApiKey, true);
    assert.ok(!JSON.stringify(settings).includes(fixtureKey));

    // 同连接切模型不需要新凭证
    const sameEndpoint = await rpc("agent.setModel", {
      provider: "deepseek",
      endpoint: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
    });
    assert.equal(sameEndpoint.session.model, "deepseek-v4-pro");

    // 跨连接切模型：目标连接没配凭证时必须明确拒绝，而不是只报 destination-scoped credential
    await assert.rejects(
      rpc("agent.setModel", {
        provider: "dashscope",
        endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen3.7-plus",
      }),
      /需要该连接自己的凭证/
    );
    // 免 Key 的本地连接可以直接切过去，并清掉上一个服务商的凭证
    const localSwitch = await rpc("agent.setModel", {
      provider: "ollama",
      endpoint: "http://localhost:11434/v1",
      model: "llama3",
    });
    assert.equal(localSwitch.session.provider, "ollama");
    assert.equal(localSwitch.session.model, "llama3");
    assert.equal(localSwitch.settings.hasApiKey, true);

    const authorizations = [];
    const probeServer = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.end("{}");
    });
    await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    try {
      const endpoint = `http://127.0.0.1:${probeServer.address().port}`;
      const probe = await rpc("settings.testConnection", { endpoint });
      assert.equal(probe.ok, true);
      assert.deepEqual(authorizations, [undefined]);
    } finally {
      await new Promise((resolve) => probeServer.close(resolve));
    }

    const browserAttach = await rpc("browser.attach");
    assert.equal(browserAttach.attached, true);
    assert.equal(browserAttach.pending, 0);
    // 未知 requestId 的回执不会误投递
    assert.deepEqual(await rpc("browser.commandResult", { requestId: "unknown", ok: true }), { delivered: false });

    const tree = await rpc("workspace.tree");
    assert.ok(tree.entries.some((e) => e.name === "hello.md"));

    const perms = await rpc("permissions.get");
    assert.ok(["ask", "allow", "deny"].includes(perms.defaultMode));

    const overview = await rpc("system.overview");
    assert.equal(overview.nodeVersion, process.version);
    assert.ok(overview.toolCount > 0);

    const mcpPresets = await rpc("mcp.presets");
    assert.ok(Array.isArray(mcpPresets.presets));

    const skills = await rpc("skills.list");
    assert.ok(Array.isArray(skills.skills));

    assert.equal(parseErrors, 0, "stdout must contain only valid JSON-RPC frames");
  } finally {
    rl.close();
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
