// ============================================================
// 轻灵 - Durable Execution 后端抽象与可选 Temporal 桥接适配器（domain 层）
// 默认使用本地 SQLite DurableEventLog 实现零成本数天级挂起与重放，
// 可选通过 SSRF 校验的 HTTP 网关镜像同步状态到外部 Temporal 集群。
// ============================================================

import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
import {
  DurableEventLog,
  type DurableEventRecord,
  type DurableRunRecord,
  type DurableRunStatus,
} from "./durable-event-log.js";

export interface DurableExecutionBackend {
  startRun(
    runId: string,
    sessionId: string,
    initialCheckpoint?: Record<string, unknown>
  ): DurableRunRecord | Promise<DurableRunRecord>;
  appendEvent(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ):
    | { event: DurableEventRecord; deduplicated: boolean }
    | Promise<{ event: DurableEventRecord; deduplicated: boolean }>;
  suspendRun(
    runId: string,
    checkpoint: Record<string, unknown>
  ): DurableRunRecord | Promise<DurableRunRecord>;
  resumeRun(
    runId: string,
    afterSeq?: number
  ):
    | {
        run: DurableRunRecord;
        checkpoint: Record<string, unknown> | null;
        events: DurableEventRecord[];
      }
    | Promise<{
        run: DurableRunRecord;
        checkpoint: Record<string, unknown> | null;
        events: DurableEventRecord[];
      }>;
  completeRun(
    runId: string,
    status: "succeeded" | "failed" | "canceled",
    checkpoint?: Record<string, unknown>
  ): DurableRunRecord | Promise<DurableRunRecord>;
  getRun(runId: string): DurableRunRecord | null | Promise<DurableRunRecord | null>;
  close(): void;
}

export interface TemporalBridgeOptions {
  dbPath: string;
  temporalBridgeUrl?: string;
  namespace?: string;
  taskQueue?: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
}

export class TemporalDurableAdapter implements DurableExecutionBackend {
  private readonly localLog: DurableEventLog;
  private readonly namespace: string;
  private readonly taskQueue: string;
  private readonly bridgeUrl?: string;
  private readonly allowLoopback: boolean;
  private readonly timeoutMs: number;
  readonly mirroredTransitions: Array<{ action: string; runId: string }> = [];

  constructor(options: TemporalBridgeOptions) {
    this.localLog = new DurableEventLog(options.dbPath);
    this.namespace = options.namespace ?? "default";
    this.taskQueue = options.taskQueue ?? "qling-durable";
    this.bridgeUrl = options.temporalBridgeUrl;
    this.allowLoopback = options.allowLoopback === true;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async startRun(
    runId: string,
    sessionId: string,
    initialCheckpoint?: Record<string, unknown>
  ): Promise<DurableRunRecord> {
    const record = this.localLog.startRun(runId, sessionId, initialCheckpoint);
    await this.mirrorToBridge("start", runId, { sessionId, checkpoint: initialCheckpoint });
    return record;
  }

  async appendEvent(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ): Promise<{ event: DurableEventRecord; deduplicated: boolean }> {
    const out = this.localLog.appendEvent(runId, eventType, payload, options);
    if (!out.deduplicated) {
      await this.mirrorToBridge("signal", runId, {
        eventType,
        seq: out.event.seq,
        idempotencyKey: options?.idempotencyKey,
      });
    }
    return out;
  }

  async suspendRun(
    runId: string,
    checkpoint: Record<string, unknown>
  ): Promise<DurableRunRecord> {
    const record = this.localLog.suspendRun(runId, checkpoint);
    await this.mirrorToBridge("suspend", runId, { checkpoint });
    return record;
  }

  async resumeRun(
    runId: string,
    afterSeq = 0
  ): Promise<{
    run: DurableRunRecord;
    checkpoint: Record<string, unknown> | null;
    events: DurableEventRecord[];
  }> {
    const out = this.localLog.resumeRun(runId, afterSeq);
    await this.mirrorToBridge("resume", runId, { afterSeq });
    return out;
  }

  async completeRun(
    runId: string,
    status: "succeeded" | "failed" | "canceled",
    checkpoint?: Record<string, unknown>
  ): Promise<DurableRunRecord> {
    const record = this.localLog.completeRun(runId, status, checkpoint);
    await this.mirrorToBridge("complete", runId, { status, checkpoint });
    return record;
  }

  getRun(runId: string): DurableRunRecord | null {
    return this.localLog.getRun(runId);
  }

  listRuns(filter?: { sessionId?: string; status?: DurableRunStatus }): DurableRunRecord[] {
    return this.localLog.listRuns(filter);
  }

  close(): void {
    this.localLog.close();
  }

  private async mirrorToBridge(
    action: string,
    runId: string,
    detail: Record<string, unknown>
  ): Promise<void> {
    if (!this.bridgeUrl) return;
    const safeUrl = await assertSafeHttpUrl(this.bridgeUrl, {
      allowLoopback: this.allowLoopback,
    });
    const resp = await axios.post(
      safeUrl.toString(),
      {
        namespace: this.namespace,
        taskQueue: this.taskQueue,
        action,
        runId,
        detail,
        timestamp: Date.now(),
      },
      {
        timeout: this.timeoutMs,
        maxRedirects: 0,
        validateStatus: () => true,
      }
    );
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Temporal bridge HTTP ${resp.status}`);
    }
    this.mirroredTransitions.push({ action, runId });
  }
}
