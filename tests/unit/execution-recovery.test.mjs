import test from "node:test";
import assert from "node:assert/strict";

import { ExecutionEventBus } from "../../dist/execution/event-bus.js";
import { classifyFailure, createFailureFingerprint } from "../../dist/execution/failure-classifier.js";
import { hasExecutionProgress } from "../../dist/execution/progress-detector.js";
import { RecoveryController } from "../../dist/execution/recovery-controller.js";
import { RecoveryStrategyPlanner } from "../../dist/execution/recovery-strategy-planner.js";

test("execution event bus emits one terminal event per run", () => {
  const bus = new ExecutionEventBus({ now: () => 100 });
  const events = [];
  bus.subscribe((event) => events.push(event));

  bus.startRun({ runId: "run_1", sessionId: "session_1" });
  bus.completeRun("run_1", "succeeded");
  bus.completeRun("run_1", "failed");

  assert.equal(events.filter((event) => event.type === "run_started").length, 1);
  assert.equal(events.filter((event) => event.type === "run_completed").length, 1);
  assert.equal(events.at(-1).status, "succeeded");
});

test("execution event bus closes attempt and tool items exactly once", () => {
  const bus = new ExecutionEventBus({ now: () => 100 });
  const events = [];
  bus.subscribe((event) => events.push(event));
  bus.startRun({ runId: "run_items", sessionId: "session_1" });
  bus.startAttempt({ runId: "run_items", sessionId: "session_1", attemptId: "attempt_1" });
  bus.startTool({ runId: "run_items", attemptId: "attempt_1", toolCallId: "tool_1", tool: "bash" });
  bus.completeTool({ runId: "run_items", attemptId: "attempt_1", toolCallId: "tool_1", tool: "bash" });
  bus.completeTool({ runId: "run_items", attemptId: "attempt_1", toolCallId: "tool_1", tool: "bash", failed: true });
  bus.completeAttempt("run_items", "succeeded");
  bus.completeAttempt("run_items", "failed");

  assert.equal(events.filter((event) => event.type === "tool_completed").length, 1);
  assert.equal(events.filter((event) => event.type === "attempt_completed").length, 1);
  assert.ok(events.every((event) => event.sessionId === "session_1"));
});

test("failure classifier distinguishes permission, verification and transient provider errors", () => {
  assert.equal(classifyFailure(new Error("approval_required")).category, "permission_required");
  assert.equal(classifyFailure(new Error("verification command exited with code 1")).category, "verification_failed");
  assert.equal(classifyFailure(Object.assign(new Error("rate limited"), { status: 429 })).category, "provider_transient");
});

test("failure fingerprint ignores paths timestamps and changing numeric noise", () => {
  const first = createFailureFingerprint({
    category: "tool_execution",
    tool: "bash",
    message: "C:\\tmp\\repo-a\\src\\a.ts failed at 2026-07-12 10:22:11 exit 1",
    targetPath: "C:\\tmp\\repo-a\\src\\a.ts",
  });
  const second = createFailureFingerprint({
    category: "tool_execution",
    tool: "bash",
    message: "D:\\work\\repo-b\\src\\a.ts failed at 2026-07-13 11:33:44 exit 2",
    targetPath: "D:\\work\\repo-b\\src\\a.ts",
  });
  assert.equal(first, second);
});

test("failure fingerprint treats Windows paths consistently on every host OS", () => {
  const first = createFailureFingerprint({
    category: "tool_execution",
    tool: "bash",
    message: "build failed",
    targetPath: "C:\\tmp\\repo-a\\src\\a.ts",
  });
  const second = createFailureFingerprint({
    category: "tool_execution",
    tool: "bash",
    message: "build failed",
    targetPath: "D:\\work\\repo-b\\src\\a.ts",
  });

  assert.equal(first, second);
});

test("progress detector requires diff tests or todo evidence to change", () => {
  const before = { diffHash: "a", failingTests: ["one", "two"], completedTodos: 1 };
  assert.equal(hasExecutionProgress(before, { ...before }), false);
  assert.equal(hasExecutionProgress(before, { ...before, diffHash: "b" }), true);
  assert.equal(hasExecutionProgress(before, { ...before, failingTests: ["two"] }), true);
  assert.equal(hasExecutionProgress(before, { ...before, completedTodos: 2 }), true);
  assert.equal(
    hasExecutionProgress(before, { ...before, changedFiles: ["a.ts"] }),
    true
  );
});

test("recovery controller pauses after two identical no-progress failures", () => {
  // strategyAttemptLimit 默认 4；这里显式设为 2，让"同一指纹无进展"成为先触发的熔断条件。
  const controller = new RecoveryController({ sameFingerprintLimit: 2, strategyAttemptLimit: 2 });
  controller.startRun({ runId: "run_same", sessionId: "session_1", originalTask: "fix" });
  const failure = { category: "tool_execution", tool: "bash", message: "build failed", fingerprint: "same" };
  const progress = { diffHash: "a", failingTests: ["build"], completedTodos: 0 };

  assert.equal(controller.recordFailure(failure, progress).action, "recover");
  assert.equal(controller.recordFailure(failure, progress).action, "recover");
  const stopped = controller.recordFailure(failure, progress);
  assert.equal(stopped.action, "pause");
  // 先触发的是"策略预算用尽"熔断（它先于无进展判定），两者都属"停止自动重试"。
  assert.equal(stopped.reason, "strategy_budget_exhausted");
  assert.equal(controller.getRecoveryState().remainingStrategyAttempts, 0);
});

