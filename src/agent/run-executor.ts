// ============================================================
// AgentLoop 单轮运行执行器（Checkpoint 恢复 + 后台任务结算 + InnerLoopHost 装配）
// ============================================================

import type { AgentConfig, Message, ToolCall } from "../types.js";
import type { ToolPipeline } from "../pipeline/hooks.js";
import type { GuardConfig } from "../config.js";
import type { Channel } from "../channels/types.js";
import type { ApprovalGate } from "../guard/approval.js";
import type { KnowledgeAgentAdapter } from "../knowledge-agent.js";
import type { MemoryStore } from "../memory.js";
import type { WorkflowRuntime } from "../workflow-runtime.js";
import type { ContextCompactor } from "../context-compactor.js";
import type { VerificationAgent } from "../pipeline/verification.js";
import type { ExecutionEventBus } from "../execution/event-bus.js";
import type { RecoveryController } from "../execution/recovery-controller.js";
import type { RecoveryState } from "../execution/types.js";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { RuntimeServices } from "../runtime-services.js";
import type { RuntimeEventJournal } from "../runtime/event-journal.js";
import type { SessionLease } from "../runtime/session-lease.js";
import type { RuntimeToolCallRecord } from "../runtime/types.js";
import type { UsageLedger } from "../usage-ledger.js";
import type { JsonHookRunner } from "../hooks/json-hooks.js";
import type { TokenUsageSource } from "../token-usage.js";
import type { LlmChatResponse } from "../providers/llm-client.js";
import type { ReflectionDecision } from "./tool-orchestrator.js";
import {
  canWriteMidTurnCheckpoint,
  runInnerIterationLoop,
  type InnerLoopHost,
  type InnerLoopOutcome,
  type TokenCounters,
} from "./main-loop.js";

export interface RunExecutorHost {
  initPromise: Promise<void>;
  killSwitch: KillSwitchController;
  config: AgentConfig;
  runtimeRootDir: string;
  requestedFileStateDir: string;
  sessionId: string;
  sessionLease: SessionLease | null;
  activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  messages: Message[];
  turnCount: number;
  sessionTokens: number;
  sessionPromptTokens: number;
  sessionCompletionTokens: number;
  tokenUsageSource: TokenUsageSource;
  compactionCount: number;
  toolCallTotal: number;
  toolFailureTotal: number;
  retryCountTotal: number;
  loggingConfig: NonNullable<AgentConfig["logging"]>;
  runCanceledByUser: boolean;
  runAbortController: AbortController | null;
  verificationCommand: string | null;
  compactor: ContextCompactor;
  pipeline: ToolPipeline;
  guardConfig: GuardConfig;
  channel: Channel | null;
  approvalGate: ApprovalGate;
  knowledgeAdapter: KnowledgeAgentAdapter;
  memoryStore: MemoryStore;
  workflowRuntime: WorkflowRuntime;
  executionEventBus: ExecutionEventBus;
  recoveryController: RecoveryController;
  verifier: VerificationAgent;
  usageLedger: UsageLedger;
  runtimeServices: RuntimeServices;
  runtimeJournal: RuntimeEventJournal | null;
  jsonHookRunner: JsonHookRunner | null;
  lastStrategyTier?: string;
  lastCompletionStatus?: string;

  emit(event: string, ...args: unknown[]): void;
  runVerificationCommand(cmd: string, runtime?: "native" | "wsl"): Promise<{ code: number; stdout: string; stderr: string }>;
  getRecoveryState(): RecoveryState | null;
  checkpointSession(): Promise<unknown>;
}

export interface RunExecutorOps {
  buildSystemPrompt(): Promise<string>;
  chat(systemPrompt: string, overrides?: Record<string, unknown>): Promise<LlmChatResponse>;
  reflectiveThink(tc: ToolCall): Promise<{ decision: ReflectionDecision; reason: string }>;
  checkAutoDream(): Promise<void>;
}

