// ============================================================
// 轻灵 - 模型重试/降级遥测桥接（从 AgentLoop 抽出）
// agent-runtime 层
// ============================================================

import type { ExecutionEvent } from "../execution/types.js";
import type { ModelRetryEvent } from "../providers/model-retry.js";

export interface ModelRetryTelemetryHost {
  sessionId: string;
  getActiveRunId(): string | undefined;
  incrementRetryCount(): void;
  setLlmActivityNotice(notice: string | null): void;
  setStickyModel(model: string): void;
  emit(event: string, ...args: unknown[]): void;
  emitExecutionEvent(event: Omit<ExecutionEvent, "eventId" | "timestamp">): void;
}

export function emitModelRetryExecutionEvent(
  host: ModelRetryTelemetryHost,
  type: string,
  modelRetry: NonNullable<ExecutionEvent["modelRetry"]>
): void {
  const runId = host.getActiveRunId();
  if (!runId) return;
  host.emitExecutionEvent({
    runId,
    sessionId: host.sessionId,
    type,
    stage: "provider",
    status: type === "model_retry_exhausted" ? "failed" : "recovering",
    modelRetry,
  });
}

export function handleModelRetryTelemetry(
  host: ModelRetryTelemetryHost,
  event: ModelRetryEvent,
  partialText: boolean
): void {
  if (event.type === "model_retry") {
    host.incrementRetryCount();
    host.setLlmActivityNotice(`↻ retry ${event.attempt}/${event.max}`);
    host.emit("model_retry", {
      attempt: event.attempt,
      max: event.max,
      delayMs: event.delayMs,
      kind: event.kind,
      status: event.status,
      model: event.model,
    });
    if (partialText) {
      try {
        host.emit(
          "response_delta",
          `\n[模型连接中断，已丢弃上段输出，第 ${event.attempt}/${event.max} 次重试…]\n`
        );
      } catch {
        /* TUI rendering is best-effort */
      }
    }
    console.error(
      `[model-retry] ${event.kind} ${event.attempt}/${event.max} wait ${event.delayMs}ms model=${event.model}` +
        (event.status ? ` status=${event.status}` : "")
    );
    emitModelRetryExecutionEvent(host, "model_retry_scheduled", {
      attempt: event.attempt,
      max: event.max,
      delayMs: event.delayMs,
      kind: event.kind,
      status: event.status,
      requestId: event.requestId,
      model: event.model,
    });
    return;
  }

  if (event.type === "model_fallback") {
    host.setStickyModel(event.to);
    host.emit("model_fallback", { from: event.from, to: event.to, reason: event.reason });
    const notice = `\n[已切换到备用模型 ${event.to}]\n`;
    try {
      host.emit("response_delta", notice);
    } catch {
      /* TUI rendering is best-effort */
    }
    host.emit("repair", `已切换到备用模型 ${event.to}`, "model_fallback", event.reason);
    console.error(`[model-fallback] ${event.from} -> ${event.to} (${event.reason})`);
    emitModelRetryExecutionEvent(host, "model_fallback_activated", {
      from: event.from,
      to: event.to,
      kind: event.reason,
    });
    return;
  }

  if (event.type === "model_retry_recovered") {
    host.setLlmActivityNotice(null);
    emitModelRetryExecutionEvent(host, "model_retry_recovered", {
      attempts: event.attempts,
      elapsedMs: event.elapsedMs,
      model: event.model,
    });
    return;
  }

  host.setLlmActivityNotice(null);
  emitModelRetryExecutionEvent(host, "model_retry_exhausted", {
    attempts: event.attempts,
    elapsedMs: event.elapsedMs,
    lastKind: event.lastKind,
    models: event.models,
    status: event.status,
    requestId: event.requestId,
    model: event.model,
  });
}
