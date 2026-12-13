import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { EnterpriseAuditArchive } from "../../ee/dist/audit/audit-archive.js";
import { TeamBudgetEnforcer } from "../../ee/dist/budget/team-budget-proxy.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { KillSwitchController, evaluateGovernanceGate } from "../../dist/guard/kill-switch.js";
import { HookManager, ToolPipeline } from "../../dist/pipeline/hooks.js";
import { checkPlanModeToolGate } from "../../dist/agent/tool-masking.js";

import { DesktopSessionSupervisor } from "../../dist/desktop/session-supervisor.js";

for (const [state, expected] of [["awaiting_approval", "failed"], ["canceled", "canceled"], ["paused", "paused"]]) {
  test("late success cannot override desktop status " + state, async () => {
    const events = [];
    const supervisor = Object.assign(Object.create(DesktopSessionSupervisor.prototype), {
      onPushEvent: event => events.push(event), broadcastSessionList: async () => {},
      computerUseService: { markRunFinished() {} },
    });
    const managed = { runStatus: "queued", messages: [{ id: "m" }], agent: {
      addUserMessage() {}, async saveSession() {}, getSessionStats: () => ({}),
      async runDetailed() { managed.runStatus = state; return { status: "succeeded", text: "done" }; },
    } };
    await supervisor.executeManagedRun(managed, "r", "m", "ask", "ask");
    assert.equal(managed.runStatus, expected);
    assert.equal(events.at(-1).status, expected);
    assert.notEqual(managed.messages[0].content, "done");
  });
}

test("desktop session-list broadcasts coalesce and omit history payloads", async () => {
  const events = [];
  const agent = {
    getMessagesSnapshot: () => [], getPermissionMode: () => "ask", getRecoveryState: () => null,
    getToolCount: () => 0, getSessionStats: () => ({}), getProvider: () => "test",
    getEndpoint: () => "", getModel: () => "test",
  };
  const managed = { agent, sessionId: "one", messages: [{ content: "private" }], timeline: [{}] };
  const supervisor = Object.assign(Object.create(DesktopSessionSupervisor.prototype), {
    activeSessionId: "one", managedSessions: new Map([["one", managed]]),
    listSessions: async () => [], approvalBroker: { listPending: () => [] },
    onPushEvent: e => events.push(e),
  });
  await Promise.all(Array.from({ length: 12 }, () => supervisor.broadcastSessionList()));
  assert.equal(events.length, 1);
  assert.equal(events[0].activeSessionSummary.sessionId, "one");
  assert.equal("messages" in events[0].activeSessionSummary, false);
  assert.equal("timeline" in events[0].activeSessionSummary, false);
  assert.equal(supervisor.buildSessionDetail(managed).messages[0].content, "private");
});

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), "qling-ee-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "state");
}

test("corrupt persisted budgets fail closed and cannot be overwritten by usage", async t => {
  const storagePath = await store(t);
  for (const raw of ["{", "null", "{}", '{"caps":{"a":-1},"spent":{}}']) {
    await writeFile(storagePath, raw);
    const budget = new TeamBudgetEnforcer({ storagePath });
    assert.equal(budget.check("a").blocked, true);
    assert.equal(budget.recordUsage("a", 1).blocked, true);
    assert.equal(await readFile(storagePath, "utf8"), raw);
  }
});

test("independent budget writers retain each other's caps and charges", async t => {
  const storagePath = await store(t);
  const a = new TeamBudgetEnforcer({ storagePath });
  const b = new TeamBudgetEnforcer({ storagePath });
  a.setCap("a", 5);
  a.recordUsage("a", 3);
  b.recordUsage("a", 2);
  assert.equal(a.check("a").spentUsd, 5);
  assert.equal(b.check("a").blocked, true);
});

test("independent audit writers extend one chain, including an unterminated final line", async t => {
  const storagePath = await store(t);
  const event = { actor: "operator", endpointId: "test", action: "check" };
  const first = new EnterpriseAuditArchive({ storagePath });
  const second = new EnterpriseAuditArchive({ storagePath });
  first.append(event);
  await writeFile(storagePath, (await readFile(storagePath, "utf8")).trimEnd());
  assert.equal(second.append(event).seq, 2);
  assert.equal(first.append(event).seq, 3);
  assert.equal(second.list().length, 3);
  assert.deepEqual(new EnterpriseAuditArchive({ storagePath }).verifyChain(), { valid: true });
});

