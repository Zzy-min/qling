// ============================================================
// 轻灵 - Agent Loop v2（整合 Pipeline Hook + Section Prompt）
// Token 计数仅采用 provider 官方 usage 字段。
// ============================================================

import * as os from "os";
import * as path from "path";
import { buildToolRegistry } from "./tools/index.js";
import { registerSubtaskAgentFactory } from "./agent/subtask-agent-factory.js";
import { HookManager, ToolPipeline } from "./pipeline/hooks.js";
import { buildDefaultRegistry } from "./pipeline/sections.js";
import { MemoryStore } from "./memory.js";
import type { TokenUsageSource } from "./token-usage.js";
import { WriteAheadLog } from "./memory/wal.js";
import { ANCHORED_EDIT_TOOLS } from "./tools/anchored-edit.js";
import { ApprovalGate } from "./guard/approval.js";
import { KillSwitchController } from "./guard/kill-switch.js";
import { MetricsCollector } from "./metrics/collector.js";
import { AgentTelemetry } from "./metrics/agent-telemetry.js";
import { TaskCostLedger, type TaskCostSummary } from "./metrics/task-cost-ledger.js";
import { DurableEventLog } from "./session/durable-event-log.js";
import type { OtelTraceBridge } from "./execution/otel-trace.js";
import type { Channel } from "./channels/types.js";
import { VerificationAgent } from "./pipeline/verification.js";
import { ContextCompactor } from "./context-compactor.js";
import { KnowledgeAgentAdapter } from "./knowledge-agent.js";
import type { AgentConfig, Message, MessageImageAttachment, ToolCall, ToolDefinition } from "./types.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { DiscoveryRegistry } from "./discovery-registry.js";
import { DiscoverySource } from "./discovery-types.js";
import { MissionManager } from "./mission/manager.js";
import { guardConfigFromEnv, type GuardConfig } from "./config.js";
import {
  SessionRegistry,
  type SavedSessionSnapshot,
  type SavedSessionSummary,
} from "./session/session-registry.js";
import { resolveAutoCompactConfig } from "./session/compact-auto.js";
import {
  publishProcessLlmSession,
  resolveLlmSettings,
  resolveProviderApiKey,
  type LlmFieldSources,
  type TemporalTier,
} from "./providers/resolve-llm.js";
import {
  resolveSkillReviewEnabled,
  resolveSkillReviewInterval,
  type SkillReviewOutcome,
} from "./agent/skill-review.js";
import { LlmHttpClient, type LlmChatResponse } from "./providers/llm-client.js";
import { resolveModelRetryPolicy, type ModelRetryEvent } from "./providers/model-retry.js";
import type { RuntimeServices } from "./runtime-services.js";
import { createAgentRuntimeServices } from "./agent/runtime-services-factory.js";
import { ExecutionEventBus } from "./execution/event-bus.js";
import { RuntimeEventJournal } from "./runtime/event-journal.js";
import { SessionActor } from "./runtime/session-actor.js";
import { SessionLease } from "./runtime/session-lease.js";
import { resolveAgentRuntimeMode, type AgentRuntimeMode } from "./runtime/mode.js";
import { GoalEvaluator } from "./session/goal-evaluator.js";
import type { PromptExecutionResult, SessionSnapshot } from "./runtime/types.js";
import { RecoveryController } from "./execution/recovery-controller.js";
import { RunTraceStore } from "./execution/run-trace-store.js";
import type { ExecutionEvent, RecoveryState, RunOutcome } from "./execution/types.js";
import { UsageLedger, type UsageLedgerSnapshot } from "./usage-ledger.js";
import type { JsonHookRunner } from "./hooks/json-hooks.js";
import { formatRecoveryInstruction, formatRecoveryPause } from "./execution/recovery-messages.js";
import { upsertSyntheticMessage } from "./agent/synthetic-messages.js";
import {
  loadVerificationCommand as loadVerificationCommandFile,
  persistVerificationCommand as persistVerificationCommandFile,
  runShellCommand,
  stagesSummary,
} from "./execution/verification-loop.js";
import { reflectiveThink } from "./agent/system-prompt.js";
import {
  runOuterAgentLoop,
  type InnerLoopOutcome,
  type InnerLoopHost,
} from "./agent/main-loop.js";
import { captureUserCorrectionIfAny, initAgentRuntime, performAgentShutdown, type BootstrapHost } from "./agent/bootstrap-initializer.js";
import { cancelBackgroundSkillReview, checkAutoDream, linkSessionGraph, maybeTriggerBackgroundSkillReview, scheduleBackgroundSkillReview, type BackgroundLearningHost } from "./agent/background-learning.js";
import { compactSessionNow, configureCompactorSummarizer, createRefreshedCompactor, type CompactionHost } from "./agent/agent-compaction.js";
import { checkpointSessionForHost, ensureSessionActorForHost, ensureSessionLeaseForHost, forkSessionForHost, getSessionSummaryFromHost, hydrateSessionSnapshotForHost, rewindTurnsForHost, saveSessionForHost, type SessionSnapshotHost } from "./agent/session-snapshot-manager.js";
import { applyLlmSessionForHost, buildSystemPromptForHost, chatForHost, emitModelRetryExecutionForHost, isCostBudgetExhaustedForHost, noteModelRetryForHost, resolveLlmRequestTimeoutForHost, resolveSessionApiKey, validateLlmSessionPatchForHost, type LlmSessionPatch, type ProviderSessionHost } from "./agent/provider-session-controller.js";
import { executeAgentRunInternal, type RunExecutorHost } from "./agent/run-executor.js";

