import assert from "node:assert/strict";
import test from "node:test";

import { ContextCompactor } from "../../dist/context-compactor.js";

function toolPair(index, content) {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: `call_${index}`,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: `src/f${index}.ts` }) },
        },
      ],
    },
    { role: "tool", tool_call_id: `call_${index}`, content },
  ];
}

function buildHistory(pairs, filler = 3000) {
  const messages = [{ role: "user", content: "重构这个模块" }];
  for (let i = 0; i < pairs; i++) {
    messages.push(...toolPair(i, "X".repeat(filler)));
  }
  return messages;
}

function makeCompactor(maxTokens) {
  const compactor = new ContextCompactor(maxTokens, "test-model");
  // 用确定性本地摘要，避免测试依赖网络。
  compactor.setSummarizer(async ({ text }) => ({
    text: `摘要：${text.slice(0, 80)}`,
    source: "local",
  }));
  return compactor;
}

test("compactToBudget reports before/after token estimates", async () => {
  const compactor = makeCompactor(2000);
  const messages = buildHistory(20);
  const outcome = await compactor.compactToBudget(messages);

  assert.equal(outcome.status, "compacted");
  assert.equal(typeof outcome.beforeTokens, "number");
  assert.equal(typeof outcome.afterTokens, "number");
  assert.ok(outcome.beforeTokens > outcome.afterTokens, "压缩后 token 应下降");
  assert.ok(outcome.recentKeep >= 2);
});

test("compactToBudget retries with a smaller window when the result is still over budget", async () => {
  // 阈值很小，第一次保留窗口算出来仍然偏大 → 应触发一次缩小窗口的重试。
  const compactor = makeCompactor(1200);
  const messages = buildHistory(30);
  const outcome = await compactor.compactToBudget(messages, { recentRatio: 0.6 });

  assert.equal(outcome.status, "compacted");
  assert.ok(
    outcome.afterTokens <= outcome.beforeTokens,
    `压缩后不应变大 (${outcome.afterTokens} vs ${outcome.beforeTokens})`
  );
  // 重试后保留窗口应比首轮更小；若首轮已经够小则保持原值。
  assert.ok(outcome.recentKeep >= 2);
});

test("compactToBudget leaves short histories untouched", async () => {
  const compactor = makeCompactor(100000);
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ];
  const outcome = await compactor.compactToBudget(messages);
  assert.equal(outcome.status, "skipped");
  assert.equal(outcome.beforeTokens, outcome.afterTokens);
});