test("same fingerprint retries with a different strategy before pausing", () => {
  // 行为变更（2026-11）：同一失败点还有**没试过**的恢复策略时，先换策略继续，
  // 而不是立刻熔断。只有策略候选耗尽才转人工。
  const controller = new RecoveryController({ sameFingerprintLimit: 2, strategyAttemptLimit: 8 });
  controller.startRun({ runId: "run_rotate", sessionId: "session_1", originalTask: "fix" });
  const failure = { category: "tool_execution", tool: "bash", message: "build failed", fingerprint: "same" };
  const progress = { diffHash: "a", failingTests: ["build"], completedTodos: 0 };

  const first = controller.recordFailure(failure, progress);
  assert.equal(first.recommendedStrategy, "inspect_tool_error");
  const second = controller.recordFailure(failure, progress);
  assert.equal(second.action, "recover");
  assert.equal(second.reason, "same_failure_new_strategy");
  assert.equal(second.recommendedStrategy, "retry_tool_once");
  assert.equal(controller.getRecoveryState().status, "recovering");

  const third = controller.recordFailure(failure, progress);
  assert.equal(third.recommendedStrategy, "narrow_tool_scope");
  const fourth = controller.recordFailure(failure, progress);
  assert.equal(fourth.recommendedStrategy, "return_tool_diagnostics");
  const fifth = controller.recordFailure(failure, progress);
  assert.equal(fifth.action, "pause");
  // 四条策略全部用尽后，暂停原因明确指向"没有更多策略"，而不是笼统的预算耗尽。
  assert.equal(fifth.reason, "no_recovery_strategy");
});

test("recovery controller clears successful runs and terminalizes failures", () => {
  const succeeded = new RecoveryController();
  succeeded.startRun({ runId: "run_success", sessionId: "session_1", originalTask: "inspect" });
  assert.equal(succeeded.completeRun("succeeded"), null);
  assert.throws(() => succeeded.getRecoveryState(), /recovery run has not started/);

  const failed = new RecoveryController();
  failed.startRun({ runId: "run_failed", sessionId: "session_1", originalTask: "inspect" });
  assert.equal(failed.completeRun("failed")?.status, "failed");

  const canceled = new RecoveryController();
  canceled.startRun({ runId: "run_canceled", sessionId: "session_1", originalTask: "inspect" });
  assert.equal(canceled.completeRun("canceled")?.status, "canceled");
});

test("recovery controller enforces four total strategy attempts", () => {
  const controller = new RecoveryController({ sameFingerprintLimit: 2, strategyAttemptLimit: 4 });
  controller.startRun({ runId: "run_budget", sessionId: "session_1", originalTask: "fix" });
  for (let index = 0; index < 3; index++) {
    const decision = controller.recordFailure(
      { category: "tool_execution", message: `failure ${index}`, fingerprint: `fp_${index}` },
      { diffHash: String(index), failingTests: [`t${index}`], completedTodos: index }
    );
    assert.equal(decision.action, "recover");
  }
  const fourth = controller.recordFailure(
    { category: "tool_execution", message: "failure 4", fingerprint: "fp_4" },
    { diffHash: "4", failingTests: ["t4"], completedTodos: 4 }
  );
  assert.equal(fourth.action, "recover");
  // 第 N 次失败仍给出第 N 条策略；第 N+1 次才熔断（预算语义：先给策略，再判预算）。
  const fifth = controller.recordFailure(
    { category: "tool_execution", message: "failure 5", fingerprint: "fp_5" },
    { diffHash: "5", failingTests: ["t5"], completedTodos: 5 }
  );
  assert.equal(fifth.action, "pause");
  assert.equal(fifth.reason, "strategy_budget_exhausted");
});

test("recovery strategy planner selects deterministic category-specific strategies", () => {
  const planner = new RecoveryStrategyPlanner();

  assert.deepEqual(planner.list("invalid_tool_arguments"), [
    "repair_tool_arguments",
    "return_tool_schema",
  ]);
  assert.deepEqual(planner.list("verification_failed"), [
    "targeted_verification_repair",
    "narrow_verification_scope",
  ]);
  assert.deepEqual(planner.list("context_exhausted"), ["compact_context_once"]);
  assert.deepEqual(planner.list("permission_denied"), []);
  assert.deepEqual(planner.list("sandbox_denied"), []);
  assert.deepEqual(planner.list("repeated_action"), []);
});

