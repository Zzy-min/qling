import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SessionGoalController } from "../../dist/session/goal-controller.js";
import { SessionGoalManager } from "../../dist/session/session-goal-manager.js";

async function withState(prefix, fn) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(stateDir);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function controllerFor(stateDir, sessionId, evaluator, options = {}) {
  const manager = new SessionGoalManager({ stateDir, sessionId, clock: () => 1_000 });
  const controller = new SessionGoalController({
    manager,
    runner: "session",
    maxAutoTurns: options.maxAutoTurns ?? 12,
    stallThreshold: options.stallThreshold ?? 5,
    evidenceGoals: false,
    evaluator: { evaluate: evaluator },
  });
  await controller.init();
  return { manager, controller };
}

test("continuation prompt escalates as the same gap repeats", async () => {
  await withState("qling-goal-escalate-", async (stateDir) => {
    const { controller } = await controllerFor(stateDir, "escalate", async () => ({
      done: false,
      reason: "仍未看到测试通过证据",
    }), { stallThreshold: 10 });
    await controller.setGoal("所有测试通过", { turnCount: 0, tokens: 0 });

    // 第 1 轮：常规提示。
    const first = await controller.afterTurn({
      transcript: "assistant: 还在修",
      stats: { turnCount: 1, tokens: 10 },
    });
    assert.equal(first.status, "continue");
    assert.match(first.continuePrompt, /请继续推进/);
    assert.doesNotMatch(first.continuePrompt, /连续第/);

    // 第 2 轮：同一缺口 → 要求换路径。
    const second = await controller.afterTurn({
      transcript: "assistant: 还在修",
      stats: { turnCount: 2, tokens: 20 },
    });
    assert.equal(second.status, "continue");
    assert.match(second.continuePrompt, /同一处缺口已连续 2 轮未解决/);
    assert.match(second.continuePrompt, /不要重复上一轮的动作/);

    // 第 3 轮：升级为结构化三步，并要求给出真实阻塞原因。
    const third = await controller.afterTurn({
      transcript: "assistant: 还在修",
      stats: { turnCount: 3, tokens: 30 },
    });
    assert.equal(third.status, "continue");
    assert.match(third.continuePrompt, /连续第 3 轮未解决/);
    assert.match(third.continuePrompt, /列出你已尝试过的做法/);
    assert.match(third.continuePrompt, /具体的阻塞原因/);
    // 升级后的提示不能再只是"请继续推进"那一句。
    assert.doesNotMatch(third.continuePrompt, /请继续推进，优先执行最有效的下一步/);
  });
});

test("a fresh gap resets the escalation ladder", async () => {
  await withState("qling-goal-escalate-reset-", async (stateDir) => {
    const reasons = ["缺口 A", "缺口 A", "缺口 B"];
    const { controller } = await controllerFor(stateDir, "escalate-reset", async () => ({
      done: false,
      reason: reasons.shift(),
    }), { stallThreshold: 10 });
    await controller.setGoal("目标", { turnCount: 0, tokens: 0 });

    const first = await controller.afterTurn({ transcript: "assistant: 1", stats: { turnCount: 1, tokens: 1 } });
    assert.match(first.continuePrompt, /请继续推进/);

    const second = await controller.afterTurn({ transcript: "assistant: 2", stats: { turnCount: 2, tokens: 2 } });
    assert.match(second.continuePrompt, /同一处缺口已连续 2 轮未解决/);

    // 缺口变了 → 重新从常规提示开始，不能沿用上一处的升级语气。
    const third = await controller.afterTurn({ transcript: "assistant: 3", stats: { turnCount: 3, tokens: 3 } });
    assert.match(third.continuePrompt, /请继续推进/);
    assert.doesNotMatch(third.continuePrompt, /连续/);
  });
});

test("premature stop still wins over the escalation ladder", async () => {
  await withState("qling-goal-escalate-premature-", async (stateDir) => {
    const { controller } = await controllerFor(stateDir, "escalate-premature", async () => ({
      done: false,
      reason: "仍未看到证据",
    }), { stallThreshold: 10 });
    await controller.setGoal("把测试跑绿", { turnCount: 0, tokens: 0 });

    await controller.afterTurn({ transcript: "assistant: 还在修", stats: { turnCount: 1, tokens: 1 } });
    await controller.afterTurn({ transcript: "assistant: 还在修", stats: { turnCount: 2, tokens: 2 } });
    const stop = await controller.afterTurn({
      transcript: "assistant: 我无法继续了。",
      stats: { turnCount: 3, tokens: 3 },
    });
    // 早停话术优先级更高：要的是"别交还用户"，不是"换路径"。
    assert.match(stop.continuePrompt, /不要交还给用户/);
    assert.doesNotMatch(stop.continuePrompt, /列出你已尝试过的做法/);
  });
});
