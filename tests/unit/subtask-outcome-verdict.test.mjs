// ============================================================
// 子代理结果判定：空响应 / 未完成不得记为 success
//
// 背景（真实缺陷，2026-11-15 实测）：
//   并行 explore 两个子任务都返回成功计数 ok: 2、success: true，
//   但 task[1] 是"模型返回空响应…已暂停"，task[2] 是
//   "任务未完成 (incomplete)，已暂停"，files_touched 与 evidence 全空。
//   根因是 SubtaskRunner 只判断 AgentLoop 有没有抛异常，把结果判定丢了。
// ============================================================

import test from "node:test";
import assert from "node:assert/strict";

const { classifySubtaskOutcome } = await import("../../dist/agent/subtask.js");

test("空正文即使 status=succeeded 也不算成功", () => {
  const r = classifySubtaskOutcome("succeeded", "   ", "completed_unverified");
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "empty_output");
});

test("模型返回空响应后暂停：有正文但判定为 incomplete 时不算成功", () => {
  const text =
    "模型返回空响应：本轮既没有文本，也没有工具调用。已暂停以避免连续空转；" +
    "检查模型/网络后可使用 /recover retry 继续。";
  const r = classifySubtaskOutcome("succeeded", text, "incomplete");
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "incomplete");
});

test("计划步骤未跑完（incomplete）不算成功", () => {
  const text =
    "任务未完成 (incomplete)，已暂停。结果判定未通过 (incomplete, 证据等级=observation): " +
    "任务计划尚有 3 个未完成步骤 (step-1, step-2, step-3)";
  const r = classifySubtaskOutcome("succeeded", text, "incomplete");
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "incomplete");
});

test("completed_verified 且有正文才算成功", () => {
  const r = classifySubtaskOutcome("succeeded", "src/tools 下共 34 个 .ts 文件", "completed_verified");
  assert.equal(r.success, true);
  assert.equal(r.failureReason, undefined);
});

test("completed_unverified 且有正文也算成功（未验证但有产出）", () => {
  const r = classifySubtaskOutcome("succeeded", "共 21 个 .ts 文件", "completed_unverified");
  assert.equal(r.success, true);
});

test("partially_completed 不算成功", () => {
  const r = classifySubtaskOutcome("succeeded", "只完成了一半", "partially_completed");
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "partially_completed");
});

test("failed 判定不算成功", () => {
  const r = classifySubtaskOutcome("succeeded", "出错了", "failed");
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "failed");
});

test("非 succeeded 的运行状态一律不算成功", () => {
  for (const [status, expected] of [
    ["paused", "paused"],
    ["canceled", "canceled"],
    ["exhausted", "exhausted"],
    ["failed", "failed"],
  ]) {
    const r = classifySubtaskOutcome(status, "任何文本", "completed_verified");
    assert.equal(r.success, false, `${status} 不应算成功`);
    assert.equal(r.failureReason, expected);
  }
});

test("判定器未给结论时保持旧行为：有正文即成功", () => {
  const r = classifySubtaskOutcome("succeeded", "有内容", undefined);
  assert.equal(r.success, true);
});

test("判定器未给结论但正文为空时仍不算成功", () => {
  const r = classifySubtaskOutcome("succeeded", "", undefined);
  assert.equal(r.success, false);
  assert.equal(r.failureReason, "empty_output");
});
