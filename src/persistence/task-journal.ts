import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";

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

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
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
    `);
  }

  startRun(
    runId: string,
    sessionId: string,
    initialCheckpoint?: Record<string, unknown>
  ): DurableRunRecord {
    const now = Date.now();
    const existing = this.getRun(runId);
    if (existing) return existing;

    this.db
      .prepare(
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
    return this.getRunOrThrow(runId);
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
      if (snapshot) this.startRun(runId, runId.split(":")[0]);
      const run = this.getRunOrThrow(runId);
      if (snapshot && snapshot.expected !== run.lastSeq) throw Error(`Checkpoint conflict: ${runId}`);
      if (key) {
        const row = this.db.prepare("SELECT * FROM durable_events WHERE run_id = ? AND idempotency_key = ?")
          .get(runId, key) as RawEventRow | undefined;
        if (row) {
          this.db.exec("COMMIT");
          return { event: mapEventRow(row), deduplicated: true };
        }
      }
      const seq = run.lastSeq + 1, createdAt = Date.now();
      this.db.prepare(`INSERT INTO durable_events
        (run_id, seq, event_type, payload_json, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(runId, seq, eventType, JSON.stringify(payload), key || null, createdAt);
      this.db.prepare(`UPDATE durable_runs SET last_seq = ?, updated_at = ?,
        checkpoint_json = COALESCE(?, checkpoint_json) WHERE run_id = ?`)
        .run(seq, createdAt, snapshot ? JSON.stringify({ version: 1, value: snapshot.value }) : null, runId);
      this.db.exec("COMMIT");
      const event: DurableEventRecord = { runId, seq, eventType, payload, createdAt, idempotencyKey: key };
      return { event, deduplicated: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  events(runId: string, afterSeq = 0): DurableEventRecord[] {
    const rows = this.db.prepare("SELECT * FROM durable_events WHERE run_id = ? AND seq > ? ORDER BY seq")
      .all(runId, Math.max(0, Math.floor(afterSeq))) as unknown as RawEventRow[];
    return rows.map(mapEventRow);
  }

  getRun(runId: string): DurableRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at
         FROM durable_runs WHERE run_id = ?`
      )
      .get(runId) as RawRunRow | undefined;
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
    const rows = this.db
      .prepare(
        `SELECT run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at
         FROM durable_runs ${where} ORDER BY updated_at DESC`
      )
      .all(...params) as unknown as RawRunRow[];
    return rows.map(mapRunRow);
  }

  close(): void {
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

export function withJournal<T>(file: string, operation: (journal: TaskJournal) => T): T {
  const journal = new TaskJournal(file);
  try { return operation(journal); } finally { journal.close(); }
}

export function checkpoint<T>(run: DurableRunRecord): T {
  const data = run.checkpoint;
  if (data?.version !== 1 || !data.value || typeof data.value !== "object") {
    throw Error(`Invalid task checkpoint: ${run.runId}`);
  }
  return data.value as T;
}
