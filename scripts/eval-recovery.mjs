import assert from "node:assert/strict";
import { classifyFailure } from "../dist/execution/failure-classifier.js";
import { RecoveryController } from "../dist/execution/recovery-controller.js";
import { RecoveryStrategyPlanner } from "../dist/execution/recovery-strategy-planner.js";
import { calculateRecoveryMetrics } from "../dist/execution/recovery-metrics.js";

const fixtures = [
  [Object.assign(new Error("rate limited"), { status: 429 }), "provider_transient"],
  [new Error("approval_required"), "permission_required"],
  [new Error("sandbox denied outside workspace"), "sandbox_denied"],
  [new Error("command not found"), "tool_not_found"],
  [new Error("maximum context length exhausted"), "context_exhausted"],
  [new Error("permission denied"), "permission_denied"],
  [new Error("duplicate tool call repeated action"), "repeated_action"],
  [new Error("invalid tool arguments: missing required field"), "invalid_tool_arguments"],
  [new Error("verification command exited with code 1"), "verification_failed"],
];

for (const [error, expected] of fixtures) {
  assert.equal(classifyFailure(error).category, expected);
}

// Same fingerprint without progress: 先换策略，策略用尽后才 pause。
// verification_failed 有 2 条策略（targeted_verification_repair / narrow_verification_scope），
// 所以第 1、2 次都应 recover（第 2 次换到另一条策略），第 3 次才熔断。
const controller = new RecoveryController();
controller.startRun({ runId: "eval_run", sessionId: "eval_session", originalTask: "deterministic fixture" });
const failure = { category: "verification_failed", message: "tests failed", fingerprint: "same" };
const first = controller.recordFailure(failure, { diffHash: "a", failingTests: ["one"] });
assert.equal(first.action, "recover");
assert.equal(first.recommendedStrategy, "targeted_verification_repair");
const second = controller.recordFailure(failure, { diffHash: "a", failingTests: ["one"] });
assert.equal(second.action, "recover", "同一失败点还有没试过的策略时继续恢复，而不是立刻转人工");
assert.equal(second.recommendedStrategy, "narrow_verification_scope", "第二次必须换一条没试过的策略");
assert.equal(controller.recordFailure(failure, { diffHash: "a", failingTests: ["one"] }).action, "pause");

// Progress between same fingerprint failures still allows recover with next strategy
const improved = new RecoveryController();
improved.startRun({ runId: "eval_improved", sessionId: "eval_session", originalTask: "deterministic fixture" });
assert.equal(improved.recordFailure(
  { category: "verification_failed", message: "tests failed", fingerprint: "improved" },
  { diffHash: "a", failingTests: ["one", "two"] }
).recommendedStrategy, "targeted_verification_repair");
assert.equal(improved.recordFailure(
  { category: "verification_failed", message: "tests failed", fingerprint: "improved" },
  { diffHash: "b", failingTests: ["two"] }
).recommendedStrategy, "narrow_verification_scope");

// Hard-stop categories pause immediately
const stopped = new RecoveryController();
stopped.startRun({ runId: "eval_stopped", sessionId: "eval_session", originalTask: "deterministic fixture" });
assert.equal(stopped.recordFailure(
  { category: "sandbox_denied", message: "outside workspace", fingerprint: "sandbox" },
  {}
).action, "pause");
assert.equal(stopped.recordFailure(
  { category: "permission_required", message: "approval_required", fingerprint: "approval" },
  {}
).action, "pause");

// Context compaction strategy is single-use
const ctx = new RecoveryController();
ctx.startRun({ runId: "eval_ctx", sessionId: "eval_session", originalTask: "deterministic fixture" });
assert.equal(ctx.recordFailure(
  { category: "context_exhausted", message: "context exhausted", fingerprint: "ctx" },
  {}
).recommendedStrategy, "compact_context_once");
// 第二次上下文耗尽：压缩策略已经用过，reason 明确说明"压缩机会已用尽"，
// 而不是笼统的 no_recovery_strategy —— 这样上层能给出更准确的处置建议。
assert.equal(ctx.recordFailure(
  { category: "context_exhausted", message: "context exhausted", fingerprint: "ctx2" },
  { changed: true }
).reason, "context_compaction_exhausted");

// User next strategy after pause
const planner = new RecoveryStrategyPlanner();
assert.deepEqual(planner.list("invalid_tool_arguments"), [
  "repair_tool_arguments",
  "return_tool_schema",
]);
const args = new RecoveryController({ planner });
args.startRun({ runId: "eval_args", sessionId: "eval_session", originalTask: "deterministic fixture" });
args.recordFailure(
  { category: "invalid_tool_arguments", message: "invalid arguments", fingerprint: "args" },
  {}
);
args.recordFailure(
  { category: "invalid_tool_arguments", message: "invalid arguments", fingerprint: "args" },
  {}
);
// 两条策略都试完（第 3 次同指纹失败）才转人工暂停。
assert.equal(args.getRecoveryState().status, "recovering", "第二条策略还没跑，不应提前转人工");
args.recordFailure(
  { category: "invalid_tool_arguments", message: "invalid arguments", fingerprint: "args" },
  {}
);
assert.equal(args.getRecoveryState().status, "paused");
// 策略全部用尽后 next 必须给出明确错误，而不是静默返回一条已试过的策略。
assert.throws(() => args.applyAction("next"), /no remaining recovery strategy/);
assert.equal(args.applyAction("cancel").status, "canceled");

// Trajectory replay metrics from redacted JSONL-like events (no prompt/tool body)
const metrics = calculateRecoveryMetrics([
  { eventId: "e1", runId: "eval_improved", type: "attempt_completed", status: "failed", timestamp: 1 },
  { eventId: "e2", runId: "eval_improved", type: "recovery_started", status: "recovering", timestamp: 2, recoveryAction: "targeted_verification_repair" },
  { eventId: "e3", runId: "eval_improved", type: "attempt_completed", status: "succeeded", timestamp: 3 },
  { eventId: "e4", runId: "eval_improved", type: "run_completed", status: "succeeded", timestamp: 4 },
]);
assert.equal(metrics.finalSuccessRate, 1);
assert.ok(metrics.automaticRecoverySuccessRate >= 0);

console.log(JSON.stringify({
  ok: true,
  fixtures: fixtures.length + 6,
  metrics,
  mode: "deterministic-no-model",
  evidence: {
    executor: "harness",
    model: "none",
    verifier: "assertion",
    claim: "Validates deterministic failure classification, recovery mapping, and circuit breakers.",
    limitations: ["Does not measure whether a real model changes strategy successfully."],
  },
}));
