// ============================================================
// Agent 主循环：外层 transport 恢复 + 内层 turn 迭代（从 AgentLoop 抽出）
// ============================================================

import type { Message, RawToolCall, ToolCall, ToolDefinition } from "../types.js";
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
import type {
  DecisionRecord,
  ExecutionStrategyTier,
  FailureClassification,
  RecoveryState,
  RunOutcome,
  TaskCompletionStatus,
} from "../execution/types.js";
import { classifyFailure } from "../execution/failure-classifier.js";
import { formatModelCallFailure, isModelRetryTerminal } from "../providers/model-retry.js";
import type { ReflectionDecision } from "./tool-orchestrator.js";
import type { LlmChatResponse } from "../providers/llm-client.js";
import { findLastUserMessageContent } from "./system-prompt.js";
import type { UsageLedger } from "../usage-ledger.js";
import type { RunCheckpointStore } from "../runtime/run-checkpoint.js";
import type { ToolDispatcher } from "../tools/index.js";
import { RunEfficiencyGuard, type ProgressState, type RunEfficiencyOptions } from "./run-efficiency.js";
import type { ProjectProfile } from "../runtime/project-profile.js";
import { removeSyntheticMessage, upsertSyntheticMessage } from "./synthetic-messages.js";
import { repairHistory } from "../context-history-repair.js";
import { supersedeStaleObservations } from "../context-tool-hygiene.js";
import { resolveCostBudgetSignal } from "../cost-budget.js";
import {
  evaluateTimeBudgetState,
  formatTimeBudgetWrapUpMessage,
  resolveRunTimeBudgetMs,
} from "./time-budget.js";
import { assessTaskComplexity, DecisionLedger } from "./decision-engine.js";
import type { ToolExecutionEvidenceItem } from "../session/outcome-evidence.js";
import { formatTaskPlanMarkdown, isPlanRelevantToPrompt, loadWorkspaceTaskPlan } from "../plan/task-plan.js";
import {
  applyProviderUsage,
  distillSuccessfulBashPractices,
  isEmptyAssistantTurn,
  logTurnTelemetry,
  type TokenCounters,
  type TurnTelemetry,
} from "./loop-telemetry.js";
import {
  canWriteMidTurnCheckpoint,
  createThrottledSessionCheckpoint,
  noteMidTurnCheckpointSkipped,
  resolveCheckpointMinIntervalMs,
  saveCheckpointSafely,
} from "./loop-checkpoint.js";
import { handleAssistantStopGates } from "./loop-stop-gates.js";
import { executeToolBatchStep } from "./loop-tool-batch.js";

export {
  applyProviderUsage,
  distillSuccessfulBashPractices,
  isEmptyAssistantTurn,
  logTurnTelemetry,
  type TokenCounters,
  type TurnTelemetry,
} from "./loop-telemetry.js";
export {
  canWriteMidTurnCheckpoint,
  createThrottledSessionCheckpoint,
  resolveCheckpointMinIntervalMs,
} from "./loop-checkpoint.js";

export interface InnerLoopHost {
  messages: Message[];
  turnCount: number;
  sessionId: string;
  sessionLeaseToken?: string;
  maxIterations: number;
  iterationPolicy?: "fixed" | "continuous";
  maxModelTurns?: number;
  /** Shared across automatic provider/recovery reentry, renewed only for a user execution/resume. */
  iterationBudget?: { modelTurns: number; checkpointedTurns?: number; initialToolCalls?: number };
  /** Explicit user cancellation, not an operator pause's AbortSignal. */
  isCanceled?: () => boolean;
  /** Optional AbortSignal forwarded to tool execution for immediate cancellation. */
  signal?: AbortSignal;
  toolRepeatLimit: number;
  parseRetries: number;
  verificationCommand: string | null;
  counters: TokenCounters;
  compactionCount: number;
  toolCallTotal: number;
  toolFailureTotal: number;
  retryCountTotal: number;
  loggingFormat: "text" | "json";
  activeRunId?: string;