export async function executeAgentRunInternal(
  hostObj: RunExecutorHost,
  ops: RunExecutorOps,
  iterationBudget?: InnerLoopHost["iterationBudget"],
): Promise<InnerLoopOutcome> {
  await hostObj.initPromise;
  if (hostObj.killSwitch.isActive()) {
    return {
      status: "paused",
      text: "[KILL_SWITCH_ACTIVE] 执行已被全局急停开关中止。",
    };
  }
  const workspaceDir = hostObj.config.runtime?.workspaceDir || process.cwd();
  const checkpointStore = hostObj.activeRun
    ? new (await import("../runtime/run-checkpoint.js")).RunCheckpointStore({
        stateDir: hostObj.config.runtime?.fileStateDir ?? hostObj.runtimeRootDir,
        workspaceDir,
        runId: hostObj.activeRun.runId,
      })
    : undefined;
  const restoredCheckpoint = (await checkpointStore?.loadLatest()) ?? null;
  let restoredProgressState = restoredCheckpoint?.progressState;
  let checkpointUnknownOutcome: string[] | null = null;
  const backgroundModule = await import("../runtime/background-tasks.js");
  const backgroundRegistry = backgroundModule.getBackgroundTaskRegistry(hostObj.runtimeRootDir);
  const backgroundOwner = {
    workspaceDir,
    sessionId: hostObj.sessionId,
    leaseToken: hostObj.sessionLease?.token,
  };
  const ownedBackgroundTasks = backgroundRegistry.listUnsettledOwned(backgroundOwner);
  const durablyReconciled = new Set(restoredProgressState?.reconciledSideEffectIds ?? []);
  for (const task of ownedBackgroundTasks) {
    if (
      task.status !== "reconciliation_pending" ||
      !durablyReconciled.has(task.taskId) ||
      !restoredProgressState?.activeMutationId
    ) {
      continue;
    }
    try {
      backgroundRegistry.completeUnknownOutcomeReconciliation(task.taskId, backgroundOwner);
    } catch {
      /* keep it pending below so the operator can retry idempotently */
    }
  }
  const backgroundUnknownOutcomeIds = ownedBackgroundTasks
    .filter((task) => {
      const current = backgroundRegistry.get(task.taskId);
      return (
        current?.accountingStatus !== "settled" ||
        current?.status === "running" ||
        current?.status === "unknown_outcome" ||
        current?.status === "reconciliation_pending"
      );
    })
    .map((task) => task.taskId);
  if (restoredCheckpoint) {
    const assessment = await checkpointStore!.assessWorkspace(restoredCheckpoint);
    hostObj.turnCount = Math.max(hostObj.turnCount, restoredCheckpoint.sequence);
    hostObj.sessionPromptTokens = Math.max(
      hostObj.sessionPromptTokens,
      restoredCheckpoint.usage.promptTokens,
    );
    hostObj.sessionCompletionTokens = Math.max(
      hostObj.sessionCompletionTokens,
      restoredCheckpoint.usage.completionTokens,
    );
    hostObj.sessionTokens = Math.max(hostObj.sessionTokens, restoredCheckpoint.usage.totalTokens);
    hostObj.toolCallTotal = Math.max(hostObj.toolCallTotal, restoredCheckpoint.toolMetrics.calls);
    hostObj.toolFailureTotal = Math.max(
      hostObj.toolFailureTotal,
      restoredCheckpoint.toolMetrics.failures,
    );
    hostObj.emit(assessment.consistent ? "checkpoint_restored" : "checkpoint_unknown_outcome", {
      sequence: restoredCheckpoint.sequence,
      mismatches: assessment.mismatches,
    });
    if (!assessment.consistent) checkpointUnknownOutcome = assessment.mismatches;
    if (!assessment.consistent && restoredProgressState) {
      restoredProgressState = {
        ...restoredProgressState,
        phase: "repair",
        latestVerificationVerdict: "blocked",
        recoveryEpisode: restoredProgressState.recoveryEpisode
          ? { ...restoredProgressState.recoveryEpisode, phase: "repair", reason: "request_timeout" }
          : undefined,
      };
    }
  }
  if (backgroundUnknownOutcomeIds.length > 0) {
    const initial = restoredProgressState ?? {
      sequence: restoredCheckpoint?.sequence ?? 0,
      phase: "explore" as const,
    };
    restoredProgressState = {
      ...initial,
      pendingSideEffectIds: [
        ...new Set([...(initial.pendingSideEffectIds ?? []), ...backgroundUnknownOutcomeIds]),
      ].sort(),
    };
  }
  if (checkpointUnknownOutcome) {
    if (checkpointStore && restoredCheckpoint) {
      const activeMutationId =
        restoredProgressState?.activeMutationId ??
        restoredCheckpoint.recoveryEpisode?.mutationId ??
        `unknown-outcome-${hostObj.activeRun?.runId ?? "run"}`;
      const blockedIdentity = await (
        await import("../runtime/project-profile.js")
      ).resolveProjectProfileIdentity(workspaceDir);
      const activeMutationWorkspaceFingerprint = `${blockedIdentity.revision}:${blockedIdentity.dirtyFingerprint}`;
      const blockedProgressState = {
        sequence: restoredCheckpoint.sequence + 1,
        phase: "repair" as const,
        activeRootCauseId: restoredProgressState?.activeRootCauseId,
        activeMutationId,
        activeMutationWorkspaceFingerprint,
        latestVerificationVerdict: "blocked" as const,
        pendingSideEffectIds: restoredProgressState?.pendingSideEffectIds ?? backgroundUnknownOutcomeIds,
      };
      await checkpointStore.replaceWithBlockedBaseline(
        {
          sequence: blockedProgressState.sequence,
          phase: "repair",
          progressState: blockedProgressState,
          usage: restoredCheckpoint.usage,
          toolMetrics: restoredCheckpoint.toolMetrics,
          latestVerification: {
            verdict: "blocked",
            fingerprint: `unknown_outcome:${checkpointUnknownOutcome.join("|")}`,
          },
        },
        `workspace mismatch: ${checkpointUnknownOutcome.join(", ")}`,
      );
    }
    hostObj.recoveryController.pauseActiveRun();
    return {
      status: "paused",
      text: `恢复暂停：checkpoint 后工作区状态发生变化（${checkpointUnknownOutcome.join(", ")}），写操作结果为 unknown_outcome。请确认工作区或重新验证后再继续。`,
    };
  }
  const projectProfile = await (
    await import("../runtime/project-profile.js")
  ).inspectProjectProfileCached({
    workspaceDir,
    requestedRuntime: (process.env.QLING_CODE_RUNTIME as "auto" | "native" | "wsl" | undefined) ?? "auto",
  });
  const counters: TokenCounters = {
    sessionTokens: hostObj.sessionTokens,
    sessionPromptTokens: hostObj.sessionPromptTokens,
    sessionCompletionTokens: hostObj.sessionCompletionTokens,
    tokenUsageSource: hostObj.tokenUsageSource,
  };
  const host: InnerLoopHost = {
    messages: hostObj.messages,
    turnCount: hostObj.turnCount,
    sessionId: hostObj.sessionId,
    sessionLeaseToken: hostObj.sessionLease?.token,
    maxIterations: hostObj.config.maxIterations,
    iterationPolicy: hostObj.config.iterationPolicy,
    maxModelTurns: hostObj.config.maxModelTurns,
    iterationBudget,
    isCanceled: () => hostObj.runCanceledByUser,
    signal: hostObj.runAbortController?.signal,
    toolRepeatLimit: Math.max(1, hostObj.config.runtime?.toolRepeatLimit ?? 6),
    parseRetries: hostObj.config.runtime?.parseRetries ?? 0,
    verificationCommand: hostObj.verificationCommand,
    counters,
    compactionCount: hostObj.compactionCount,
    toolCallTotal: hostObj.toolCallTotal,
    toolFailureTotal: hostObj.toolFailureTotal,
    retryCountTotal: hostObj.retryCountTotal,
    loggingFormat: hostObj.loggingConfig.format as "text" | "json",
    activeRunId: hostObj.activeRun?.runId,
    compactor: hostObj.compactor,
    pipeline: hostObj.pipeline,
    tools: hostObj.config.tools,
    guardConfig: hostObj.guardConfig,
    enforceResultEvaluation: hostObj.config.enforceResultEvaluation,
    allowReasoningFallback: hostObj.config.allowReasoningFallback,
    channel: hostObj.channel,
    approvalGate: hostObj.approvalGate,
    knowledgeAdapter: hostObj.knowledgeAdapter,
    memoryStore: hostObj.memoryStore,
    workspaceDir,
    fileStateDir: hostObj.runtimeRootDir,
    ownedPaths: hostObj.config.runtime?.ownedPaths,
    workflowRuntime: hostObj.workflowRuntime,
    executionEventBus: hostObj.executionEventBus,
    recoveryController: hostObj.recoveryController,
    verifier: hostObj.verifier,
    usageLedger: hostObj.usageLedger,
    dispatchTool: hostObj.runtimeServices.dispatchTool,
    recordRuntimeTool: hostObj.runtimeJournal
      ? (record: RuntimeToolCallRecord) => hostObj.runtimeJournal!.recordToolCall(record)
      : undefined,
    checkpointStore,
    initialProgressState:
      restoredProgressState ??
      (restoredCheckpoint
        ? {
            sequence: restoredCheckpoint.sequence,
            phase: restoredCheckpoint.phase,
            activeRootCauseId: restoredCheckpoint.recoveryEpisode?.rootCauseId,
            activeMutationId: restoredCheckpoint.recoveryEpisode?.mutationId,
            latestVerificationVerdict: "blocked",
            recoveryEpisode: restoredCheckpoint.recoveryEpisode,
          }
        : undefined),
    deterministicVerificationAvailable: Boolean(
      hostObj.verificationCommand || projectProfile.testCommands.length > 0,
    ),
    requireWorkspaceMutation: /^(?:1|true|yes|on)$/i.test(
      String(process.env.QLING_REQUIRE_WORKSPACE_MUTATION ?? ""),
    ),
    projectProfile,
    buildSystemPrompt: () => ops.buildSystemPrompt(),
    chat: async (systemPrompt: string, overrides?: Record<string, unknown>) => {
      try {
        return await ops.chat(systemPrompt, overrides ?? {});
      } finally {
        host.retryCountTotal = hostObj.retryCountTotal;
      }
    },
    emit: (event: string, ...args: unknown[]) => hostObj.emit(event, ...args),
    runVerificationCommand: (cmd: string, runtime?: "native" | "wsl") =>
      hostObj.runVerificationCommand(cmd, runtime),
    getRecoveryState: () => hostObj.getRecoveryState(),
    reflectiveThink: (tc: ToolCall) => ops.reflectiveThink(tc),
    checkAutoDream: () => ops.checkAutoDream(),
    runStopHook: (input: { lastAssistantText: string; stopHookActive: boolean }) => {
      if (!hostObj.jsonHookRunner) return Promise.resolve({ blocked: false });
      return hostObj.jsonHookRunner.runStop(input);
    },
    checkpointStateDir: hostObj.requestedFileStateDir,
    checkpointSession: () => {
      if (!canWriteMidTurnCheckpoint(hostObj.requestedFileStateDir)) {
        return Promise.resolve(undefined);
      }
      syncCounters();
      return hostObj.checkpointSession();
    },
  };
  const syncCounters = () => {
    hostObj.turnCount = host.turnCount;
    hostObj.sessionTokens = host.counters.sessionTokens;
    hostObj.sessionPromptTokens = host.counters.sessionPromptTokens;
    hostObj.sessionCompletionTokens = host.counters.sessionCompletionTokens;
    hostObj.tokenUsageSource = host.counters.tokenUsageSource;
    hostObj.compactionCount = host.compactionCount;
    hostObj.toolCallTotal = host.toolCallTotal;
    hostObj.toolFailureTotal = host.toolFailureTotal;
  };
  try {
    const outcome = await runInnerIterationLoop(host);
    if (outcome.strategyTier) hostObj.lastStrategyTier = outcome.strategyTier;
    if (outcome.completionStatus) hostObj.lastCompletionStatus = outcome.completionStatus;
    return outcome;
  } finally {
    syncCounters();
  }
}
