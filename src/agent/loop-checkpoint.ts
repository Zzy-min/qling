// ============================================================
// 主循环检查点节流、RunCheckpoint 安全写入与 Stop Hook 门禁
// ============================================================

import path from "node:path";
import type { RunCheckpoint } from "../runtime/run-checkpoint.js";
import { stopHookMaxContinuations } from "../hooks/json-hooks.js";
import type { InnerLoopHost } from "./main-loop-types.js";

const checkpointSkipNoted = { done: false };
const checkpointWarningState = { warned: false };

/** Absolute state dirs only. Empty/relative input is not joined onto process.cwd(). */
export function canWriteMidTurnCheckpoint(stateDir: string | null | undefined): boolean {
  if (typeof stateDir !== "string") return false;
  const trimmed = stateDir.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return false;
  return true;
}

export function noteMidTurnCheckpointSkipped(stateDir: string | null | undefined): void {
  if (checkpointSkipNoted.done) return;
  checkpointSkipNoted.done = true;
  const shown = stateDir === undefined ? "<unset>" : JSON.stringify(stateDir);
  console.debug(`[checkpoint] skip mid-turn snapshot; stateDir is not an absolute directory (${shown})`);
}

export function resolveCheckpointMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.QLING_CHECKPOINT_MIN_INTERVAL_MS;
  if (raw === undefined || String(raw).trim() === "") return 2000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 2000;
  return value;
}

/**
 * After each tool batch, snapshot the session through the caller's save
 * (atomic-json queue). Never awaits the write and warns at most once.
 */
export function createThrottledSessionCheckpoint(options: {
  save: () => Promise<unknown>;
  minIntervalMs: number;
  now?: () => number;
  warn?: (message: string) => void;
  warningState?: { warned: boolean };
  schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
}): { afterToolBatch(): void } {
  const warningState = options.warningState ?? checkpointWarningState;
  const now = () => (options.now ?? Date.now)();
  const schedule = options.schedule ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    return { cancel: () => clearTimeout(timer) };
  });
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let pending: { cancel(): void } | null = null;

  const warnOnce = (error: unknown) => {
    if (warningState.warned) return;
    warningState.warned = true;
    const message = error instanceof Error ? error.message : String(error);
    (options.warn ?? ((line: string) => console.warn(line)))(
      `[checkpoint] 会话检查点写入失败（后续相同失败不再重复告警）: ${message}`,
    );
  };

  const run = () => {
    lastStartedAt = now();
    try {
      void Promise.resolve(options.save()).catch(warnOnce);
    } catch (error) {
      warnOnce(error);
    }
  };

  return {
    afterToolBatch() {
      const elapsed = now() - lastStartedAt;
      if (elapsed >= options.minIntervalMs) {
        pending?.cancel();
        pending = null;
        run();
        return;
      }
      if (pending) return;
      pending = schedule(() => {
        pending = null;
        run();
      }, options.minIntervalMs - elapsed);
    },
  };
}

export async function saveCheckpointSafely(
  host: InnerLoopHost,
  input: Omit<
    RunCheckpoint,
    | "workspaceDiffArtifact"
    | "workspaceDiffFingerprint"
    | "workspaceCaptureAvailable"
    | "workspaceCaptureError"
    | "repositoryHead"
    | "repositoryTree"
    | "changedFileHashes"
    | "savedAt"
  >,
): Promise<boolean> {
  if (!host.checkpointStore) return false;
  try {
    await host.checkpointStore.save(input);
    return true;
  } catch (error) {
    host.emit("checkpoint_failed", error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function resolveStopHookGate(
  host: InnerLoopHost,
  content: string,
  continuations: number,
): Promise<
  | { action: "stop" }
  | { action: "continue"; continuations: number; reason: string }
  | { action: "force"; notice: string }
> {
  if (!host.runStopHook) return { action: "stop" };
  const max = stopHookMaxContinuations();
  if (continuations >= max) {
    return {
      action: "force",
      notice: `Stop hook 续跑已达每轮上限 ${max}（QLING_STOP_HOOK_MAX_CONTINUATIONS），本次强制结束。`,
    };
  }
  try {
    const decision = await host.runStopHook({
      lastAssistantText: String(content ?? "").slice(0, 2000),
      stopHookActive: continuations > 0,
    });
    if (!decision?.blocked) return { action: "stop" };
    const reason = String(decision.reason ?? "").slice(0, 10_000) || "Stop hook 要求继续。";
    return { action: "continue", continuations: continuations + 1, reason };
  } catch {
    return { action: "stop" };
  }
}