  compactor: ContextCompactor;
  pipeline: ToolPipeline;
  tools: ToolDefinition[];
  guardConfig: GuardConfig;
  channel: Channel | null;
  approvalGate: ApprovalGate;
  knowledgeAdapter: KnowledgeAgentAdapter;
  memoryStore: MemoryStore;
  workspaceDir: string;
  fileStateDir: string;
  ownedPaths?: string[];
  workflowRuntime: WorkflowRuntime;
  executionEventBus: ExecutionEventBus;
  recoveryController: RecoveryController;
  verifier: VerificationAgent;
  usageLedger?: UsageLedger;
  dispatchTool?: ToolDispatcher;
  recordRuntimeTool?: import("../agent/tool-orchestrator.js").ToolOrchestratorDeps["recordRuntimeTool"];
  checkpointStore?: RunCheckpointStore;
  initialProgressState?: ProgressState;
  /** Optional guard tuning for hosts that own their own iteration bounds (SDK/tests). */
  efficiencyOptions?: Partial<RunEfficiencyOptions>;
  deterministicVerificationAvailable?: boolean;
  requireWorkspaceMutation?: boolean;
  /** Hosts that own their own completion policy can turn the result evaluator off. */
  enforceResultEvaluation?: boolean;
  allowReasoningFallback?: boolean;
  projectProfile?: ProjectProfile;

  buildSystemPrompt: () => Promise<string>;
  chat: (systemPrompt: string, overrides?: Record<string, unknown>) => Promise<LlmChatResponse>;
  emit: (event: string, ...args: unknown[]) => void;
  runVerificationCommand: (cmd: string, runtime?: "native" | "wsl") => Promise<{ code: number; stdout: string; stderr: string }>;
  getRecoveryState: () => RecoveryState | null;
  reflectiveThink: (tc: ToolCall) => Promise<{ decision: ReflectionDecision; reason: string }>;
  checkAutoDream: () => Promise<void>;
  /** Stop hooks are fail-open. Absent runner means the turn ends normally. */
  runStopHook?: (input: {
    lastAssistantText: string;
    stopHookActive: boolean;
  }) => Promise<{ blocked?: boolean; reason?: string }>;
  /** Persist messages after a tool batch. Must not be awaited by the loop. */
  checkpointSession?: () => Promise<unknown>;
  /**
   * Directory for the mid-turn snapshot. Empty or relative values must not be
   * resolved against cwd. Falls back to fileStateDir when omitted.
   */
  checkpointStateDir?: string | null;
}

/**
 * Inner maxIterations loop: compact → prompt → chat → tools → verify.
 * Mutates host.messages / counters / turnCount in place.
 */
export type InnerLoopOutcome =
  | {
      status: "succeeded";
      text: string;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
      verificationEvidence?: string[];
    }
  | {
      status: "paused";
      text: string;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
      /** 本次暂停是模型诚实报告的阻塞，而不是被判定器驳回。 */
      honestBlocked?: boolean;
      evidenceTier?: string;
    }
  | {
      status: "exhausted";
      text: string;
      iterations: number;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
    };

