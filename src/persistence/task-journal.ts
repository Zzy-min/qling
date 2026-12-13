import { mkdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";

let cachedSqlite: typeof import("node:sqlite") | null = null;
function getSqliteModule(): typeof import("node:sqlite") {
  cachedSqlite ??= createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  return cachedSqlite;
}

export type DurableRunStatus = "running" | "suspended" | "succeeded" | "failed" | "canceled";

export interface DurableRunRecord {
  runId: string;
  sessionId: string;
  status: DurableRunStatus;
  lastSeq: number;
  checkpoint: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

export interface DurableEventRecord {
  runId: string;
  seq: number;
  eventType: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  createdAt: number;
}

interface RawRunRow {
  run_id: string;
  session_id: string;
  status: string;
  last_seq: number;
  checkpoint_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RawEventRow {
  run_id: string;
  seq: number;
  event_type: string;
  payload_json: string;
  idempotency_key: string | null;
  created_at: number;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function mapRunRow(row: RawRunRow): DurableRunRecord {
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    status: row.status as DurableRunStatus,
    lastSeq: row.last_seq,
    checkpoint: parseJsonObject(row.checkpoint_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEventRow(row: RawEventRow): DurableEventRecord {
  return {
    runId: row.run_id,
    seq: row.seq,
    eventType: row.event_type,
    payload: parseJsonObject(row.payload_json) ?? {},
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    createdAt: row.created_at,
  };
}

export class TaskJournal {
  protected readonly db: DatabaseSync;
  private readonly statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  private statement(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const { DatabaseSync } = getSqliteModule();
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS durable_runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        checkpoint_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS durable_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_events_idem
        ON durable_events(run_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS durable_runs_session_updated ON durable_runs(session_id, updated_at DESC);
    `);
  }

  startRun(
    runId: string,
    sessionId: string,
    initialCheckpoint?: Record<string, unknown>
  ): DurableRunRecord {
    this.ensureRun(runId, sessionId, initialCheckpoint);
    return this.getRunOrThrow(runId);
  }

  private ensureRun(runId: string, sessionId: string, initialCheckpoint?: Record<string, unknown>) {
    const now = Date.now();
    this.statement(
        `INSERT OR IGNORE INTO durable_runs (run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at)
         VALUES (?, ?, 'running', 0, ?, ?, ?)`
      )
      .run(
        runId,
        sessionId,
        initialCheckpoint ? JSON.stringify(initialCheckpoint) : null,
        now,
        now
      );
  }

  appendEvent(runId: string, eventType: string, payload: Record<string, unknown>, options?: { idempotencyKey?: string }) {
    return this.commit(runId, eventType, payload, options?.idempotencyKey);
  }

  saveSnapshot(runId: string, value: object, expected: number, events: object[] = []) {
    return this.commit(runId, "snapshot", { events }, undefined, { value, expected }).event.seq;
  }

  private commit(runId: string, eventType: string, payload: Record<string, unknown>, key?: string,
    snapshot?: { value: object; expected: number }) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (snapshot) this.ensureRun(runId, runId.split(":")[0]);
      const run = this.statement("SELECT last_seq FROM durable_runs WHERE run_id = ?")
        .get(runId) as { last_seq: number } | undefined;
      if (!run) throw new Error(`Durable run not found: ${runId}`);
      if (snapshot && snapshot.expected !== run.last_seq) throw Error(`Checkpoint conflict: ${runId}`);
      if (key) {
        const row = this.statement("SELECT * FROM durable_events WHERE run_id = ? AND idempotency_key = ?")
          .get(runId, key) as RawEventRow | undefined;
        if (row) {
          this.db.exec("COMMIT");
          return { event: mapEventRow(row), deduplicated: true };
        }
      }
      const seq = run.last_seq + 1, createdAt = Date.now();
      this.statement(`INSERT INTO durable_events
        (run_id, seq, event_type, payload_json, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(runId, seq, eventType, JSON.stringify(payload), key || null, createdAt);
      this.statement(`UPDATE durable_runs SET last_seq = ?, updated_at = ?,
        checkpoint_json = COALESCE(?, checkpoint_json) WHERE run_id = ?`)
        .run(seq, createdAt, snapshot ? JSON.stringify({ version: 1, value: snapshot.value }) : null, runId);
      this.db.exec("COMMIT");
      const event: DurableEventRecord = { runId, seq, eventType, payload, createdAt, idempotencyKey: key };
      return { event, deduplicated: false };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have already auto-rolled back (e.g. SQLITE_FULL or I/O error); preserve original error.
      }
      throw error;
    }
  }

  events(runId: string, afterSeq = 0): DurableEventRecord[] {
    const rows = this.statement(
      "SELECT * FROM durable_events WHERE run_id = ? AND seq > ? ORDER BY seq"
    ).all(runId, Math.max(0, Math.floor(afterSeq))) as unknown as RawEventRow[];
    return rows.map(mapEventRow);
  }

  getRun(runId: string): DurableRunRecord | null {
    const row = this.statement(
      `SELECT run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at
       FROM durable_runs WHERE run_id = ?`
    ).get(runId) as RawRunRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  listRuns(filter?: { sessionId?: string; status?: DurableRunStatus }): DurableRunRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.statement(
      `SELECT run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at
       FROM durable_runs ${where} ORDER BY updated_at DESC`
    ).all(...params) as unknown as RawRunRow[];
    return rows.map(mapRunRow);
  }

  isClosed(): boolean { return this.closed; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }

  protected getRunOrThrow(runId: string): DurableRunRecord {
    const run = this.getRun(runId);
    if (!run) {
      throw new Error(`Durable run not found: ${runId}`);
    }
    return run;
  }
}

interface JournalPoolEntry {
  inUse: number;
  retire?: boolean;
  journal: TaskJournal;
  identity: string | null;
  timer?: ReturnType<typeof setTimeout>;
}

const journalPool = new Map<string, JournalPoolEntry>();
let journalOpenCount = 0;
let exitHookRegistered = false;

function fileIdentity(resolvedPath: string): string | null {
  try {
    const st = statSync(resolvedPath);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function isInsideTmpDir(resolvedPath: string): boolean {
  const tmpRoot = path.resolve(os.tmpdir());
  const rel = path.relative(tmpRoot, resolvedPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveIdlePolicy(resolvedPath: string): number {
  const raw = process.env.QLING_JOURNAL_IDLE_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  if (process.platform === "win32" && isInsideTmpDir(resolvedPath)) {
    // Release Windows file handles immediately in temp dirs so synchronous rmSync in tests never hits EBUSY.
    return 0;
  }
  return 30_000;
}

export function getJournalPoolStats(): { activeConnections: number; openCount: number } {
  return { activeConnections: journalPool.size, openCount: journalOpenCount };
}

export function closeJournal(file: string): void {
  const key = path.resolve(file);
  const entry = journalPool.get(key);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
  journalPool.delete(key);
  if (entry.inUse) entry.retire = true;
  else entry.journal.close();
}

export function closeAllJournals(): void {
  for (const key of Array.from(journalPool.keys())) {
    closeJournal(key);
  }
}

export type SyncJournalResult<T> = T extends PromiseLike<unknown> ? never : T;

function assertSyncJournalResult<T>(value: T): T {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as unknown as { then?: unknown }).then === "function"
  ) {
    // Prevent unhandled rejection if caller passed an async callback that already started.
    void Promise.resolve(value).catch(() => {});
    throw new TypeError(
      "withJournal() requires a synchronous callback; returning a Promise/thenable is forbidden because the journal handle closes on return."
    );
  }
  return value;
}

export function withJournal<T>(
  file: string,
  operation: (journal: TaskJournal) => SyncJournalResult<T>
): T {
  if (file === ":memory:") {
    const journal = new TaskJournal(file);
    try {
      return assertSyncJournalResult(operation(journal));
    } finally {
      journal.close();
    }
  }

  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", closeAllJournals);
  }

  const key = path.resolve(file);
  let entry = journalPool.get(key);
  if (entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const currentId = fileIdentity(key);
    if (entry.journal.isClosed() || !currentId || currentId !== entry.identity) {
      closeJournal(key);
      entry = undefined;
    }
  }

  if (!entry) {
    const journal = new TaskJournal(key);
    journalOpenCount += 1;
    entry = { journal, identity: fileIdentity(key), inUse: 0 };
    journalPool.set(key, entry);
  }

  entry.inUse++;
  try {
    return assertSyncJournalResult(operation(entry.journal));
  } finally {
    if (--entry.inUse === 0) releaseJournal(key, entry);
  }
}

function releaseJournal(key: string, entry: JournalPoolEntry): void {
  if (entry.retire) return entry.journal.close();
  const idleMs = resolveIdlePolicy(key);
  if (idleMs === 0 || entry.journal.isClosed()) return closeJournal(key);
  journalPool.delete(key);
  journalPool.set(key, entry);
  for (const [candidate, idle] of journalPool) {
    if (journalPool.size <= 16) break;
    if (!idle.inUse) closeJournal(candidate);
  }
  if (entry.journal.isClosed()) return;
  entry.timer = setTimeout(() => {
    if (journalPool.get(key) === entry) closeJournal(key);
  }, idleMs);
  entry.timer.unref?.();
}

export function checkpoint<T>(run: DurableRunRecord): T {
  const data = run.checkpoint;
  if (data?.version !== 1 || !data.value || typeof data.value !== "object") {
    throw Error(`Invalid task checkpoint: ${run.runId}`);
  }
  return data.value as T;
}
