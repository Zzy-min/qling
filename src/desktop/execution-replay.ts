import * as path from "node:path";
import { RunTraceStore } from "../execution/run-trace-store.js";

const MAX_EVENTS = 400;
const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SAFE_LABEL = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const STATUSES = new Set([
  "queued", "running", "awaiting_approval", "recovering", "paused", "exhausted", "succeeded",
  "failed", "canceled", "interrupted",
]);

export interface DesktopReplayEvent {
  eventId: string;
  runId: string;
  type: string;
  timestamp: number;
  status?: string;
  tool?: string;
  stage?: string;
  category?: string;
  durationMs?: number;
}

export interface DesktopReplayTrace {
  runId: string;
  events: DesktopReplayEvent[];
  truncated: boolean;
}

function isSafeId(value: string): boolean {
  return SAFE_ID.test(value) && !WINDOWS_DEVICE.test(value);
}

function requireSafeId(value: string, label: string): void {
  if (!isSafeId(value)) throw new Error(`无效的${label}标识。`);
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_LABEL.test(value) ? value : undefined;
}

export async function listDesktopReplayRuns(stateDir: string, sessionId: string): Promise<{ runIds: string[] }> {
  requireSafeId(sessionId, "会话");
  const traces = new RunTraceStore({ rootDir: path.join(stateDir, "runs") });
  return { runIds: (await traces.listRunIds(sessionId)).filter(isSafeId) };
}

export async function readDesktopReplay(stateDir: string, sessionId: string, runId: string): Promise<DesktopReplayTrace> {
  requireSafeId(sessionId, "会话");
  requireSafeId(runId, "运行");
  const traces = new RunTraceStore({ rootDir: path.join(stateDir, "runs") });
  const result = await traces.queryRecent(sessionId, runId, { limit: MAX_EVENTS + 1 });
  const events: DesktopReplayEvent[] = [];
  const ids = new Set<string>();

  for (const event of result.events.slice(-MAX_EVENTS)) {
    if (!event || event.runId !== runId || (event.sessionId && event.sessionId !== sessionId)) continue;
    const eventId = safeLabel(event.eventId);
    const type = safeLabel(event.type);
    if (!eventId || !type || !Number.isFinite(event.timestamp) || ids.has(eventId)) continue;
    ids.add(eventId);
    events.push({
      eventId,
      runId,
      type,
      timestamp: event.timestamp,
      status: event.status && STATUSES.has(event.status) ? event.status : undefined,
      tool: safeLabel(event.tool),
      stage: safeLabel(event.stage),
      category: safeLabel(event.category),
      durationMs: typeof event.durationMs === "number" && Number.isFinite(event.durationMs) &&
        event.durationMs >= 0 ? event.durationMs : undefined,
    });
  }

  return {
    runId,
    events: events.sort((left, right) => left.timestamp - right.timestamp),
    truncated: result.truncated || result.events.length > MAX_EVENTS,
  };
}
