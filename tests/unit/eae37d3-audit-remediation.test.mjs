import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  TaskJournal,
  withJournal,
  closeJournal,
  closeAllJournals,
  getJournalPoolStats,
} from "../../dist/persistence/task-journal.js";
import { createToolDispatcher } from "../../dist/tools/index.js";
import { knowledgeCommand } from "../../dist/commands/knowledge.js";

test("nested journal users keep the outer handle live and discard manually closed entries", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qling-reentrant-"));
  const file = path.join(root, "tasks.sqlite");
  const old = process.env.QLING_JOURNAL_IDLE_MS;
  t.after(() => {
    closeJournal(file);
    if (old === undefined) delete process.env.QLING_JOURNAL_IDLE_MS;
    else process.env.QLING_JOURNAL_IDLE_MS = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.QLING_JOURNAL_IDLE_MS = "0";
  withJournal(file, outer => {
    outer.startRun("outer", "s");
    withJournal(file, inner => inner.appendEvent("outer", "nested", {}));
    assert.equal(outer.getRun("outer").runId, "outer");
  });
  process.env.QLING_JOURNAL_IDLE_MS = "5000";
  withJournal(file, journal => journal.close());
  assert.equal(withJournal(file, j => j.getRun("outer").runId), "outer");
});

test("event appends reuse statements and never deserialize the previous large snapshot", t => {
  const j = new TaskJournal(":memory:");
  t.after(() => j.close());
  const value = { body: "A".repeat(100000) };
  j.saveSnapshot("s:r", value, 0);
  const parse = t.mock.method(JSON, "parse");
  const prepare = t.mock.method(j.db, "prepare");
  for (let i = 0; i < 30; i++) j.appendEvent("s:r", "tick", { i });
  const large = parse.mock.calls.filter(c => c.arguments[0]?.length > 90000).length;
  const count = prepare.mock.callCount();
  parse.mock.restore();
  prepare.mock.restore();
  assert.equal(large, 0);
  assert.ok(count < 10, String(count));
  assert.throws(() => j.saveSnapshot("s:r", {}, 1), /conflict/);
  assert.deepEqual(j.getRun("s:r").checkpoint.value, value);
  assert.equal(j.getRun("s:r").lastSeq, 31);
});

test("idle journal pool stays bounded without evicting a borrowed connection", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qling-lru-"));
  const old = process.env.QLING_JOURNAL_IDLE_MS;
  process.env.QLING_JOURNAL_IDLE_MS = "30000";
  t.after(() => {
    closeAllJournals();
    if (old === undefined) delete process.env.QLING_JOURNAL_IDLE_MS;
    else process.env.QLING_JOURNAL_IDLE_MS = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  withJournal(path.join(root, "borrowed"), j => {
    for (let i = 0; i < 20; i++) withJournal(path.join(root, String(i)), db => db.listRuns());
    assert.deepEqual(j.listRuns(), []);
  });
  assert.ok(getJournalPoolStats().activeConnections <= 16);
});

test("TaskJournal.commit preserves original error when ROLLBACK also throws", () => {
  const journal = new TaskJournal(":memory:");
  try {
    journal.startRun("run-rb", "sess-1");
    const db = journal.db;
    const origExec = db.exec.bind(db);
    db.exec = (sql) => {
      if (sql === "COMMIT") {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      if (sql === "ROLLBACK") {
        throw new Error("cannot rollback - no transaction is active");
      }
      return origExec(sql);
    };

    assert.throws(
      () => journal.appendEvent("run-rb", "step", { ok: true }),
      /SQLITE_FULL: database or disk is full/
    );
  } finally {
    journal.close();
  }
});

test("withJournal reuses pooled connection and reopens cleanly if file is replaced", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qling-journal-pool-"));
  const dbFile = path.join(tmpDir, "tasks.sqlite");
  const prevIdle = process.env.QLING_JOURNAL_IDLE_MS;
  process.env.QLING_JOURNAL_IDLE_MS = "5000";

  try {
    closeAllJournals();
    const before = getJournalPoolStats();

    withJournal(dbFile, (j) => {
      j.startRun("r1", "s1");
      j.appendEvent("r1", "e1", { n: 1 });
    });
    for (let i = 2; i <= 5; i++) {
      withJournal(dbFile, (j) => {
        j.appendEvent("r1", `e${i}`, { n: i });
      });
    }

    const after5 = getJournalPoolStats();
    assert.equal(after5.openCount - before.openCount, 1);
    assert.equal(after5.activeConnections, 1);

    // Replace file on disk -> pool detects inode/identity mismatch and reopens cleanly
    closeJournal(dbFile);
    fs.rmSync(dbFile, { force: true });
    withJournal(dbFile, (j) => {
      j.startRun("r2", "s2");
    });
    const afterReplace = getJournalPoolStats();
    assert.equal(afterReplace.openCount - before.openCount, 2);

    closeJournal(dbFile);
    assert.equal(getJournalPoolStats().activeConnections, 0);
  } finally {
    closeAllJournals();
    if (prevIdle === undefined) delete process.env.QLING_JOURNAL_IDLE_MS;
    else process.env.QLING_JOURNAL_IDLE_MS = prevIdle;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("lazy tool execution aborts before dynamic import when AbortSignal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort(new Error("aborted before import"));
  const dispatch = createToolDispatcher();

  const result = await dispatch(
    { id: "tc-abort-1", name: "read", arguments: { path: "README.md" } },
    controller.signal
  );
  assert.equal(result.is_error, true);
  assert.match(result.output, /TOOL_CANCELED/i);
});

test("knowledgeCommand warns on saveToDisk failure and handles homedir without ReferenceError", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qling-kb-"));
  fs.writeFileSync(path.join(tmpDir, "note.md"), "测试知识库写入与检索。\n", "utf8");
  const lines = [];
  const origEnv = process.env.QLING_FILE_STATE_DIR;
  delete process.env.QLING_FILE_STATE_DIR;

  try {
    await knowledgeCommand.execute(["index", tmpDir], {
      writeLine: (line) => lines.push(line),
      agentLoop: {
        getMemoryStore: () => ({
          add: () => {},
          saveToDisk: async () => {
            throw new Error("EACCES: permission denied");
          },
        }),
      },
    });
    assert.ok(
      lines.some((l) => l.includes("警告：写入本地 memory 失败") && l.includes("EACCES")),
      `Expected saveToDisk warning in output, got: ${lines.join(" | ")}`
    );

    const queryLines = [];
    await knowledgeCommand.execute(["search", "测试"], {
      writeLine: (line) => queryLines.push(line),
    });
    assert.ok(queryLines.some((l) => l.includes("查询: 测试")));
  } finally {
    if (origEnv !== undefined) process.env.QLING_FILE_STATE_DIR = origEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
