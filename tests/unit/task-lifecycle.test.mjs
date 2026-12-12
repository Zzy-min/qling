import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MissionManager } from "../../dist/mission/manager.js";
import { TaskDag } from "../../dist/plan/task-dag.js";
import * as plans from "../../dist/plan/task-plan.js";
import { SwarmWaveExecutor } from "../../dist/agent/swarm-executor.js";
import { DurableEventLog } from "../../dist/session/durable-event-log.js";
import { StagedVerifier } from "../../dist/execution/staged-verifier.js";
import { ToolPipeline } from "../../dist/pipeline/hooks.js";

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-lifecycle-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("identical planner evidence is not a new milestone or a fresh snapshot", async t => {
  const { runPlanner } = await import("../../dist/tools/planner.js");
  const workspaceDir = await temp(t);
  await runPlanner({ workspaceDir, action:"create", goal:"work", steps:[{id:"x", title:"read"}] });
  const args = { workspaceDir, action:"verify_step", stepId:"x", verificationEvidence:"reported" };
  assert.equal((await runPlanner(args)).meta.progress.stateChanged, true);
  const saved = plans.loadWorkspaceTaskPlan(workspaceDir);
  assert.equal((await runPlanner(args)).meta.progress.stateChanged, false);
  assert.deepEqual(plans.loadWorkspaceTaskPlan(workspaceDir), saved);
});

test("stale mission writer cannot replace cancellation or publish a late success event", async t => {
  const root = await temp(t);
  const first = new MissionManager(root), late = new MissionManager(root);
  await first.init();
  const {id} = await first.createMission("test","work","s");
  await first.updateStatus(id, "running");
  await late.init();
  await first.cancelMission(id);
  await assert.rejects(late.updateStatus(id, "succeeded"), /conflict|canceled/i);
  assert.equal(late.getMission(id).status, "canceled");
  await fs.rename(path.join(root,"missions",id+".json"),path.join(root,"projection"));
  await first.refresh();
  assert.equal(first.getMission(id).status, "canceled");
  assert.equal((await first.getMissionLogs(id)).at(-1).data.to, "canceled");
});

test("committed plan and DAG survive missing JSON projections", async t => {
  const root = await temp(t);
  const plan = plans.createStructuredTaskPlan({objective:"build",steps:["inspect"]});
  const {jsonPath} = plans.saveWorkspaceTaskPlan(root,plan);
  const dag = new TaskDag("job");
  dag.addNode({id:"x",level:"action",objective:"inspect"});
  dag.markVerified("x","checked");
  await fs.rename(await dag.save(root),path.join(root,"graph"));
  await fs.rename(jsonPath,path.join(root,"plan"));
  assert.equal(plans.loadWorkspaceTaskPlan(root)?.planId,plan.planId);
  assert.equal((await TaskDag.load(root,"job"))?.listNodes()[0].status,"verified");
});

test("two writers cannot silently replace a newer DAG checkpoint", async t => {
  const root = await temp(t);
  const dag = new TaskDag("job");
  dag.addNode({id:"x",level:"action",objective:"inspect"});
  await dag.save(root);
  const stale = await TaskDag.load(root,"job");
  dag.markVerified("x","checked");
  await dag.save(root);
  await assert.rejects(stale.save(root), /conflict/i);
});

test("CLI attach stops on exhaustion just like the mission scheduler", async () => {
  const { isTerminalMissionStatus } = await import("../../dist/cli/mission-views.js");
  assert.equal(isTerminalMissionStatus("exhausted"), true);
});

test("SQLite late completion and suspension cannot overwrite a canceled checkpoint", () => {
  const log = new DurableEventLog(":memory:");
  try {
    log.startRun("x", "s");
    log.completeRun("x", "canceled", { reason:"user" });
    log.completeRun("x", "succeeded");
    log.suspendRun("x", { reason:"late" });
    const { run, checkpoint } = log.resumeRun("x");
    assert.equal(run.status, "canceled");
    assert.deepEqual(checkpoint, { reason:"user" });
  } finally { log.close(); }
});

test("corrupt primary cannot revive a canceled mission from queued backup", async t => {
  const dir = await temp(t);
  const manager = new MissionManager(dir);
  await manager.init();
  const { id } = await manager.createMission("M", "work", "s");
  await manager.cancelMission(id);
  await fs.writeFile(path.join(dir, "missions", id + ".json"), "{");
  await manager.refresh();
  assert.equal(manager.getMission(id).status, "canceled");
  assert.deepEqual(manager.getRunnableMissions(), []);
});