test("an open audit writer refuses a changed or truncated prefix", async t => {
  const storagePath = await store(t);
  const input = { actor: "operator", endpointId: "test", action: "check" };
  const archive = new EnterpriseAuditArchive({ storagePath });
  archive.append(input);
  const prefix = await readFile(storagePath, "utf8");
  archive.append(input);
  await writeFile(storagePath, prefix);
  assert.deepEqual(archive.verifyChain(), { valid: false, brokenAtSeq: 2 });
  assert.throws(() => archive.append(input), /corrupt/i);
  assert.equal(await readFile(storagePath, "utf8"), prefix);
});

test("unparseable audit line never validates a truncated prefix or permits append", async t => {
  const storagePath = await store(t);
  const archive = new EnterpriseAuditArchive({ storagePath });
  const event = { actor: "operator", endpointId: "test", action: "check" };
  for (let i = 0; i < 3; i++) archive.append(event);
  const lines = (await readFile(storagePath, "utf8")).split("\n");
  for (const bad of ["{", "null", ""]) {
    lines[1] = bad;
    await writeFile(storagePath, lines.join("\n"));
    const loaded = new EnterpriseAuditArchive({ storagePath });
    assert.deepEqual(loaded.verifyChain(), { valid: false, brokenAtSeq: 2 });
    assert.throws(() => loaded.append(event), /corrupt/i);
  }
});

test("daemon latch blocks writes in the file state directory even with stale legacy config", async t => {
  const root = await mkdtemp(join(tmpdir(), "qling-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { QLING_FILE_STATE_DIR: root, QLING_STATE_DIR: join(root, "legacy") };
  const operator = new KillSwitchController({ stateDir: root, env });
  await operator.engage("test");
  for (const name of ["write", "patch", "bash"]) {
    assert.equal(evaluateGovernanceGate(name, {}, { env }).code, "KILL_SWITCH_ACTIVE");
  }
  assert.equal(evaluateGovernanceGate("read", {}, { env }).allowed, true);
  await operator.reset();
  assert.equal(evaluateGovernanceGate("write", {}, { env }).allowed, true);
});

test("pipeline honors its agent's own stop controller before invoking a runner", async () => {
  const stop = new KillSwitchController({ env: {} });
  await stop.engage("isolated");
  const pipeline = new ToolPipeline([], new HookManager([]), stop);
  const result = await pipeline.execute({ id: "1", name: "write", arguments: {} },
    async () => ({ tool_call_id: "1", output: "ran" }));
  assert.equal(result.error?.code, "KILL_SWITCH_ACTIVE");
});

test("plan shell classifier rejects side-effect options without executing commands", () => {
  for (const command of ["rg --pre filter foo", "rg '--pre=filter' foo", "find src -fprint0 out", "date -s now"]) {
    assert.equal(checkPlanModeToolGate("bash", { command }, "plan").allowed, false, command);
  }
  for (const command of ["rg -n foo src", "find src -name '*.ts'"]) {
    assert.equal(checkPlanModeToolGate("bash", { command }, "plan").allowed, true);
  }
});

for (const name of ["skill_manage", "verify", "todo", "future_tool"]) {
  test("plan mode denies " + name + " at both entry points", async () => {
    const hooks = new HookManager([]);
    hooks.setPlanMode(true);
    const result = await hooks.runPreHook({ toolName: name, arguments: {}, isReadOnly: true });
    assert.deepEqual([result.decision, checkPlanModeToolGate(name, {}, "plan").allowed], ["deny", false]);
    assert.equal(checkPlanModeToolGate(name, {}, "agent").allowed, true);
  });
}

test("preload only grants a single attachment request from the current trusted drop", async () => {
  let api, drop;
  const native = {};
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_, value) => { api = value; } },
    webUtils: { getPathForFile: file => file === native ? "/picked" : "" },
    ipcRenderer: { invoke: async (_, payload) => { calls.push(...payload.filePaths); return []; } },
  };
  const source = await readFile(new URL("../../desktop/electron/preload.cjs", import.meta.url), "utf8");
  vm.runInNewContext(source, { require: () => electron, setTimeout, window: {
    addEventListener: (name, handler) => { if (name === "drop") drop = handler; },
  } });
  await api.resolveDroppedFiles([native]);
  assert.deepEqual(calls, []);
  drop({ isTrusted: false, dataTransfer: { files: [native] } });
  await api.resolveDroppedFiles([native]);
  assert.deepEqual(calls, []);
  drop({ isTrusted: true, dataTransfer: { files: [native] } });
  await api.resolveDroppedFiles(["/unpicked"]);
  await api.resolveDroppedFiles([native]);
  assert.deepEqual(calls, ["/picked"]);
});