export async function runInnerIterationLoop(host: InnerLoopHost): Promise<InnerLoopOutcome> {
  const toolSignatureCounts = new Map<string, number>();
  let stateEpoch = 0;
  const recentAttemptedTools: string[] = [];
  const efficiency = new RunEfficiencyGuard({ initialState: host.initialProgressState, ...host.efficiencyOptions });
  let autoCompactSuppressed = false;
  let compactionBudgetNotified = false;
  const checkpointStateDir = host.checkpointStateDir ?? host.fileStateDir;
  const checkpointScheduler =
    host.checkpointSession && canWriteMidTurnCheckpoint(checkpointStateDir)
      ? createThrottledSessionCheckpoint({
          minIntervalMs: resolveCheckpointMinIntervalMs(),
          save: () => host.checkpointSession!(),
        })
      : null;
  if (host.checkpointSession && !checkpointScheduler) noteMidTurnCheckpointSkipped(checkpointStateDir);
  let stopContinuations = 0;
  let selfCheckNudgesUsed = 0;
  const maxSelfCheckNudges = 1;
  let verificationGateNudgesUsed = 0;
  let lastVerificationGateMutationId: string | null = null;
  const maxVerificationGateNudges = 2;
  const toolEvidenceItems: ToolExecutionEvidenceItem[] = [];
  const initialTaskPrompt = findLastUserMessageContent(host.messages);
  const initialPlan = host.workspaceDir ? await loadWorkspaceTaskPlan(host.workspaceDir) : null;
  const initialPlanRelevant = Boolean(
    initialPlan && isPlanRelevantToPrompt(initialPlan, initialTaskPrompt),
  );
  const complexityProfile = assessTaskComplexity(initialTaskPrompt, {
    availableTools: host.tools.map((t) => t.name),
    hasActivePlan: initialPlanRelevant,
    sessionTurnCount: host.turnCount,
    requireWorkspaceMutation: host.requireWorkspaceMutation,
  });
  const decisionLedger = new DecisionLedger({
    goal: initialTaskPrompt,
    strategyTier: complexityProfile.strategyTier,
  });
  decisionLedger.recordDecision({
    turn: host.turnCount,
    stage: "understand",
    selectedAction: `评估任务复杂度并路由策略 (${complexityProfile.strategyTier})`,
    rationaleSummary: complexityProfile.rationale,
    expectedOutcome: `按 [${complexityProfile.recommendedStages.join(" -> ")}] 推进任务`,
    actualOutcome: `初始化策略=${complexityProfile.strategyTier}`,
    verificationStatus: "unverified",
    nextStep: "continue",
  });
  if (complexityProfile.conflictingConstraints.length > 0) {
    decisionLedger.recordDecision({
      turn: host.turnCount,
      stage: "analyze",
      selectedAction: "检测到冲突指令约束，优先遵循安全与只读边界",
      rationaleSummary: complexityProfile.conflictingConstraints.join("；"),
      expectedOutcome: "拒绝越权副作用操作并向用户明确说明冲突约束",
      actualOutcome: `冲突约束数=${complexityProfile.conflictingConstraints.length}`,
      verificationStatus: "unverified",
      nextStep: "request_user_input",
    });
  }
  const continuous = host.iterationPolicy === "continuous";
  const windowSize =
    Number.isFinite(host.maxIterations) && host.maxIterations >= 1 ? Math.floor(host.maxIterations) : 50;
  const hardTurnLimit =
    Number.isFinite(host.maxModelTurns) && host.maxModelTurns! >= 1 ? Math.floor(host.maxModelTurns!) : null;
  const budget = (host.iterationBudget ??= { modelTurns: 0 });
  budget.initialToolCalls ??= host.toolCallTotal;
  const runStartedAtMs = Date.now();
  const runTimeBudgetMs = resolveRunTimeBudgetMs();
  let timeWrapUpNotified = false;
  const throwIfCanceled = () => {
    if (!host.isCanceled?.()) return;
    host.recoveryController.completeRun("canceled");
    const error = new Error("Agent run canceled");
    error.name = "AgentRunCanceledError";
    throw error;
  };
  const checkpointBoundary = async () => {
    const state = efficiency.getProgressState();
    if (host.checkpointStore && host.usageLedger) {
      await saveCheckpointSafely(host, {
        sequence: host.turnCount,
        phase: state.phase,
        progressState: state,
        ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}),
        usage: host.usageLedger.snapshot(),
        toolMetrics: { calls: host.toolCallTotal, failures: host.toolFailureTotal, policyRedirects: 0 },
      });
    }
    if (host.checkpointSession && canWriteMidTurnCheckpoint(checkpointStateDir)) {
      try {
        await host.checkpointSession();
      } catch (error) {
        host.emit("checkpoint_failed", error instanceof Error ? error.message : String(error));
      }
    }
  };

  for (let i = 0; continuous || i < host.maxIterations; i++) {
    throwIfCanceled();
    const timeBudgetState = evaluateTimeBudgetState({
      startedAtMs: runStartedAtMs,
      budgetMs: runTimeBudgetMs,
    });
    if (timeBudgetState.stage === "exhausted") {
      host.recoveryController.pauseActiveRun();
      await checkpointBoundary();
      throwIfCanceled();
      host.emit("time_budget_exhausted", timeBudgetState);
      return {
        status: "paused",
        text: `墙钟时间预算暂停：已运行 ${Math.round(timeBudgetState.elapsedMs / 1000)}s，达到软上限，已保存检查点并安全暂停。`,
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      };
    }
    if (timeBudgetState.stage === "wrap_up" && !timeWrapUpNotified) {
      timeWrapUpNotified = true;
      const hasMutation = (efficiency.getProgressState().activeMutationPaths ?? []).some(
        (p) => Boolean(p && !p.startsWith("<")),
      );
      upsertSyntheticMessage(
        host.messages,
        "efficiency_recovery",
        formatTimeBudgetWrapUpMessage(timeBudgetState, hasMutation),
        "time-budget-wrap-up-v1",
      );
      host.emit("time_budget_wrap_up", timeBudgetState);
    }
    if (continuous && hardTurnLimit !== null && budget.modelTurns >= hardTurnLimit) {
      host.recoveryController.pauseActiveRun();
      await checkpointBoundary();
      throwIfCanceled();
      host.emit("model_turn_budget_exhausted", {
        modelTurns: budget.modelTurns,
        toolCalls: host.toolCallTotal - budget.initialToolCalls,
      });
      return {
        status: "paused",
        text: `模型轮次预算暂停：已完成 ${budget.modelTurns} 次模型响应、${host.toolCallTotal - budget.initialToolCalls} 次工具调用。任务未被标记失败；可用 /recover retry 续接下一执行窗口。`,
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      };
    }
    if (
      continuous &&
      budget.modelTurns > 0 &&
      budget.modelTurns % windowSize === 0 &&
      budget.checkpointedTurns !== budget.modelTurns
    ) {
      await checkpointBoundary();
      throwIfCanceled();
      budget.checkpointedTurns = budget.modelTurns;
      const progress = { modelTurns: budget.modelTurns, toolCalls: host.toolCallTotal - budget.initialToolCalls, windowSize };
      host.emit("iteration_window", progress);
      host.executionEventBus.emit({
        runId: host.activeRunId ?? `run_untracked_${host.turnCount}`,
        sessionId: host.sessionId,
        type: "iteration_window",
        status: "running",
        stage: "run",
        recoveryAction: "checkpoint_and_continue",
      });
    }
    host.turnCount++;
    const runId = host.activeRunId ?? `run_untracked_${host.turnCount}`;
    const attemptId = `attempt_${runId}_${host.turnCount}`;
    host.executionEventBus.startAttempt({ runId, sessionId: host.sessionId, attemptId });

    const lastUserMsg = findLastUserMessageContent(host.messages);
    const sideEffectLedger = efficiency.formatSideEffectLedger();
    if (sideEffectLedger) {
      upsertSyntheticMessage(host.messages, "run_side_effects", sideEffectLedger, "run-side-effects-v1");
    }
    const activeWorkspacePlan = host.workspaceDir ? await loadWorkspaceTaskPlan(host.workspaceDir) : null;
    const isPlanRelevant = Boolean(
      activeWorkspacePlan &&
        isPlanRelevantToPrompt(activeWorkspacePlan, initialTaskPrompt || lastUserMsg, { sessionId: host.sessionId }),
    );
    if (activeWorkspacePlan && isPlanRelevant) {
      upsertSyntheticMessage(
        host.messages,
        "plan_state",
        `<plan_state>\n${formatTaskPlanMarkdown(activeWorkspacePlan)}\n</plan_state>`,
        "workspace-plan-state-v1",
      );
    } else {
      removeSyntheticMessage(host.messages, "plan_state");
    }

    if (
      decisionLedger.getRecords().length > 1 &&
      (decisionLedger.getStrategyTier() !== "fast_path" || complexityProfile.conflictingConstraints.length > 0)
    ) {
      const ledgerBlock = decisionLedger.formatDecisionLedgerBlock(4);
      if (ledgerBlock) {
        upsertSyntheticMessage(host.messages, "decision_ledger", ledgerBlock, "decision-ledger-v1");
      }
    }

    {
      const { resolveAutoCompactConfig } = await import("../session/compact-auto.js");
      const autoCfg = resolveAutoCompactConfig();
      const needsCompaction =
        !autoCompactSuppressed && autoCfg.enabled && host.compactor.needsCompaction(host.messages);
      if (needsCompaction && efficiency.canCompact(host.turnCount)) {
        const beforeCount = host.messages.length;
        efficiency.recordCompaction(host.turnCount);
        console.error("\n📦 上下文压缩中...（" + beforeCount + " 条消息）");
        const compacted =
          process.env.QLING_COMPACT_RECENT_KEEP !== undefined && process.env.QLING_COMPACT_RECENT_KEEP !== ""
            ? await host.compactor.compactDetailed(host.messages, autoCfg.recentKeep)
            : await host.compactor.compactToBudget(host.messages);
        if (compacted.status === "failed") {
          autoCompactSuppressed = true;
          console.error("📦 压缩失败，保留原上下文并抑制本轮重试: " + compacted.reason);
          host.executionEventBus.emit({
            runId,
            sessionId: host.sessionId,
            attemptId,
            type: "compaction_failed",
            status: "failed",
            stage: "compaction",
            recoveryAction: "preserve_context",
          });
          host.emit("compaction_failed", { reason: compacted.reason, auto: true });
        } else if (compacted.status === "compacted") {
          const compactMetrics = compacted as { beforeTokens?: number; afterTokens?: number; recentKeep?: number };
          const beforeTokens = compactMetrics.beforeTokens;
          const afterTokens = compactMetrics.afterTokens;
          const negativeGain =
            typeof beforeTokens === "number" &&
            typeof afterTokens === "number" &&
            !host.compactor.shouldApplyCompaction(beforeTokens, afterTokens);
          if (negativeGain) {
            autoCompactSuppressed = true;
            console.error("📦 压缩净收益为负（" + beforeTokens + " → " + afterTokens + " tokens），已跳过以节省开销。\n");
            host.emit("compaction_suppressed", { reason: "negative_gain", auto: true });
          } else {
            host.messages.splice(0, host.messages.length, ...compacted.messages);
            host.compactionCount++;
            const afterCount = host.messages.length;
            const tokenNote =
              typeof beforeTokens === "number" && typeof afterTokens === "number"
                ? `（${beforeTokens} → ${afterTokens} tokens）`
                : "";
            console.error("📦 压缩完成 → " + afterCount + " 条消息" + tokenNote + "\n");
            host.emit("context_compacted", {
              beforeCount,
              afterCount,
              auto: true,
              ...(typeof beforeTokens === "number" ? { beforeTokens } : {}),
              ...(typeof afterTokens === "number" ? { afterTokens } : {}),
              ...(typeof compactMetrics.recentKeep === "number" ? { recentKeep: compactMetrics.recentKeep } : {}),
            });
          }
        }
      } else if (needsCompaction && !compactionBudgetNotified) {
        compactionBudgetNotified = true;
        console.error("📦 已达到自动压缩预算或冷却期，保留当前上下文。");
        host.emit("compaction_suppressed", { reason: "run_budget_or_cooldown", auto: true });
      }
    }

    const conflicts = host.compactor.scanConflicts(host.messages);
    if (conflicts.length > 0) console.error("⚠️ 检测到 " + conflicts.length + " 处指令冲突");
    const poison = host.compactor.scanPoison(host.messages);
    if (poison.length > 0) console.error("🚨 检测到 " + poison.length + " 处可能的提示注入");

    const systemPrompt = await host.buildSystemPrompt();
    {
      const repair = repairHistory(host.messages);
      if (repair.report.changed) {
        host.messages.splice(0, host.messages.length, ...repair.messages);
        host.emit("history_repair", repair.report);
      }
    }
    if (process.env.QLING_OBSERVATION_SUPERSEDE !== "0") {
      const superseded = supersedeStaleObservations(host.messages);
      if (superseded.changed) {
        host.emit("observation_supersede", {
          duplicates: superseded.duplicates,
          superseded: superseded.superseded,
        });
      }
    }
    if (process.env.QLING_FEATURES_WORKFLOW_RUNTIME === "true") {
      await host.workflowRuntime.updateContext(host.messages);
    }

    const costBudget = resolveCostBudgetSignal({
      promptTokens: host.counters.sessionPromptTokens,
      completionTokens: host.counters.sessionCompletionTokens,
    });
    if (costBudget.exhausted) {
      const text =
        `费用预算暂停：本轮估算模型费用 ¥${costBudget.estimatedCostCny.toFixed(3)}` +
        `，已达到继续执行阈值 ¥${costBudget.maxCostCny?.toFixed(2)}。` +
        "当前会话未追加新的模型调用；提高预算后可用 /recover retry 继续。";
      host.recoveryController.pauseActiveRun();
      host.emit("cost_budget_exhausted", {
        estimatedCostCny: costBudget.estimatedCostCny,
        maxCostCny: costBudget.maxCostCny,
      });
      host.executionEventBus.completeAttempt(runId, "recovering");
      return { status: "paused", text };
    }

    const response = await host.chat(systemPrompt);
    budget.modelTurns++;
    let { content, tool_calls, usage, reasoning_content } = response;
    const visibleFallback = host.allowReasoningFallback === false ? undefined : reasoning_content;
    if (!content?.trim() && visibleFallback?.trim() && (!tool_calls || tool_calls.length === 0)) {
      content = visibleFallback.trim();
    }
    host.counters = applyProviderUsage(host.counters, usage, host.usageLedger);
    const emptyAssistantTurn = isEmptyAssistantTurn(content, tool_calls, visibleFallback);
    if (!emptyAssistantTurn) {
      host.messages.push({
        role: "assistant",
        content,
        tool_calls,
        ...(reasoning_content !== undefined ? { reasoning_content } : {}),
      });
    }
    if (!response.streamed && tool_calls && tool_calls.length > 0 && content?.trim()) {
      host.emit("thinking", content);
    }

    if (!tool_calls || tool_calls.length === 0) {
      const stopResult = await handleAssistantStopGates({
        host,
        runId,
        attemptId,
        iterationIndex: i,
        continuous,
        initialTaskPrompt,
        lastUserMsg,
        content,
        emptyAssistantTurn,
        efficiency,
        decisionLedger,
        toolEvidenceItems,
        activeWorkspacePlan,
        isPlanRelevant,
        stopContinuations,
        selfCheckNudgesUsed,
        maxSelfCheckNudges,
        verificationGateNudgesUsed,
        lastVerificationGateMutationId,
        maxVerificationGateNudges,
      });
      if (stopResult.kind === "return") return stopResult.outcome;
      stopContinuations = stopResult.stopContinuations;
      selfCheckNudgesUsed = stopResult.selfCheckNudgesUsed;
      verificationGateNudgesUsed = stopResult.verificationGateNudgesUsed;
      lastVerificationGateMutationId = stopResult.lastVerificationGateMutationId;
      continue;
    }

    const batchResult = await executeToolBatchStep({
      host,
      runId,
      attemptId,
      toolCalls: tool_calls as RawToolCall[],
      content,
      lastUserMsg,
      toolSignatureCounts,
      stateEpoch,
      recentAttemptedTools,
      efficiency,
      decisionLedger,
      toolEvidenceItems,
      activeWorkspacePlan,
      checkpointScheduler,
    });
    if (batchResult.kind === "return") return batchResult.outcome;
    stateEpoch = batchResult.stateEpoch;
    if (batchResult.kind === "continue") continue;
  }

  return {
    status: "exhausted",
    text: "⚠️ 达到最大迭代次数，任务未完成。",
    iterations: host.maxIterations,
    completionStatus: "incomplete",
    strategyTier: decisionLedger.getStrategyTier(),
    decisionLedger: decisionLedger.getRecords(),
  };
}

