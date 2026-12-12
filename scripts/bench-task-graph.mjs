// Run after npm run build. Baseline source is pinned, not reimplemented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { TaskDag } from "../dist/plan/task-dag.js";

const baseline = "002af8c";
const source = execFileSync("git", ["show", baseline + ":src/plan/task-dag.ts"], { encoding: "utf8" });
const js = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
} }).outputText.replace("../persistence/atomic-json.js", new URL("../dist/persistence/atomic-json.js", import.meta.url).href);
const { TaskDag: Previous } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
const size = 4000;
const graph = new Previous("bench");
for (let i = 0; i < size; i++) graph.addNode({
  id: String(i), level: "action", objective: "step", dependsOn: i ? [String(i - 1)] : [],
});
const state = graph.toState();
state.nodes[0].status = "failed";
const expected = state.nodes.slice(1).map(n => n.id);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
function measure(Dag) {
  const start = performance.now();
  const instance = Dag.fromState(state);
  const restored = performance.now();
  const blocked = instance.propagateDependencyFailures();
  const end = performance.now();
  assert.deepEqual(blocked, expected);
  assert.equal(instance.getRunnableNodes().length, 0);
  return { propagation: end - restored, restoreAndPropagate: end - start };
}
for (const order of ["forward", "reverse"]) {
  if (order === "reverse") state.nodes.reverse();
  const before = [], after = [];
  for (let i = -2; i < 9; i++) {
    for (const impl of i % 2 ? [Previous, TaskDag] : [TaskDag, Previous]) {
      const sample = measure(impl);
      if (i >= 0) (impl === Previous ? before : after).push(sample);
    }
  }
  for (const metric of ["propagation", "restoreAndPropagate"]) {
    const oldMs = median(before.map(x => x[metric]));
    const newMs = median(after.map(x => x[metric]));
    console.log(JSON.stringify({ baseline, node: process.version, order, size, metric, samples: before.length,
      oldMs, newMs, speedup: oldMs / newMs }));
  }
}
