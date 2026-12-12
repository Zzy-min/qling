import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import ts from "typescript";
import { SessionScheduler } from "../../dist/session/session-scheduler.js";
import { BackgroundTaskRegistry } from "../../dist/runtime/background-tasks.js";
import { ContextCompactor } from "../../dist/context-compactor.js";
import { lspDocumentSymbols, lspReferences } from "../../dist/lsp/ts-service.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qling-hot-"));
  const read = fs.readFileSync;
  const reads = [];
  const spy = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (String(file).startsWith(dir)) reads.push(file);
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, reads };
}

test("idle scheduler reads a shared state file once regardless of future task count", async t => {
  const { dir, reads } = fixture(t);
  const scheduler = new SessionScheduler({ stateDir: dir, sessionId: "future", clock: () => 1 });
  await scheduler.init();
  for (let i = 0; i < 10; i++) await scheduler.createLoopTask({ prompt: "later", intervalMs: 5000, mode: "fixed" });
  reads.length = 0;
  assert.equal((await scheduler.runDueTasksOnce()).triggered, 0);
  assert.ok(reads.length <= 1, String(reads.length));
});

test("a background checkpoint does not reread validated records for retention", async t => {
  const { dir, reads } = fixture(t);
  const registry = new BackgroundTaskRegistry({ stateDir: dir, persist: true });
  const task = registry.startPromise({ label: "check", cwd: dir, promise: Promise.resolve("ok") });
  await registry.wait(task.taskId, 1000);
  reads.length = 0;
  registry.setWorkspaceBaseline(task.taskId, { available: false, files: {} });
  assert.equal(new Set(reads).size, reads.length);
  assert.equal(new BackgroundTaskRegistry({ stateDir: dir, persist: true }).get(task.taskId).status, "completed");
});

test("TS locations read each distinct source once per query, including CRLF and Unicode", t => {
  const { dir, reads } = fixture(t);
  const file = path.join(dir, "x.ts");
  fs.writeFileSync(file, "const 名=1;\r\n名;名;");
  const spans = [6, 12, 14].map(start => ({ start, length: 1 }));
  const service = {
    getNavigationBarItems: () => spans.map(span => ({ text: "名", spans: [span], kind: "const" })),
    findReferences: () => [{ references: spans.map(textSpan => ({ fileName: file, textSpan })) }],
  };
  const bundle = { ts, service, workspaceDir: dir };
  for (const query of [() => lspDocumentSymbols(bundle, file), () => lspReferences(bundle, file, 1, 7)]) {
    reads.length = 0;
    assert.deepEqual(query().map(r => [r.line, r.character]), [[1,7],[2,1],[2,3]]);
    assert.equal(reads.length, 1);
  }
});

test("compaction checks reuse prior calls but notice in-place edits and history replacement", t => {
  const compactor = new ContextCompactor(100);
  const call = { id: "1", type: "function", function: { name: "read", arguments: "{}" } };
  const messages = [{ role: "assistant", content: "甲", tool_calls: [call] }];
  const serialize = JSON.stringify;
  let serializations = 0;
  t.mock.method(JSON, "stringify", (value, ...args) => {
    if (value === call) serializations++;
    return serialize(value, ...args);
  });
  const before = compactor.estimateTokens(messages);
  messages.push({ role: "tool", content: "1234" });
  assert.equal(compactor.needsCompaction(messages), false);
  assert.equal(compactor.estimateTokens(messages), before + 1);
  assert.ok(serializations <= 1, String(serializations));
  call.function.arguments = "新".repeat(200);
  assert.equal(compactor.needsCompaction(messages), true);
  messages[0].content = "甲乙";
  assert.equal(compactor.estimateTokens(messages), new ContextCompactor().estimateTokens(structuredClone(messages)));
  messages.shift();
  assert.equal(compactor.estimateTokens(messages), 1);
});