export type { LlmSessionPatch };

/** Minimal surface so agent-runtime does not statically import adapters/dashboard. */
interface DashboardHandle {
  start(): Promise<void>;
  stop(): void;
}

const HOME_DIR = os.homedir();
const DEFAULT_QLING_DIR = path.join(HOME_DIR, ".qling");
const EXPLICIT_ENABLE_VALUES = new Set(["1", "true", "on", "yes"]);

export class MissingApiKeyError extends Error {
  readonly code = "QLING_API_KEY_MISSING";

  constructor(message?: string) {
    super(
      message ??
        "未配置模型 API Key。请运行 `qling setup`，或为当前 provider 设置 QLING_LLM_API_KEY / 对应的 <PROVIDER>_API_KEY；使用本地 Ollama 时可将 endpoint 设为 http://localhost:11434/v1。",
    );
    this.name = "MissingApiKeyError";
  }
}

export function resolveMemoryDreamLlmEnabled(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  return EXPLICIT_ENABLE_VALUES.has(
    String(env.QLING_MEMORY_DREAM_LLM_ENABLED ?? "").trim().toLowerCase(),
  );
}

export class AgentEventEmitter {
  private handlers = new Map<string, Set<Function>>();

  on(event: string, handler: Function): () => void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);
    return () => this.handlers.get(event)?.delete(handler);
  }

  emit(event: string, ...args: unknown[]): void {
    this.handlers.get(event)?.forEach((h) => h(...args));
  }
}

export class AgentLoop extends AgentEventEmitter {
  private llmClient: LlmHttpClient;
  private messages: Message[] = [];
  private config: AgentConfig;
  private turnCount = 0;
  private runCanceledByUser = false;
  private runtimeRootDir: string;
  private requestedFileStateDir: string;
  private memoryDir: string;
  private loggingConfig: NonNullable<AgentConfig["logging"]>;

  private hookManager: HookManager;
  private pipeline: ToolPipeline;
  private sectionRegistry: import("./types.js").PromptSectionRegistry;
  private memoryStore: MemoryStore;
  private verifier: VerificationAgent;
  private compactor: ContextCompactor;
  private lastPromptCache: import("./types.js").PromptCacheEnvelope | undefined;
  private lastSystemPrompt: string | undefined;
  private lastRequestTools: ToolDefinition[] = [];
  private lockedTemporalTier: TemporalTier | undefined;
  private knowledgeAdapter: KnowledgeAgentAdapter;
  private workflowRuntime: WorkflowRuntime;
  private wal: WriteAheadLog | null = null;
  private memoryWalEnabled = false;
  private memoryDreamLLMEnabled = false;
  private memoryDreamTurnThreshold = 24;
  private memoryMaxEntries = 1000;
  private runtimeServices: RuntimeServices;
  private approvalGate: ApprovalGate;
  private metricsCollector: MetricsCollector | null = null;
  private metricsFlushTimer: ReturnType<typeof setInterval> | null = null;
  private dashboardServer: DashboardHandle | null = null;
  private discoveryRegistry: DiscoveryRegistry;
  private missionManager: MissionManager;
  private telemetry: AgentTelemetry | null = null;
  private otelTraceBridge: OtelTraceBridge | null = null;
  private unsubscribeOtelEvents: (() => void) | null = null;
  private channel: Channel | null = null;
  private sessionId: string;
  private sessionCreatedAt: string;
  private sessionRegistry: SessionRegistry;
  private guardConfig: GuardConfig;
  private verificationCommand: string | null = null;
  private readonly executionEventBus = new ExecutionEventBus();
  private readonly recoveryController = new RecoveryController();
  private runTraceStore: RunTraceStore;
  private readonly pendingRunTraceWrites = new Set<Promise<void>>();
  private unsubscribeRunTrace?: () => void;
  private activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null = null;
  private runAbortController: AbortController | null = null;
  private readonly backgroundTerminationPromises = new Set<Promise<void>>();
  private readonly agentRuntimeMode: AgentRuntimeMode = resolveAgentRuntimeMode();
  private runtimeJournal: RuntimeEventJournal | null = null;
  private sessionActor: SessionActor | null = null;
  private sessionActorId: string | null = null;
  private sessionActorReset: Promise<void> | null = null;
  private sessionLease: SessionLease | null = null;