test("a derived plan carries the original revision across replan and update", async t => {
  const dir = await temp(t);
  const p = plans.createStructuredTaskPlan({ objective:"M", steps:["inspect"] });
  plans.saveWorkspaceTaskPlan(dir,p);
  const stale = plans.loadWorkspaceTaskPlan(dir);
  const replanned = plans.replanStructuredTaskPlan(stale,{reason:"retry",newSteps:["check"]});
  const derived = plans.updatePlanStepStatus(replanned,replanned.steps[0].id,{status:"in_progress"});
  plans.saveWorkspaceTaskPlan(dir,plans.updatePlanStepStatus(p,p.steps[0].id,{status:"completed"}));
  assert.throws(() => plans.saveWorkspaceTaskPlan(dir,derived),/conflict/i);
  assert.equal(plans.loadWorkspaceTaskPlan(dir).status,"completed");
});

test("a failed batch drains active siblings before reporting failure", async () => {
  const { TaskRunner } = await import("../../dist/utils/task-graph.js");
  const seen = [];
  await assert.rejects(TaskRunner.bounded([1,2,3], {
    limit:2, stop:()=>false, reserve:()=>true, unavailable:()=>{},
    execute:async id => {
      if (id === 1) throw Error("batch failure");
      await new Promise(resolve => setImmediate(resolve));
      seen.push(id);
    },
  }), /batch failure/);
  assert.deepEqual(seen,[2]);
});

test("restored plan backup needs approval and cannot dispatch stale steps", async t => {
  const dir = await temp(t);
  const p = plans.createStructuredTaskPlan({ objective: "M", steps: ["write"] });
  const folder = plans.resolveWorkspacePlansDir(dir);
  await fs.mkdir(folder, {recursive:true});
  const jsonPath = path.join(folder, "active-plan.json");
  await fs.writeFile(jsonPath + ".bak", JSON.stringify(p));
  await fs.writeFile(jsonPath, "{");
  const restored = plans.loadWorkspaceTaskPlan(dir);
  assert.equal(restored?.status, "waiting_approval");
  assert.deepEqual(plans.getReadyPlanSteps(restored), []);
});

test("DAG backup predating the start of a write cannot authorize replay", async t => {
  const dir = await temp(t);
  const d = new TaskDag("stale");
  d.addNode({ id: "write", objective: "work", level: "action", sideEffect: "workspace", idempotent: false });
  const file = path.join(dir, "dags", "stale.dag.json");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file + ".bak", JSON.stringify(d.toState()));
  d.markRunning("write");
  await fs.writeFile(file, "{");
  const restored = await TaskDag.load(dir, "stale");
  assert.deepEqual(restored.reconcileAfterInterruption().requiresExternalReconciliationIds, ["write"]);
});

test("canceled mission rejects late success even after restart", async t => {
  const dir = await temp(t);
  const manager = new MissionManager(dir);
  await manager.init();
  const { id } = await manager.createMission("M", "work", "s");
  await manager.updateStatus(id, "running");
  await manager.cancelMission(id);
  const next = new MissionManager(dir);
  await next.init();
  await assert.rejects(next.updateStatus(id, "succeeded"), { code: "MISSION_INVALID_TRANSITION" });
  assert.equal(next.getMission(id).status, "canceled");
});

test("canceled plan cannot dispatch, accept a late result or restart via replan", () => {
  const p = plans.createStructuredTaskPlan({ objective: "M", steps: ["read"], status: "canceled" });
  assert.deepEqual(plans.getReadyPlanSteps(p), []);
  assert.throws(() => plans.updatePlanStepStatus(p, p.steps[0].id, { status: "completed" }), /canceled/);
  assert.throws(() => plans.replanStructuredTaskPlan(p, { reason: "retry", newSteps: ["read"] }), /canceled/);
});

test("DAG snapshot recovers the last valid write intent instead of repeating an interrupted write", async t => {
  const dir = await temp(t);
  const d = new TaskDag("safe");
  d.addNode({ id: "write", objective: "work", level: "action", sideEffect: "workspace", idempotent: false });
  d.markRunning("write");
  await d.save(dir);
  const file = await d.save(dir);
  await fs.writeFile(file, "{");
  const restored = await TaskDag.load(dir, "safe");
  assert.ok(restored);
  assert.deepEqual(restored.reconcileAfterInterruption().requiresExternalReconciliationIds, ["write"]);
});