export interface OuterLoopHost {
  sessionId: string;
  activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  messages: Message[];
  executionEventBus: ExecutionEventBus;
  recoveryController: RecoveryController;
  emit: (event: string, ...args: unknown[]) => void;
  getRecoveryState: () => RecoveryState | null;
  formatRecoveryPause: (reason: string, next: string) => string;
  applyRecoveryStrategy: (failure: FailureClassification, strategy?: string) => Promise<void>;
  executeInner: () => Promise<InnerLoopOutcome>;
  isCanceled?: () => boolean;
  providerRetryLimit?: number;
  sleep?: (delayMs: number) => Promise<void>;
  onProviderRetry?: () => void;
  /** Persist completed tool results before a terminal model failure. */
  checkpointSession?: () => Promise<unknown>;
  setActiveRun: (
    run: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null,
  ) => void;
}

/**
 * Outer loop: start run, handle provider transport retries + recovery strategy.
 */
export async function runOuterAgentLoop(host: OuterLoopHost): Promise<RunOutcome> {
  const recoveryState = host.getRecoveryState();
  const resumable = host.activeRun && recoveryState?.status === "recovering";
  const originalTask = resumable
    ? host.activeRun!.originalTask
    : findLastUserMessageContent(host.messages);
  const runId = resumable
    ? host.activeRun!.runId
    : `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  if (!resumable) {
    host.setActiveRun({
      runId,
      sessionId: host.sessionId,
      originalTask,
      startedAt: Date.now(),
    });
    host.recoveryController.startRun({ runId, sessionId: host.sessionId, originalTask });
  }
  host.executionEventBus.startRun({ runId, sessionId: host.sessionId });

  let transportAttempts = 0;
  while (true) {
    try {
      const response = await host.executeInner();
      if (response.status === "paused") {
        return {
          status: "paused",
          runId,
          text: response.text,
          recovery: host.getRecoveryState(),
          ...(response.completionStatus ? { completionStatus: response.completionStatus } : {}),
          ...(response.strategyTier ? { strategyTier: response.strategyTier } : {}),
          ...(response.decisionLedger ? { decisionLedger: response.decisionLedger } : {}),
        };
      }
      if (host.getRecoveryState()?.status === "paused") {
        host.executionEventBus.completeAttempt(runId, "recovering");
        return {
          status: "paused",
          runId,
          text: host.formatRecoveryPause("run paused by operator", "使用 /recover retry 继续"),
          recovery: host.getRecoveryState(),
        };
      }
      if (host.isCanceled?.()) {
        host.executionEventBus.completeAttempt(runId, "canceled");
        host.executionEventBus.completeRun(runId, "canceled");
        host.recoveryController.completeRun("canceled");
        host.setActiveRun(null);
        return { status: "canceled", runId, text: "Agent run canceled", reason: "user_canceled" };
      }
      if (response.status === "exhausted") {
        host.executionEventBus.completeAttempt(runId, "exhausted");
        host.executionEventBus.completeRun(runId, "exhausted");
        host.recoveryController.completeRun("exhausted");
        host.setActiveRun(null);
        return { ...response, runId };
      }
      host.executionEventBus.completeRun(runId, "succeeded");
      host.recoveryController.completeRun("succeeded");
      host.setActiveRun(null);
      return {
        status: "succeeded",
        runId,
        text: response.text,
        ...(response.completionStatus ? { completionStatus: response.completionStatus } : {}),
        ...(response.strategyTier ? { strategyTier: response.strategyTier } : {}),
        ...(response.decisionLedger ? { decisionLedger: response.decisionLedger } : {}),
        ...(response.verificationEvidence ? { verificationEvidence: response.verificationEvidence } : {}),
      };
    } catch (error) {
      if (host.getRecoveryState()?.status === "paused") {
        host.executionEventBus.completeAttempt(runId, "recovering");
        return {
          status: "paused",
          runId,
          text: host.formatRecoveryPause("run paused by operator", "使用 /recover retry 继续"),
          recovery: host.getRecoveryState(),
        };
      }
      if (host.isCanceled?.()) {
        host.executionEventBus.completeAttempt(runId, "canceled");
        host.executionEventBus.completeRun(runId, "canceled");
        host.recoveryController.completeRun("canceled");
        host.setActiveRun(null);
        return { status: "canceled", runId, text: "Agent run canceled", reason: "user_canceled" };
      }
      host.executionEventBus.completeAttempt(runId, "failed");
      const failure = classifyFailure(error, { provider: true });
      if (isModelRetryTerminal(error)) {
        host.executionEventBus.emit({
          runId,
          sessionId: host.sessionId,
          type: "failure",
          status: "failed",
          stage: "provider",
          category: failure.category,
          fingerprint: failure.fingerprint,
          recoveryAction: "checkpoint_and_fail",
        });
        host.executionEventBus.completeRun(runId, "failed");
        host.recoveryController.completeRun("failed");
        host.setActiveRun(null);
        let saved = false;
        if (host.checkpointSession) {
          try {
            await host.checkpointSession();
            saved = true;
          } catch (checkpointError) {
            console.warn(
              `[model-retry] 会话保存失败: ${checkpointError instanceof Error ? checkpointError.message : "unknown"}`,
            );
          }
        }
        return {
          status: "failed",
          runId,
          text: formatModelCallFailure(error, host.sessionId, saved),
          failure,
        };
      }
      const providerRetryLimit = Math.max(0, host.providerRetryLimit ?? 3);
      if (failure.category === "provider_transient" && transportAttempts < providerRetryLimit) {
        transportAttempts++;
        host.onProviderRetry?.();
        const retryAfter =
          typeof error === "object" && error !== null && "retryAfterMs" in error
            ? Number((error as { retryAfterMs?: unknown }).retryAfterMs)
            : 0;
        const delay = Math.max(
          Number.isFinite(retryAfter) ? retryAfter : 0,
          Math.min(4_000, 250 * 2 ** (transportAttempts - 1)) + Math.floor(Math.random() * 100),
        );
        host.executionEventBus.emit({
          runId,
          sessionId: host.sessionId,
          type: "recovery_started",
          status: "recovering",
          stage: "provider",
          category: failure.category,
          fingerprint: failure.fingerprint,
          recoveryAction: "transport_retry",
        });
        host.emit("repair", failure.message, "provider transport retry", transportAttempts);
        await (host.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delay);
        continue;
      }
      if (failure.category === "provider_transient") {
        host.executionEventBus.completeRun(runId, "failed");
        host.recoveryController.completeRun("failed");
        host.setActiveRun(null);
        return { status: "failed", runId, text: failure.message, failure };
      }
      const decision = host.recoveryController.recordFailure(failure, {});
      const state = host.recoveryController.getRecoveryState();
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        type: "failure",
        status: decision.action === "pause" ? "paused" : "recovering",
        stage: "agent",
        category: decision.category,
        fingerprint: failure.fingerprint,
        recoveryAction: decision.recommendedStrategy ?? decision.action,
      });
      host.emit("recovery_paused", state, decision);
      if (decision.action === "pause") {
        return {
          status: "paused",
          runId,
          text: host.formatRecoveryPause(failure.message, decision.reason),
          recovery: state,
        };
      }
      if (decision.action === "fail") {
        host.executionEventBus.completeRun(runId, "failed");
        host.recoveryController.completeRun("failed");
        host.setActiveRun(null);
        return { status: "failed", runId, text: failure.message, failure };
      }
      await host.applyRecoveryStrategy(failure, decision.recommendedStrategy);
      host.emit(
        "repair",
        failure.message,
        decision.recommendedStrategy ?? decision.reason,
        state.strategyAttempts,
      );
      continue;
    }
  }
}