  private lastStrategyTier?: string;
  private lastCompletionStatus?: string;
  private sessionTokens = 0;
  private sessionPromptTokens = 0;
  private sessionCompletionTokens = 0;
  private tokenUsageSource: TokenUsageSource = "unknown";
  private usageLedger = new UsageLedger({
    inputUsdPerMillion: process.env.QLING_COST_INPUT_USD_PER_MILLION,
    outputUsdPerMillion: process.env.QLING_COST_OUTPUT_USD_PER_MILLION,
  });
  private initPromise: Promise<void>;
  private shutdownPromise: Promise<void> | null = null;
  private compactionCount = 0;
  private retryCountTotal = 0;
  private modelRetryBudget: { remaining: number } = { remaining: 20 };
  private stickyModel: string | null = null;
  private llmActivityNotice: string | null = null;
  private startupProvider = "deepseek";
  private llmSources: LlmFieldSources = {
    provider: "default",
    endpoint: "default",
    model: "default",
    apiKey: "default",
  };
  private toolCallTotal = 0;
  private itersSinceSkill = 0;
  private skillReviewEnabled = resolveSkillReviewEnabled();
  private skillReviewInterval = resolveSkillReviewInterval();
  private skillReviewAbortController: AbortController | null = null;
  private toolFailureTotal = 0;
  private jsonHookRunner: JsonHookRunner | null = null;
  private readonly killSwitch: KillSwitchController;
  private readonly costLedger = new TaskCostLedger();
  private durableEventLog: DurableEventLog | null = null;

