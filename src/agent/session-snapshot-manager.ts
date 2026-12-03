// ============================================================
// AgentLoop 会话快照、租约切换、分叉/回退与 SessionActor 装配
// ============================================================

import * as path from "node:path";
import type { HookManager, ToolPipeline } from "../pipeline/hooks.js";
import type { buildDefaultRegistry } from "../pipeline/sections.js";
type SectionRegistry = ReturnType<typeof buildDefaultRegistry>;
import type { MemoryStore } from "../memory.js";
import type { TokenUsageSource } from "../token-usage.js";
import type { ContextCompactor } from "../context-compactor.js";
import type { RecoveryController } from "../execution/recovery-controller.js";
import type { RunTraceStore } from "../execution/run-trace-store.js";
import type { RecoveryState } from "../execution/types.js";
import type { AgentConfig, Message } from "../types.js";
import {
  SessionRegistry,
  type SavedSessionSnapshot,
  type SavedSessionSummary,
} from "../session/session-registry.js";
import {
  applySessionSnapshot,
  buildSessionSnapshot,
  defaultSessionSaveName,
} from "../session/session-persistence.js";
import { deriveSessionTitle } from "../session/session-title.js";
import {
  resolveForkName,
  resolveRewindTurns,
  rewindByUserTurns,
} from "../session/session-lifecycle.js";
import { reconcileInterruptedSession } from "../session/interrupted-run.js";
import { RuntimeEventJournal } from "../runtime/event-journal.js";
import { SessionActor } from "../runtime/session-actor.js";
import { SessionLease } from "../runtime/session-lease.js";
import { getBackgroundTaskRegistry } from "../runtime/background-tasks.js";
import { projectSessionEvents } from "../runtime/session-projector.js";

export interface SessionSnapshotHost {
  sessionId: string;
  sessionCreatedAt: string;
  runtimeRootDir: string;
  messages: Message[];
  turnCount: number;
  sessionTokens: number;
  sessionPromptTokens: number;
  sessionCompletionTokens: number;
  tokenUsageSource: TokenUsageSource;
  compactionCount: number;
  activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  runAbortController: AbortController | null;
  config: AgentConfig;
  sessionRegistry: SessionRegistry;
  sessionLease: SessionLease | null;
  sessionActor: SessionActor | null;
  sessionActorId: string | null;
  sessionActorReset: Promise<void> | null;
  runtimeJournal: RuntimeEventJournal | null;
  pipeline: ToolPipeline;
  hookManager: HookManager;
  memoryStore: MemoryStore;
  sectionRegistry: SectionRegistry;
  compactor: ContextCompactor;
  recoveryController: RecoveryController;
  runTraceStore: RunTraceStore;

