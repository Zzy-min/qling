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

test("language services evict only the least recently queried of four projects", async t => {
  const { getTsService, resetTsServiceCache } = await import("../../dist/lsp/ts-service.js");
  resetTsServiceCache();
  t.after(resetTsServiceCache);
  const open = id => getTsService(ts, path.join(os.tmpdir(), "qling-lru-" + id));
  const first = open(1);
  const second = open(2);
  const dispose = t.mock.method(second.service, "dispose");
  open(3);
  assert.equal(open(1), first);
  open(4);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(open(1), first);
  assert.notEqual(open(2), second);
});

test("unconfigured workspaces resolve a second file and never reuse a disposed service", async t => {
  const { getOrCreateServiceForFile, resetTsServiceCache } = await import("../../dist/lsp/ts-service.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qling-ts-no-config-"));
  t.after(() => { resetTsServiceCache(); fs.rmSync(root, { recursive: true, force: true }); });
  const file = name => path.join(root, name + ".ts");
  for (const name of ["first", "second"]) {
    fs.writeFileSync(file(name), "export const " + name + " = 1;");
    const bundle = getOrCreateServiceForFile(ts, root, file(name));
    assert.ok(bundle.service.getNavigationBarItems(file(name)).some(item => item.text === name ||
      item.childItems.some(child => child.text === name)));
  }
  const previous = getOrCreateServiceForFile(ts, root, file("first"));
  previous.dispose();
  const current = getOrCreateServiceForFile(ts, root, file("first"));
  assert.notEqual(previous, current);
  previous.dispose();
  assert.equal(getOrCreateServiceForFile(ts, root, file("first")), current);
});

test("conflict counting and enumeration preserve pair ordering and invalidate edited content", () => {
  const c = new ContextCompactor();
  const messages = ["不要使用路径：a", "不要调用", "必须使用，改用路径：b", "一定调用"].map(content => ({ role: "user", content }));
  const pairs = () => c.scanConflicts(messages).map(p => [p.msgA, p.msgB]);
  assert.deepEqual(pairs(), [[0,2],[0,2],[0,3],[1,2],[1,3]]);
  assert.equal(c.countConflicts(messages), 5);
  messages[2].content = "changed";
  assert.deepEqual(pairs(), [[0,3],[1,3]]);
  assert.equal(c.countConflicts(messages), 2);
});

test("concurrent async sandbox selection shares a nonblocking Docker probe per context", async t => {
  const { resolveSandboxDriverAsync } = await import("../../dist/guard/sandbox-driver.js");
  const { default: cp } = await import("node:child_process");
  const { dir } = fixture(t);
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "docker.exe" : "docker"), "");
  const probe = t.mock.method(cp, "execFile", (_exe, _args, opts, cb) => {
    setImmediate(() => cb(opts.env.DOCKER_CONTEXT === "live" ? null : Error("offline")));
  });
  syncBuiltinESMExports();
  t.after(() => { probe.mock.restore(); syncBuiltinESMExports(); });
  const select = context => resolveSandboxDriverAsync("auto", { PATH: dir, DOCKER_CONTEXT: context });
  const results = await Promise.all([select("live"), select("live"), select("offline")]);
  assert.deepEqual(results.map(r => r.driver.kind), ["docker-microvm", "docker-microvm", "soft-path"]);
  assert.equal(probe.mock.callCount(), 2);
});

test("oversized claimed JSON is reported unverified rather than parsed or passed", async t => {
  const { auditClaimsAgainstEvidence } = await import("../../dist/session/outcome-evidence.js");
  const { dir, reads } = fixture(t);
  const file = path.join(dir, "report.json");
  fs.writeFileSync(file, JSON.stringify("a".repeat(2 * 1024 * 1024)));
  const result = auditClaimsAgainstEvidence({ userPrompt: "Modify report.json", finalText: "Modified report.json",
    workspaceDir: dir, toolExecutions: [{ tool: "write", failed: false, mutation: "updated", targetPath: "report.json" }] });
  assert.equal(reads.includes(file), false);
  assert.ok(result.some(f => f.kind === "file_validation_unavailable"));
});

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

test("pending work does not repeatedly acquire a transaction while busy", async t => {
  const { dir, reads } = fixture(t);
  let now = 0;
  const scheduler = new SessionScheduler({ stateDir: dir, sessionId: "pending", clock: () => now });
  await scheduler.init();
  await scheduler.createLoopTask({ prompt: "later", intervalMs: 1000, mode: "fixed" });
  scheduler.setBusy(true);
  now = 1001;
  await scheduler.runDueTasksOnce();
  await scheduler.runDueTasksOnce();
  reads.length = 0;
  for (let i = 0; i < 20; i++) await scheduler.runDueTasksOnce();
  assert.equal(reads.length, 0);
  scheduler.setBusy(false);
  assert.equal((await scheduler.runDueTasksOnce()).triggered, 1);
});

test("a peer wakes a sleeping scheduler before the polling fallback; stop cancels wakeups", { timeout: 5000 }, async t => {
  const { dir } = fixture(t);
  let now = 0;
  const opts = { stateDir: dir, sessionId: "wake", pollIntervalMs: 60000, clock: () => now };
  const peer = new SessionScheduler(opts);
  const seen = [];
  const scheduler = new SessionScheduler({ ...opts, onDue: async task => { seen.push(task.prompt); } });
  await scheduler.init();
  t.after(() => scheduler.stop());
  scheduler.start();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await wait(50);
  await peer.createLoopTask({ prompt: "peer", intervalMs: 1000, mode: "fixed" });
  now = 1001;
  for (let i = 0; i < 50 && !seen.length; i++) await wait(20);
  assert.deepEqual(seen, ["peer"]);
  await scheduler.stop();
  await peer.cancelAllTasks();
  await peer.createLoopTask({ prompt: "stopped", intervalMs: 1000, mode: "fixed" });
  now = 3000;
  await wait(60);
  assert.deepEqual(seen, ["peer"]);
});

test("idle polls skip unchanged state but notice a peer's earlier deadline", async t => {
  const { dir, reads } = fixture(t);
  let now = 0;
  const opts = { stateDir: dir, sessionId: "peer", clock: () => now };
  const first = new SessionScheduler(opts), peer = new SessionScheduler(opts);
  await first.init();
  await first.createLoopTask({ prompt: "later", intervalMs: 60000, mode: "fixed" });
  await first.runDueTasksOnce();
  reads.length = 0;
  for (let i = 0; i < 20; i++) await first.runDueTasksOnce();
  assert.equal(reads.length, 0);
  await peer.createLoopTask({ prompt: "earlier", intervalMs: 1000, mode: "fixed" });
  now = 1001;
  assert.equal((await first.runDueTasksOnce()).triggered, 1);
});

test("unchanged task records aren't reread and an altered record still blocks completion", async t => {
  const { dir, reads } = fixture(t);
  const registry = new BackgroundTaskRegistry({ stateDir: dir, persist: true });
  for (let i = 0; i < 6; i++) {
    const task = registry.startPromise({ label: "check", cwd: dir, promise: Promise.resolve("ok") });
    await registry.wait(task.taskId, 1000);
  }
  const owner = { workspaceDir: dir };
  registry.listUnsettledOwned(owner);
  reads.length = 0;
  registry.listUnsettledOwned(owner);
  assert.equal(reads.length, 0);
  const records = path.join(dir, "background-tasks");
  fs.writeFileSync(path.join(records, fs.readdirSync(records)[0]), "{");
  assert.throws(() => registry.listUnsettledOwned(owner), /BACKGROUND_RECORD_UNREADABLE/);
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