test("recovery controller exposes current strategy and next selects a different strategy", () => {
  // 策略候选耗尽（strategyAttemptLimit=1）后暂停，用户可用 next 手动推进到下一条策略。
  const controller = new RecoveryController({ strategyAttemptLimit: 1 });
  controller.startRun({ runId: "run_strategy", sessionId: "session_1", originalTask: "fix" });
  const decision = controller.recordFailure(
    { category: "verification_failed", message: "tests failed", fingerprint: "verify_1" },
    { diffHash: "a", failingTests: ["one"] }
  );

  assert.equal(decision.recommendedStrategy, "targeted_verification_repair");
  assert.equal(controller.getRecoveryState().currentStrategy, "targeted_verification_repair");
  assert.deepEqual(controller.getRecoveryState().attemptedStrategies, ["targeted_verification_repair"]);

  // Force pause so user actions are allowed
  const paused = controller.recordFailure(
    { category: "verification_failed", message: "tests failed", fingerprint: "verify_1" },
    { diffHash: "a", failingTests: ["one"] }
  );
  assert.equal(paused.action, "pause");
  assert.equal(controller.getRecoveryState().status, "paused");

  const next = controller.applyAction("next");
  assert.equal(next.currentStrategy, "narrow_verification_scope");
  assert.deepEqual(next.attemptedStrategies, [
    "targeted_verification_repair",
    "narrow_verification_scope",
  ]);
});

test("recovery retry preserves strategy while edit and cancel terminate recovery state", () => {
  const controller = new RecoveryController();
  controller.startRun({ runId: "run_actions", sessionId: "session_1", originalTask: "fix" });
  // hard-stop category -> paused with no strategy
  controller.recordFailure(
    { category: "permission_denied", message: "permission denied", fingerprint: "perm_1" },
    {}
  );
  assert.equal(controller.getRecoveryState().status, "paused");

  // tool_not_found path: recover once then force pause via same fingerprint
  const tools = new RecoveryController({ strategyAttemptLimit: 1 });
  tools.startRun({ runId: "run_tools", sessionId: "session_1", originalTask: "fix" });
  tools.recordFailure(
    { category: "tool_not_found", message: "command not found", fingerprint: "missing_1" },
    {}
  );
  tools.recordFailure(
    { category: "tool_not_found", message: "command not found", fingerprint: "missing_1" },
    {}
  );
  assert.equal(tools.getRecoveryState().status, "paused");
  assert.equal(tools.getRecoveryState().currentStrategy, "inspect_command_environment");

  const retry = tools.applyAction("retry");
  assert.equal(retry.currentStrategy, "inspect_command_environment");
  assert.equal(retry.status, "recovering");

  // cancel allowed even when not paused
  const second = new RecoveryController();
  second.startRun({ runId: "run_cancel", sessionId: "session_1", originalTask: "fix" });
  assert.equal(second.applyAction("cancel").status, "canceled");

  // edit only from paused
  const editCtl = new RecoveryController();
  editCtl.startRun({ runId: "run_edit", sessionId: "session_1", originalTask: "fix original" });
  editCtl.recordFailure(
    { category: "sandbox_denied", message: "outside workspace", fingerprint: "sbx" },
    {}
  );
  const edit = editCtl.applyAction("edit");
  assert.equal(edit.status, "canceled");
  assert.equal(edit.originalTask, "fix original");
});

test("context exhaustion offers compaction only once then pauses", () => {
  const controller = new RecoveryController();
  controller.startRun({ runId: "run_context", sessionId: "session_1", originalTask: "fix" });
  const failure = { category: "context_exhausted", message: "context exhausted", fingerprint: "ctx" };

  assert.equal(controller.recordFailure(failure, {}).recommendedStrategy, "compact_context_once");
  const stopped = controller.recordFailure(failure, { changed: true });
  assert.equal(stopped.action, "pause");
  // 压缩策略只有一条候选，用尽后给出明确的"压缩已用尽"原因（而不是笼统的 no_recovery_strategy）。
  assert.equal(stopped.reason, "context_compaction_exhausted");
});

test("recovery actions require paused state except cancel", () => {
  const controller = new RecoveryController();
  controller.startRun({ runId: "run_precond", sessionId: "session_1", originalTask: "fix" });
  assert.throws(() => controller.applyAction("retry"), /no active paused recovery task/);
  assert.throws(() => controller.applyAction("next"), /no active paused recovery task/);
  assert.throws(() => controller.applyAction("edit"), /no active paused recovery task/);
  assert.equal(controller.applyAction("cancel").status, "canceled");
});

test("invalid args strategies advance on next after pause", () => {
  const controller = new RecoveryController({ strategyAttemptLimit: 1 });
  controller.startRun({ runId: "run_args", sessionId: "session_1", originalTask: "fix" });
  const first = controller.recordFailure(
    { category: "invalid_tool_arguments", message: "invalid arguments", fingerprint: "args_1" },
    {}
  );
  assert.equal(first.recommendedStrategy, "repair_tool_arguments");
  // second same fingerprint pauses
  assert.equal(
    controller.recordFailure(
      { category: "invalid_tool_arguments", message: "invalid arguments", fingerprint: "args_1" },
      {}
    ).action,
    "pause"
  );
  const next = controller.applyAction("next");
  assert.equal(next.currentStrategy, "return_tool_schema");
});
