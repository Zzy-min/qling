// ============================================================
// Qling Computer Use v3 — Live Execution Telemetry Bus
// Zero-overhead frame piggybacking & action telemetry bridge
// between ComputerUseController (background agent execution)
// and DesktopComputerUseService (real-time Doubao-style UI preview).
// ============================================================

export interface ComputerUseBbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComputerUseFrameTelemetry {
  sessionId?: string;
  runId?: string;
  snapshotId: string;
  pid: number;
  windowId: number;
  windowTitle: string;
  width: number;
  height: number;
  capturedAt: number;
  frameHash: string;
  pngBase64: string;
  /** Optional in-process decoded PNG buffer to avoid redundant base64 decode. */
  pngBytes?: Buffer;
  elementCount: number;
  degraded?: boolean;
}

export interface ComputerUseActionTelemetry {
  id: string;
  sessionId?: string;
  runId?: string;
  action: string;
  phase: "start" | "end";
  status: "running" | "succeeded" | "failed";
  deliveryMode: "background";
  pid?: number;
  windowId?: number;
  windowTitle?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  elementIndex?: number;
  elementLabel?: string;
  elementBbox?: ComputerUseBbox;
  keys?: string;
  textPreview?: string;
  batchIndex?: number;
  batchTotal?: number;
  verdict?: string;
  errorCode?: string;
  durationMs?: number;
  timestamp: number;
}

export interface ComputerUseActiveExecution {
  active: boolean;
  sessionId?: string;
  runId?: string;
  deliveryMode: "background";
  currentAction: ComputerUseActionTelemetry | null;
  recentActions: ComputerUseActionTelemetry[];
  startedAt?: number;
  updatedAt: number;
}

export interface ComputerUseTelemetrySink {
  onFrameCaptured?: (frame: ComputerUseFrameTelemetry) => void;
  onActionEvent?: (action: ComputerUseActionTelemetry) => void;
}

const globalSinks = new Set<ComputerUseTelemetrySink>();

export function registerComputerUseTelemetrySink(sink: ComputerUseTelemetrySink): () => void {
  globalSinks.add(sink);
  return () => {
    globalSinks.delete(sink);
  };
}

export function emitComputerUseFrameTelemetry(
  frame: ComputerUseFrameTelemetry,
  localSink?: ComputerUseTelemetrySink
): void {
  if (localSink?.onFrameCaptured) {
    try {
      localSink.onFrameCaptured(frame);
    } catch {
      // Telemetry must never interrupt GUI control execution.
    }
  }
  for (const sink of globalSinks) {
    if (sink === localSink) continue;
    try {
      sink.onFrameCaptured?.(frame);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function emitComputerUseActionTelemetry(
  action: ComputerUseActionTelemetry,
  localSink?: ComputerUseTelemetrySink
): void {
  if (localSink?.onActionEvent) {
    try {
      localSink.onActionEvent(action);
    } catch {
      // Telemetry must never interrupt GUI control execution.
    }
  }
  for (const sink of globalSinks) {
    if (sink === localSink) continue;
    try {
      sink.onActionEvent?.(action);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function parseOwnerIdentity(owner: string): { sessionId?: string; runId?: string } {
  if (!owner || owner === "local" || owner === "local:local") return {};
  const idx = owner.indexOf(":");
  if (idx < 0) return { sessionId: owner };
  const sessionId = owner.slice(0, idx) || undefined;
  const runId = owner.slice(idx + 1) || undefined;
  return {
    ...(sessionId && sessionId !== "local" ? { sessionId } : {}),
    ...(runId && runId !== "local" ? { runId } : {}),
  };
}
