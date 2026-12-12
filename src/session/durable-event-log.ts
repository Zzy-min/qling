// ============================================================
// 轻灵 - Durable Execution SQLite 事件溯源检查点存储（domain 层）
// 使用 Node 内置 node:sqlite，零外部依赖支持幂等追加、零成本挂起与跨重启增量重放。
// ============================================================

import { TaskJournal, type DurableRunRecord, type DurableRunStatus, type DurableEventRecord } from "../persistence/task-journal.js";
export type { DurableRunRecord, DurableRunStatus, DurableEventRecord };

export class DurableEventLog extends TaskJournal {

  private transition(runId: string, status: DurableRunStatus, checkpoint?: Record<string, unknown>): DurableRunRecord {
    // Check the previous state inside SQLite, not in a stale caller-side snapshot.
    this.db.prepare(`UPDATE durable_runs SET status = ?, checkpoint_json = COALESCE(?, checkpoint_json), updated_at = ?
      WHERE run_id = ? AND status <> 'canceled' AND (? <> 'running' OR status = 'suspended')`)
      .run(status, checkpoint === undefined ? null : JSON.stringify(checkpoint), Date.now(), runId, status);
    return this.getRunOrThrow(runId);
  }

  suspendRun(runId: string, checkpoint: Record<string, unknown>): DurableRunRecord {
    return this.transition(runId, "suspended", checkpoint);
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
    if (run.status === "suspended") run = this.transition(runId, "running");

    return { run, checkpoint: run.checkpoint, events: this.events(runId, afterSeq) };
  }

  completeRun(runId: string, status: "succeeded" | "failed" | "canceled", checkpoint?: Record<string, unknown>): DurableRunRecord {
    return this.transition(runId, status, checkpoint);
  }

}
