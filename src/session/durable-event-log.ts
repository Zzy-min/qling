// ============================================================
// 轻灵 - Durable Execution SQLite 事件溯源检查点存储（domain 层）
// 使用 Node 内置 node:sqlite，零外部依赖支持幂等追加、零成本挂起与跨重启增量重放。
// ============================================================

import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export class DurableEventLog {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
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
        `INSERT INTO durable_runs (run_id, session_id, status, last_seq, checkpoint_json, created_at, updated_at)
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

  appendEvent(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ): { event: DurableEventRecord; deduplicated: boolean } {
    this.getRunOrThrow(runId);
    const idempotencyKey = options?.idempotencyKey;

    if (idempotencyKey) {
      const existing = this.db
        .prepare(
          `SELECT run_id, seq, event_type, payload_json, idempotency_key, created_at
           FROM durable_events
           WHERE run_id = ? AND idempotency_key = ?`
        )
        .get(runId, idempotencyKey) as RawEventRow | undefined;
      if (existing) {
        return { event: mapEventRow(existing), deduplicated: true };
      }
    }

    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runRow = this.db
        .prepare(`SELECT last_seq FROM durable_runs WHERE run_id = ?`)
        .get(runId) as { last_seq: number } | undefined;
      if (!runRow) {
        throw new Error(`Durable run not found: ${runId}`);
      }
      const nextSeq = runRow.last_seq + 1;
      this.db
        .prepare(
          `INSERT INTO durable_events (run_id, seq, event_type, payload_json, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(runId, nextSeq, eventType, JSON.stringify(payload), idempotencyKey ?? null, now);
      this.db
        .prepare(`UPDATE durable_runs SET last_seq = ?, updated_at = ? WHERE run_id = ?`)
        .run(nextSeq, now, runId);
      this.db.exec("COMMIT");
      return {
        event: {
          runId,
          seq: nextSeq,
          eventType,
          payload,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          createdAt: now,
        },
        deduplicated: false,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  suspendRun(runId: string, checkpoint: Record<string, unknown>): DurableRunRecord {
    this.getRunOrThrow(runId);
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE durable_runs
         SET status = 'suspended', checkpoint_json = ?, updated_at = ?
         WHERE run_id = ?`
      )
      .run(JSON.stringify(checkpoint), now, runId);
    return this.getRunOrThrow(runId);
  }

  resumeRun(
    runId: string,
    afterSeq = 0
  ): {
    run: DurableRunRecord;
    checkpoint: Record<string, unknown> | null;
    events: DurableEventRecord[];
  } {
    let run = this.getRunOrThrow(runId);
    if (run.status === "suspended") {
      const now = Date.now();
      this.db
        .prepare(`UPDATE durable_runs SET status = 'running', updated_at = ? WHERE run_id = ?`)
        .run(now, runId);
      run = this.getRunOrThrow(runId);
    }

    const rows = this.db
      .prepare(
        `SELECT run_id, seq, event_type, payload_json, idempotency_key, created_at
         FROM durable_events
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ASC`
      )
      .all(runId, Math.max(0, Math.floor(afterSeq))) as unknown as RawEventRow[];

    return {
      run,
      checkpoint: run.checkpoint,
      events: rows.map(mapEventRow),
    };
  }

  completeRun(
    runId: string,
    status: "succeeded" | "failed" | "canceled",
    checkpoint?: Record<string, unknown>
  ): DurableRunRecord {
    this.getRunOrThrow(runId);
    const now = Date.now();
    if (checkpoint !== undefined) {
      this.db
        .prepare(
          `UPDATE durable_runs SET status = ?, checkpoint_json = ?, updated_at = ? WHERE run_id = ?`
        )
        .run(status, JSON.stringify(checkpoint), now, runId);
    } else {
      this.db
        .prepare(`UPDATE durable_runs SET status = ?, updated_at = ? WHERE run_id = ?`)
        .run(status, now, runId);
    }
    return this.getRunOrThrow(runId);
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

  private getRunOrThrow(runId: string): DurableRunRecord {
    const run = this.getRun(runId);
    if (!run) {
      throw new Error(`Durable run not found: ${runId}`);
    }
    return run;
  }
}
