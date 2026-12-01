import test from "node:test";
import assert from "node:assert/strict";

import { resolveRecentKeepByBudget } from "../../dist/context-compactor.js";

/**
 * 与 Grok Build `fit_conversation_to_budget` 对齐的**窗口边界**约束。
 *
 * 源码：https://github.com/xai-org/grok-build
 * `crates/codegen/xai-chat-state/src/compaction_utils.rs`
 *
 * Grok 在按预算从尾部回填之后有一行关键的修正：
 *
 *   while matches!(body.get(start), Some(ConversationItem::ToolResult(_))) {
 *       start += 1;
 *   }
 *
 * 也就是"保留窗口不能以 tool 结果开头"。qling 原来只算条数、不检查边界，
 * 于是窗口起点可能落在 tool 结果中间——那条 tool 消息没有对应的 assistant
 * tool_call，OpenAI 兼容接口直接 400。
 */

function conversation() {
  return [
    { role: "user", content: "do work" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "c3", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "x".repeat(2000) },
    { role: "tool", tool_call_id: "c2", content: "x".repeat(2000) },
    { role: "tool", tool_call_id: "c3", content: "x".repeat(2000) },
  ];
}

test("the kept window never starts on a tool result", () => {
  for (const budget of [200, 300, 600, 900, 1200, 1600, 2000, 100000]) {
    const messages = conversation();
    const keep = resolveRecentKeepByBudget(messages, {
      recentBudgetTokens: budget,
      maxKeep: 40,
      minKeep: 1,
    });
    const startIndex = messages.length - keep;
    assert.notEqual(
      messages[startIndex].role,
      "tool",
      `budget=${budget} produced a window starting on a tool result`
    );
  }
});

test("the window extends back to include the owning assistant message", () => {
  const messages = conversation();
  // 预算只够最后 2 条 tool 结果，但起点 c2 的声明者在 c1 之前 → 必须回溯到 assistant。
  const keep = resolveRecentKeepByBudget(messages, {
    recentBudgetTokens: 1200,
    maxKeep: 40,
    minKeep: 1,
  });
  const startIndex = messages.length - keep;
  assert.equal(messages[startIndex].role, "assistant");
  const declared = new Set(messages[startIndex].tool_calls.map((call) => call.id));
  // 窗口里出现的每条 tool 结果都必须被窗口里的某条 assistant 声明过。
  for (const message of messages.slice(startIndex)) {
    if (message.role !== "tool") continue;
    assert.ok(declared.has(message.tool_call_id), `orphan ${message.tool_call_id} in window`);
  }
});

test("a genuinely orphaned tool result is left alone, not silently absorbed", () => {
  // 找不到声明者的历史是 validateCompactedHistory 该拦的问题，
  // 这里不该假装修好——保持原样，让上游的校验器报错。
  const messages = [
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "ghost", content: "x".repeat(2000) },
  ];
  const keep = resolveRecentKeepByBudget(messages, {
    recentBudgetTokens: 100,
    maxKeep: 40,
    minKeep: 1,
  });
  assert.equal(keep, 1);
});

test("a window already starting on a non-tool message is unchanged", () => {
  const messages = [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
  ];
  const keep = resolveRecentKeepByBudget(messages, {
    recentBudgetTokens: 100000,
    maxKeep: 40,
    minKeep: 1,
  });
  assert.equal(keep, 3);
});

test("maxKeep still bounds the extension", () => {
  const messages = conversation();
  // maxKeep=2 时无法回溯到 assistant，此时宁可保持 2 条也不越界。
  const keep = resolveRecentKeepByBudget(messages, {
    recentBudgetTokens: 1200,
    maxKeep: 2,
    minKeep: 1,
  });
  assert.ok(keep <= 2);
});
