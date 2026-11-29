// ============================================================
// Agent 主循环：外层 transport 恢复 + 内层 turn 迭代（从 AgentLoop 抽出）
// ============================================================

import path from "node:path";
import {
  resolveRoundTokenUsage,
  type ChatUsage,
  type TokenUsageSource,
} from "../token-usage.js";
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
  FailureCategory,
  FailureClassification,
  RecoveryState,
  RunOutcome,
  TaskCompletionStatus,
} from "../execution/types.js";
import { classifyFailure } from "../execution/failure-classifier.js";
import { formatModelCallFailure, isModelRetryTerminal } from "../providers/model-retry.js";
import {
  executePreparedTools,
  fingerprintToolAction,
  prepareToolCalls,
  type ReflectionDecision,
} from "./tool-orchestrator.js";
import { requiresProjectVerificationForPaths, runWriteToolVerification } from "../execution/verification-loop.js";
import type { LlmChatResponse } from "../providers/llm-client.js";
import { assertSessionLeaseToken } from "../runtime/session-lease.js";
import { findLastUserMessageContent } from "./system-prompt.js";
import type { UsageLedger } from "../usage-ledger.js";
import type { RunCheckpoint, RunCheckpointStore } from "../runtime/run-checkpoint.js";
import type { ToolDispatcher } from "../tools/index.js";
import { RunEfficiencyGuard, type EfficiencySignal, type RunEfficiencyOptions } from "./run-efficiency.js";
import type { ProgressState } from "./run-efficiency.js";
import type { ProjectProfile } from "../runtime/project-profile.js";
import { removeSyntheticMessage, upsertSyntheticMessage } from "./synthetic-messages.js";
import { repairHistory } from "../context-history-repair.js";
import { supersedeStaleObservations } from "../context-tool-hygiene.js";
import { buildFactLedger, unresolvedVerifications } from "../context-compactor.js";
import { resolveCostBudgetSignal } from "../cost-budget.js";
import { stopHookMaxContinuations } from "../hooks/json-hooks.js";
import {
  assessTaskComplexity,
  analyzeStallAndStrategyShift,
  DecisionLedger,
} from "./decision-engine.js";
import {
  classifyTaskDomain,
  evaluateTaskResult,
  hasHonestPartialOrBlockedReport,
  type ToolExecutionEvidenceItem,
} from "../session/outcome-evidence.js";
import { formatTaskPlanMarkdown, isPlanRelevantToPrompt, loadWorkspaceTaskPlan } from "../plan/task-plan.js";
import { loadWorkspaceTodoState } from "../tools/todo.js";

export interface TurnTelemetry {
  turn: number;
  toolCalls: number;
  toolFailures: number;
}

export interface TokenCounters {
  sessionTokens: number;
  sessionPromptTokens: number;
  sessionCompletionTokens: number;
  tokenUsageSource: TokenUsageSource;
}

/**
 * 对照 grok-build `WireErrorType::EmptyResponse`：模型既没有文本、也没有工具调用，
 * 属于可恢复的空响应，不能当成成功并继续空转。
 */
export function isEmptyAssistantTurn(
  content: string | null | undefined,
  toolCalls: RawToolCall[] | null | undefined,
  reasoningContent?: string | null | undefined,
): boolean {
  const hasContent = Boolean(String(content ?? "").trim());
  const hasReasoning = Boolean(String(reasoningContent ?? "").trim());
  const hasTools = Boolean(toolCalls && toolCalls.length > 0);
  return !hasContent && !hasReasoning && !hasTools;
}

export function applyProviderUsage(
  counters: TokenCounters,
  usage: ChatUsage | undefined,
  ledger?: UsageLedger
): TokenCounters {
  const tokenUsage = resolveRoundTokenUsage(usage);
  if (tokenUsage.source !== "provider") {
    ledger?.markIncomplete("provider_usage_missing");
    return counters;
  }
  ledger?.record({
    promptTokens: tokenUsage.promptTokens,
    completionTokens: tokenUsage.completionTokens,
  });
  return {
    sessionTokens: counters.sessionTokens + tokenUsage.tokens,
    sessionPromptTokens: counters.sessionPromptTokens + tokenUsage.promptTokens,
    sessionCompletionTokens: counters.sessionCompletionTokens + tokenUsage.completionTokens,
    tokenUsageSource: "provider",
  };
}

export function logTurnTelemetry(
  metrics: TurnTelemetry,
  totals: {
    toolCallTotal: number;
    toolFailureTotal: number;
    compactionCount: number;
    retryCountTotal: number;
    format: "text" | "json";
  }
): { toolCallTotal: number; toolFailureTotal: number } {
  const toolCallTotal = totals.toolCallTotal + metrics.toolCalls;
  const toolFailureTotal = totals.toolFailureTotal + metrics.toolFailures;
  const turnFailureRate =
    metrics.toolCalls === 0 ? 0 : Math.round((metrics.toolFailures / metrics.toolCalls) * 100);
  const totalFailureRate =
    toolCallTotal === 0 ? 0 : Math.round((toolFailureTotal / toolCallTotal) * 100);

  if (totals.format === "json") {
    console.error(
      JSON.stringify({
        type: "observability",
        turn: metrics.turn,
        toolCalls: metrics.toolCalls,
        turnFailureRate,
        totalFailureRate,
        compactions: totals.compactionCount,
        retries: totals.retryCountTotal,
      })
    );
  } else {
    console.error(
      "📊 [Obs] turn=" +
        metrics.turn +
        " tools=" +
        metrics.toolCalls +
        " turnFailRate=" +
        turnFailureRate +
        "% totalFailRate=" +
        totalFailureRate +
        "% compactions=" +
        totals.compactionCount +
        " retries=" +
        totals.retryCountTotal
    );
  }
  return { toolCallTotal, toolFailureTotal };
}

function toolMessageIsError(messages: Message[], toolCallId: string): boolean {
  for (const m of messages) {
    if (m.tool_call_id !== toolCallId || m.role !== "tool") continue;
    try {
      return Boolean(JSON.parse(m.content!).is_error);
    } catch {
      return false;
    }
  }
  return false;
}

export function distillSuccessfulBashPractices(
  preparedCalls: Array<{ call: ToolCall; immediateResult?: { is_error?: boolean } }>,
  messages: Message[],
  memoryStore: MemoryStore
): void {
  const hasError = preparedCalls.some(
    (p) =>
      Boolean(p.immediateResult?.is_error) ||
      (p.call.id ? toolMessageIsError(messages, p.call.id) : false)
  );
  if (hasError) return;

  const successfulCmds = preparedCalls
    .filter((p) => p.call.name === "bash")
    .map((p) => {
      const args = p.call.arguments as { cmd?: string; command?: string };
      return args.cmd || args.command;
    })
    .filter((cmd): cmd is string => Boolean(cmd));

  if (successfulCmds.length === 0) return;

  const lastUserMsg = findLastUserMessageContent(messages);
  if (
    /\bcomputer[\s_-]*use\b/i.test(lastUserMsg) ||
    preparedCalls.some((p) => p.call.name === "computer_use")
  ) {
    return;
  }
  const files = preparedCalls
    .map((p) => {
      const args = p.call.arguments as { path?: string; file?: string };
      return args.path || args.file;
    })
    .filter((f): f is string => Boolean(f));

  memoryStore.addPractice(lastUserMsg.slice(0, 100), successfulCmds, files);
  console.error(`✨ [认知] 已将 ${successfulCmds.length} 条成功指令蒸馏为最佳实践`);
}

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