  constructor(
    config: Partial<AgentConfig> & { llmSources?: LlmFieldSources } = {},
    options: { allowUnconfiguredStartup?: boolean } = {},
  ) {
    super();
    const resolved = resolveLlmSettings(
      {
        provider: config.provider,
        endpoint: config.endpoint,
        model: config.model,
        apiKey: config.apiKey,
        sources: {
          provider: config.llmSources?.provider ?? (config.provider ? "session" : undefined),
          endpoint: config.llmSources?.endpoint ?? (config.endpoint ? "session" : undefined),
          model: config.llmSources?.model ?? (config.model ? "session" : undefined),
          apiKey: config.llmSources?.apiKey ?? (config.apiKey !== undefined ? "session" : undefined),
          endpointTrusted: config.llmSources?.endpointTrusted,
        },
      },
      process.env,
    );
    const provider = resolved.provider;
    const endpoint = resolved.endpoint;
    const apiKey = resolveSessionApiKey(resolved.apiKey, endpoint, provider);
    if (!apiKey && !options.allowUnconfiguredStartup) {
      const refusal = resolveProviderApiKey(provider, process.env, { startupProvider: provider });
      throw new MissingApiKeyError(refusal.message);
    }
    this.llmSources = resolved.sources;
    if (!process.env.QLING_LLM_STARTUP_PROVIDER) {
      process.env.QLING_LLM_STARTUP_PROVIDER = process.env.QLING_LLM_PROVIDER || provider;
    }
    this.startupProvider = process.env.QLING_LLM_STARTUP_PROVIDER || provider;
    this.requestedFileStateDir = config.runtime?.fileStateDir ?? process.env.QLING_FILE_STATE_DIR ?? DEFAULT_QLING_DIR;
    this.runtimeRootDir = path.resolve(this.requestedFileStateDir);
    this.killSwitch = new KillSwitchController({ stateDir: this.runtimeRootDir });
    this.runTraceStore = new RunTraceStore({ rootDir: path.join(this.runtimeRootDir, "runs") });
    this.unsubscribeRunTrace = this.executionEventBus.subscribe((event) => {
      if (!config.subagent) {
        const write = this.runTraceStore.append(event).catch(() => undefined);
        this.pendingRunTraceWrites.add(write);
        void write.then(() => this.pendingRunTraceWrites.delete(write));
      }
      this.emit("execution", event);
    });
    this.memoryDir = path.join(this.runtimeRootDir, "memory");
    this.loggingConfig = {
      level: config.logging?.level ?? "info",
      format: config.logging?.format ?? "text",
      inspectPrompt: config.logging?.inspectPrompt ?? false,
      inspectRequest: config.logging?.inspectRequest ?? false,
      inspectDumpDir: config.logging?.inspectDumpDir ?? path.join(this.runtimeRootDir, "inspect"),
    };
    this.config = {
      apiKey,
      provider,
      endpoint,
      model: resolved.model,
      systemPrompt: config.systemPrompt ?? "", rawSystemPrompt: config.rawSystemPrompt, maxRecentImages: config.maxRecentImages,
      maxIterations: config.maxIterations ?? 50,
      iterationPolicy: config.iterationPolicy ?? "fixed",
      maxModelTurns: config.maxModelTurns ?? 0,
      enforceResultEvaluation: config.enforceResultEvaluation,
      allowReasoningFallback: config.allowReasoningFallback,
      tools: (config.tools ?? buildToolRegistry()).map((tool) => ({ ...tool })),
      runtime: {
        workspaceDir: config.runtime?.workspaceDir ?? process.env.QLING_WORKSPACE_DIR ?? process.cwd(),
        fileCacheDir: config.runtime?.fileCacheDir ?? process.env.QLING_FILE_CACHE_DIR ?? path.join(this.runtimeRootDir, "cache"),
        fileStateDir: this.runtimeRootDir,
        toolAllowlist: config.runtime?.toolAllowlist,
        maxSteps: config.runtime?.maxSteps ?? 50,
        parseRetries: config.runtime?.parseRetries ?? 2,
        toolRepeatLimit: config.runtime?.toolRepeatLimit ?? 6,
        timeoutMs: config.runtime?.timeoutMs ?? 300_000,
        providerRetryLimit: config.runtime?.providerRetryLimit ?? resolveModelRetryPolicy().maxRetries,
      },
      logging: this.loggingConfig,
      experimental: { streaming: config.experimental?.streaming ?? false },
      subagent: config.subagent
        ? { parentSessionId: config.subagent.parentSessionId, role: config.subagent.role, mcpRegistry: config.subagent.mcpRegistry }
        : undefined,
    };
    if (!this.config.subagent) {
      publishProcessLlmSession({ provider: this.config.provider ?? provider, endpoint: this.config.endpoint ?? endpoint, model: this.config.model, apiKey: this.config.apiKey, endpointTrusted: resolved.sources.endpointTrusted });
    }
    if (EXPLICIT_ENABLE_VALUES.has(String(process.env.QLING_EXPERIMENTAL_ANCHORED_EDIT ?? "").toLowerCase())) {
      this.config.tools = [...this.config.tools, ...ANCHORED_EDIT_TOOLS];
    }
    this.sectionRegistry = buildDefaultRegistry(this.config.tools);
    this.sessionId = "session-" + Date.now();
    this.sessionCreatedAt = new Date().toISOString();
    this.approvalGate = new ApprovalGate();
    this.guardConfig = guardConfigFromEnv();
    this.sessionRegistry = new SessionRegistry({ stateDir: this.runtimeRootDir });
    this.hookManager = new HookManager(this.config.tools, this.guardConfig);
    this.hookManager.setWorkspaceDir(this.getWorkspaceDir());
    this.pipeline = new ToolPipeline(this.config.tools, this.hookManager, this.killSwitch);
    this.pipeline.setSessionId(this.sessionId);
    this.memoryStore = new MemoryStore(this.memoryDir, {
      workspaceDir: this.config.runtime?.workspaceDir || undefined,
    });
    {
      const autoCfg = resolveAutoCompactConfig(process.env, this.config.model);
      this.compactor = new ContextCompactor(autoCfg.maxTokens, this.config.model);
    }
    this.knowledgeAdapter = new KnowledgeAgentAdapter(this.memoryStore);
    this.workflowRuntime = new WorkflowRuntime(path.join(this.runtimeRootDir, "workflows"));
    const discoverySources: DiscoverySource[] = [];
    try {
      const localDirs = JSON.parse(process.env.QLING_DISCOVERY_LOCAL_DIRS || "[]");
      localDirs.forEach((dir: string, i: number) => discoverySources.push({ id: `local-${i}`, uri: dir, type: "local" }));
      const remoteManifests = JSON.parse(process.env.QLING_DISCOVERY_REMOTE_MANIFESTS || "[]");
      remoteManifests.forEach((url: string, i: number) => discoverySources.push({ id: `remote-${i}`, uri: url, type: "remote" }));
    } catch {
      // ignore parse errors
    }
    this.discoveryRegistry = new DiscoveryRegistry(discoverySources, { guardConfig: this.guardConfig });
    this.missionManager = new MissionManager(this.runtimeRootDir);
    this.llmClient = new LlmHttpClient({
      authStateDir: this.runtimeRootDir,
      endpoint,
      apiKey: this.config.apiKey,
      timeoutMs: resolveLlmRequestTimeoutForHost(this.asProviderHost()),
      provider: this.config.provider,
    });
    this.runtimeServices = createAgentRuntimeServices({
      config: this.config,
      llmClient: this.llmClient, memoryStore: this.memoryStore,
      stateDir: this.runtimeRootDir,
      pipeline: this.pipeline, approvalGate: this.approvalGate,
      channel: () => this.channel,
      sessionId: () => this.sessionId,
      registry: () => this.runtimeServices?.getMcpRegistry() ?? null,
      signal: () => this.runAbortController?.signal,
    });
    this.runtimeServices.setParentScope(() => ({
      sessionId: this.sessionId,
      hookRunner: this.jsonHookRunner,
      mcpRegistry: this.runtimeServices.getMcpRegistry(),
    }));
    this.verifier = new VerificationAgent(this.llmClient, this.config.model);
    configureCompactorSummarizer(this.asCompactionHost(), this.compactionOps());
    this.initPromise = initAgentRuntime(this.asBootstrapHost(), this.bootstrapOps());
  }

