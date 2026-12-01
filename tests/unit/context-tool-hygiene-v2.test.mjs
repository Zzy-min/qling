import assert from "node:assert/strict";
import test from "node:test";

import {
  observationKey,
  prepareToolResultContent,
  resolveToolResultBudgetForPath,
  summarizeToolOutputForContext,
  supersedeStaleObservations,
} from "../../dist/context-tool-hygiene.js";

test("path-aware budget gives source code more room than logs and build output", () => {
  const base = 4000;
  const code = resolveToolResultBudgetForPath("src/agent/main-loop.ts", base);
  const data = resolveToolResultBudgetForPath("fixtures/users.json", base);
  const log = resolveToolResultBudgetForPath("npm-debug.log", base);
  const build = resolveToolResultBudgetForPath("dist/agent-loop.js", base);
  const fallback = resolveToolResultBudgetForPath(undefined, base);

  assert.equal(code.tier, "code");
  assert.equal(fallback.tier, "default");
  assert.equal(fallback.maxChars, base);
  assert.ok(code.maxChars > fallback.maxChars, "源码预算应高于默认值");
  assert.ok(data.maxChars < fallback.maxChars, "数据文件预算应低于默认值");
  assert.equal(log.tier, "log");
  assert.equal(build.tier, "log");
  assert.ok(log.maxChars < data.maxChars, "日志预算应低于数据文件");
  assert.ok(log.maxChars >= 1200, "预算有下限，避免裁到无法定位问题");
});

test("failed tool output keeps the tail where the actionable error lives", () => {
  const head = "STEP ".repeat(2000);
  const tail = "AssertionError: expected 1 to equal 2\n  at tests/unit/a.test.mjs:12:3";
  const raw = JSON.stringify({ output: `${head}\n${tail}` });

  const trimmed = prepareToolResultContent(raw, { maxChars: 600, preferTail: true });
  assert.ok(trimmed.length <= 900, `裁剪后应显著变短，实际 ${trimmed.length}`);
  assert.match(trimmed, /AssertionError/);
  assert.match(trimmed, /a\.test\.mjs:12/);
});

test("successful tool output keeps the head so the model still sees the beginning", () => {
  const head = "export function first() {\n  return 1;\n}";
  const tail = "filler ".repeat(2000);
  const raw = JSON.stringify({ output: `${head}\n${tail}` });

  const trimmed = prepareToolResultContent(raw, { maxChars: 600 });
  assert.match(trimmed, /export function first/);
});

test("is_error results automatically prefer the tail without an explicit flag", () => {
  const raw = JSON.stringify({
    is_error: true,
    output: `${"noise ".repeat(1500)}FATAL: cannot find module 'foo'`,
  });
  const trimmed = prepareToolResultContent(raw, { maxChars: 500 });
  assert.match(trimmed, /FATAL: cannot find module 'foo'/);
});

test("continuation hint tells the model how to read the rest instead of re-reading everything", () => {
  const raw = JSON.stringify({ output: "x".repeat(5000) });
  const trimmed = prepareToolResultContent(raw, {
    maxChars: 400,
    continuationHint: 'read(path="src/big.ts", offset=120)',
  });
  assert.match(trimmed, /offset=120/);
});

test("summarizeToolOutputForContext shifts the window to the tail when preferTail is set", () => {
  const body = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
  const head = summarizeToolOutputForContext(body, { maxChars: 800 });
  const tail = summarizeToolOutputForContext(body, { maxChars: 800, preferTail: true });

  assert.match(head, /line 0/);
  assert.match(tail, /line 399/);
  // 尾部模式只保留极小头部：省略标记必须出现在前 15% 之内，
  // 否则说明预算仍被头部吃掉（旧的 2400 字符头部会把错误栈挤出窗口）。
  const markerIndex = tail.indexOf("已截断");
  assert.ok(markerIndex > 0 && markerIndex < 800 * 0.15, `省略标记应靠前，实际位置 ${markerIndex}`);
});

test("observationKey distinguishes targets but ignores volatile call ids", () => {
  const a = observationKey({ name: "read", arguments: { path: "src/a.ts" } });
  const b = observationKey({ id: "call_2", name: "read", arguments: { path: "src/a.ts" } });
  const c = observationKey({ name: "read", arguments: { path: "src/b.ts" } });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("supersedeStaleObservations folds repeated reads and keeps the newest content", () => {
  const messages = [
    { role: "user", content: "看看 a.ts" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"src/a.ts"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: `${"OLD CONTENT ".repeat(80)}` },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: '{"path":"src/a.ts"}' } }],
    },
    { role: "tool", tool_call_id: "c2", content: `${"NEW CONTENT ".repeat(80)}` },
  ];

  const result = supersedeStaleObservations(messages);
  assert.equal(result.changed, true);
  // 两次读取相邻（同一轮内重读）→ 计为重复观察折叠。
  assert.equal(result.duplicates + result.superseded, 1);
  assert.match(messages[2].content, /已折叠/);
  assert.match(messages[4].content, /NEW CONTENT/);
});

test("supersedeStaleObservations leaves short or single observations untouched", () => {
  const messages = [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"src/a.ts"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "short" },
  ];
  const result = supersedeStaleObservations(messages);
  assert.equal(result.changed, false);
  assert.equal(messages[1].content, "short");
});
