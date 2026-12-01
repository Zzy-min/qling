// Reconcile a loaded checkpoint against the lifecycle records for its run.
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import type { ExecutionEvent } from "../execution/types.js";
import type { Message } from "../types.js";

export const EVENTS_TAIL_BYTES = 256 * 1024;

export const INTERRUPTED_RUN_REMINDER =
  "上一轮在完成前被中断（进程退出或重启），已保存的工具结果保留，之后的工作可能丢失；请先核对状态再继续。";

export const INTERRUPTED_RUN_KEY = "interrupted-run-v1";

export interface InterruptedActiveRun {
  runId: string;
  sessionId: string;
  originalTask: string;
  startedAt: number;
}

export interface InterruptedRunTraceStore {
  getRunPath(sessionId: string, runId: string): string;
  append(value: object): Promise<void>;
}

export interface InterruptedRunReconcileResult {
  interrupted: boolean;
  activeRun: InterruptedActiveRun | null;
  messages: Message[];
  reminderAdded: boolean;
}

export function detectInterruptedRun(events: Array<{ type?: string }>): boolean {
  let started = false;
  let completed = false;
  for (const event of events) {
    if (event.type === "run_started") started = true;
    if (event.type === "run_completed") completed = true;
  }
  return started && !completed;
}

/** Drop a leading partial line when the buffer is a mid-file tail slice. */
export function decodeTraceTail(buffer: Buffer, truncated: boolean): string {
  const text = buffer.toString("utf8");
  if (!truncated) return text;
  const newline = text.indexOf("\n");
  if (newline < 0) return "";
  return text.slice(newline + 1);
}

export function parseTraceEvents(text: string): ExecutionEvent[] {
  const events: ExecutionEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event = parseTraceLine(line);
    if (event) events.push(event);
  }
  return events;
}

function parseTraceLine(line: string): ExecutionEvent | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value.type === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

// Recovery needs lifecycle evidence even after a long tail of diagnostic events.
// Keep one chunk and one record in memory. If a record cannot be inspected
// within the bound, leave the checkpoint available for reconciliation.
async function readLifecycle(filePath: string, run: InterruptedActiveRun, chunkSize: number) {
  const stream = createReadStream(filePath, {
    encoding: "utf8",
    highWaterMark: Math.min(EVENTS_TAIL_BYTES, Math.max(1024, chunkSize)),
  });
  let started = false;
  let partial = "";
  const inspect = (line: string) => {
    const event = parseTraceLine(line);
    if (!event || event.runId !== run.runId || (event.sessionId && event.sessionId !== run.sessionId)) return;
    if (event.type === "run_started") started = true;
    if (event.type === "run_completed") return event.status === "interrupted" ? "interrupted" : "closed";
  };
  try {
    for await (const chunk of stream) {
      const lines: string[] = chunk.split("\n");
      for (let index = 0; index < lines.length; index++) {
        partial += lines[index];
        if (partial.length > 1024 * 1024) throw new Error("Run trace record exceeds recovery scan limit");
        if (index === lines.length - 1) break;
        const terminal = inspect(partial);
        if (terminal) return terminal;
        partial = "";
      }
    }
    return inspect(partial) ?? (started ? "open" : "unknown");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "unknown";
    throw error;
  }
}

export async function readRunEventsTail(filePath: string, maxBytes = EVENTS_TAIL_BYTES): Promise<ExecutionEvent[]> {
  const limit = Math.max(1, Math.floor(maxBytes));
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    const scanned = Math.min(info.size, limit);
    const buffer = Buffer.alloc(scanned);
    if (scanned > 0) {
      await handle.read(buffer, 0, scanned, info.size - scanned);
    }
    return parseTraceEvents(decodeTraceTail(buffer, info.size > limit));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  } finally {
    await handle?.close();
  }
}

export function hasInterruptedReminder(messages: Message[]): boolean {
  return messages.some((message) =>
    message.synthetic_key === INTERRUPTED_RUN_KEY
    || (typeof message.content === "string" && message.content.includes(INTERRUPTED_RUN_REMINDER))
  );
}

export function interruptedReminderMessage(): Message {
  return {
    role: "user",
    content: INTERRUPTED_RUN_REMINDER,
    synthetic_reason: "interrupted_run",
    synthetic_key: INTERRUPTED_RUN_KEY,
  };
}

/**
 * If the snapshot still points at a run whose trace has run_started and no
 * run_completed, close that trace as interrupted and append one reminder.
 * An intentional recovery (`recovering`) is left untouched. Idempotent:
 * a second call does not append another reminder.
 */
export async function reconcileInterruptedSession(input: {
  activeRun: InterruptedActiveRun | null;
  recoveryStatus?: string | null;
  messages: Message[];
  traceStore: InterruptedRunTraceStore;
  now?: () => number;
  tailBytes?: number;
}): Promise<InterruptedRunReconcileResult> {
  const activeRun = input.activeRun;
  if (!activeRun || input.recoveryStatus === "recovering") {
    return { interrupted: false, activeRun, messages: input.messages, reminderAdded: false };
  }

  const lifecycle = await readLifecycle(
    input.traceStore.getRunPath(activeRun.sessionId, activeRun.runId),
    activeRun,
    input.tailBytes ?? EVENTS_TAIL_BYTES,
  );
  if (lifecycle === "unknown" || lifecycle === "closed") {
    return { interrupted: false, activeRun, messages: input.messages, reminderAdded: false };
  }

  // A prior close may have reached disk just before the session snapshot failed.
  if (lifecycle === "open") {
    await input.traceStore.append({
      type: "run_completed",
      status: "interrupted",
      runId: activeRun.runId,
      sessionId: activeRun.sessionId,
      timestamp: (input.now ?? Date.now)(),
    });
  }

  const reminderAdded = !hasInterruptedReminder(input.messages);
  return {
    interrupted: true,
    activeRun: null,
    messages: reminderAdded ? [...input.messages, interruptedReminderMessage()] : input.messages,
    reminderAdded,
  };
}