  private asBootstrapHost(): BootstrapHost { return this as unknown as BootstrapHost; }
  private bootstrapOps() {
    return {
      agentLoopInstance: this,
      resolveMemoryDreamLlmEnabled: () => resolveMemoryDreamLlmEnabled(),
      ensureSessionActor: () => ensureSessionActorForHost(this.asSessionHost()),
      waitForBackgroundTerminations: () => this.waitForBackgroundTerminations(),
      cancelBackgroundSkillReview: () => cancelBackgroundSkillReview(this.asLearningHost()),
      linkSessionGraph: () => linkSessionGraph(this.asLearningHost()),
    };
  }
  private asLearningHost(): BackgroundLearningHost { return this as unknown as BackgroundLearningHost; }
  private asCompactionHost(): CompactionHost { return this as unknown as CompactionHost; }
  private compactionOps() {
    return {
      isCostBudgetExhausted: () => isCostBudgetExhaustedForHost(this.asProviderHost()),
      noteModelRetry: (e: ModelRetryEvent, p: boolean) => noteModelRetryForHost(this.asProviderHost(), e, p),
    };
  }
  private asSessionHost(): SessionSnapshotHost { return this as unknown as SessionSnapshotHost; }
  private sessionOps() { return { waitForBackgroundTerminations: () => this.waitForBackgroundTerminations() }; }
  private asProviderHost(): ProviderSessionHost { return this as unknown as ProviderSessionHost; }
  private providerOps() {
    return {
      refreshCompactor: () => { this.compactor = createRefreshedCompactor(this.config.model); },
      configureCompactorSummarizer: () => configureCompactorSummarizer(this.asCompactionHost(), this.compactionOps()),
    };
  }

