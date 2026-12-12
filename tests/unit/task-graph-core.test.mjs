import test from "node:test";
import assert from "node:assert/strict";
import { TaskDag } from "../../dist/plan/task-dag.js";
import { SwarmWaveExecutor } from "../../dist/agent/swarm-executor.js";

const tasks = ["a", "b", "c"].map(id => ({ id, role: "explore", objective: id, requiredCapabilities: [] }));
const profile = { id: "solo", role: "explore", capabilities: [], maxConcurrency: 1, costTier: "fast" };

test("interrupted writes never leave descendants both blocked and safe to resume", () => {
  const dag = new TaskDag("crash");
  dag.addNode({ id: "write", level: "action", objective: "write", sideEffect: "external", idempotent: false });
  dag.addNode({ id: "verify", level: "action", objective: "verify", dependsOn: ["write"] });
  dag.addNode({ id: "free", level: "action", objective: "free" });
  dag.markRunning("write");
  const restored = TaskDag.fromState(dag.toState());
  const first = restored.reconcileAfterInterruption();
  assert.deepEqual(first.requiresExternalReconciliationIds, ["write"]);
  assert.deepEqual(first.blockedByDependencyIds, ["verify"]);
  assert.deepEqual(first.safeToResumeNodeIds, ["free"]);
  assert.deepEqual(restored.reconcileAfterInterruption(), first);
  restored.acknowledgeReconciledNode("write", true, "disk matches");
  assert.deepEqual(restored.getRunnableNodes().map(n => n.id), ["verify", "free"]);
});

test("recovery unblocks transitive dependencies only after all interrupted writes are settled", () => {
  const dag = new TaskDag("join");
  for (const id of ["a", "b"]) {
    dag.addNode({ id, level: "action", objective: id, sideEffect: "external", idempotent: false });
    dag.markRunning(id);
  }
  dag.addNode({ id: "join", level: "action", objective: "join", dependsOn: ["a", "b"] });
  dag.addNode({ id: "last", level: "action", objective: "last", dependsOn: ["join"] });
  dag.reconcileAfterInterruption();
  dag.acknowledgeReconciledNode("a", true, "confirmed");
  assert.equal(dag.getNode("join").status, "blocked");
  dag.acknowledgeReconciledNode("b", false, "absent");
  assert.deepEqual(dag.getRunnableNodes().map(n => n.id), ["b"]);
  dag.markRunning("b");
  dag.markVerified("b", "ok");
  assert.deepEqual(dag.getRunnableNodes().map(n => n.id), ["join"]);
  dag.markVerified("join", "ok");
  assert.deepEqual(dag.getRunnableNodes().map(n => n.id), ["last"]);
});

test("swarm reserves capacity before routing another task to the same agent", async () => {
  let active = 0, peak = 0;
  const runner = new SwarmWaveExecutor({ runId: "capacity", executeNode: async ({ node }) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return node.id;
  } });
  const result = await runner.execute(tasks, [profile]);
  assert.equal(peak, 1);
  assert.deepEqual(Object.values(result.results).map(r => r.output), ["a", "b", "c"]);
});

test("fail-fast stops undispatched jobs in the same wave", async () => {
  const ran = [];
  const runner = new SwarmWaveExecutor({ runId: "stop", maxWaveConcurrency: 1, executeNode: async ({node}) => {
    ran.push(node.id);
    throw Error("failed");
  } });
  const result = await runner.execute(tasks, [profile]);
  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(result.skippedNodes, ["b", "c"]);
});
import { planSwarmWaves } from "../../dist/agents/swarm-router.js";
import { validatePlanDependencies } from "../../dist/plan/task-plan.js";

test("reject malformed persisted task graphs before scheduling or silently replacing nodes", () => {
  const graph = new TaskDag("restore");
  graph.addNode({ id: "a", objective: "a", level: "action" });
  graph.addNode({ id: "b", objective: "b", level: "action", dependsOn: ["a"] });
  for (const patch of [{ id: "b" }, { dependsOn: ["missing"] }, { dependsOn: ["b"] }, { id: " " }]) {
    const snapshot = graph.toState();
    Object.assign(snapshot.nodes[0], patch);
    assert.throws(() => TaskDag.fromState(snapshot), /duplicate|unknown|circular|empty/i);
  }
});

test("observer edits cannot invalidate dependencies and a replan refreshes failure ordering", () => {
  const graph = new TaskDag("edit");
  for (const id of ["a", "b", "c"]) graph.addNode({ id, objective: id, level: "action" });
  graph.replanPreservingVerified("move", [
    { id: "a", objective: "a", level: "action", dependsOn: ["b"] },
    { id: "b", objective: "b", level: "action", dependsOn: ["c"] },
  ]);
  graph.getNode("a").dependsOn.length = 0;
  assert.deepEqual(graph.getRunnableNodes().map(n => n.id), ["c"]);
  graph.markFailed("c", "failed");
  assert.equal(graph.getNode("a").status, "blocked");
});

test("an invalid replan never leaves a partial edit or an unrestorable cycle", () => {
  const graph = new TaskDag("replan");
  graph.addNode({ id: "a", level: "action", objective: "a" });
  graph.addNode({ id: "b", level: "action", objective: "b", dependsOn: ["a"] });
  const before = graph.toState();
  for (const dep of ["b", "bad"]) {
    assert.throws(() => graph.replanPreservingVerified("invalid", [
      { id: "new", objective: "new", level: "action" },
      { id: "a", objective: "different", level: "action", dependsOn: [dep] },
    ]), /circular|unknown/i);
    assert.deepEqual(graph.toState(), before);
  }
});

test("reverse persisted dependencies block transitively without touching independent tasks", () => {
  const graph = new TaskDag("restore");
  for (const [id, dependsOn] of [["root", []], ["free", []], ["a", ["root"]], ["b", ["a"]]]) {
    graph.addNode({ id, objective: id, level: "action", dependsOn });
  }
  const snapshot = graph.toState();
  snapshot.nodes[0].status = "failed";
  snapshot.nodes.reverse();
  const restored = TaskDag.fromState(snapshot);
  assert.deepEqual(restored.propagateDependencyFailures(), ["a", "b"]);
  assert.deepEqual(restored.propagateDependencyFailures(), []);
  assert.deepEqual(restored.getRunnableNodes().map(n => n.id), ["free"]);
});

test("plan preserves FIFO ties while swarm sorts within a wave, both reject empty IDs", () => {
  const nodes = ["z", "a", "last"].map(id => ({ id, role: "explore", dependsOn: id === "last" ? ["z", "a"] : [] }));
  assert.deepEqual(validatePlanDependencies(nodes).topologicalOrder, ["z", "a", "last"]);
  assert.deepEqual(planSwarmWaves(nodes).waves.map(w => w.map(n => n.id)), [["a","z"], ["last"]]);
  assert.equal(validatePlanDependencies([{ id: " ", dependsOn: [] }]).ok, false);
  assert.throws(() => planSwarmWaves([{ id: " " }]), /empty/i);
});