  getWorkspaceDir(): string;
  getMessagesSnapshot(): Message[];
  getActiveRun(): { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  getRecoveryState(): RecoveryState | null;
  cancelActiveRun(): boolean;
  addUserMessage(content: string, displayText?: string): void;
  runDetailed(): Promise<{ status: "succeeded" | "failed" | "paused" | "canceled" | "exhausted"; text: string }>;
}

export interface SessionSnapshotOps {
  waitForBackgroundTerminations(): Promise<void>;
}

export function getSessionSummaryFromHost(host: SessionSnapshotHost): SavedSessionSummary {
  return {
    name: host.sessionId,
    title: deriveSessionTitle(host.messages) || host.sessionId,
    sessionId: host.sessionId,
    workspaceDir: host.getWorkspaceDir(),
    createdAt: host.sessionCreatedAt,
    updatedAt: new Date().toISOString(),
    turnCount: host.turnCount,
    messageCount: host.messages.length,
    sessionTokens: host.sessionTokens,
    compactionCount: host.compactionCount,
  };
}

export function acquireSessionLeaseForHost(
  host: SessionSnapshotHost,
  sessionId: string,
  workspaceDir: string,
): SessionLease | null {
  if (process.env.QLING_FEATURES_RELIABILITY_V2 !== "true") return null;
  if (host.sessionLease?.sessionId === sessionId) {
    host.sessionLease.assertOwned();
    return host.sessionLease;
  }
  return SessionLease.acquire({
    stateDir: host.runtimeRootDir,
    sessionId,
    workspaceDir,
  });
}

export function ensureSessionLeaseForHost(host: SessionSnapshotHost): void {
  if (host.sessionLease?.sessionId === host.sessionId) {
    host.sessionLease.assertOwned();
    return;
  }
  host.sessionLease = acquireSessionLeaseForHost(host, host.sessionId, host.getWorkspaceDir());
}

export function assertSessionSwitchSafeForHost(host: SessionSnapshotHost): void {
  if (process.env.QLING_FEATURES_RELIABILITY_V2 !== "true") return;
  host.sessionLease?.assertOwned();
  const unsettled = getBackgroundTaskRegistry(host.runtimeRootDir).listUnsettledOwned({
    workspaceDir: host.getWorkspaceDir(),
    sessionId: host.sessionId,
    leaseToken: host.sessionLease?.token,
  });
  if (unsettled.length > 0) {
    throw new Error(
      `当前会话仍有未结算后台任务，不能切换或分叉：${unsettled.map((task) => task.taskId).join(", ")}`,
    );
  }
}

export async function prepareSessionSwitchForHost(
  host: SessionSnapshotHost,
  ops: SessionSnapshotOps,
): Promise<void> {
  if (host.runAbortController || host.activeRun) {
    throw new Error("当前前台任务尚未结束，不能切换或分叉会话");
  }
  await ops.waitForBackgroundTerminations();
  const staleActor = host.sessionActor;
  host.sessionActor = null;
  host.sessionActorId = null;
  if (staleActor) await staleActor.close();
  await host.sessionActorReset;
  host.sessionActorReset = null;
  host.runtimeJournal?.close();
  host.runtimeJournal = null;
  assertSessionSwitchSafeForHost(host);
}

export function captureSessionSnapshotForHost(
  host: SessionSnapshotHost,
  name: string,
): Omit<SavedSessionSnapshot, "version"> {
  const snapshot = buildSessionSnapshot(name, {
    sessionId: host.sessionId,
    sessionCreatedAt: host.sessionCreatedAt,
    messages: host.getMessagesSnapshot(),
    turnCount: host.turnCount,
    sessionTokens: host.sessionTokens,
    compactionCount: host.compactionCount,
    workspaceDir: host.getWorkspaceDir(),
    activeRun: host.getActiveRun(),
    recoveryState: host.getRecoveryState(),
  });
  return host.config.subagent ? { ...snapshot, kind: "subagent" } : snapshot;
}

export async function checkpointSessionForHost(host: SessionSnapshotHost): Promise<string> {
  ensureSessionLeaseForHost(host);
  return host.sessionRegistry.save(captureSessionSnapshotForHost(host, host.sessionId));
}

export async function saveSessionForHost(
  host: SessionSnapshotHost,
  name?: string,
): Promise<string> {
  ensureSessionLeaseForHost(host);
  const sessionName = name ?? defaultSessionSaveName();
  return host.sessionRegistry.save(captureSessionSnapshotForHost(host, sessionName));
}

export async function hydrateSessionSnapshotForHost(
  host: SessionSnapshotHost,
  ops: SessionSnapshotOps,
  snapshot: SavedSessionSnapshot,
): Promise<SavedSessionSummary> {
  const patch = applySessionSnapshot(snapshot);
  const previous = {
    messages: host.messages,
    turnCount: host.turnCount,
    sessionTokens: host.sessionTokens,
    sessionPromptTokens: host.sessionPromptTokens,
    sessionCompletionTokens: host.sessionCompletionTokens,
    tokenUsageSource: host.tokenUsageSource,
    compactionCount: host.compactionCount,
    activeRun: host.activeRun,
    recoveryState: host.getRecoveryState(),
    sessionId: host.sessionId,
    sessionCreatedAt: host.sessionCreatedAt,
    config: host.config,
    lease: host.sessionLease,
  };
  const targetWorkspaceDir = patch.workspaceDir ?? host.getWorkspaceDir();
  const targetLease = acquireSessionLeaseForHost(host, patch.sessionId, targetWorkspaceDir);

  try {
    await prepareSessionSwitchForHost(host, ops);
    host.messages = patch.messages;
    host.turnCount = patch.turnCount;
    host.sessionTokens = patch.sessionTokens;
    host.sessionPromptTokens = patch.sessionPromptTokens;
    host.sessionCompletionTokens = patch.sessionCompletionTokens;
    host.tokenUsageSource = patch.tokenUsageSource;
    host.compactionCount = patch.compactionCount;
    host.activeRun = patch.activeRun;
    host.recoveryController.restoreState(patch.recoveryState);
    host.sessionId = patch.sessionId;
    host.sessionCreatedAt = patch.sessionCreatedAt;
    host.pipeline.setSessionId(host.sessionId);
    host.memoryStore.resetSession();
    host.sectionRegistry.clearCache();
    if (host.config.runtime) {
      host.config = {
        ...host.config,
        runtime: {
          ...host.config.runtime,
          workspaceDir: targetWorkspaceDir,
        },
      };
    }
    host.hookManager.setWorkspaceDir(targetWorkspaceDir);
    host.sessionLease = targetLease;
    if (previous.lease && previous.lease !== targetLease) previous.lease.release();
    try {
      const reconciled = await reconcileInterruptedSession({
        activeRun: host.activeRun,
        recoveryStatus: host.getRecoveryState()?.status ?? null,
        messages: host.messages,
        traceStore: host.runTraceStore,
      });
      if (reconciled.interrupted) {
        host.messages = reconciled.messages;
        host.activeRun = reconciled.activeRun;
        try {
          await host.sessionRegistry.save(captureSessionSnapshotForHost(host, snapshot.name));
        } catch (error) {
          console.warn(
            `[interrupted-run] 中断恢复后的会话未能写回: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      console.warn(
        `[interrupted-run] 中断检测失败，继续加载原会话: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return patch.summary;
  } catch (error) {
    host.messages = previous.messages;
    host.turnCount = previous.turnCount;
    host.sessionTokens = previous.sessionTokens;
    host.sessionPromptTokens = previous.sessionPromptTokens;
    host.sessionCompletionTokens = previous.sessionCompletionTokens;
    host.tokenUsageSource = previous.tokenUsageSource;
    host.compactionCount = previous.compactionCount;
    host.activeRun = previous.activeRun;
    host.recoveryController.restoreState(previous.recoveryState);
    host.sessionId = previous.sessionId;
    host.sessionCreatedAt = previous.sessionCreatedAt;
    host.config = previous.config;
    host.hookManager.setWorkspaceDir(host.getWorkspaceDir());
    host.pipeline.setSessionId(previous.sessionId);
    host.memoryStore.resetSession();
    host.sectionRegistry.clearCache();
    host.sessionLease = previous.lease;
    if (targetLease && targetLease !== previous.lease) targetLease.release();
    throw error;
  }
}

export async function rewindTurnsForHost(
  host: SessionSnapshotHost,
  turns = 1,
): Promise<{
  removedTurns: number;
  removedMessages: number;
  remainingTurns: number;
  messageCount: number;
  turnCount: number;
}> {
  const n = resolveRewindTurns([String(turns)], 1);
  const result = rewindByUserTurns(host.messages, n);
  host.messages = result.messages;
  host.turnCount = result.remainingTurns;
  if (result.removedMessages > 0) {
    await checkpointSessionForHost(host);
  }
  return {
    removedTurns: result.removedTurns,
    removedMessages: result.removedMessages,
    remainingTurns: result.remainingTurns,
    messageCount: host.messages.length,
    turnCount: host.turnCount,
  };
}

export async function forkSessionForHost(
  host: SessionSnapshotHost,
  ops: SessionSnapshotOps,
  nameHint?: string,
): Promise<SavedSessionSummary & { forkedFrom: string }> {
  const fromId = host.sessionId;
  await checkpointSessionForHost(host);
  const previousCreatedAt = host.sessionCreatedAt;
  const previousLease = host.sessionLease;
  const nextSessionId = "session-" + Date.now();
  const nextLease = acquireSessionLeaseForHost(host, nextSessionId, host.getWorkspaceDir());

  try {
    await prepareSessionSwitchForHost(host, ops);
    host.sessionId = nextSessionId;
    host.sessionCreatedAt = new Date().toISOString();
    host.pipeline.setSessionId(host.sessionId);
    host.memoryStore.resetSession();
    host.sectionRegistry.clearCache();
    host.sessionLease = nextLease;

    const saveName = resolveForkName(nameHint ? [nameHint] : undefined, host.sessionId);
    await host.sessionRegistry.save(captureSessionSnapshotForHost(host, saveName));
    if (previousLease && previousLease !== nextLease) previousLease.release();

    const summary = getSessionSummaryFromHost(host);
    return {
      ...summary,
      name: saveName,
      forkedFrom: fromId,
    };
  } catch (error) {
    host.sessionId = fromId;
    host.sessionCreatedAt = previousCreatedAt;
    host.pipeline.setSessionId(fromId);
    host.memoryStore.resetSession();
    host.sectionRegistry.clearCache();
    host.sessionLease = previousLease;
    if (nextLease && nextLease !== previousLease) nextLease.release();
    throw error;
  }
}

export async function ensureSessionActorForHost(host: SessionSnapshotHost): Promise<SessionActor> {
  await host.sessionActorReset;
  ensureSessionLeaseForHost(host);
  if (host.sessionActor && host.sessionActorId === host.sessionId) return host.sessionActor;
  if (host.sessionActor) await host.sessionActor.close();
  host.runtimeJournal?.close();

  const journal = new RuntimeEventJournal({
    stateDir: path.join(host.runtimeRootDir, "runtime"),
    sessionId: host.sessionId,
  });
  await journal.init();
  const restored = await journal.restore();
  const interrupted = await journal.inspectInterruptedTools();
  const initialSnapshot = projectSessionEvents(restored.snapshot, restored.events);
  if (
    initialSnapshot.activeRun ||
    interrupted.unknownOutcome.length > 0 ||
    (initialSnapshot.state === "queued" && initialSnapshot.promptQueue.length > 0)
  ) {
    if (initialSnapshot.activeRun) {
      const interruptedRun = initialSnapshot.activeRun;
      const recoveredId = `recovered_${interruptedRun.turnId}`;
      if (!initialSnapshot.promptQueue.some((item) => item.id === recoveredId)) {
        initialSnapshot.promptQueue.unshift({
          id: recoveredId,
          prompt: interruptedRun.prompt,
          priority: "normal",
          queuedAt: interruptedRun.startedAt,
        });
      }
    }
    initialSnapshot.state = "paused";
    initialSnapshot.pauseReason =
      interrupted.unknownOutcome.length > 0
        ? "unconfirmed_mutating_tool_outcome"
        : initialSnapshot.activeRun
          ? "interrupted_active_run"
          : "recovered_prompt_queue";
    initialSnapshot.activeRun = null;
    initialSnapshot.recentEvidence = [
      ...initialSnapshot.recentEvidence,
      ...interrupted.unknownOutcome.map((tool) => `unknown_outcome:${tool.tool}:${tool.toolCallId}`),
    ].slice(-20);
  }
  if (interrupted.retryable.length > 0) {
    initialSnapshot.recentEvidence = [
      ...initialSnapshot.recentEvidence,
      ...interrupted.retryable.map((tool) => `retryable_interrupted_tool:${tool.tool}:${tool.toolCallId}`),
    ].slice(-20);
  }

  const actor = new SessionActor({
    sessionId: host.sessionId,
    journal,
    initialSnapshot,
    snapshotEveryEvents: 1,
    executePrompt: async ({ prompt, signal }) => {
      const cancel = () => host.cancelActiveRun();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        host.addUserMessage(prompt);
        const outcome = await host.runDetailed();
        return {
          status:
            outcome.status === "succeeded"
              ? "completed"
              : outcome.status === "exhausted" || outcome.status === "paused"
                ? "paused"
                : outcome.status,
          text: outcome.text,
        };
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  });
  host.runtimeJournal = journal;
  host.sessionActor = actor;
  host.sessionActorId = host.sessionId;
  return actor;
}