  // --- Getters & Runtime Controls ---
  getWorkflowRuntime(): WorkflowRuntime { return this.workflowRuntime; }
  getMemoryStore(): MemoryStore { return this.memoryStore; }
  getDiscoveryRegistry(): DiscoveryRegistry { return this.discoveryRegistry; }
  getMissionManager(): MissionManager { return this.missionManager; }
  getRuntimeRootDir(): string { return this.runtimeRootDir; }
  getAgentRuntimeMode(): AgentRuntimeMode { return this.agentRuntimeMode; }
  getRuntimeSnapshot(): SessionSnapshot | null { return this.sessionActor?.getSnapshot() ?? null; }
  async refreshRuntimeSnapshot(): Promise<SessionSnapshot | null> {
    if (this.agentRuntimeMode !== "actor") return this.getRuntimeSnapshot();
    return (await ensureSessionActorForHost(this.asSessionHost())).getSnapshot();
  }
  getWorkspaceDir(): string { return this.config.runtime?.workspaceDir ?? process.cwd(); }
  getMessagesSnapshot(): Message[] { return this.messages.map((message) => ({ ...message })); }
  getVerificationCommand(): string | null { return this.verificationCommand; }
  getActiveRun(): Readonly<typeof this.activeRun> { return this.activeRun ? { ...this.activeRun } : null; }
  getRecoveryState(): RecoveryState | null {
    try { return this.recoveryController.getRecoveryState(); } catch { return null; }
  }
  subscribeExecutionEvents(listener: (event: ExecutionEvent) => void): () => void {
    return this.executionEventBus.subscribe(listener);
  }
  applyRecoveryAction(action: "retry" | "next" | "edit" | "cancel"): { state: RecoveryState; prompt?: string } {
    const state = this.recoveryController.applyAction(action);
    if ((action === "cancel" || action === "edit") && this.activeRun) {
      this.scheduleBackgroundTermination(this.activeRun.runId);
      this.executionEventBus.completeRun(this.activeRun.runId, "canceled");
      this.activeRun = null;
    }
    return { state, ...(action === "edit" ? { prompt: state.originalTask } : {}) };
  }
  async listRunTraceIds(): Promise<string[]> { return this.runTraceStore.listRunIds(this.sessionId); }
  async readRunTrace(runId: string): Promise<ExecutionEvent[]> { return this.runTraceStore.readRun(this.sessionId, runId); }
  async getRecentRunTrace(sessionId = this.sessionId, runId?: string): Promise<ExecutionEvent[]> {
    const target = runId ?? (await this.runTraceStore.listRunIds(sessionId))[0];
    if (!target) return [];
    return (await this.runTraceStore.queryRecent(sessionId, target, { limit: 50 })).events;
  }
  async setVerificationCommand(cmd: string | null): Promise<void> {
    this.verificationCommand = cmd;
    await this.persistVerificationCommand();
  }
  getSessionStats() {
    const usage = this.usageLedger.snapshot();
    return {
      sessionId: this.sessionId,
      turnCount: this.turnCount,
      tokens: this.sessionTokens,
      promptTokens: this.sessionPromptTokens,
      completionTokens: this.sessionCompletionTokens,
      tokenSource: this.tokenUsageSource,
      compactions: this.compactionCount,
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: usage.cacheCreationTokens } : {}),
      ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
      ...(usage.costUsd ? { costUsd: usage.costUsd } : {}),
      costIsPartial: usage.costIsPartial,
      usageIsIncomplete: usage.usageIsIncomplete,
      ...(this.lastStrategyTier ? { strategyTier: this.lastStrategyTier } : {}),
      ...(this.lastCompletionStatus ? { completionStatus: this.lastCompletionStatus } : {}),
    };
  }
  getUsageSnapshot(): UsageLedgerSnapshot { return this.usageLedger.snapshot(); }
  getSessionSummary(): SavedSessionSummary { return getSessionSummaryFromHost(this.asSessionHost()); }
  syncWorkflowState(checkpoint: any): void {
    if (checkpoint.history) this.turnCount = checkpoint.history.length;
    if (checkpoint.contextSnapshot) this.messages = checkpoint.contextSnapshot;
  }

  async waitForInit(): Promise<void> { return this.initPromise; }

  addUserMessage(content: string, displayText?: string, images?: MessageImageAttachment[]): void {
    this.messages.push({ role: "user", content, ...(displayText === undefined ? {} : { display_text: displayText }), ...(images?.length ? { images } : {}) });
    this.knowledgeAdapter.onUserMessage(content);
    void captureUserCorrectionIfAny(this.memoryStore, content);
  }

  async run(): Promise<string> {
    const outcome = await this.runDetailed();
    if (outcome.status === "failed" || outcome.status === "canceled") {
      const error = new Error(outcome.text) as Error & { code?: string };
      error.name = outcome.status === "canceled" ? "AgentRunCanceledError" : "AgentRunFailedError";
      error.code = outcome.status === "canceled" ? "RUN_CANCELED" : "RUN_FAILED";
      throw error;
    }
    return outcome.text;
  }

  async submitPromptDetailed(prompt: string, priority: "normal" | "interjection" = "normal"): Promise<PromptExecutionResult> {
    await this.initPromise;
    if (this.agentRuntimeMode === "legacy") {
      this.addUserMessage(prompt);
      const outcome = await this.runDetailed();
      return {
        status: outcome.status === "succeeded" ? "completed" : outcome.status === "exhausted" || outcome.status === "paused" ? "paused" : outcome.status,
        text: outcome.text,
      };
    }
    const actor = await ensureSessionActorForHost(this.asSessionHost());
    return (await actor.dispatch({
      type: priority === "interjection" ? "interject" : "submit_prompt",
      prompt,
    })) as PromptExecutionResult;
  }

  async submitPrompt(prompt: string, priority: "normal" | "interjection" = "normal"): Promise<string> {
    const result = await this.submitPromptDetailed(prompt, priority);
    if (result.status === "failed" || result.status === "canceled") {
      const error = new Error(result.text) as Error & { code?: string };
      error.name = result.status === "canceled" ? "AgentRunCanceledError" : "AgentRunFailedError";
      error.code = result.status === "canceled" ? "RUN_CANCELED" : "RUN_FAILED";
      throw error;
    }
    return result.text;
  }

  async interjectPrompt(prompt: string): Promise<string> { return this.submitPrompt(prompt, "interjection"); }
  async waitForRuntimeIdle(): Promise<void> { await this.sessionActor?.waitForIdle(); }
  async resumeRuntimeSession(): Promise<void> {
    if (this.agentRuntimeMode !== "actor") throw new Error("actor runtime is not enabled");
    const actor = await ensureSessionActorForHost(this.asSessionHost());
    await actor.dispatch({ type: "resume_session" });
  }

  async cancelRuntimeTurn(reason = "user_canceled"): Promise<boolean> {
    if (this.agentRuntimeMode !== "actor" || !this.sessionActor) {
      const canceled = this.cancelActiveRun();
      await this.waitForBackgroundTerminations();
      return canceled;
    }
    const canceled = this.cancelActiveRun();
    await this.sessionActor.dispatch({ type: "cancel_turn", reason });
    await this.waitForBackgroundTerminations();
    return canceled;
  }

  async runDetailed(): Promise<RunOutcome> {
    await this.initPromise;
    if (!this.config.apiKey) throw new MissingApiKeyError();
    ensureSessionLeaseForHost(this.asSessionHost());
    cancelBackgroundSkillReview(this.asLearningHost());
    if (this.runAbortController) throw new Error("agent run already in progress");
    const controller = new AbortController();
    this.runAbortController = controller;
    this.runCanceledByUser = false;
    const iterationBudget = { modelTurns: 0, initialToolCalls: this.toolCallTotal };
    const retryPolicy = resolveModelRetryPolicy();
    this.modelRetryBudget = { remaining: retryPolicy.runRetryBudget };
    this.stickyModel = null;
    try {
      const outcome = await runOuterAgentLoop({
        sessionId: this.sessionId,
        activeRun: this.activeRun,
        messages: this.messages,
        executionEventBus: this.executionEventBus,
        recoveryController: this.recoveryController,
        emit: (event, ...args) => this.emit(event, ...args),
        getRecoveryState: () => this.getRecoveryState(),
        formatRecoveryPause: (reason, next) => this.formatRecoveryPause(reason, next),
        applyRecoveryStrategy: (failure, strategy) => this.applyRecoveryStrategy(failure, strategy),
        setActiveRun: (run) => { this.activeRun = run; },
        executeInner: () => this.executeRunInternal(iterationBudget),
        isCanceled: () => controller.signal.aborted,
        providerRetryLimit: this.config.runtime?.providerRetryLimit,
        checkpointSession: () => this.checkpointSession(),
        onProviderRetry: () => { this.retryCountTotal++; },
      });
      if (outcome.status === "succeeded" && !controller.signal.aborted) {
        maybeTriggerBackgroundSkillReview(this.asLearningHost(), iterationBudget);
      }
      return outcome;
    } finally {
      if (this.runAbortController === controller) this.runAbortController = null;
    }
  }

  cancelActiveRun(): boolean {
    cancelBackgroundSkillReview(this.asLearningHost());
    const controller = this.runAbortController;
    if (!controller || controller.signal.aborted) return false;
    const runId = this.activeRun?.runId;
    this.runCanceledByUser = true;
    controller.abort();
    this.approvalGate.cancelAll();
    if (runId) this.scheduleBackgroundTermination(runId);
    return true;
  }

  private scheduleBackgroundTermination(runId: string): void {
    const pending = (async () => {
      const { getBackgroundTaskRegistry } = await import("./runtime/background-tasks.js");
      await getBackgroundTaskRegistry(this.runtimeRootDir).terminateOwned({
        workspaceDir: this.getWorkspaceDir(),
        sessionId: this.sessionId,
        runId,
        leaseToken: this.sessionLease?.token,
      });
    })().catch((error) => {
      this.emit("background_cancel_failed", runId, error instanceof Error ? error.message : String(error));
    }).finally(() => {
      this.backgroundTerminationPromises.delete(pending);
    });
    this.backgroundTerminationPromises.add(pending);
  }

  private async waitForBackgroundTerminations(): Promise<void> {
    while (this.backgroundTerminationPromises.size > 0) {
      await Promise.allSettled([...this.backgroundTerminationPromises]);
    }
  }

  pauseActiveRun(): boolean {
    const controller = this.runAbortController;
    if (!controller || controller.signal.aborted) return false;
    this.recoveryController.pauseActiveRun();
    controller.abort();
    this.approvalGate.cancelAll();
    return true;
  }

  private async chat(systemPrompt: string, overrides: Record<string, any> = {}): Promise<LlmChatResponse> {
    return chatForHost(this.asProviderHost(), systemPrompt, overrides);
  }
  private async checkAutoDream(): Promise<void> { return checkAutoDream(this.asLearningHost()); }
  private async linkSessionGraph(): Promise<void> { return linkSessionGraph(this as unknown as BackgroundLearningHost); }
  private async performShutdown(): Promise<void> { return performAgentShutdown(this.asBootstrapHost(), this.bootstrapOps()); }

  private async executeRunInternal(iterationBudget?: InnerLoopHost["iterationBudget"]): Promise<InnerLoopOutcome> {
    return executeAgentRunInternal(
      this as unknown as RunExecutorHost,
      {
        buildSystemPrompt: () => buildSystemPromptForHost(this.asProviderHost()),
        chat: (systemPrompt: string, overrides?: Record<string, unknown>) =>
          this.chat(systemPrompt, overrides ?? {}),
        reflectiveThink: (tc: ToolCall) =>
          reflectiveThink(tc, (sp, ov) => this.chat(sp, ov ?? {})),
        checkAutoDream: () => this.checkAutoDream(),
      },
      iterationBudget,
    );
  }

  private formatRecoveryPause(reason: string, next: string): string {
    return formatRecoveryPause({
      reason,
      next,
      state: this.getRecoveryState(),
      verificationStagesSummary: this.getVerificationStagesSummary(),
    });
  }

  private async applyRecoveryStrategy(failure: { category: string; message: string }, strategy?: string): Promise<void> {
    if (strategy === "compact_context_once") {
      const result = await this.compactSessionNow();
      upsertSyntheticMessage(
        this.messages,
        "recovery_instruction",
        formatRecoveryInstruction(failure, strategy) +
          `\n上下文压缩结果: before=${result.beforeCount} after=${result.afterCount} changed=${result.changed}`,
      );
      return;
    }
    upsertSyntheticMessage(this.messages, "recovery_instruction", formatRecoveryInstruction(failure, strategy));
  }

  // --- LLM & Tool Configuration ---
  getModel(): string { return this.config.model; }
  getProvider(): string { return this.config.provider ?? "unknown"; }
  getEndpoint(): string { return this.config.endpoint ?? ""; }
  getApiKey(): string { return this.config.apiKey; }
  getStartupProvider(): string { return this.startupProvider; }
  getLlmFieldSources(): LlmFieldSources { return { ...this.llmSources }; }
  getLlmActivityNotice(): string | null { return this.llmActivityNotice; }
  createGoalEvaluator(): GoalEvaluator {
    return new GoalEvaluator({
      currentSession: () => ({
        client: this.llmClient,
        model: this.config.model,
        provider: this.config.provider ?? "unknown",
        endpoint: this.config.endpoint ?? "",
        apiKey: this.config.apiKey,
      }),
    });
  }
  setModel(model: string): void { this.applyLlmSession({ model }); }
  validateLlmSessionPatch(patch: LlmSessionPatch) {
    return validateLlmSessionPatchForHost(this.asProviderHost(), patch);
  }
  applyLlmSession(patch: LlmSessionPatch) {
    return applyLlmSessionForHost(this.asProviderHost(), this.providerOps(), patch);
  }
  getToolCount(): number { return this.config.tools.length; }
  reset(systemPrompt?: string): void {
    if (systemPrompt !== undefined) this.config.systemPrompt = systemPrompt;
    this.messages = [];
    this.turnCount = 0;
    this.sessionTokens = 0;
    this.sessionPromptTokens = 0;
    this.sessionCompletionTokens = 0;
    this.tokenUsageSource = "unknown";
    this.usageLedger.reset();
    this.memoryStore.resetSession();
    this.sectionRegistry.clearCache();
    this.compactor.resetBreaker();
  }
  setChannel(channel: Channel): void { this.channel = channel; }
  getSessionId(): string { return this.sessionId; }
  getTools(): ToolDefinition[] { return this.config.tools; }
  setTools(tools: ToolDefinition[]): void {
    this.config.tools = tools.map((tool) => ({ ...tool }));
    this.pipeline.setToolDefs(this.config.tools);
  }
  getJsonHookRunner(): JsonHookRunner | null { return this.jsonHookRunner; }
  getSessionLeaseToken(): string | undefined { return this.sessionLease?.token; }
  getPermissionMode(): "allow" | "deny" | "ask" { return this.hookManager.getPermissionDefaultDecision(); }
  setPermissionMode(mode: "allow" | "deny" | "ask"): void {
    this.hookManager.setPermissionDefaultDecision(mode);
    this.guardConfig.permissions.default = mode;
    process.env.QLING_GUARD_PERMISSIONS_DEFAULT = mode;
  }
  isPlanMode(): boolean { return this.hookManager.isPlanMode(); }
  setPlanMode(enabled: boolean): void {
    this.hookManager.setPlanMode(enabled);
    process.env.QLING_PLAN_MODE = enabled ? "1" : "0";
  }
  isTurboMode(): boolean { return this.hookManager.isTurboMode(); }
  setTurboMode(enabled: boolean): void { this.hookManager.setTurboMode(enabled); }
  getSessionMode(): "agent" | "plan" { return this.isPlanMode() ? "plan" : "agent"; }
  async compactSessionNow(options: { recentKeep?: number; theme?: string } = {}) {
    return compactSessionNow(this.asCompactionHost(), options);
  }
  async rewindTurns(turns = 1) { return rewindTurnsForHost(this.asSessionHost(), turns); }
  async forkSession(nameHint?: string) { return forkSessionForHost(this.asSessionHost(), this.sessionOps(), nameHint); }
  getTaskCostSummary(): TaskCostSummary { return this.costLedger.summarizeTask(this.sessionId); }
  exportCostOtelAttributes(): Record<string, string | number> {
    return this.costLedger.exportOtelAttributes(this.sessionId);
  }
  isKillSwitchActive(): boolean { return this.killSwitch.isActive(); }

  async shutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown().finally(async () => {
      try { this.durableEventLog?.close(); } catch { /* ignore sqlite close error on shutdown */ }
      this.unsubscribeRunTrace?.();
      await Promise.all(this.pendingRunTraceWrites);
    });
    return this.shutdownPromise;
  }

  // --- Session Persistence ---
  async checkpointSession(): Promise<string> { return checkpointSessionForHost(this.asSessionHost()); }
  async saveSession(name?: string): Promise<string> { return saveSessionForHost(this.asSessionHost(), name); }
  async loadSession(name: string): Promise<boolean> { return (await this.restoreSession(name)) !== null; }
  async listSessions(): Promise<string[]> {
    return (await this.listSessionsDetailed()).map((session) => `${session.name}.json`);
  }
  async listSessionsDetailed(): Promise<SavedSessionSummary[]> { return this.sessionRegistry.list(); }
  async restoreSession(nameOrSessionId: string): Promise<SavedSessionSummary | null> {
    const snapshot = await this.sessionRegistry.load(nameOrSessionId);
    if (!snapshot) return null;
    return hydrateSessionSnapshotForHost(this.asSessionHost(), this.sessionOps(), snapshot);
  }
  async restoreLatestSession(): Promise<SavedSessionSummary | null> {
    const snapshot = await this.sessionRegistry.loadLatest();
    if (!snapshot) return null;
    return hydrateSessionSnapshotForHost(this.asSessionHost(), this.sessionOps(), snapshot);
  }

  // --- Verification & Background Skill Review ---
  getVerificationStagesSummary(): string { return stagesSummary(this.verificationCommand); }
  async persistVerificationCommand(): Promise<void> {
    await persistVerificationCommandFile(this.getWorkspaceDir(), this.verificationCommand);
  }
  async loadVerificationCommand(): Promise<void> {
    this.verificationCommand = await loadVerificationCommandFile(this.getWorkspaceDir());
  }
  runVerificationCommand(cmd: string, runtime: "native" | "wsl" = "native") {
    return runShellCommand(cmd, this.getWorkspaceDir(), runtime, this.runAbortController?.signal);
  }
  async runSkillReviewNow(focus?: string): Promise<SkillReviewOutcome> {
    await this.initPromise;
    return scheduleBackgroundSkillReview(this.asLearningHost(), focus);
  }
  protected emitModelRetryExecution(type: string, modelRetry: NonNullable<ExecutionEvent["modelRetry"]>): void {
    emitModelRetryExecutionForHost(this.asProviderHost(), type, modelRetry);
  }
}

registerSubtaskAgentFactory((config) => new AgentLoop(config));
