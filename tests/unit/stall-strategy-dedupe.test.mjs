import assert from "node:assert/strict";
import test from "node:test";

import { analyzeStallAndStrategyShift } from "../../dist/agent/decision-engine.js";

test("stall analysis recommends the full alternative set when nothing was tried", () => {
  const analysis = analyzeStallAndStrategyShift({
    failedTool: "bash",
    failureFingerprint: "npm test failed",
    consecutiveFailures: 3,
    noProgressTurns: 5,
  });
  assert.deepEqual(analysis.alternativeTools, ["read", "search", "verify"]);
  assert.match(analysis.formattedGuidanceBlock, /建议改用 \[read → search → verify\]/);
});

test("stall analysis drops alternatives the model already tried", () => {
  const analysis = analyzeStallAndStrategyShift({
    failedTool: "bash",
    failureFingerprint: "npm test failed",
    consecutiveFailures: 3,
    noProgressTurns: 5,
    attemptedTools: ["read", "search"],
  });
  // 已经试过 read / search，只剩 verify 是真正的新路径。
  assert.deepEqual(analysis.alternativeTools, ["verify"]);
  assert.match(analysis.alternativeApproach, /已尝试过 read, search/);
  assert.match(analysis.formattedGuidanceBlock, /建议改用 \[verify\]/);
});

test("stall analysis stops recommending tools once every alternative is exhausted", () => {
  const analysis = analyzeStallAndStrategyShift({
    failedTool: "bash",
    failureFingerprint: "npm test failed",
    consecutiveFailures: 4,
    noProgressTurns: 7,
    attemptedTools: ["read", "search", "verify"],
  });
  // 全部试过 → 不再推荐任何工具，改为要求换方法（缩小范围），
  // 否则模型会陷入"建议改用 X → 照做 → 再建议改用 X"的空转。
  assert.deepEqual(analysis.alternativeTools, []);
  assert.match(analysis.alternativeApproach, /均已尝试且未奏效/);
  assert.match(analysis.alternativeApproach, /不要再更换工具/);
  assert.match(analysis.formattedGuidanceBlock, /无未尝试的替代工具/);
});

test("stall analysis keeps strategy effectiveness independent of attempted tools", () => {
  const early = analyzeStallAndStrategyShift({
    failedTool: "bash",
    consecutiveFailures: 1,
    noProgressTurns: 1,
    attemptedTools: ["read"],
  });
  assert.equal(early.strategyEffective, true);
  assert.equal(early.shouldTerminateSafely, false);

  const late = analyzeStallAndStrategyShift({
    failedTool: "bash",
    consecutiveFailures: 5,
    noProgressTurns: 20,
    attemptedTools: ["read"],
  });
  assert.equal(late.strategyEffective, false);
  assert.equal(late.shouldTerminateSafely, true);
  assert.match(late.terminationReason ?? "", /安全熔断/);
});
