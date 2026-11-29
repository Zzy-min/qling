import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFactLedger,
  formatFactLedger,
  resolveRecentKeepByBudget,
} from "../../dist/context-compactor.js";

function callMessage(id, name, args) {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}

test("fact ledger records mutated files deterministically from tool calls", () => {
  const messages = [
    { role: "user", content: "把 a.ts 改成 2" },
    callMessage("c1", "read", { path: "src/a.ts" }),
    { role: "tool", tool_call_id: "c1", content: "export const a = 1;" },
    callMessage("c2", "write", { path: "src/a.ts", content: "export const a = 2;" }),
    { role: "tool", tool_call_id: "c2", content: "ok" },
  ];

  const ledger = buildFactLedger(messages);
  assert.deepEqual(ledger.mutatedFiles, ["src/a.ts"]);
  assert.equal(ledger.verifications.length, 0);
});

test("fact ledger keeps the latest verification result per command", () => {
  const messages = [
    callMessage("c1", "bash", { command: "npm test" }),
    { role: "tool", tool_call_id: "c1", content: "FAIL 3 tests" },
    callMessage("c2", "bash", { command: "npm test" }),
    { role: "tool", tool_call_id: "c2", content: "pass 1921" },
  ];

  const ledger = buildFactLedger(messages);
  assert.equal(ledger.verifications.length, 1);
  assert.equal(ledger.verifications[0].command, "npm test");
});

test("fact ledger surfaces repeated failures so the summary cannot silently drop them", () => {
  const messages = [
    callMessage("c1", "bash", { command: "npm run build" }),
    { role: "tool", tool_call_id: "c1", content: "error TS2304: Cannot find name 'foo'" },
    callMessage("c2", "bash", { command: "npm run build" }),
    { role: "tool", tool_call_id: "c2", content: "error TS2304: Cannot find name 'foo'" },
  ];

  const ledger = buildFactLedger(messages);
  assert.ok(ledger.repeatedFailures.length >= 1);
  assert.match(ledger.repeatedFailures[0].signature, /TS2304|npm run build/);
});

test("formatFactLedger emits a labelled block or nothing when empty", () => {
  const empty = formatFactLedger(buildFactLedger([{ role: "user", content: "hi" }]));
  assert.equal(empty, "");

  const text = formatFactLedger(
    buildFactLedger([
      callMessage("c1", "write", { path: "src/b.ts", content: "x" }),
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ])
  );
  assert.match(text, /确定性事实台账/);
  assert.match(text, /src\/b\.ts/);
});

test("recentKeep shrinks when recent messages are tool-dense", () => {
  const dense = [];
  for (let i = 0; i < 60; i++) {
    dense.push({ role: "tool", tool_call_id: `c${i}`, content: "x".repeat(4000) });
  }
  const sparse = [];
  for (let i = 0; i < 60; i++) {
    sparse.push({ role: "user", content: "ok" });
  }

  const denseKeep = resolveRecentKeepByBudget(dense, { recentBudgetTokens: 4000 });
  const sparseKeep = resolveRecentKeepByBudget(sparse, { recentBudgetTokens: 4000 });
  assert.ok(denseKeep < sparseKeep, `tool 密集历史应保留更少条数 (${denseKeep} vs ${sparseKeep})`);
  assert.ok(denseKeep >= 2, "至少保留最小窗口");
});