const checkpointSkipNoted = { done: false };

/** Absolute state dirs only. Empty/relative input is not joined onto process.cwd(). */
export function canWriteMidTurnCheckpoint(stateDir: string | null | undefined): boolean {
  if (typeof stateDir !== "string") return false;
  const trimmed = stateDir.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return false;
  return true;
}

function noteMidTurnCheckpointSkipped(stateDir: string | null | undefined): void {
  if (checkpointSkipNoted.done) return;
  checkpointSkipNoted.done = true;
  const shown = stateDir === undefined ? "<unset>" : JSON.stringify(stateDir);
  console.debug(`[checkpoint] skip mid-turn snapshot; stateDir is not an absolute directory (${shown})`);
}

const checkpointWarningState = { warned: false };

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

async function saveCheckpointSafely(
  host: InnerLoopHost,
  input: Omit<RunCheckpoint, "workspaceDiffArtifact" | "workspaceDiffFingerprint" | "workspaceCaptureAvailable" | "workspaceCaptureError" | "repositoryHead" | "repositoryTree" | "changedFileHashes" | "savedAt">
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

async function resolveStopHookGate(
  host: InnerLoopHost,
  content: string,
  continuations: number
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
  const checkpointScheduler = host.checkpointSession && canWriteMidTurnCheckpoint(checkpointStateDir)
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
    initialPlan && isPlanRelevantToPrompt(initialPlan, initialTaskPrompt)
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
  const windowSize = Number.isFinite(host.maxIterations) && host.maxIterations >= 1
    ? Math.floor(host.maxIterations) : 50;
  const hardTurnLimit = Number.isFinite(host.maxModelTurns) && host.maxModelTurns! >= 1
    ? Math.floor(host.maxModelTurns!) : null;
  const budget = host.iterationBudget ??= { modelTurns: 0 };
  budget.initialToolCalls ??= host.toolCallTotal;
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
        sequence: host.turnCount, phase: state.phase, progressState: state,
        ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}),
        usage: host.usageLedger.snapshot(),
        toolMetrics: { calls: host.toolCallTotal, failures: host.toolFailureTotal, policyRedirects: 0 },
      });
    }
    if (host.checkpointSession && canWriteMidTurnCheckpoint(checkpointStateDir)) {
      try { await host.checkpointSession(); }
      catch (error) { host.emit("checkpoint_failed", error instanceof Error ? error.message : String(error)); }
    }
  };

  for (let i = 0; continuous || i < host.maxIterations; i++) {
    throwIfCanceled();
    if (continuous && hardTurnLimit !== null && budget.modelTurns >= hardTurnLimit) {
      host.recoveryController.pauseActiveRun();
      await checkpointBoundary();
      throwIfCanceled();
      host.emit("model_turn_budget_exhausted", { modelTurns: budget.modelTurns, toolCalls: host.toolCallTotal - budget.initialToolCalls });
      return {
        status: "paused",
        text: `模型轮次预算暂停：已完成 ${budget.modelTurns} 次模型响应、${host.toolCallTotal - budget.initialToolCalls} 次工具调用。任务未被标记失败；可用 /recover retry 续接下一执行窗口。`,
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      };
    }
    if (continuous && budget.modelTurns > 0 && budget.modelTurns % windowSize === 0 && budget.checkpointedTurns !== budget.modelTurns) {
      await checkpointBoundary();
      throwIfCanceled();
      budget.checkpointedTurns = budget.modelTurns;
      const progress = { modelTurns: budget.modelTurns, toolCalls: host.toolCallTotal - budget.initialToolCalls, windowSize };
      host.emit("iteration_window", progress);
      host.executionEventBus.emit({
        runId: host.activeRunId ?? `run_untracked_${host.turnCount}`,
        sessionId: host.sessionId, type: "iteration_window", status: "running", stage: "run",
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
      upsertSyntheticMessage(
        host.messages,
        "run_side_effects",
        sideEffectLedger,
        "run-side-effects-v1"
      );
    }
    const activeWorkspacePlan = host.workspaceDir
      ? await loadWorkspaceTaskPlan(host.workspaceDir)
      : null;
    const isPlanRelevant = Boolean(
      activeWorkspacePlan &&
        isPlanRelevantToPrompt(activeWorkspacePlan, initialTaskPrompt || lastUserMsg, {
          sessionId: host.sessionId,
        })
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
        upsertSyntheticMessage(
          host.messages,
          "decision_ledger",
          ledgerBlock,
          "decision-ledger-v1",
        );
      }
    }

    // 默认自动压缩：上下文估计超阈值时摘要旧消息并保留最近轮
    {
      const { resolveAutoCompactConfig } = await import("../session/compact-auto.js");
      const autoCfg = resolveAutoCompactConfig();
      const needsCompaction =
        !autoCompactSuppressed &&
        autoCfg.enabled &&
        host.compactor.needsCompaction(host.messages);
      if (needsCompaction && efficiency.canCompact(host.turnCount)) {
        const beforeCount = host.messages.length;
        efficiency.recordCompaction(host.turnCount);
        console.error("\n📦 上下文压缩中...（" + beforeCount + " 条消息）");
        // 保留窗口按 token 预算反推（而不是固定 6 条），避免工具密集的 6 条消息
        // 压缩后仍超阈值、下一轮立刻再压缩的抖动。QLING_COMPACT_RECENT_KEEP
        // 显式设置时仍以用户配置为准。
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
          const compactMetrics = compacted as {
            beforeTokens?: number;
            afterTokens?: number;
            recentKeep?: number;
          };
          const beforeTokens = compactMetrics.beforeTokens;
          const afterTokens = compactMetrics.afterTokens;
          // 净收益门禁：历史很短时摘要的固定开销可能比被替换的内容还长，
          // 压缩反而涨 token（实测 5 条消息 8610 → 8654.25）。负收益结果不应用。
          const negativeGain =
            typeof beforeTokens === "number" &&
            typeof afterTokens === "number" &&
            !host.compactor.shouldApplyCompaction(beforeTokens, afterTokens);
          if (negativeGain) {
            autoCompactSuppressed = true;
            console.error(
              "📦 压缩净收益为负（" + beforeTokens + " → " + afterTokens + " tokens），已跳过以节省开销。\n"
            );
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
              ...(typeof compactMetrics.recentKeep === "number"
                ? { recentKeep: compactMetrics.recentKeep }
                : {}),
            });
          }
        }
      } else if (needsCompaction && !compactionBudgetNotified) {
        compactionBudgetNotified = true;
        console.error("📦 已达到自动压缩预算或冷却期，保留当前上下文。");
        host.emit("compaction_suppressed", {
          reason: "run_budget_or_cooldown",
          auto: true,
        });
      }
    }

    const conflicts = host.compactor.scanConflicts(host.messages);
    if (conflicts.length > 0) {
      console.error("⚠️ 检测到 " + conflicts.length + " 处指令冲突");
    }
    const poison = host.compactor.scanPoison(host.messages);
    if (poison.length > 0) {
      console.error("🚨 检测到 " + poison.length + " 处可能的提示注入");
    }

    const systemPrompt = await host.buildSystemPrompt();

    // 发送前历史修复：确保 assistant.tool_calls 与 tool 结果严格配对，避免
    // provider "tool_use_id 不匹配" 的整轮 400。
    {
      const repair = repairHistory(host.messages);
      if (repair.report.changed) {
        host.messages.splice(0, host.messages.length, ...repair.messages);
        host.emit("history_repair", repair.report);
      }
    }

    // 过期观察折叠：同一文件/同一查询被反复读取时，只有最后一次的内容可信。
    // 保留全部旧内容会让模型在两份互相矛盾的快照之间"猜"，这是典型的幻觉来源。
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
    // 如果主回答为空但有深度推理内容（如 DeepSeek-R1 / 思考模型），且无工具调用，回退为推理正文避免误判为空响应
    if (!content?.trim() && visibleFallback?.trim() && (!tool_calls || tool_calls.length === 0)) {
      content = visibleFallback.trim();
    }
    host.counters = applyProviderUsage(host.counters, usage, host.usageLedger);
    // 空响应不写入 assistant 历史，避免回放时出现连续空白消息
    const emptyAssistantTurn = isEmptyAssistantTurn(content, tool_calls, visibleFallback);
    if (!emptyAssistantTurn) {
      host.messages.push({ role: "assistant", content, tool_calls,
        ...(reasoning_content !== undefined ? { reasoning_content } : {}),
      });
    }
    // 有工具调用时：中间推理/说明走 thinking（Markdown 渲染）；无工具时只由 appendFinal 展示，避免双份
    if (!response.streamed && tool_calls && tool_calls.length > 0 && content?.trim()) {
      host.emit("thinking", content);
    }

    if (!tool_calls || tool_calls.length === 0) {
      const progressState = efficiency.getProgressState();
      if ((progressState.pendingSideEffectIds?.length ?? 0) > 0) {
        upsertSyntheticMessage(
          host.messages,
          "efficiency_recovery",
          `<efficiency_recovery>后台任务 ${progressState.pendingSideEffectIds!.join(", ")} 尚未确认完成。运行中的任务请调用 bg_wait/bg_kill；恢复后为 unknown_outcome 的任务必须由用户明确批准 bg_reconcile，随后检查副作用并完成确定性验证。</efficiency_recovery>`,
          "background-side-effect-required-v3"
        );
        host.executionEventBus.completeAttempt(runId, "recovering");
        continue;
      }
      const deliverableMutationPaths = (progressState.activeMutationPaths ?? [])
        .filter((mutationPath) => mutationPath && !mutationPath.startsWith("<"));
      if (host.requireWorkspaceMutation && (!progressState.activeMutationId || deliverableMutationPaths.length === 0)) {
        upsertSyntheticMessage(
          host.messages,
          "efficiency_recovery",
          "<efficiency_recovery>当前编码任务尚未产生工作区交付变更。诊断脚本和 state artifact 不属于成果；必须直接修改目标源码或配置文件，再运行确定性验证。优先使用 read_anchored → patch_anchored，不能以分析总结代替补丁。</efficiency_recovery>",
          "workspace-mutation-required-v1",
        );
        host.executionEventBus.completeAttempt(runId, "recovering");
        continue;
      }
      const gateTaskDomain = classifyTaskDomain(
        initialTaskPrompt || lastUserMsg,
        toolEvidenceItems.map((item) => item.tool),
        progressState.activeMutationPaths ?? [],
      );
      const needsProjectVerification = Boolean(
        progressState.activeMutationId &&
        progressState.latestVerificationVerdict !== "pass" &&
        requiresProjectVerificationForPaths({
          verificationCommand: host.verificationCommand,
          projectProfile: host.projectProfile,
          requireWorkspaceMutation: host.requireWorkspaceMutation,
          changedPaths: progressState.activeMutationPaths ?? [],
          taskDomain: gateTaskDomain,
        })
      );
      if (needsProjectVerification) {
        if (!(host.deterministicVerificationAvailable ?? Boolean(host.verificationCommand))) {
          const text = `验证环境未就绪：修改 ${progressState.activeMutationId} 尚无可用的确定性验证器。请配置 /verify、补充项目测试命令或明确调整交付契约后恢复。`;
          host.recoveryController.pauseActiveRun();
          host.executionEventBus.completeAttempt(runId, "recovering");
          return { status: "paused", text };
        }
        if (lastVerificationGateMutationId !== progressState.activeMutationId) {
          lastVerificationGateMutationId = progressState.activeMutationId ?? null;
          verificationGateNudgesUsed = 0;
        }
        if (verificationGateNudgesUsed >= maxVerificationGateNudges) {
          const text = [
            `任务已暂停：修改 ${progressState.activeMutationId} 连续 ${verificationGateNudgesUsed + 1} 次尝试收尾但仍未通过项目级确定性验证，已停止自动重试以避免无限循环。`,
            content?.trim() ? `\n\n${content.trim()}` : "",
          ].join("");
          host.recoveryController.pauseActiveRun();
          host.executionEventBus.completeAttempt(runId, "recovering");
          return {
            status: "paused",
            text,
            completionStatus: "incomplete",
            strategyTier: decisionLedger.getStrategyTier(),
            decisionLedger: decisionLedger.getRecords(),
          };
        }
        verificationGateNudgesUsed++;
        const registeredCommandIds = (host.projectProfile?.testCommands ?? [])
          .map((item) => item.id)
          .filter(Boolean);
        const commandHint = registeredCommandIds.length > 0
          ? `（已注册 commandId: ${registeredCommandIds.join(", ")}）`
          : "";
        const unresolvedFamilies = progressState.unresolvedVerificationFamilies ?? [];
        const unresolvedHint = unresolvedFamilies.length > 0
          ? ` 当前仍有未解决的失败验证族: ${unresolvedFamilies.join(", ")}。`
          : "";
        upsertSyntheticMessage(
          host.messages,
          "efficiency_recovery",
          `<efficiency_recovery>修改 ${progressState.activeMutationId} 尚无通过的确定性验证。${unresolvedHint}请调用 verify${commandHint}，或修正当前验证失败；不能直接宣告完成。</efficiency_recovery>`,
          "verification-required-v3"
        );
        host.executionEventBus.completeAttempt(runId, "recovering");
        continue;
      }
      const durableBackgroundTasks = (await import("../runtime/background-tasks.js"))
        .getBackgroundTaskRegistry(host.fileStateDir)
        .listUnsettledOwned({
          workspaceDir: host.workspaceDir,
          sessionId: host.sessionId,
          leaseToken: host.sessionLeaseToken,
        });
      if (durableBackgroundTasks.length > 0) {
        const taskIds = durableBackgroundTasks.map((task) => task.taskId);
        host.recoveryController.pauseActiveRun();
        host.executionEventBus.completeAttempt(runId, "recovering");
        return {
          status: "paused",
          text: `后台副作用尚未完成耐久结算：${taskIds.join(", ")}。请先等待、终止或确认 unknown_outcome 后再恢复。`,
        };
      }
      if (host.sessionLeaseToken) {
        assertSessionLeaseToken(host.fileStateDir, host.sessionId, host.sessionLeaseToken);
      }
      const stopGate = await resolveStopHookGate(host, content, stopContinuations);
      if (stopGate.action === "continue") {
        stopContinuations = stopGate.continuations;
        host.messages.push({ role: "user", content: stopGate.reason });
        host.executionEventBus.completeAttempt(runId, "recovering");
        continue;
      }

      let finalText = content ?? "";
      if (stopGate.action === "force") {
        console.error(stopGate.notice);
        finalText = finalText ? `${finalText}\n\n${stopGate.notice}` : stopGate.notice;
      }
      if (emptyAssistantTurn) {
        host.recoveryController.pauseActiveRun();
        host.executionEventBus.completeAttempt(runId, "recovering");
        return {
          status: "paused",
          text:
            "模型返回空响应：本轮既没有文本，也没有工具调用。已暂停以避免连续空转；" +
            "检查模型/网络后可使用 /recover retry 继续。",
          completionStatus: "incomplete",
          strategyTier: decisionLedger.getStrategyTier(),
          decisionLedger: decisionLedger.getRecords(),
        };
      }
      const todoState = host.workspaceDir
        ? loadWorkspaceTodoState(host.workspaceDir)
        : null;
      const resultEvaluation = evaluateTaskResult({
        userPrompt: initialTaskPrompt || lastUserMsg,
        finalText,
        workspaceDir: host.workspaceDir,
        toolExecutions: toolEvidenceItems,
        activeMutationId: progressState.activeMutationId,
        latestVerificationVerdict: progressState.latestVerificationVerdict,
        activePlan: isPlanRelevant ? activeWorkspacePlan : null,
        todoState,
        enforce: host.enforceResultEvaluation !== false,
        // 让自检提示语知道这是第几轮追问：连续追问会升级为"补证据或诚实报告阻塞"的二选一。
        remediationRounds: selfCheckNudgesUsed,
        // 台账反哺：把"某条验证命令最后一次是 ✘"这一确定性事实交给判定器，
        // 防止模型用别的命令的成功掩盖这条命令的失败。
        // 只在确有未通过验证时传，避免给判定器一个空数组改变既有语义。
        ...(() => {
          const unresolved = unresolvedVerifications(buildFactLedger(host.messages));
          return unresolved.length > 0 ? { unresolvedVerifications: unresolved } : {};
        })(),
      });
      const hasFalsePositiveClaim = resultEvaluation.claimAuditFindings.some(
        (d) =>
          d.kind === "unbacked_file_mutation_claim" ||
          d.kind === "missing_target_file_on_disk" ||
          d.kind === "empty_target_file_on_disk" ||
          d.kind === "invalid_file_format_on_disk" ||
          d.kind === "unbacked_verification_claim",
      );
      const hasPrematureStop = resultEvaluation.prematureStop !== null;
      const hasUnfinishedActivePlan = Boolean(
        isPlanRelevant &&
          activeWorkspacePlan &&
          activeWorkspacePlan.steps.some(
            (s) => s.status !== "completed" && s.status !== "skipped",
          ) &&
          !hasHonestPartialOrBlockedReport(finalText),
      );
      const hasUnfinishedTodos = Boolean(
        todoState &&
          todoState.pending + todoState.inProgress > 0 &&
          !hasHonestPartialOrBlockedReport(finalText),
      );
      if (
        (hasFalsePositiveClaim || hasPrematureStop || hasUnfinishedActivePlan || hasUnfinishedTodos ||
          (!resultEvaluation.allowFinish && resultEvaluation.completionStatus !== "failed" && !hasHonestPartialOrBlockedReport(finalText))) &&
        resultEvaluation.remediationPrompt &&
        selfCheckNudgesUsed < maxSelfCheckNudges &&
        (continuous || i < host.maxIterations - 1)
      ) {
        selfCheckNudgesUsed++;
        decisionLedger.recordDecision({
          turn: host.turnCount,
          stage: "verify",
          selectedAction: "ResultEvaluator 终态自检拦截",
          rationaleSummary: resultEvaluation.summary,
          expectedOutcome: "补齐缺失证据或完成剩余计划步骤",
          actualOutcome: `拦截状态=${resultEvaluation.completionStatus}`,
          verificationStatus: "fail",
          nextStep: "verify",
        });
        upsertSyntheticMessage(
          host.messages,
          "verification_audit",
          resultEvaluation.remediationPrompt,
          "pre-final-self-check-v1",
        );
        host.executionEventBus.emit({
          runId,
          sessionId: host.sessionId,
          attemptId,
          type: "result_evaluation_nudge",
          status: "recovering",
          stage: "verify",
          decisionStage: "verify",
          strategyTier: decisionLedger.getStrategyTier(),
          completionStatus: resultEvaluation.completionStatus,
          recoveryAction: "self_check_nudge",
        });
        host.emit("result_evaluation_nudge", resultEvaluation);
        host.executionEventBus.completeAttempt(runId, "recovering");
        continue;
      }
      const effectiveCompletionStatus = resultEvaluation.completionStatus;
      const finished = resultEvaluation.allowFinish;
      if (!finished) {
        const honestDetail = !hasFalsePositiveClaim && hasHonestPartialOrBlockedReport(finalText) ? `\n\n${finalText}` : "";
        // 诚实阻塞：模型明确说了卡在哪、做了什么，且没有伪造完成声明。
        // 这种情况不该被贴上"任务未完成"的失败标签——它是用户可读的合法终态，
        // 需要的是"下一步该做什么"，而不是一句笼统的失败结论。
        finalText = resultEvaluation.honestBlocked
          ? `任务受阻 (${effectiveCompletionStatus})，已暂停。\n${resultEvaluation.summary}` +
            `${honestDetail}\n\n如需继续，请先处理上述阻塞条件（提供凭据 / 安装依赖 / 授予权限等），然后重新发起。`
          : `任务未完成 (${effectiveCompletionStatus})，已暂停。\n${resultEvaluation.summary}${honestDetail}`;
        // Persist the adjudicated response, so later turns cannot replay a rejected completion claim as fact.
        const lastMessage = host.messages[host.messages.length - 1];
        if (lastMessage?.role === "assistant") lastMessage.content = finalText;
        host.recoveryController.pauseActiveRun();
      }
      decisionLedger.recordDecision({
        turn: host.turnCount,
        stage: "finish",
        selectedAction: "输出最终响应并完成结果判定",
        rationaleSummary: resultEvaluation.summary,
        expectedOutcome: "交付经过验证或如实标注状态的最终结果",
        actualOutcome: `completionStatus=${effectiveCompletionStatus}`,
        verificationStatus:
          effectiveCompletionStatus === "completed_verified"
            ? "pass"
            : effectiveCompletionStatus === "partially_completed"
              ? "partial"
              : effectiveCompletionStatus === "failed" ||
                  effectiveCompletionStatus === "incomplete"
                ? "fail"
                : "unverified",
        nextStep: finished ? "finish" : "pause",
      });
      host.knowledgeAdapter.onAssistantMessage(finalText);
      await host.checkAutoDream();
      await host.knowledgeAdapter.onTurnEnd(host.turnCount);
      const totals = logTurnTelemetry(
        { turn: host.turnCount, toolCalls: 0, toolFailures: 0 },
        {
          toolCallTotal: host.toolCallTotal,
          toolFailureTotal: host.toolFailureTotal,
          compactionCount: host.compactionCount,
          retryCountTotal: host.retryCountTotal,
          format: host.loggingFormat,
        }
      );
      host.toolCallTotal = totals.toolCallTotal;
      host.toolFailureTotal = totals.toolFailureTotal;
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        attemptId,
        type: "result_evaluated",
        status: finished ? "succeeded" : "recovering",
        stage: "finish",
        decisionStage: "finish",
        strategyTier: decisionLedger.getStrategyTier(),
        completionStatus: effectiveCompletionStatus,
        // 证据等级：让遥测/UI 能区分"确定性验证过"与"模型自称完成"。
        ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
        ...(resultEvaluation.honestBlocked ? { honestBlocked: true } : {}),
      });
      host.executionEventBus.completeAttempt(runId, finished ? "succeeded" : "recovering");
      // 诚实阻塞报告：模型已经说清"卡在哪、做完什么、需要什么"，不该再催问，
      // 但它也不是"完成"——返回 paused，让用户看到阻塞条件并决定下一步。
      if (resultEvaluation.honestBlocked) {
        return {
          status: "paused",
          text: finalText,
          completionStatus: effectiveCompletionStatus,
          strategyTier: decisionLedger.getStrategyTier(),
          decisionLedger: decisionLedger.getRecords(),
          ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
          honestBlocked: true,
        };
      }
      if (!finished) return {
        status: "paused",
        text: finalText,
        completionStatus: effectiveCompletionStatus,
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
        ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
      };
      return {
        status: "succeeded",
        text: finalText,
        completionStatus: effectiveCompletionStatus,
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
        verificationEvidence: resultEvaluation.evidence,
      };
    }

    console.error("\n🔧 执行 " + tool_calls.length + " 个工具...\n");
    const preparedCalls = prepareToolCalls(tool_calls as RawToolCall[], {
      parseRetries: host.parseRetries,
      toolRepeatLimit: host.toolRepeatLimit,
      signatureCounts: toolSignatureCounts,
      stateEpoch,
      tools: host.tools,
    });
    const activeBeforeTools = efficiency.getProgressState().activeMutationId;
    if (activeBeforeTools) {
      for (const prepared of preparedCalls) {
        if (prepared.call.name !== "verify" || prepared.immediateResult) continue;
        const commandId = String(prepared.call.arguments.commandId ?? "");
        prepared.call.arguments = {
          ...prepared.call.arguments,
          verifierId: commandId,
          mutationId: activeBeforeTools,
          scope: efficiency.getActiveMutationPaths(),
        };
      }
    }
    for (const prepared of preparedCalls) {
      const actionFingerprint = fingerprintToolAction(prepared.call);
      if (!prepared.immediateResult && efficiency.isActionBlocked(actionFingerprint)) {
        prepared.immediateResult = {
          tool_call_id: prepared.call.id,
          output: `Error: [EFFICIENCY_ACTION_BLOCKED] ${prepared.call.name} 的相同参数已连续失败；必须修改参数或策略。`,
          is_error: true,
          error: {
            code: "EFFICIENCY_ACTION_BLOCKED",
            message: "action fingerprint is blocked after repeated failures",
            category: "guard",
          },
        };
      }
    }
    const loop = preparedCalls.find((prepared) => prepared.loopDetected);
    if (loop?.loopDetected) {
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        attemptId,
        toolCallId: loop.call.id,
        tool: loop.call.name,
        type: "loop_detected",
        status: "recovering",
        stage: "tool",
        category: "repeated_action",
        fingerprint: loop.loopDetected.signature,
        recoveryAction: "change_strategy",
      });
      host.emit("loop_detected", {
        tool: loop.call.name,
        count: loop.loopDetected.count,
        limit: loop.loopDetected.limit,
        signature: loop.loopDetected.signature,
      });
    }
    const { turnToolCalls, turnToolFailures, observations } = await executePreparedTools(
      {
        pipeline: host.pipeline,
        tools: host.tools,
        guardConfig: host.guardConfig,
        channel: host.channel,
        approvalGate: host.approvalGate,
        knowledgeAdapter: host.knowledgeAdapter,
        memoryStore: host.memoryStore,
        workspaceDir: host.workspaceDir,
        fileStateDir: host.fileStateDir,
        ownedPaths: host.ownedPaths,
        workflowRuntime: host.workflowRuntime,
        executionEventBus: host.executionEventBus,
        emit: host.emit,
        reflectiveThink: host.reflectiveThink,
        usageLedger: host.usageLedger,
        dispatchTool: host.dispatchTool,
        recordRuntimeTool: host.recordRuntimeTool,
      },
      {
        preparedCalls,
        messages: host.messages,
        runId,
        attemptId,
        sessionId: host.sessionId,
        sessionLeaseToken: host.sessionLeaseToken,
        signal: host.signal,
      }
    );
    // Account for completed tools before verification can pause, repair, or throw.
    const totals = logTurnTelemetry(
      { turn: host.turnCount, toolCalls: turnToolCalls, toolFailures: turnToolFailures },
      {
        toolCallTotal: host.toolCallTotal, toolFailureTotal: host.toolFailureTotal,
        compactionCount: host.compactionCount, retryCountTotal: host.retryCountTotal,
        format: host.loggingFormat,
      }
    );
    host.toolCallTotal = totals.toolCallTotal;
    host.toolFailureTotal = totals.toolFailureTotal;
    if (observations.some((obs) => Boolean(obs.mutation) && !obs.failed)) {
      for (const sig of [...toolSignatureCounts.keys()]) {
        if (sig.startsWith("bash:") || sig.startsWith("verify:")) {
          toolSignatureCounts.delete(sig);
        }
      }
    }
    if (
      observations.some(
        (obs) =>
          !obs.failed &&
          !obs.redirected &&
          (obs.stateChanged === true || obs.actionKind === "mutate" || Boolean(obs.mutation))
      )
    ) {
      stateEpoch++;
      for (const sig of [...toolSignatureCounts.keys()]) {
        if (sig.includes("@epoch:")) {
          toolSignatureCounts.delete(sig);
        }
      }
    }
    for (const obs of observations) {
      if (!obs.redirected) {
        recentAttemptedTools.push(obs.tool);
        if (recentAttemptedTools.length > 12) {
          recentAttemptedTools.splice(0, recentAttemptedTools.length - 12);
        }
      }
    }
    checkpointScheduler?.afterToolBatch();
    for (const obs of observations) {
      toolEvidenceItems.push({
        tool: obs.tool,
        failed: obs.failed,
        ...(obs.blocked ? { blocked: true } : {}),
        targetPath: obs.targetPath,
        ...(obs.changedPaths ? { changedPaths: obs.changedPaths } : {}),
        mutation: obs.mutation,
        isVerification:
          obs.tool === "verify" ||
          obs.progressKind === "verification_delta" ||
          obs.actionKind === "verify",
        verificationVerdict: obs.verificationResultVerdict ?? obs.verificationVerdict,
        ...(obs.domain ? { domain: obs.domain } : {}),
        ...(obs.actionKind ? { actionKind: obs.actionKind } : {}),
        ...(typeof obs.stateChanged === "boolean" ? { stateChanged: obs.stateChanged } : {}),
        ...(typeof obs.inputDispatchAttempted === "boolean"
          ? { inputDispatchAttempted: obs.inputDispatchAttempted }
          : {}),
        ...(obs.failureCode ? { failureCode: obs.failureCode } : {}),
        ...(obs.command !== undefined ? { command: obs.command } : {}),
        ...(obs.exitCode !== undefined ? { exitCode: obs.exitCode } : {}),
        ...(obs.output !== undefined ? { output: obs.output } : {}),
        verificationBaseFingerprint: obs.verificationBaseFingerprint,
        workspaceFingerprint: obs.workspaceFingerprint,
      });
    }
    const failureSignal = efficiency.recordTools(observations);
    const progressSignal = efficiency.recordObservationProgress(observations);
    const efficiencyStop = failureSignal ?? progressSignal;
    const resolveGuardCategory = (signal: EfficiencySignal): FailureCategory | undefined => {
      if (signal.code === "PROGRESS_PHASE" || signal.disposition === "advise") return undefined;
      if (
        signal.code === "SAME_FAILURE_LIMIT" ||
        signal.stallKind === "exact_repeat" ||
        signal.stallKind === "oscillation" ||
        signal.stallKind === "state_revisit"
      ) {
        return "repeated_action";
      }
      if (signal.stallKind === "error_streak") {
        return "tool_execution";
      }
      if (
        signal.code === "NO_PROGRESS_HALT" ||
        signal.stallKind === "zero_delta_mutation" ||
        signal.stallKind === "zero_novel_info"
      ) {
        return "no_progress";
      }
      return "no_progress";
    };
    decisionLedger.recordTurnObservations({
      turn: host.turnCount,
      observations,
      verificationVerdict: efficiency.getProgressState().latestVerificationVerdict === "pass"
        ? "pass"
        : efficiency.getProgressState().latestVerificationVerdict === "fail"
          ? "fail"
          : "unverified",
      strategyShifted: Boolean(efficiencyStop && efficiencyStop.disposition !== "advise"),
    });
    if (efficiencyStop?.disposition === "pause") {
      const pauseCategory = resolveGuardCategory(efficiencyStop) ?? "no_progress";
      host.recoveryController.pauseActiveRun();
      host.executionEventBus.completeAttempt(runId, "recovering");
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        attemptId,
        tool: efficiencyStop.tool,
        type: "efficiency_guard",
        status: "recovering",
        stage: "tool",
        decisionStage: "update_replan",
        strategyTier: decisionLedger.getStrategyTier(),
        category: pauseCategory,
        fingerprint: efficiencyStop.fingerprint,
        recoveryAction: efficiencyStop.directive.action,
      });
      host.emit("efficiency_guard", efficiencyStop);
      return {
        status: "paused",
        text: efficiencyStop.reason,
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      };
    }
    if (efficiencyStop?.disposition === "advise") {
      upsertSyntheticMessage(
        host.messages,
        "efficiency_recovery",
        `<efficiency_advisory>\n${efficiencyStop.reason}\n</efficiency_advisory>`,
        "efficiency-advisory-v1"
      );
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        attemptId,
        tool: efficiencyStop.tool,
        type: "efficiency_guard",
        status: "running",
        stage: "tool",
        decisionStage: "observe",
        strategyTier: decisionLedger.getStrategyTier(),
        fingerprint: efficiencyStop.fingerprint,
        recoveryAction: efficiencyStop.directive.action,
      });
      host.emit("efficiency_guard", efficiencyStop);
    }
    if (efficiencyStop?.disposition === "redirect") {
      const metrics = efficiency.getStagnationMetrics();
      const noProgressTurns = Math.max(
        metrics.noProgressActions,
        metrics.zeroDeltaMutationStreak,
        metrics.noNovelInfoStreak,
        metrics.exactRepeatStreak,
        metrics.stateBounceCount,
        metrics.oscillationCycles,
        metrics.sameErrorStreak,
        1,
      );
      const effectiveFailures = Math.max(turnToolFailures, metrics.sameErrorStreak);
      const effectiveDomain = efficiencyStop.domain ?? metrics.activeDomain;
      const effectiveStallKind = efficiencyStop.stallKind ?? metrics.stallKind;
      const stallAnalysis = analyzeStallAndStrategyShift({
        failedTool: efficiencyStop.tool,
        failureFingerprint: efficiencyStop.fingerprint,
        consecutiveFailures: effectiveFailures,
        noProgressTurns,
        hasActivePlan: Boolean(activeWorkspacePlan),
        domain: effectiveDomain,
        stallKind: effectiveStallKind,
        // 传入近期滚动调用历史，避免已试过的替代工具被重复推荐。
        attemptedTools: recentAttemptedTools.length > 0
          ? recentAttemptedTools
          : preparedCalls.map((prepared) => prepared.call.name),
      });
      const stallGuidance = `\n${stallAnalysis.formattedGuidanceBlock}`;
      const recoveryInstruction = (() => {
        switch (efficiencyStop.directive.action) {
          case "correct_parameters":
            return efficiencyStop.directive.suggestedTools?.length
              ? `结构化编辑参数无效；不要创建或执行临时修复脚本。先用 ${efficiencyStop.directive.suggestedTools.join(" → ")} 直接修改交付文件；原工具仍可在修正参数后使用。${stallGuidance}`
              : `参数指纹 ${efficiencyStop.directive.blockedFingerprint} 已暂时禁止；先读取错误并修改参数，不得原样重试。${stallGuidance}`;
          case "replan_repository":
            return `停止随机浏览；用 repo_map/repo_query/impact_analysis 重新定位根因，并保留已有变更与验证证据。${efficiencyStop.directive.rootCauseId ? ` 查询当前根因时传入 root_cause_id=${efficiencyStop.directive.rootCauseId}。` : ""}${stallGuidance}`;
          case "narrow_recovery":
            return `当前仅使用窄恢复工具集：${efficiencyStop.directive.allowedTools.join(", ")}。先检查环境、工作树和最近修改。${stallGuidance}`;
          case "domain_advisory":
            return `${efficiencyStop.directive.suggestedTools?.length ? `建议关注工具：${efficiencyStop.directive.suggestedTools.join(", ")}。` : ""}${stallGuidance}`;
          case "domain_loop_breaker":
            return `当前领域 (${efficiencyStop.directive.domain}) 检测到停滞或循环 (${efficiencyStop.directive.stallKind})；不得原样重试刚才的路径。${efficiencyStop.directive.suggestedTools?.length ? `优先尝试：${efficiencyStop.directive.suggestedTools.join(", ")}。` : ""}${stallGuidance}`;
          case "verify_or_finish":
            return `修改 ${efficiencyStop.directive.mutationId} 已记录；若原始用户任务仍有未完成的步骤或待交付文件，请继续推进剩余步骤；若全部目标修改已完成，请对照原始任务检查边界分支并运行确定性验证（临时诊断辅助文件在结束前应清理），切勿在部分完成时提前结束。`;
          case "checkpoint":
            return `生成可恢复检查点：${efficiencyStop.directive.reason}`;
        }
      })();
      upsertSyntheticMessage(
        host.messages,
        "efficiency_recovery",
        `<efficiency_recovery>\n${efficiencyStop.reason}\n${recoveryInstruction}\n效率守卫只改变策略，不终止任务。\n</efficiency_recovery>`,
        "efficiency-recovery-v3"
      );
      const isNormalProgressPhase = efficiencyStop.code === "PROGRESS_PHASE";
      const guardCategory = resolveGuardCategory(efficiencyStop);
      host.executionEventBus.emit({
        runId,
        sessionId: host.sessionId,
        attemptId,
        tool: efficiencyStop.tool,
        type: "efficiency_guard",
        status: isNormalProgressPhase ? "running" : "recovering",
        stage: "tool",
        decisionStage: "update_replan",
        strategyTier: decisionLedger.getStrategyTier(),
        ...(guardCategory ? { category: guardCategory } : {}),
        fingerprint: efficiencyStop.fingerprint,
        recoveryAction: efficiencyStop.directive.action,
      });
      host.emit("efficiency_guard", efficiencyStop);
    }
    {
      const state = efficiency.getProgressState();
      const reconciledTaskIds = state.reconciledSideEffectIds ?? [];
      const completedTaskIds = observations
        .map((observation) => observation.backgroundTaskCompleted)
        .filter((taskId): taskId is string => Boolean(taskId));
      const checkpointSaved = host.checkpointStore && host.usageLedger
        ? await saveCheckpointSafely(host, {
        sequence: host.turnCount,
        phase: state.phase,
        progressState: state,
        ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}),
        usage: host.usageLedger.snapshot(),
        toolMetrics: {
          calls: host.toolCallTotal,
          failures: host.toolFailureTotal,
          policyRedirects: observations.filter((item) => item.redirected).length,
        },
      })
        : false;
      const failedReconciliations: string[] = [];
      const failedAccounting: string[] = [];
      const finalizedReconciliations: string[] = [];
      if (checkpointSaved && (reconciledTaskIds.length > 0 || completedTaskIds.length > 0)) {
        // A later run in the same session may be accounting for a task left by
        // a canceled run. Completion is session-scoped; cancellation itself is
        // still performed with an exact run owner in AgentLoop.
        const owner = { workspaceDir: host.workspaceDir, sessionId: host.sessionId, leaseToken: host.sessionLeaseToken };
        const registry = (await import("../runtime/background-tasks.js")).getBackgroundTaskRegistry(host.fileStateDir);
        for (const taskId of completedTaskIds) {
          try { registry.markAccountingSettled(taskId, owner); }
          catch (error) {
            failedAccounting.push(taskId);
            host.emit("background_accounting_finalize_failed", taskId, error instanceof Error ? error.message : String(error));
          }
        }
        for (const taskId of reconciledTaskIds) {
          try {
            registry.completeUnknownOutcomeReconciliation(taskId, owner);
            finalizedReconciliations.push(taskId);
          }
          catch (error) {
            failedReconciliations.push(taskId);
            host.emit("background_reconciliation_finalize_failed", taskId, error instanceof Error ? error.message : String(error));
          }
        }
      }
      if (finalizedReconciliations.length > 0) {
        efficiency.recordTools(finalizedReconciliations.map((taskId) => ({
          tool: "bg_reconcile",
          failed: false,
          actionFingerprint: `bg_reconcile:finalized:${taskId}`,
          backgroundTaskReconciliationFinalized: taskId,
        })));
      }
      if (reconciledTaskIds.length > 0 && (!checkpointSaved || failedReconciliations.length > 0)) {
        const blockedIds = checkpointSaved ? failedReconciliations : reconciledTaskIds;
        efficiency.recordTools(blockedIds.map((taskId) => ({
          tool: "bg_reconcile",
          failed: false,
          actionFingerprint: `bg_reconcile:persist:${taskId}`,
          backgroundTaskStarted: taskId,
        })));
      }
      if (completedTaskIds.length > 0 && (!checkpointSaved || failedAccounting.length > 0)) {
        const blockedIds = checkpointSaved ? failedAccounting : completedTaskIds;
        efficiency.recordTools(blockedIds.map((taskId) => ({
          tool: "bg_wait",
          failed: false,
          actionFingerprint: `background_accounting:persist:${taskId}`,
          backgroundTaskStarted: taskId,
        })));
      }
    }
    const verifyOutcome = await runWriteToolVerification(preparedCalls, {
      verificationCommand: host.verificationCommand,
      projectProfile: host.projectProfile,
      workspaceDir: host.workspaceDir,
      observations,
      runCommand: host.runVerificationCommand,
      recoveryController: host.recoveryController,
      executionEventBus: host.executionEventBus,
      emit: host.emit,
      getRecoveryState: host.getRecoveryState,
      verifier: host.verifier,
      messages: host.messages,
      runId,
    });
    if (verifyOutcome.kind === "pause") {
      return { status: "paused", text: verifyOutcome.text };
    }
    if (verifyOutcome.kind === "audit") {
      upsertSyntheticMessage(
        host.messages,
        "verification_audit",
        `<verification_audit>\n${verifyOutcome.text}\n</verification_audit>`,
        "post-mutation-audit-v1",
      );
    }
    if (verifyOutcome.kind === "deliverable") {
      efficiency.acceptDocumentDeliverable();
      if (verifyOutcome.verifiedPaths && verifyOutcome.verifiedPaths.length > 0) {
        toolEvidenceItems.push({
          tool: "verify",
          command: `deliverable_artifact_check(${verifyOutcome.verifiedPaths.join(", ")})`,
          exitCode: 0,
          failed: false,
          isVerification: true,
          verificationKind: "deliverable",
          verificationVerdict: "pass",
        });
      }
    }
    if (verifyOutcome.kind === "recover") {
      if (verifyOutcome.strategy === "workspace_changed_during_verification") {
        const prior = host.messages.filter(
          (message) => message.role === "user" && message.content === verifyOutcome.userMessage,
        ).length;
        if (prior >= 1) {
          host.recoveryController.pauseActiveRun();
          host.executionEventBus.completeAttempt(runId, "recovering");
          return {
            status: "paused",
            text: "验证已连续两次因工作区指纹变化作废，自动重试已停止。已写入的文件仍保留。请直接查看交付文件；不要在这个失败循环里继续执行。",
          };
        }
      }
      efficiency.recordTools([{
        tool: "verify",
        failed: true,
        progressKind: "verification_delta",
        evidenceFingerprint: `verification:failed:${verifyOutcome.failureMessage}`,
        verificationVerdict: "fail",
        failureFingerprint: verifyOutcome.failureMessage,
      }]);
      // 失败的命令也要进证据列表：否则"某条验证命令最后一次是 ✘"这个事实
      // 在结果判定阶段完全不可见，模型换一条能跑通的命令就能掩盖它。
      // 注意：只补 `command` 字段，不补 `isVerification`——`isVerification` 会让
      // 判定器把这次运行当成"验证证据"，从而改变失败计数的语义。
      for (const item of verifyOutcome.commandEvidence ?? []) toolEvidenceItems.push({
        tool: "verify", command: item.command, exitCode: item.exitCode, output: item.output,
        failed: item.exitCode !== 0,
        verificationVerdict: item.exitCode === 0 ? "pass" : "fail",
      });
      upsertSyntheticMessage(
        host.messages,
        "verification_audit",
        verifyOutcome.userMessage,
        "verification-failed-v1",
      );
      host.emit(
        "repair",
        verifyOutcome.failureMessage,
        verifyOutcome.strategy,
        verifyOutcome.strategyAttempts
      );
      host.executionEventBus.completeAttempt(runId, "recovering");
      if (host.checkpointStore && host.usageLedger) {
        const state = efficiency.getProgressState();
        await saveCheckpointSafely(host, { sequence: host.turnCount, phase: state.phase, progressState: state, ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}), usage: host.usageLedger.snapshot(), toolMetrics: { calls: host.toolCallTotal, failures: host.toolFailureTotal, policyRedirects: observations.filter((item) => item.redirected).length }, latestVerification: { verdict: "fail", fingerprint: verifyOutcome.failureMessage } });
      }
      continue;
    }
    if (verifyOutcome.kind === "pass") {
      for (const item of verifyOutcome.commandEvidence ?? []) toolEvidenceItems.push({
        tool: "verify", command: item.command, exitCode: item.exitCode, output: item.output,
        failed: false, isVerification: true, verificationVerdict: "pass",
        verificationBaseFingerprint: verifyOutcome.verificationBaseFingerprint,
        workspaceFingerprint: verifyOutcome.workspaceFingerprint,
      });
      const auditIndex = host.messages.findIndex(
        (message) => message.synthetic_reason === "verification_audit",
      );
      if (auditIndex >= 0) host.messages.splice(auditIndex, 1);
      const activeMutationId = efficiency.getProgressState().activeMutationId;
      const finishSignal = efficiency.recordObservationProgress([{
        tool: "verify",
        failed: false,
        progressKind: "verification_delta",
        evidenceFingerprint: `verification:passed:${verifyOutcome.summary}`,
        verificationVerdict: "pass",
        mutationId: activeMutationId,
        verifierId: "runtime:auto",
        verificationBaseFingerprint: verifyOutcome.verificationBaseFingerprint,
        workspaceFingerprint: verifyOutcome.workspaceFingerprint,
      }]);
      if (finishSignal?.directive.action === "verify_or_finish") {
        upsertSyntheticMessage(
          host.messages,
          "efficiency_recovery",
          `<efficiency_recovery>\n${finishSignal.reason}\n修改 ${finishSignal.directive.mutationId} 已通过验证；完成必要交付检查或结束任务。\n</efficiency_recovery>`,
          "efficiency-recovery-v3"
        );
      }
      if (host.checkpointStore && host.usageLedger) {
        const state = efficiency.getProgressState();
        await saveCheckpointSafely(host, { sequence: host.turnCount, phase: state.phase, progressState: state, usage: host.usageLedger.snapshot(), toolMetrics: { calls: host.toolCallTotal, failures: host.toolFailureTotal, policyRedirects: observations.filter((item) => item.redirected).length }, latestVerification: { verdict: "pass", fingerprint: verifyOutcome.summary } });
      }
    }

    await host.checkAutoDream();

    if (host.turnCount > 0) {
      distillSuccessfulBashPractices(preparedCalls, host.messages, host.memoryStore);
    }

    host.memoryStore.addConversationTurn("user", lastUserMsg);
    host.memoryStore.addConversationTurn("assistant", content);
    host.knowledgeAdapter.onAssistantMessage(content);
    await host.knowledgeAdapter.onTurnEnd(host.turnCount);
    host.executionEventBus.completeAttempt(runId, "succeeded");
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
  applyRecoveryStrategy: (
    failure: FailureClassification,
    strategy?: string
  ) => Promise<void>;
  executeInner: () => Promise<InnerLoopOutcome>;
  isCanceled?: () => boolean;
  providerRetryLimit?: number;
  sleep?: (delayMs: number) => Promise<void>;
  onProviderRetry?: () => void;
  /** Persist completed tool results before a terminal model failure. */
  checkpointSession?: () => Promise<unknown>;
  setActiveRun: (
    run: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null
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
  // Idempotent in-process, and re-establishes event-bus ownership after daemon restart.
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
        const retryAfter = typeof error === "object" && error !== null && "retryAfterMs" in error
          ? Number((error as { retryAfterMs?: unknown }).retryAfterMs)
          : 0;
        const delay = Math.max(
          Number.isFinite(retryAfter) ? retryAfter : 0,
          Math.min(4_000, 250 * 2 ** (transportAttempts - 1)) + Math.floor(Math.random() * 100)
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
        state.strategyAttempts
      );
      continue;
    }
  }
}