test("cancellation during verification prevents the next command", async () => {
  const c = new AbortController(), seen = [];
  const v = new StagedVerifier({ execute: async cmd => {
    seen.push(cmd);
    c.abort();
    return { code: 0, stdout: "", stderr: "" };
  } });
  await assert.rejects(v.run([{name:"configured", command:"one"}, {name:"full_gate", command:"two"}], c.signal), { name: "AbortError" });
  assert.deepEqual(seen, ["one"]);
});

test("cancellation during pre-hooks prevents a tool side effect", async () => {
  const c = new AbortController();
  const p = new ToolPipeline([], { async runPreHook() { c.abort(); return { decision: "allow" }; }, async runPostHook() {} });
  let ran = false;
  await assert.rejects(p.execute({ name:"read", id:"r", arguments:{} }, async () => { ran = true; return {output:""}; }, {signal:c.signal}), { name:"AbortError" });
  assert.equal(ran, false);
});

test("dispatched swarm reuses a host-scoped journal without storing the task prompt", async t => {
  const previous = process.env.QLING_DURABLE_EVENT_LOG;
  process.env.QLING_DURABLE_EVENT_LOG = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.QLING_DURABLE_EVENT_LOG;
    else process.env.QLING_DURABLE_EVENT_LOG = previous;
  });
  const { runWithRuntimeRoots, runWithRuntimeExecutionIdentity } = await import("../../dist/runtime-paths.js");
  const { createToolDispatcher } = await import("../../dist/tools/index.js");
  const dir = await temp(t);
  const dispatch = createToolDispatcher();
  const run = sessionId => runWithRuntimeRoots({ workspaceDir:dir, fileStateDir:dir, fileCacheDir:dir },
    () => runWithRuntimeExecutionIdentity({ sessionId, runId:"turn" }, async () => {
      const result = await dispatch({ name:"subtask", id:"call", arguments:{ swarm_nodes:[
        { id:"n", objective:"private prompt", role:"explore", requiredCapabilities:["unavailable_fixture"] }
      ] } });
      return JSON.parse(result.output).runId;
    }));
  const a = await run("s1");
  assert.ok(a);
  assert.equal(await run("s1"), a);
  assert.notEqual(await run("s2"), a);
  const log = new DurableEventLog(path.join(dir, "agent-durable.sqlite"));
  try {
    assert.equal(log.getRun(a)?.status, "failed");
    assert.doesNotMatch(JSON.stringify(log.resumeRun(a)), /private prompt/);
  } finally { log.close(); }
});

test("swarm never replays a write without a confirmed outcome", async t => {
  const log = new DurableEventLog(path.join(await temp(t), "runs.db"));
  try {
    log.startRun("w", "swarm-default");
    log.appendEvent("w", "node_started", { nodeId:"edit", mutating:true });
    let ran = false;
    const exec = new SwarmWaveExecutor({ runId:"w", durableLog:log, executeNode: async () => { ran = true; return "ok"; } });
    const result = await exec.execute([{ id:"edit", objective:"work", role:"implement", ownedPaths:["a"], requiredCapabilities:[] }],
      [{ id:"i", role:"implement", capabilities:[], maxConcurrency:1, costTier:"fast" }]);
    assert.equal(ran, false);
    assert.equal(result.status, "blocked");
    assert.equal(log.getRun("w").status, "suspended");
  } finally { log.close(); }
});

test("swarm cancellation is durable and does not dispatch the next wave or replay on restart", async t => {
  const file = path.join(await temp(t), "runs.db");
  const c = new AbortController(), seen = [];
  const nodes = ["a","b"].map(id => ({ id, objective:id, role:"explore", requiredCapabilities:[], dependsOn:id === "b" ? ["a"] : [] }));
  for (const signal of [c.signal, undefined]) {
    const durableLog = new DurableEventLog(file);
    try {
      const exec = new SwarmWaveExecutor({ runId:"x", durableLog, signal,
        executeNode: async ({node}) => { seen.push(node.id); c.abort(); return "ok"; } });
      const report = await exec.execute(nodes, [{id:"e", role:"explore", capabilities:[], maxConcurrency:1, costTier:"fast"}]);
      assert.equal(report.status, "canceled");
      assert.equal(durableLog.getRun("x").status, "canceled");
    } finally { durableLog.close(); }
  }
  assert.deepEqual(seen, ["a"]);
});
