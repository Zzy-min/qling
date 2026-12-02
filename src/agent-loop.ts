// ============================================================
// 轻灵 - Agent Loop v2（整合 Pipeline Hook + Section Prompt）
// Token 计数仅采用 provider 官方 usage 字段。
// ============================================================

import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";
import { createHash } from "node:crypto";
import { buildToolRegistry } from "./tools/index.js";
import { HookManager, ToolPipeline } from "./pipeline/hooks.js";
import { buildDefaultRegistry } from "./pipeline/sections.js";
import { MemoryStore } from "./memory.js";
import type { TokenUsageSource } from "./token-usage.js";
import { WriteAheadLog } from "./memory/wal.js";
import { runAutoDream } from "./memory/lifecycle.js";
import { MCPRegistry } from "./mcp/registry.js";
import { mcpToolsToNativeDefinitions } from "./mcp/bridge.js";
import { MCP_CATALOG_TOOLS } from "./tools/mcp-catalog.js";
import { ANCHORED_EDIT_TOOLS } from "./tools/anchored-edit.js";
import { ApprovalGate } from "./guard/approval.js";
import { KillSwitchController } from "./guard/kill-switch.js";
import { MetricsCollector } from "./metrics/collector.js";
import { AgentTelemetry } from "./metrics/agent-telemetry.js";
import { TaskCostLedger, type TaskCostSummary } from "./metrics/task-cost-ledger.js";
import { DurableEventLog } from "./session/durable-event-log.js";
import { createOtelTraceBridge, type OtelTraceBridge } from "./execution/otel-trace.js";
import { getPackageVersion } from "./package-version.js";
import type { Channel } from "./channels/types.js";
import type { MCPServerConfig } from "./types.js";
import { VerificationAgent } from "./pipeline/verification.js";
import { ContextCompactor } from "./context-compactor.js";
import { KnowledgeAgentAdapter } from "./knowledge-agent.js";
import type { AgentConfig, Message, ToolCall, ToolDefinition } from "./types.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { WorkflowBuilder } from "./workflow-types.js";
import { DiscoveryRegistry } from "./discovery-registry.js";
import { DiscoverySource } from "./discovery-types.js";
import { MissionManager } from "./mission/manager.js";
import { getSkillDirs } from "./tools/skill.js";
import { listSkills } from "./skills/registry.js";
import { buildSkillsSection } from "./pipeline/sections.js";
import { setCustomPatterns } from "./guard/content-filter.js";
import { guardConfigFromEnv, type GuardConfig } from "./config.js";
import {
  SessionRegistry,
  type SavedSessionSnapshot,
  type SavedSessionSummary,
} from "./session/session-registry.js";
import {
  applySessionSnapshot,
  buildSessionSnapshot,
  defaultSessionSaveName,
} from "./session/session-persistence.js";
import { deriveSessionTitle } from "./session/session-title.js";
import {
  resolveForkName,
  resolveRewindTurns,
  rewindByUserTurns,
} from "./session/session-lifecycle.js";
import { resolveAutoCompactConfig } from "./session/compact-auto.js";
import { buildPlanModeSystemAddon } from "./plan/plan-artifacts.js";
import {
  apiKeyRequiredForEndpoint,
  isLoopbackEndpoint,
} from "./providers/presets.js";
import {
  isHttpEndpoint,
  normalizeLlmEndpoint,
  captureGenericCredentialOrigin,
  isUsableApiKey,
  publishProcessLlmSession,
  resolveLlmSettings,
  resolveProviderApiKey,
  resolveTemporalTierSelection,
  validateModelName,
  type LlmFieldSources,
  type TemporalTier,
} from "./providers/resolve-llm.js";
import {
  resolveSkillReviewEnabled,
  resolveSkillReviewInterval,
  runBackgroundSkillReview,
  type SkillReviewOutcome,
} from "./agent/skill-review.js";
import { LlmHttpClient, type LlmChatResponse } from "./providers/llm-client.js";
import {
  callModelWithRetry,
  resolveModelRetryPolicy,
  type ModelRetryEvent,
} from "./providers/model-retry.js";
import { resolveCostBudgetSignal } from "./cost-budget.js";
import { RuntimeServices } from "./runtime-services.js";
import { ExecutionEventBus } from "./execution/event-bus.js";
import { RuntimeEventJournal } from "./runtime/event-journal.js";
import { SessionActor } from "./runtime/session-actor.js";
import { SessionLease } from "./runtime/session-lease.js";
import { getBackgroundTaskRegistry } from "./runtime/background-tasks.js";
import { resolveAgentRuntimeMode, type AgentRuntimeMode } from "./runtime/mode.js";
import { GoalEvaluator } from "./session/goal-evaluator.js";
import type { PromptExecutionResult, SessionSnapshot } from "./runtime/types.js";
import { projectSessionEvents } from "./runtime/session-projector.js";
import { redactPromptDiagnostics } from "./harness/prompt-envelope.js";
import { RecoveryController } from "./execution/recovery-controller.js";
import { RunTraceStore } from "./execution/run-trace-store.js";
import { reconcileInterruptedSession } from "./session/interrupted-run.js";
import type { ExecutionEvent, RecoveryState, RunOutcome } from "./execution/types.js";
import { UsageLedger } from "./usage-ledger.js";
import type { UsageLedgerSnapshot } from "./usage-ledger.js";
import { installJsonHooks, type JsonHookRunner } from "./hooks/json-hooks.js";
import { claimUntrustedWorkspaceHint } from "./guard/workspace-trust.js";
import { loadRoleCatalog } from "./agents/role-loader.js";
import {
  filterToolsForRole,
  normalizeSubAgentRole,
  roleAllowlistIncludesMcp,
} from "./agents/roles.js";
import {
  formatRecoveryInstruction,
  formatRecoveryPause,
} from "./execution/recovery-messages.js";
import { upsertSyntheticMessage } from "./agent/synthetic-messages.js";
import {
  loadVerificationCommand as loadVerificationCommandFile,
  persistVerificationCommand as persistVerificationCommandFile,
  runShellCommand,
  stagesSummary,
} from "./execution/verification-loop.js";
import {
  assembleStructuredSystemPrompt,
  buildPromptInspectSnapshot,
  reflectiveThink,
} from "./agent/system-prompt.js";
import { executeAgentShutdown } from "./agent/lifecycle-shutdown.js";
import {
  emitModelRetryExecutionEvent,
  handleModelRetryTelemetry,
  type ModelRetryTelemetryHost,
} from "./agent/telemetry-bridge.js";
import { selectToolsForRequest } from "./harness/tool-capability.js";
import {
  canWriteMidTurnCheckpoint,
  runInnerIterationLoop,
  runOuterAgentLoop,
  type InnerLoopOutcome,
  type InnerLoopHost,
  type TokenCounters,
} from "./agent/main-loop.js";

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
        "未配置模型 API Key。请运行 `qling setup`，或为当前 provider 设置 QLING_LLM_API_KEY / 对应的 <PROVIDER>_API_KEY；使用本地 Ollama 时可将 endpoint 设为 http://localhost:11434/v1。"
    );
    this.name = "MissingApiKeyError";
  }
}

export function resolveMemoryDreamLlmEnabled(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): boolean {
  return EXPLICIT_ENABLE_VALUES.has(
    String(env.QLING_MEMORY_DREAM_LLM_ENABLED ?? "").trim().toLowerCase()
  );
}

/** 本地 loopback / ollama 允许空 key，用占位符满足 OpenAI 兼容 Authorization 头 */
function resolveSessionApiKey(raw: string, endpoint: string, provider: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed) return trimmed;
  if (!apiKeyRequiredForEndpoint(endpoint, provider) || isLoopbackEndpoint(endpoint)) {
    return "local";
  }
  return "";
}

export interface LlmSessionPatch {
  model?: string;
  provider?: string;
  endpoint?: string;
  apiKey?: string;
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
  // --- 核心组件 ---
  private llmClient: LlmHttpClient;
  private messages: Message[] = [];
  private config: AgentConfig;
  private turnCount = 0;
  private runCanceledByUser = false;
  private runtimeRootDir: string;
  /** Raw file-state directory before path.resolve, so "" / "." cannot become cwd. */
  private requestedFileStateDir: string;
  private memoryDir: string;
  private loggingConfig: NonNullable<AgentConfig["logging"]>;

  // v2 新组件
  private hookManager: HookManager;
  private pipeline: ToolPipeline;
  private sectionRegistry = buildDefaultRegistry(buildToolRegistry());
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

  // --- v0.3 Getters (Management) ---
  getWorkflowRuntime(): WorkflowRuntime { return this.workflowRuntime; }
  getMemoryStore(): MemoryStore { return this.memoryStore; }
  getDiscoveryRegistry(): DiscoveryRegistry { return this.discoveryRegistry; }
  getMissionManager(): MissionManager { return this.missionManager; }
  getRuntimeRootDir(): string { return this.runtimeRootDir; }
  getAgentRuntimeMode(): AgentRuntimeMode { return this.agentRuntimeMode; }
  getRuntimeSnapshot(): SessionSnapshot | null { return this.sessionActor?.getSnapshot() ?? null; }
  async refreshRuntimeSnapshot(): Promise<SessionSnapshot | null> {
    if (this.agentRuntimeMode !== "actor") return this.getRuntimeSnapshot();
    return (await this.ensureSessionActor()).getSnapshot();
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
  applyRecoveryAction(action: "retry" | "next" | "edit" | "cancel"): {
    state: RecoveryState;
    prompt?: string;
  } {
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
  private lastStrategyTier?: string;
  private lastCompletionStatus?: string;

  getSessionStats(): {
    sessionId: string;
    turnCount: number;
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    tokenSource: TokenUsageSource;
    compactions: number;
    costUsd?: string;
    costIsPartial: boolean;
    usageIsIncomplete: boolean;
    strategyTier?: string;
    completionStatus?: string;
  } {
    const usage = this.usageLedger.snapshot();
    return {
      sessionId: this.sessionId,
      turnCount: this.turnCount,
      tokens: this.sessionTokens,
      promptTokens: this.sessionPromptTokens,
      completionTokens: this.sessionCompletionTokens,
      tokenSource: this.tokenUsageSource,
      compactions: this.compactionCount,
      ...(usage.costUsd ? { costUsd: usage.costUsd } : {}),
      costIsPartial: usage.costIsPartial,
      usageIsIncomplete: usage.usageIsIncomplete,
      ...(this.lastStrategyTier ? { strategyTier: this.lastStrategyTier } : {}),
      ...(this.lastCompletionStatus ? { completionStatus: this.lastCompletionStatus } : {}),
    };
  }
  getUsageSnapshot(): UsageLedgerSnapshot {
    return this.usageLedger.snapshot();
  }
  getSessionSummary(): SavedSessionSummary {
    return {
      name: this.sessionId,
      title: deriveSessionTitle(this.messages) || this.sessionId,
      sessionId: this.sessionId,
      workspaceDir: this.getWorkspaceDir(),
      createdAt: this.sessionCreatedAt,
      updatedAt: new Date().toISOString(),
      turnCount: this.turnCount,
      messageCount: this.messages.length,
      sessionTokens: this.sessionTokens,
      compactionCount: this.compactionCount,
    };
  }

  /** 状态机恢复后的内部同步 */
  syncWorkflowState(checkpoint: any): void {
    if (checkpoint.history) {
      this.turnCount = checkpoint.history.length;
    }
    if (checkpoint.contextSnapshot) {
      this.messages = checkpoint.contextSnapshot;
    }
  }

  // Token 追踪：仅累加 provider 官方 usage（按请求增量）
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

  // 轻量观测指标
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
    options: { allowUnconfiguredStartup?: boolean } = {}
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
          apiKey:
            config.llmSources?.apiKey ??
            (config.apiKey !== undefined ? "session" : undefined),
        },
      },
      process.env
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
    this.requestedFileStateDir =
      config.runtime?.fileStateDir ??
      process.env.QLING_FILE_STATE_DIR ??
      DEFAULT_QLING_DIR;
    this.runtimeRootDir = path.resolve(
      config.runtime?.fileStateDir ??
        process.env.QLING_FILE_STATE_DIR ??
        DEFAULT_QLING_DIR
    );
    this.killSwitch = new KillSwitchController({ stateDir: this.runtimeRootDir });
    this.runTraceStore = new RunTraceStore({ rootDir: path.join(this.runtimeRootDir, "runs") });
    this.unsubscribeRunTrace = this.executionEventBus.subscribe((event) => {
      const write = this.runTraceStore.append(event).catch(() => undefined);
      this.pendingRunTraceWrites.add(write);
      void write.then(() => this.pendingRunTraceWrites.delete(write));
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
      systemPrompt: config.systemPrompt ?? "",
      maxIterations: config.maxIterations ?? 50,
      iterationPolicy: config.iterationPolicy ?? "fixed",
      maxModelTurns: config.maxModelTurns ?? 0,
      enforceResultEvaluation: config.enforceResultEvaluation,
      allowReasoningFallback: config.allowReasoningFallback,
      tools: (config.tools ?? buildToolRegistry()).map((tool) => ({ ...tool })),
      runtime: {
        workspaceDir: config.runtime?.workspaceDir ?? process.env.QLING_WORKSPACE_DIR ?? process.cwd(),
        fileCacheDir:
          config.runtime?.fileCacheDir ??
          process.env.QLING_FILE_CACHE_DIR ??
          path.join(this.runtimeRootDir, "cache"),
        fileStateDir: this.runtimeRootDir,
        maxSteps: config.runtime?.maxSteps ?? 50,
        parseRetries: config.runtime?.parseRetries ?? 2,
        toolRepeatLimit: config.runtime?.toolRepeatLimit ?? 6,
        timeoutMs: config.runtime?.timeoutMs ?? 300_000,
        providerRetryLimit:
          config.runtime?.providerRetryLimit ??
          resolveModelRetryPolicy().maxRetries,
      },
      logging: this.loggingConfig,
      experimental: {
        streaming: config.experimental?.streaming ?? false,
      },
      subagent: config.subagent
        ? {
            parentSessionId: config.subagent.parentSessionId,
            role: config.subagent.role,
            mcpRegistry: config.subagent.mcpRegistry,
          }
        : undefined,
    };
    publishProcessLlmSession({
      provider: this.config.provider ?? provider,
      endpoint: this.config.endpoint ?? endpoint,
      model: this.config.model,
      apiKey: this.config.apiKey,
    });
    if (EXPLICIT_ENABLE_VALUES.has(String(process.env.QLING_EXPERIMENTAL_ANCHORED_EDIT ?? "").toLowerCase())) {
      this.config.tools = [...this.config.tools, ...ANCHORED_EDIT_TOOLS];
    }
    this.sectionRegistry = buildDefaultRegistry(this.config.tools);
    this.sessionId = "session-" + Date.now();
    this.sessionCreatedAt = new Date().toISOString();
    this.approvalGate = new ApprovalGate();
    this.guardConfig = guardConfigFromEnv();
    this.sessionRegistry = new SessionRegistry({ stateDir: this.runtimeRootDir });

    // 初始化 v2 组件
    this.hookManager = new HookManager(this.config.tools, this.guardConfig);
    this.hookManager.setWorkspaceDir(this.getWorkspaceDir());
    this.pipeline = new ToolPipeline(this.config.tools, this.hookManager);
    this.pipeline.setSessionId(this.sessionId);
    this.memoryStore = new MemoryStore(this.memoryDir, {
      workspaceDir: this.config.runtime?.workspaceDir || undefined,
    });
    {
      const autoCfg = resolveAutoCompactConfig(process.env, this.config.model);
      this.compactor = new ContextCompactor(autoCfg.maxTokens, this.config.model);
    }
    this.knowledgeAdapter = new KnowledgeAgentAdapter(this.memoryStore);

    // v0.3 Workflow Runtime
    this.workflowRuntime = new WorkflowRuntime(
      path.join(this.runtimeRootDir, "workflows")
    );

    // v0.3 Discovery Registry
    const discoverySources: DiscoverySource[] = [];
    try {
      const localDirs = JSON.parse(process.env.QLING_DISCOVERY_LOCAL_DIRS || "[]");
      localDirs.forEach((dir: string, i: number) => {
        discoverySources.push({ id: `local-${i}`, uri: dir, type: "local" });
      });
      const remoteManifests = JSON.parse(process.env.QLING_DISCOVERY_REMOTE_MANIFESTS || "[]");
      remoteManifests.forEach((url: string, i: number) => {
        discoverySources.push({ id: `remote-${i}`, uri: url, type: "remote" });
      });
    } catch {
      // ignore parse errors
    }
    this.discoveryRegistry = new DiscoveryRegistry(discoverySources, {
      guardConfig: this.guardConfig,
    });
    this.missionManager = new MissionManager(this.runtimeRootDir);

    // HTTP client（foundation: providers/llm-client）
    this.llmClient = new LlmHttpClient({
      authStateDir: this.runtimeRootDir,
      endpoint,
      apiKey: this.config.apiKey,
      timeoutMs: this.resolveLlmRequestTimeout(),
      provider: this.config.provider,
    });
    this.runtimeServices = new RuntimeServices(this.llmClient, this.memoryStore, {
      provider: this.config.provider ?? "unknown",
      model: this.config.model,
      workspaceDir: this.config.runtime?.workspaceDir ?? null,
      stateDir: this.runtimeRootDir,
      fileCacheDir: this.config.runtime?.fileCacheDir ?? this.runtimeRootDir,
      toolAllowlist: this.config.runtime?.toolAllowlist ?? null,
    }, { signal: () => this.runAbortController?.signal });
    this.runtimeServices.setParentScope(() => ({
      sessionId: this.sessionId,
      hookRunner: this.jsonHookRunner,
      mcpRegistry: this.runtimeServices.getMcpRegistry(),
    }));
    this.verifier = new VerificationAgent(this.llmClient, this.config.model);
    this.configureCompactorSummarizer();

    // 初始化系统（存储 promise，在 run() 中 await）
    this.initPromise = this.init();
  }

  async waitForInit(): Promise<void> {
    return this.initPromise;
  }

  private async init(): Promise<void> {
    await fs.mkdir(this.runtimeRootDir, { recursive: true });
    if (this.agentRuntimeMode === "actor") {
      await this.ensureSessionActor();
    }
    await fs.mkdir(this.memoryDir, { recursive: true });
    await this.missionManager.init();
    await this.loadVerificationCommand();
    this.jsonHookRunner = await installJsonHooks({
      hookManager: this.hookManager,
      stateDir: this.runtimeRootDir,
      workspaceDir: this.getWorkspaceDir(),
      sessionId: this.sessionId,
      emitSessionStart: !this.config.subagent,
      knownToolNames: this.config.tools.map((tool) => tool.name),
    });

    // v0.3 Sync dynamic discovery
    if (process.env.QLING_FEATURES_DYNAMIC_DISCOVERY === "true") {
      console.error("🔍 正在同步动态插件与技能...");
      await this.discoveryRegistry.syncAll();
      const discoveredTools = this.discoveryRegistry.getDiscoveredTools();
      const executableTools = this.discoveryRegistry.getExecutableTools();
      if (executableTools.length > 0) {
        this.config.tools = [...this.config.tools, ...executableTools];
      }
      if (discoveredTools.length > executableTools.length) {
        console.error(
          `📦 已发现 ${discoveredTools.length} 个工具定义；未绑定执行器，仅作为本地元数据展示`
        );
      }
    }

    if (this.loggingConfig.inspectPrompt || this.loggingConfig.inspectRequest) {
      await fs.mkdir(this.loggingConfig.inspectDumpDir, { recursive: true });
    }

    // WAL initialization
    const walEnabled = process.env.QLING_MEMORY_WAL_ENABLED !== "false";
    const projectionIntervalRaw = Number(process.env.QLING_MEMORY_PROJECTION_INTERVAL_MS ?? "5000");
    const projectionInterval =
      Number.isFinite(projectionIntervalRaw) && projectionIntervalRaw > 0
        ? projectionIntervalRaw
        : 5000;
    const dreamLLM = resolveMemoryDreamLlmEnabled();
    const dreamThresholdRaw = Number(process.env.QLING_MEMORY_DREAM_TURN_THRESHOLD ?? "24");
    const dreamThreshold =
      Number.isFinite(dreamThresholdRaw) && dreamThresholdRaw > 0
        ? dreamThresholdRaw
        : 24;
    const memoryMaxEntriesRaw = Number(process.env.QLING_MEMORY_MAX_MEMORIES ?? "1000");
    this.memoryMaxEntries =
      Number.isFinite(memoryMaxEntriesRaw) && memoryMaxEntriesRaw > 0
        ? Math.floor(memoryMaxEntriesRaw)
        : 1000;
    this.memoryWalEnabled = walEnabled;
    this.memoryDreamLLMEnabled = dreamLLM;
    this.memoryDreamTurnThreshold = dreamThreshold;

    if (walEnabled) {
      try {
        const workspaceMemoryDir = this.memoryStore.getWorkspaceMemoryDir();
        const walDir = path.join(workspaceMemoryDir, "wal");
        this.wal = new WriteAheadLog({
          walDir,
          checkpointPath: path.join(workspaceMemoryDir, "memory.json"),
        });
        await this.wal.init();
        this.memoryStore.setWAL(this.wal, { intervalMs: projectionInterval });

        // v0.3 语义记忆初始化 (v0.5 升级为认知引擎)
        const semanticEnabled = process.env.QLING_FEATURES_SEMANTIC_MEMORY === "true";
        if (semanticEnabled) {
          const { CognitiveIndex } = await import("./memory/cognitive-index.js");
          const { EmbeddingClient } = await import("./memory/embedding.js");

          const cognitiveIndex = new CognitiveIndex(this.memoryStore.getWorkspaceMemoryDir());
          let embedEndpoint = process.env.QLING_MEMORY_SEMANTIC_ENDPOINT || this.config.endpoint;
          if (!embedEndpoint) {
            embedEndpoint = this.config.provider === "openai" ? "https://api.openai.com/v1" : "https://api.deepseek.com/v1";
          } else if (!/\/v1\/?$/.test(embedEndpoint)) {
            embedEndpoint = embedEndpoint.replace(/\/$/, "") + "/v1";
          }
          const embeddingClient = new EmbeddingClient({
            getConnection: () => {
              const independentKey = process.env.QLING_MEMORY_SEMANTIC_API_KEY?.trim();
              const independentEndpoint = process.env.QLING_MEMORY_SEMANTIC_ENDPOINT?.trim();
              const account = ["chatgpt", "grok-account"].includes(this.config.provider ?? "");
              if (account && !(independentKey && independentEndpoint)) return null;
              const key = independentKey || this.config.apiKey;
              if (!key || key === "local" || key.startsWith("qling-auth:")) return null;
              let endpoint = independentEndpoint || this.config.endpoint || "";
              if (!endpoint) return null;
              if (!/\/v1\/?$/.test(endpoint)) endpoint = endpoint.replace(/\/$/, "") + "/v1";
              return { apiKey: key, endpoint };
            },
            apiKey: process.env.QLING_MEMORY_SEMANTIC_API_KEY || this.config.apiKey,
            endpoint: embedEndpoint,
            model: process.env.QLING_MEMORY_SEMANTIC_MODEL || "text-embedding-3-small",
            dimensions: Number(process.env.QLING_MEMORY_SEMANTIC_DIM) || 1536,
          });

          this.memoryStore.setCognitiveIndex(cognitiveIndex, embeddingClient);
          console.error("🧠 认知引擎模块已启动 (Triple-Path Retrieval Mode)");
        }

        this.memoryStore.startProjection();
        console.error("[Memory] WAL enabled, projection interval=" + projectionInterval + "ms");
      } catch (err) {
        console.error("[Memory] WAL init failed, falling back to direct writes: " + (err as Error).message);
        this.wal = null;
        this.memoryWalEnabled = false;
      }
    }

    try {
      await this.memoryStore.init();
    } catch {
      // ignore
    }

    // Metrics & Dashboard initialization
    const metricsEnabled = process.env.QLING_METRICS_ENABLED === "true";
    const dashboardEnabled = process.env.QLING_FEATURES_DASHBOARD === "true";

    if (metricsEnabled || dashboardEnabled) {
      try {
        const metricsDir = path.resolve(
          process.env.QLING_METRICS_DIR ?? path.join(this.runtimeRootDir, "metrics")
        );
        const flushIntervalRaw = Number(process.env.QLING_METRICS_FLUSH_INTERVAL_MS ?? "10000");
        const flushIntervalMs =
          Number.isFinite(flushIntervalRaw) && flushIntervalRaw > 0
            ? flushIntervalRaw
            : 10000;

        this.metricsCollector = new MetricsCollector(metricsDir, this.sessionId, flushIntervalMs);
        await this.metricsCollector.init();
        this.metricsFlushTimer = this.metricsCollector.startAutoFlush();
        this.telemetry = new AgentTelemetry(this.metricsCollector, this.sessionId);

        if (metricsEnabled) {
          console.error("[Metrics] enabled, dir=" + metricsDir);
        }

        // v0.3 Dashboard Server — dynamic import keeps agent-runtime free of adapters static edge
        if (dashboardEnabled) {
          try {
            const { DashboardServer } = await import("./dashboard-server.js");
            this.dashboardServer = new DashboardServer({
              port: Number(process.env.QLING_DASHBOARD_PORT) || 9999,
              collector: this.metricsCollector,
              workflowRuntime: this.workflowRuntime,
              agentLoop: this,
            });
            await this.dashboardServer.start();
          } catch (serverErr: any) {
            console.warn(`⚠️ Dashboard 启动跳过: ${serverErr.message}`);
            this.dashboardServer = null;
          }
        }
      } catch (err) {
        console.error("[Metrics/Dashboard] init failed: " + (err as Error).message);
      }
    }

    try {
      const otel = await createOtelTraceBridge({
        sessionId: this.sessionId,
        version: getPackageVersion(),
        onDisabled: () => console.error("[OTEL] metadata-only export disabled after exporter failure"),
      });
      this.otelTraceBridge = otel.bridge;
      if (otel.bridge) {
        this.unsubscribeOtelEvents = this.executionEventBus.subscribe((event) => otel.bridge?.record(event));
        console.error(`[OTEL] metadata-only export enabled: ${otel.config.displayEndpoint}`);
      } else if (otel.config.state === "armed" || otel.config.state === "invalid") {
        console.error(`[OTEL] metadata-only export not started: ${otel.config.reason}`);
      }
    } catch {
      console.error("[OTEL] metadata-only export disabled: initialization failed");
      this.otelTraceBridge = null;
    }

    // MCP initialization. 子 agent 不新建连接；只有角色白名单显式包含 mcp__* 才复用父 registry。
    if (this.config.subagent) {
      this.inheritSubagentMcpTools(this.config.subagent);
    } else {
      await this.connectConfiguredMcpServers();
    }

    // Skills section registration
    const workspaceForTrust = this.getWorkspaceDir();
    const trustHint = claimUntrustedWorkspaceHint(workspaceForTrust);
    if (trustHint) console.error(trustHint);
    try {
      const skillDirs = getSkillDirs({ cwd: workspaceForTrust });
      const skills = await listSkills(skillDirs);
      const section = buildSkillsSection(skills);
      if (trustHint) section.content = `${section.content}\n\n${trustHint}`;
      this.sectionRegistry.register(section);
    } catch {
      // ignore
    }
    try {
      const roles = await loadRoleCatalog({
        workspaceDir: this.getWorkspaceDir(),
        stateDir: this.runtimeRootDir,
      });
      const subtask = this.config.tools.find((tool) => tool.name === "subtask");
      if (subtask) {
        subtask.description =
          `Spawn an isolated sub-agent. Visible callable roles: ${[...roles.keys()].sort().join(", ")}. ` +
          "Unknown roles fail closed; nested subagents remain disabled.";
      }
    } catch {
      // role discovery failure keeps the built-in static description
    }

    // Guard M2: content filter custom patterns
    if (this.guardConfig.content_filter?.custom_patterns?.length > 0) {
      setCustomPatterns(this.guardConfig.content_filter.custom_patterns);
    }
  }

  private inheritSubagentMcpTools(subagent: NonNullable<AgentConfig["subagent"]>): void {
    const role = normalizeSubAgentRole(subagent.role);
    if (!roleAllowlistIncludesMcp(role)) return;
    const registry = subagent.mcpRegistry;
    if (!registry) return;
    this.runtimeServices.setMcpRegistry(registry as MCPRegistry, { own: false });
    const allowedNames = this.config.runtime?.toolAllowlist
      ? new Set(this.config.runtime.toolAllowlist)
      : null;
    const exposure = process.env.QLING_MCP_TOOL_EXPOSURE === "search" ? "search" : "eager";
    const candidates = exposure === "search"
      ? MCP_CATALOG_TOOLS.filter((tool) => !allowedNames || allowedNames.has(tool.name))
      : mcpToolsToNativeDefinitions(registry.getAllTools())
          .filter((tool) => !allowedNames || allowedNames.has(tool.name));
    const visible = filterToolsForRole(candidates, role);
    if (visible.length > 0) {
      this.config.tools = [...this.config.tools, ...visible];
    }
  }

  private async connectConfiguredMcpServers(): Promise<void> {
    const mcpServersRaw = process.env.QLING_MCP_SERVERS;
    if (!mcpServersRaw) return;
    try {
      const mcpConnTimeoutRaw = Number(process.env.QLING_MCP_CONNECTION_TIMEOUT_MS ?? "10000");
      const mcpCallTimeoutRaw = Number(process.env.QLING_MCP_CALL_TIMEOUT_MS ?? "30000");
      const mcpConnTimeout =
        Number.isFinite(mcpConnTimeoutRaw) && mcpConnTimeoutRaw > 0 ? mcpConnTimeoutRaw : 10000;
      const mcpCallTimeout =
        Number.isFinite(mcpCallTimeoutRaw) && mcpCallTimeoutRaw > 0 ? mcpCallTimeoutRaw : 30000;
      const servers = JSON.parse(mcpServersRaw) as Record<string, MCPServerConfig>;
      const enabled = Object.values(servers).filter((s) => s.enabled);
      if (enabled.length > 0) {
        const registry = new MCPRegistry({
          connection: mcpConnTimeout,
          call: mcpCallTimeout,
          maxOutputBytes: Number(process.env.QLING_MCP_MAX_OUTPUT_BYTES) || 20 * 1024,
        });
        for (const s of enabled) {
          registry.registerServer(s);
        }
        this.runtimeServices.setMcpRegistry(registry);
        const results = await registry.connectAll();
        const allowedNames = this.config.runtime?.toolAllowlist
          ? new Set(this.config.runtime.toolAllowlist)
          : null;
        const mcpTools = mcpToolsToNativeDefinitions(registry.getAllTools())
          .filter((tool) => !allowedNames || allowedNames.has(tool.name));
        if (mcpTools.length > 0) {
          const exposure = process.env.QLING_MCP_TOOL_EXPOSURE === "search" ? "search" : "eager";
          this.config.tools = [
            ...this.config.tools,
            ...(exposure === "search"
              ? MCP_CATALOG_TOOLS.filter((tool) => !allowedNames || allowedNames.has(tool.name))
              : mcpTools),
          ];
          console.error("[MCP] Connected " + results.filter((r) => r.status === "connected").length + " servers, " + mcpTools.length + " tools");
        }
      }
    } catch (err) {
      console.error("[MCP] Init failed: " + (err as Error).message);
    }
  }

  // --- Public API ---

  addUserMessage(content: string, displayText?: string): void {
    this.messages.push({ role: "user", content, ...(displayText === undefined ? {} : { display_text: displayText }) });
    this.knowledgeAdapter.onUserMessage(content);
    // 用户纠错 → 高优先级持久记忆（异步落盘，不阻塞本轮）
    void this.captureUserCorrectionIfAny(content);
  }

  /**
   * 检测用户纠错话术，写入 global memory，强制后续轮次检索到。
   * 例：「这个数据是错的」「你记不住还犯错」「净值不是 6.2980」
   */
  private async captureUserCorrectionIfAny(content: string): Promise<void> {
    const text = String(content ?? "").trim();
    if (text.length < 4) return;
    const looksLikeCorrection =
      /(错了|不对|记错|是错的|数据错|纠正|更正|记不住|还犯错|不是\s*[\d.]+|你搞错|错误数据|别再用|不要再用)/.test(
        text
      );
    if (!looksLikeCorrection) return;
    try {
      const remember = (this.memoryStore as { rememberUserCorrection?: (c: string) => Promise<string | null> })
        .rememberUserCorrection;
      if (typeof remember === "function") {
        await remember.call(this.memoryStore, text);
      } else {
        this.memoryStore.add(`[用户纠错·必须遵守] ${text.slice(0, 800)}`, "user-correction", 0.99, "global");
        if (typeof (this.memoryStore as any).saveToDisk === "function") {
          await (this.memoryStore as any).saveToDisk();
        }
      }
    } catch {
      // 纠错落盘失败不阻断对话
    }
  }

  async run(): Promise<string> {
    const outcome = await this.runDetailed();
    if (outcome.status === "failed" || outcome.status === "canceled") {
      const error = new Error(outcome.text) as Error & { code?: string };
      if (outcome.status === "canceled") {
        error.name = "AgentRunCanceledError";
        error.code = "RUN_CANCELED";
      } else {
        error.name = "AgentRunFailedError";
        error.code = "RUN_FAILED";
      }
      throw error;
    }
    return outcome.text;
  }

  async submitPromptDetailed(
    prompt: string,
    priority: "normal" | "interjection" = "normal"
  ): Promise<PromptExecutionResult> {
    await this.initPromise;
    if (this.agentRuntimeMode === "legacy") {
      this.addUserMessage(prompt);
      const outcome = await this.runDetailed();
      return {
        status:
          outcome.status === "succeeded"
            ? "completed"
            : outcome.status === "exhausted" || outcome.status === "paused"
              ? "paused"
              : outcome.status,
        text: outcome.text,
      };
    }
    const actor = await this.ensureSessionActor();
    return await actor.dispatch({
      type: priority === "interjection" ? "interject" : "submit_prompt",
      prompt,
    }) as PromptExecutionResult;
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

  async interjectPrompt(prompt: string): Promise<string> {
    return this.submitPrompt(prompt, "interjection");
  }

  async waitForRuntimeIdle(): Promise<void> {
    await this.sessionActor?.waitForIdle();
  }

  async resumeRuntimeSession(): Promise<void> {
    if (this.agentRuntimeMode !== "actor") throw new Error("actor runtime is not enabled");
    const actor = await this.ensureSessionActor();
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
    if (!this.config.apiKey) {
      throw new MissingApiKeyError();
    }
    this.ensureSessionLease();
    this.cancelBackgroundSkillReview();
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
        setActiveRun: (run) => {
          this.activeRun = run;
        },
        executeInner: () => this.executeRunInternal(iterationBudget),
        isCanceled: () => controller.signal.aborted,
        providerRetryLimit: this.config.runtime?.providerRetryLimit,
        checkpointSession: () => this.checkpointSession(),
        onProviderRetry: () => {
          this.retryCountTotal++;
        },
      });
      if (outcome.status === "succeeded" && !controller.signal.aborted) {
        this.maybeTriggerBackgroundSkillReview(iterationBudget);
      }
      return outcome;
    } finally {
      if (this.runAbortController === controller) this.runAbortController = null;
    }
  }

  cancelActiveRun(): boolean {
    this.cancelBackgroundSkillReview();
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

  private async executeRunInternal(iterationBudget?: InnerLoopHost["iterationBudget"]): Promise<InnerLoopOutcome> {
    await this.initPromise;
    if (this.killSwitch.isActive()) {
      return {
        status: "paused",
        text: "[KILL_SWITCH_ACTIVE] 执行已被全局急停开关中止。",
      };
    }
    const workspaceDir = this.config.runtime?.workspaceDir || process.cwd();
    const checkpointStore = this.activeRun ? new (await import("./runtime/run-checkpoint.js")).RunCheckpointStore({
      stateDir: this.config.runtime?.fileStateDir ?? this.runtimeRootDir,
      workspaceDir,
      runId: this.activeRun.runId,
    }) : undefined;
    const restoredCheckpoint = await checkpointStore?.loadLatest() ?? null;
    let restoredProgressState = restoredCheckpoint?.progressState;
    let checkpointUnknownOutcome: string[] | null = null;
    const backgroundModule = await import("./runtime/background-tasks.js");
    const backgroundRegistry = backgroundModule.getBackgroundTaskRegistry(this.runtimeRootDir);
    // Unsettled outcomes survive run cancellation and are inherited by the
    // next run in this session. They cannot leak across workspace/session.
    const backgroundOwner = { workspaceDir, sessionId: this.sessionId, leaseToken: this.sessionLease?.token };
    const ownedBackgroundTasks = backgroundRegistry.listUnsettledOwned(backgroundOwner);
    const durablyReconciled = new Set(restoredProgressState?.reconciledSideEffectIds ?? []);
    for (const task of ownedBackgroundTasks) {
      if (task.status !== "reconciliation_pending" || !durablyReconciled.has(task.taskId) || !restoredProgressState?.activeMutationId) continue;
      try { backgroundRegistry.completeUnknownOutcomeReconciliation(task.taskId, backgroundOwner); }
      catch { /* keep it pending below so the operator can retry idempotently */ }
    }
    const backgroundUnknownOutcomeIds = ownedBackgroundTasks
      .filter((task) => {
        const current = backgroundRegistry.get(task.taskId);
        return current?.accountingStatus !== "settled"
          || current?.status === "running"
          || current?.status === "unknown_outcome"
          || current?.status === "reconciliation_pending";
      })
      .map((task) => task.taskId);
    if (restoredCheckpoint) {
      const assessment = await checkpointStore!.assessWorkspace(restoredCheckpoint);
      this.turnCount = Math.max(this.turnCount, restoredCheckpoint.sequence);
      this.sessionPromptTokens = Math.max(this.sessionPromptTokens, restoredCheckpoint.usage.promptTokens);
      this.sessionCompletionTokens = Math.max(this.sessionCompletionTokens, restoredCheckpoint.usage.completionTokens);
      this.sessionTokens = Math.max(this.sessionTokens, restoredCheckpoint.usage.totalTokens);
      this.toolCallTotal = Math.max(this.toolCallTotal, restoredCheckpoint.toolMetrics.calls);
      this.toolFailureTotal = Math.max(this.toolFailureTotal, restoredCheckpoint.toolMetrics.failures);
      this.emit(assessment.consistent ? "checkpoint_restored" : "checkpoint_unknown_outcome", {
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
      const initial = restoredProgressState ?? { sequence: restoredCheckpoint?.sequence ?? 0, phase: "explore" as const };
      restoredProgressState = {
        ...initial,
        pendingSideEffectIds: [...new Set([...(initial.pendingSideEffectIds ?? []), ...backgroundUnknownOutcomeIds])].sort(),
      };
    }
    if (checkpointUnknownOutcome) {
      if (checkpointStore && restoredCheckpoint) {
        const activeMutationId = restoredProgressState?.activeMutationId
          ?? restoredCheckpoint.recoveryEpisode?.mutationId
          ?? `unknown-outcome-${this.activeRun?.runId ?? "run"}`;
        const blockedIdentity = await (await import("./runtime/project-profile.js")).resolveProjectProfileIdentity(workspaceDir);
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
        await checkpointStore.replaceWithBlockedBaseline({
          sequence: blockedProgressState.sequence,
          phase: "repair",
          progressState: blockedProgressState,
          usage: restoredCheckpoint.usage,
          toolMetrics: restoredCheckpoint.toolMetrics,
          latestVerification: {
            verdict: "blocked",
            fingerprint: `unknown_outcome:${checkpointUnknownOutcome.join("|")}`,
          },
        }, `workspace mismatch: ${checkpointUnknownOutcome.join(", ")}`);
      }
      this.recoveryController.pauseActiveRun();
      return {
        status: "paused",
        text: `恢复暂停：checkpoint 后工作区状态发生变化（${checkpointUnknownOutcome.join(", ")}），写操作结果为 unknown_outcome。请确认工作区或重新验证后再继续。`,
      };
    }
    const projectProfile = await (await import("./runtime/project-profile.js")).inspectProjectProfileCached({
      workspaceDir,
      requestedRuntime: (process.env.QLING_CODE_RUNTIME as "auto" | "native" | "wsl" | undefined) ?? "auto",
    });
    const counters: TokenCounters = {
      sessionTokens: this.sessionTokens,
      sessionPromptTokens: this.sessionPromptTokens,
      sessionCompletionTokens: this.sessionCompletionTokens,
      tokenUsageSource: this.tokenUsageSource,
    };
    const host = {
      messages: this.messages,
      turnCount: this.turnCount,
      sessionId: this.sessionId,
      sessionLeaseToken: this.sessionLease?.token,
      maxIterations: this.config.maxIterations,
      iterationPolicy: this.config.iterationPolicy,
      maxModelTurns: this.config.maxModelTurns,
      iterationBudget,
      isCanceled: () => this.runCanceledByUser,
      signal: this.runAbortController?.signal,
      toolRepeatLimit: Math.max(1, this.config.runtime?.toolRepeatLimit ?? 6),
      parseRetries: this.config.runtime?.parseRetries ?? 0,
      verificationCommand: this.verificationCommand,
      counters,
      compactionCount: this.compactionCount,
      toolCallTotal: this.toolCallTotal,
      toolFailureTotal: this.toolFailureTotal,
      retryCountTotal: this.retryCountTotal,
      loggingFormat: this.loggingConfig.format as "text" | "json",
      activeRunId: this.activeRun?.runId,
      compactor: this.compactor,
      pipeline: this.pipeline,
      tools: this.config.tools,
      guardConfig: this.guardConfig,
      enforceResultEvaluation: this.config.enforceResultEvaluation,
      allowReasoningFallback: this.config.allowReasoningFallback,
      channel: this.channel,
      approvalGate: this.approvalGate,
      knowledgeAdapter: this.knowledgeAdapter,
      memoryStore: this.memoryStore,
      workspaceDir,
      fileStateDir: this.runtimeRootDir,
      ownedPaths: this.config.runtime?.ownedPaths,
      workflowRuntime: this.workflowRuntime,
      executionEventBus: this.executionEventBus,
      recoveryController: this.recoveryController,
      verifier: this.verifier,
      usageLedger: this.usageLedger,
      dispatchTool: this.runtimeServices.dispatchTool,
      recordRuntimeTool: this.runtimeJournal
        ? (record: import("./runtime/types.js").RuntimeToolCallRecord) => this.runtimeJournal!.recordToolCall(record)
        : undefined,
      checkpointStore,
      initialProgressState: restoredProgressState ?? (restoredCheckpoint ? {
        sequence: restoredCheckpoint.sequence,
        phase: restoredCheckpoint.phase,
        activeRootCauseId: restoredCheckpoint.recoveryEpisode?.rootCauseId,
        activeMutationId: restoredCheckpoint.recoveryEpisode?.mutationId,
        latestVerificationVerdict: "blocked",
        recoveryEpisode: restoredCheckpoint.recoveryEpisode,
      } : undefined),
      deterministicVerificationAvailable: Boolean(this.verificationCommand || projectProfile.testCommands.length > 0),
      requireWorkspaceMutation: /^(?:1|true|yes|on)$/i.test(String(process.env.QLING_REQUIRE_WORKSPACE_MUTATION ?? "")),
      projectProfile,
      buildSystemPrompt: () => this.buildSystemPrompt(),
      chat: async (systemPrompt: string, overrides?: Record<string, unknown>) => {
        try {
          return await this.chat(systemPrompt, overrides ?? {});
        } finally {
          host.retryCountTotal = this.retryCountTotal;
        }
      },
      emit: (event: string, ...args: unknown[]) => this.emit(event, ...args),
      runVerificationCommand: (cmd: string, runtime?: "native" | "wsl") => this.runVerificationCommand(cmd, runtime),
      getRecoveryState: () => this.getRecoveryState(),
      reflectiveThink: (tc: ToolCall) => this.reflectiveThink(tc),
      checkAutoDream: () => this.checkAutoDream(),
      runStopHook: (input: { lastAssistantText: string; stopHookActive: boolean }) => {
        if (!this.jsonHookRunner) return Promise.resolve({ blocked: false });
        return this.jsonHookRunner.runStop(input);
      },
      checkpointStateDir: this.requestedFileStateDir,
      checkpointSession: () => {
        if (!canWriteMidTurnCheckpoint(this.requestedFileStateDir)) {
          return Promise.resolve(undefined);
        }
        syncCounters();
        return this.checkpointSession();
      },
    };
    const syncCounters = () => {
      this.turnCount = host.turnCount;
      this.sessionTokens = host.counters.sessionTokens;
      this.sessionPromptTokens = host.counters.sessionPromptTokens;
      this.sessionCompletionTokens = host.counters.sessionCompletionTokens;
      this.tokenUsageSource = host.counters.tokenUsageSource;
      this.compactionCount = host.compactionCount;
      this.toolCallTotal = host.toolCallTotal;
      this.toolFailureTotal = host.toolFailureTotal;
    };
    try {
      const outcome = await runInnerIterationLoop(host);
      if (outcome.strategyTier) this.lastStrategyTier = outcome.strategyTier;
      if (outcome.completionStatus) this.lastCompletionStatus = outcome.completionStatus;
      return outcome;
    }
    finally { syncCounters(); }
  }

  private formatRecoveryPause(reason: string, next: string): string {
    return formatRecoveryPause({
      reason,
      next,
      state: this.getRecoveryState(),
      verificationStagesSummary: this.getVerificationStagesSummary(),
    });
  }

  private async applyRecoveryStrategy(
    failure: { category: string; message: string },
    strategy?: string
  ): Promise<void> {
    if (strategy === "compact_context_once") {
      const result = await this.compactSessionNow();
      upsertSyntheticMessage(
        this.messages,
        "recovery_instruction",
        formatRecoveryInstruction(failure, strategy) +
          `\n上下文压缩结果: before=${result.beforeCount} after=${result.afterCount} changed=${result.changed}`
      );
      return;
    }
    upsertSyntheticMessage(
      this.messages,
      "recovery_instruction",
      formatRecoveryInstruction(failure, strategy)
    );
  }


  getModel(): string {
    return this.config.model;
  }

  getProvider(): string {
    return this.config.provider ?? "unknown";
  }

  getEndpoint(): string {
    return this.config.endpoint ?? "";
  }

  /** Request credential. Callers must not write this value to logs or the UI. */
  getApiKey(): string {
    return this.config.apiKey;
  }

  getStartupProvider(): string {
    return this.startupProvider;
  }

  getLlmFieldSources(): LlmFieldSources {
    return { ...this.llmSources };
  }

  getLlmActivityNotice(): string | null {
    return this.llmActivityNotice;
  }

  createGoalEvaluator(): GoalEvaluator {
    return new GoalEvaluator({ currentSession: () => ({
      client: this.llmClient, model: this.config.model,
      provider: this.config.provider ?? "unknown", endpoint: this.config.endpoint ?? "", apiKey: this.config.apiKey,
    }) });
  }

  setModel(model: string): void {
    this.applyLlmSession({ model });
  }

  /**
   * 进程内切换 LLM 会话态（model / provider / endpoint / apiKey）。
   * 默认不写盘；同步更新 QLING_LLM_* 环境变量以便后续子组件读取。
   * provider 变化且未显式给出 apiKey 时清空旧 key，避免把上一供应商的密钥发给新主机。
   */
  validateLlmSessionPatch(patch: LlmSessionPatch): {
    providerChanged: boolean;
    endpointChanged: boolean;
  } {
    const previousProvider = this.config.provider ?? "";
    if (typeof patch.model === "string" && patch.model.trim()) {
      const invalid = validateModelName(patch.model);
      if (invalid) throw new Error(invalid);
    }
    if (typeof patch.endpoint === "string" && patch.endpoint.trim() && !isHttpEndpoint(patch.endpoint.trim())) {
      throw new Error("endpoint 必须是 http(s) URL");
    }
    const providerChanged =
      typeof patch.provider === "string" &&
      Boolean(patch.provider.trim()) &&
      patch.provider.trim() !== previousProvider;
    const endpointChanged = typeof patch.endpoint === "string" && Boolean(patch.endpoint.trim()) &&
      normalizeLlmEndpoint(patch.endpoint) !== normalizeLlmEndpoint(this.config.endpoint);
    if (endpointChanged && patch.apiKey === undefined &&
      apiKeyRequiredForEndpoint(patch.endpoint!, patch.provider ?? previousProvider)) {
      throw new Error("Endpoint change requires a destination-scoped credential; select a connection");
    }
    if (endpointChanged && apiKeyRequiredForEndpoint(patch.endpoint!, patch.provider ?? previousProvider) &&
      patch.apiKey !== undefined && !isUsableApiKey(patch.apiKey) &&
      !(["chatgpt", "grok-account"].includes(patch.provider ?? previousProvider) && patch.apiKey.startsWith("qling-auth:"))) {
      throw new Error("Endpoint change requires a usable destination credential");
    }
    return { providerChanged, endpointChanged };
  }

  applyLlmSession(patch: LlmSessionPatch): { provider: string; endpoint: string; model: string } {
    const { providerChanged, endpointChanged } = this.validateLlmSessionPatch(patch);
    captureGenericCredentialOrigin(process.env, this.config.provider, this.config.endpoint);
    if (typeof patch.provider === "string" && patch.provider.trim()) {
      this.config.provider = patch.provider.trim();
      process.env.QLING_LLM_PROVIDER = this.config.provider;
      this.llmSources.provider = "session";
    }
    if (typeof patch.endpoint === "string" && patch.endpoint.trim()) {
      this.config.endpoint = patch.endpoint.trim();
      process.env.QLING_LLM_ENDPOINT = this.config.endpoint;
      this.llmSources.endpoint = "session";
    }
    let modelChanged = false;
    if (typeof patch.model === "string" && patch.model.trim()) {
      this.config.model = patch.model.trim();
      process.env.QLING_LLM_MODEL = this.config.model;
      this.llmSources.model = "session";
      modelChanged = true;
    }
    if (typeof patch.apiKey === "string") {
      this.config.apiKey = resolveSessionApiKey(
        patch.apiKey,
        this.config.endpoint ?? "",
        this.config.provider ?? ""
      );
      this.llmSources.apiKey = "session";
    } else if (providerChanged || endpointChanged) {
      this.config.apiKey = resolveSessionApiKey(
        "",
        this.config.endpoint ?? "",
        this.config.provider ?? ""
      );
      this.llmSources.apiKey = "session";
    } else {
      const ensured = resolveSessionApiKey(
        this.config.apiKey ?? "",
        this.config.endpoint ?? "",
        this.config.provider ?? ""
      );
      if (ensured) this.config.apiKey = ensured;
    }
    if (modelChanged) this.refreshCompactor();

    this.llmClient.reconfigure({
      authStateDir: this.runtimeRootDir,
      endpoint: this.config.endpoint ?? "",
      apiKey: this.config.apiKey,
      timeoutMs: this.resolveLlmRequestTimeout(),
      provider: this.config.provider,
    });
    publishProcessLlmSession({
      provider: this.config.provider ?? "unknown",
      endpoint: this.config.endpoint ?? "",
      model: this.config.model,
      apiKey: this.config.apiKey,
    });
    this.verifier = new VerificationAgent(this.llmClient, this.config.model);
    this.configureCompactorSummarizer();

    return {
      provider: this.config.provider ?? "unknown",
      endpoint: this.config.endpoint ?? "",
      model: this.config.model,
    };
  }

  private refreshCompactor(): void {
    const autoCfg = resolveAutoCompactConfig(process.env, this.config.model);
    // 模型切换后旧模型的摘要失败计数不再有参考意义：新模型可能完全可用。
    // 保留熔断状态会让"换个模型继续"这个最常用的自救动作失效。
    this.compactor = new ContextCompactor(autoCfg.maxTokens, this.config.model, {
      minSummaryChars: Number(process.env.QLING_COMPACTION_MIN_SUMMARY_CHARS) || 500,
      maxSummaryAttempts: Number(process.env.QLING_COMPACTION_MAX_ATTEMPTS) || 3,
      breakerThreshold: Number(process.env.QLING_COMPACTION_BREAKER) || 3,
    });
    this.compactor.resetBreaker();
  }

  getToolCount(): number {
    return this.config.tools.length;
  }

  reset(): void {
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

  setChannel(channel: Channel): void {
    this.channel = channel;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getTools(): ToolDefinition[] {
    return this.config.tools;
  }

  setTools(tools: ToolDefinition[]): void {
    this.config.tools = tools.map((tool) => ({ ...tool }));
    this.pipeline.setToolDefs(this.config.tools);
  }

  getJsonHookRunner(): JsonHookRunner | null {
    return this.jsonHookRunner;
  }

  getSessionLeaseToken(): string | undefined {
    return this.sessionLease?.token;
  }

  getPermissionMode(): "allow" | "deny" | "ask" {
    return this.hookManager.getPermissionDefaultDecision();
  }

  setPermissionMode(mode: "allow" | "deny" | "ask"): void {
    this.hookManager.setPermissionDefaultDecision(mode);
    this.guardConfig.permissions.default = mode;
    process.env.QLING_GUARD_PERMISSIONS_DEFAULT = mode;
  }

  isPlanMode(): boolean {
    return this.hookManager.isPlanMode();
  }

  setPlanMode(enabled: boolean): void {
    this.hookManager.setPlanMode(enabled);
    process.env.QLING_PLAN_MODE = enabled ? "1" : "0";
  }

  isTurboMode(): boolean {
    return this.hookManager.isTurboMode();
  }

  setTurboMode(enabled: boolean): void {
    this.hookManager.setTurboMode(enabled);
  }

  getSessionMode(): "agent" | "plan" {
    return this.isPlanMode() ? "plan" : "agent";
  }

  async compactSessionNow(options: {
    recentKeep?: number;
    theme?: string;
  } = {}): Promise<{
    beforeCount: number;
    afterCount: number;
    changed: boolean;
    recentKeep: number;
    theme?: string;
    failureReason?: string;
    /** 压缩前后本地 token 估计，便于用户判断压缩是否真的把上下文压下来了。 */
    beforeTokens?: number;
    afterTokens?: number;
  }> {
    const theme = options.theme?.trim() || undefined;
    const beforeCount = this.messages.length;
    const beforeTokens = this.compactor.estimateTokens(this.messages);
    // 未显式指定 --keep 时按 token 预算反推保留窗口，避免"压完还是超阈值"。
    const explicitKeep =
      options.recentKeep !== undefined && Number.isFinite(options.recentKeep)
        ? Math.max(1, Math.min(40, Math.floor(options.recentKeep)))
        : undefined;
    const budgeted = explicitKeep === undefined
      ? await this.compactor.compactToBudget(this.messages, { theme })
      : undefined;
    const outcome = budgeted ?? await this.compactor.compactDetailed(this.messages, explicitKeep ?? 6, { theme });
    const recentKeep = explicitKeep ?? budgeted?.recentKeep ?? 6;
    // 净收益门禁：历史很短时摘要的固定开销可能比被替换的内容还长，
    // 压缩反而涨 token（实测 5 条消息 8610 → 8654.25）。负收益结果不应用。
    const negativeGain =
      outcome.status === "compacted" &&
      budgeted !== undefined &&
      !this.compactor.shouldApplyCompaction(beforeTokens, budgeted.afterTokens ?? beforeTokens);
    const changed = outcome.status === "compacted" && !negativeGain;
    if (changed) this.messages = outcome.messages;
    if (changed) {
      this.compactionCount++;
    }
    this.memoryStore.compactPersisted(this.memoryMaxEntries);
    return {
      beforeCount,
      afterCount: this.messages.length,
      changed,
      recentKeep,
      theme,
      failureReason: outcome.status === "failed"
        ? outcome.reason
        : negativeGain
          ? "压缩净收益为负，已跳过（避免无意义损耗）"
          : undefined,
      beforeTokens: Math.round(beforeTokens),
      afterTokens: Math.round(this.compactor.estimateTokens(this.messages)),
    };
  }

  private configureCompactorSummarizer(): void {
    this.compactor.setSummarizer(async ({ systemPrompt, text, maxTokens, promptCache }) => {
      if (this.killSwitch.isActive()) {
        throw new Error("KILL_SWITCH_ACTIVE");
      }
      const policy = resolveModelRetryPolicy();
      const model = this.stickyModel || this.config.model;
      const canForkParentCache = Boolean(
        this.lastSystemPrompt && this.lastPromptCache && this.messages.length > 0
      );
      if (canForkParentCache) {
        try {
          const forkMessages: Message[] = [
            ...this.messages,
            {
              role: "user",
              content:
                `[COMPACTION_REQUEST]\n${systemPrompt}\n\n` +
                `请仅输出压缩摘要正文，不要调用任何工具。待压缩历史片段：\n${text}`,
            },
          ];
          const forkedResp = await callModelWithRetry({
            policy,
            models: [model],
            allowFallback: false,
            retryCap: 1,
            signal: this.runAbortController?.signal,
            runBudget: this.modelRetryBudget,
            costExhausted: () => this.isCostBudgetExhausted(),
            call: (nextModel) => this.llmClient.chatCompletions({
              model: nextModel,
              systemPrompt: this.lastSystemPrompt!,
              messages: forkMessages,
              tools: this.lastRequestTools,
              overrides: { max_tokens: maxTokens, temperature: 0 },
              signal: this.runAbortController?.signal,
              promptCache: promptCache ?? this.lastPromptCache,
            }),
            onEvent: (event) => this.noteModelRetry(event, false),
          });
          if (forkedResp.content.trim().length > 0) {
            return forkedResp.content;
          }
        } catch {
          // Fall back to standalone compact summarization if parent prefix fork overflows or errors.
        }
      }

      const response = await callModelWithRetry({
        policy,
        models: [model],
        allowFallback: false,
        retryCap: 2,
        signal: this.runAbortController?.signal,
        runBudget: this.modelRetryBudget,
        costExhausted: () => this.isCostBudgetExhausted(),
        call: (nextModel) => this.llmClient.chatCompletions({
          model: nextModel,
          systemPrompt,
          messages: [{ role: "user", content: text }],
          tools: [],
          overrides: { max_tokens: maxTokens, temperature: 0 },
          signal: this.runAbortController?.signal,
          promptCache: promptCache ?? this.lastPromptCache,
        }),
        onEvent: (event) => this.noteModelRetry(event, false),
      });
      return response.content;
    });
  }

  /**
   * 回退最近 n 个真实用户轮（含其后 assistant/tool），并 checkpoint。
   * G2.3：对标 Grok `/rewind`
   */
  async rewindTurns(turns = 1): Promise<{
    removedTurns: number;
    removedMessages: number;
    remainingTurns: number;
    messageCount: number;
    turnCount: number;
  }> {
    const n = resolveRewindTurns([String(turns)], 1);
    const result = rewindByUserTurns(this.messages, n);
    this.messages = result.messages;
    // turnCount 与剩余真实用户轮对齐，便于 status/recap
    this.turnCount = result.remainingTurns;
    if (result.removedMessages > 0) {
      await this.checkpointSession();
    }
    return {
      removedTurns: result.removedTurns,
      removedMessages: result.removedMessages,
      remainingTurns: result.remainingTurns,
      messageCount: this.messages.length,
      turnCount: this.turnCount,
    };
  }

  /**
   * 分叉当前对话到新 sessionId（复制消息），并保存快照。
   * G2.2：对标 Grok `/fork`（会话分叉，非子 agent）
   */
  async forkSession(nameHint?: string): Promise<SavedSessionSummary & { forkedFrom: string }> {
    const fromId = this.sessionId;
    // 先落盘源会话，避免分叉丢未保存变更
    await this.checkpointSession();
    const previousCreatedAt = this.sessionCreatedAt;
    const previousLease = this.sessionLease;
    const nextSessionId = "session-" + Date.now();
    const nextLease = this.acquireSessionLease(nextSessionId, this.getWorkspaceDir());

    try {
      await this.prepareSessionSwitch();
      this.sessionId = nextSessionId;
      this.sessionCreatedAt = new Date().toISOString();
      this.pipeline.setSessionId(this.sessionId);
      this.memoryStore.resetSession();
      this.sectionRegistry.clearCache();
      this.sessionLease = nextLease;

      const saveName = resolveForkName(nameHint ? [nameHint] : undefined, this.sessionId);
      await this.sessionRegistry.save(this.captureSessionSnapshot(saveName));
      if (previousLease && previousLease !== nextLease) previousLease.release();

      const summary = this.getSessionSummary();
      return {
        ...summary,
        name: saveName,
        forkedFrom: fromId,
      };
    } catch (error) {
      this.sessionId = fromId;
      this.sessionCreatedAt = previousCreatedAt;
      this.pipeline.setSessionId(fromId);
      this.memoryStore.resetSession();
      this.sectionRegistry.clearCache();
      this.sessionLease = previousLease;
      if (nextLease && nextLease !== previousLease) nextLease.release();
      throw error;
    }
  }

  getTaskCostSummary(): TaskCostSummary {
    return this.costLedger.summarizeTask(this.sessionId);
  }

  exportCostOtelAttributes(): Record<string, string | number> {
    return this.costLedger.exportOtelAttributes(this.sessionId);
  }

  isKillSwitchActive(): boolean {
    return this.killSwitch.isActive();
  }

  async shutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown().finally(async () => {
      try {
        this.durableEventLog?.close();
      } catch {
        // ignore sqlite close error on shutdown
      }
      this.unsubscribeRunTrace?.();
      await Promise.all(this.pendingRunTraceWrites);
    });
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    await executeAgentShutdown({
      sessionId: this.sessionId,
      runtimeRootDir: this.runtimeRootDir,
      activeRunId: this.activeRun?.runId,
      sessionLeaseToken: this.sessionLease?.token,
      initPromise: this.initPromise,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      cancelActiveRun: () => this.cancelActiveRun(),
      waitForBackgroundTerminations: () => this.waitForBackgroundTerminations(),
      releaseSessionLease: () => {
        this.sessionLease?.release();
        this.sessionLease = null;
      },
      emit: (event, ...args) => this.emit(event, ...args),
      cancelAllApprovals: () => this.approvalGate.cancelAll(),
      closeSessionActor: async () => {
        if (this.sessionActor) {
          await this.sessionActor.close();
          this.sessionActor = null;
          this.sessionActorId = null;
        }
      },
      closeRuntimeJournal: () => {
        this.runtimeJournal?.close();
        this.runtimeJournal = null;
      },
      notifyJsonHooksSessionEnd: async () => {
        if (this.jsonHookRunner) {
          await this.jsonHookRunner.sessionEnd({ sessionId: this.sessionId, status: "shutdown" });
        }
      },
      stopMetricsAndPurge: async (retentionDays) => {
        if (this.metricsCollector && this.metricsFlushTimer) {
          this.metricsCollector.stopAutoFlush(this.metricsFlushTimer);
          this.metricsFlushTimer = null;
        }
        if (this.metricsCollector && retentionDays > 0) {
          await this.metricsCollector.purgeOldEntries(retentionDays);
        }
      },
      flushTelemetrySessionEnd: async () => {
        if (this.telemetry) {
          this.telemetry.recordSessionEnd();
          await this.telemetry.flush();
        }
      },
      cancelBackgroundSkillReview: () => this.cancelBackgroundSkillReview(),
      shutdownOtelBridge: async () => {
        this.unsubscribeOtelEvents?.();
        this.unsubscribeOtelEvents = null;
        if (this.otelTraceBridge) {
          try {
            await this.otelTraceBridge.shutdown();
          } catch {
            console.error("[OTEL] metadata-only export shutdown incomplete");
          }
          this.otelTraceBridge = null;
        }
      },
      stopChannel: async () => {
        if (this.channel) {
          await this.channel.stop();
        }
      },
      shutdownRuntimeServices: () => this.runtimeServices.shutdown(),
      stopDashboardServer: () => {
        if (this.dashboardServer) {
          this.dashboardServer.stop();
        }
      },
      hasMessages: () => this.messages.length > 0,
      linkSessionGraph: () => this.linkSessionGraph(),
      shutdownMemoryStore: () => this.memoryStore.shutdown(),
      closeWal: async () => {
        if (this.wal) {
          await this.wal.close();
        }
      },
    });
  }

  private async linkSessionGraph(): Promise<void> {
    try {
      const cognitiveIndex = this.memoryStore.getCognitiveIndex();
      if (!cognitiveIndex) return;

      const sessionId = this.sessionId;
      let summary = "无摘要会话";
      if (this.memoryDreamLLMEnabled && this.messages.length > 0 && this.config.apiKey &&
          !["chatgpt", "grok-account"].includes(this.config.provider ?? "") && !this.config.apiKey.startsWith("qling-auth:")) {
        try {
          const axios = (await import("axios")).default;
          const userMessages = this.messages.filter(m => m.role === "user").map(m => m.content);
          const brief = userMessages.join("; ").slice(0, 500);
          const resp = await axios.post(
            this.config.endpoint + "/chat/completions",
            {
              model: this.config.model,
              messages: [
                { role: "system", content: "你是一个会话摘要助手。请为用户的请求写一句极为简洁的中文总结（不超过20字，例如：修复多行换行渲染与退出超时bug）。只输出总结文本，不要其他内容。" },
                { role: "user", content: brief },
              ],
              max_tokens: 60,
              temperature: 0.3,
            },
            {
              headers: {
                Authorization: "Bearer " + this.config.apiKey,
                "Content-Type": "application/json",
              },
              timeout: 10_000,
            }
          );
          const content = resp.data.choices?.[0]?.message?.content?.trim();
          if (content) {
            summary = content;
          }
        } catch (err) {
          summary = "执行了 " + this.turnCount + " 轮交互的任务";
        }
      } else {
        summary = "执行了 " + this.turnCount + " 轮交互的任务";
      }

      const fileRegex = /[/\w-]+\.(?:ts|js|py|md|json|yml|yaml|sh|mjs)/g;
      const files = new Set<string>();
      for (const msg of this.messages) {
        let match;
        while ((match = fileRegex.exec(msg.content)) !== null) {
          files.add(match[0]);
        }
      }

      const userMessages = this.messages.filter(m => m.role === "user").map(m => m.content);
      const tasks: string[] = [];
      if (userMessages.length > 0) {
        tasks.push(userMessages[0].slice(0, 50));
      }

      this.memoryStore.linkSessionToEntities(sessionId, summary, Array.from(files), tasks);
      console.error(`[Memory] 已建立会话图谱关系链: ${summary} (关联了 ${files.size} 个文件, ${tasks.length} 个任务)`);
    } catch (err) {
      console.error("[Memory] linkSessionGraph failed:", (err as Error).message);
    }
  }

  // --- Session Persistence ---

  async checkpointSession(): Promise<string> {
    this.ensureSessionLease();
    return this.sessionRegistry.save(this.captureSessionSnapshot(this.sessionId));
  }

  async saveSession(name?: string): Promise<string> {
    this.ensureSessionLease();
    const sessionName = name ?? defaultSessionSaveName();
    return this.sessionRegistry.save(this.captureSessionSnapshot(sessionName));
  }

  async loadSession(name: string): Promise<boolean> {
    return (await this.restoreSession(name)) !== null;
  }

  async listSessions(): Promise<string[]> {
    const sessions = await this.listSessionsDetailed();
    return sessions.map((session) => `${session.name}.json`);
  }

  async listSessionsDetailed(): Promise<SavedSessionSummary[]> {
    return this.sessionRegistry.list();
  }

  async restoreSession(nameOrSessionId: string): Promise<SavedSessionSummary | null> {
    const snapshot = await this.sessionRegistry.load(nameOrSessionId);
    if (!snapshot) {
      return null;
    }
    return await this.hydrateSessionSnapshot(snapshot);
  }

  async restoreLatestSession(): Promise<SavedSessionSummary | null> {
    const snapshot = await this.sessionRegistry.loadLatest();
    if (!snapshot) {
      return null;
    }
    return await this.hydrateSessionSnapshot(snapshot);
  }


  // --- Private Methods ---

  private captureSessionSnapshot(name: string): Omit<SavedSessionSnapshot, "version"> {
    const snapshot = buildSessionSnapshot(name, {
      sessionId: this.sessionId,
      sessionCreatedAt: this.sessionCreatedAt,
      messages: this.getMessagesSnapshot(),
      turnCount: this.turnCount,
      sessionTokens: this.sessionTokens,
      compactionCount: this.compactionCount,
      workspaceDir: this.getWorkspaceDir(),
      activeRun: this.getActiveRun(),
      recoveryState: this.getRecoveryState(),
    });
    return this.config.subagent ? { ...snapshot, kind: "subagent" } : snapshot;
  }

  private async hydrateSessionSnapshot(snapshot: SavedSessionSnapshot): Promise<SavedSessionSummary> {
    const patch = applySessionSnapshot(snapshot);
    const previous = {
      messages: this.messages,
      turnCount: this.turnCount,
      sessionTokens: this.sessionTokens,
      sessionPromptTokens: this.sessionPromptTokens,
      sessionCompletionTokens: this.sessionCompletionTokens,
      tokenUsageSource: this.tokenUsageSource,
      compactionCount: this.compactionCount,
      activeRun: this.activeRun,
      recoveryState: this.getRecoveryState(),
      sessionId: this.sessionId,
      sessionCreatedAt: this.sessionCreatedAt,
      config: this.config,
      lease: this.sessionLease,
    };
    const targetWorkspaceDir = patch.workspaceDir ?? this.getWorkspaceDir();
    const targetLease = this.acquireSessionLease(patch.sessionId, targetWorkspaceDir);

    try {
      await this.prepareSessionSwitch();
      this.messages = patch.messages;
      this.turnCount = patch.turnCount;
      this.sessionTokens = patch.sessionTokens;
      this.sessionPromptTokens = patch.sessionPromptTokens;
      this.sessionCompletionTokens = patch.sessionCompletionTokens;
      this.tokenUsageSource = patch.tokenUsageSource;
      this.compactionCount = patch.compactionCount;
      this.activeRun = patch.activeRun;
      this.recoveryController.restoreState(patch.recoveryState);
      this.sessionId = patch.sessionId;
      this.sessionCreatedAt = patch.sessionCreatedAt;
      this.pipeline.setSessionId(this.sessionId);
      this.memoryStore.resetSession();
      this.sectionRegistry.clearCache();
      if (this.config.runtime) {
        this.config = {
          ...this.config,
          runtime: {
            ...this.config.runtime,
            workspaceDir: targetWorkspaceDir,
          },
        };
      }
      this.hookManager.setWorkspaceDir(targetWorkspaceDir);
      this.sessionLease = targetLease;
      if (previous.lease && previous.lease !== targetLease) previous.lease.release();
      try {
        const reconciled = await reconcileInterruptedSession({
          activeRun: this.activeRun,
          recoveryStatus: this.getRecoveryState()?.status ?? null,
          messages: this.messages,
          traceStore: this.runTraceStore,
        });
        if (reconciled.interrupted) {
          this.messages = reconciled.messages;
          this.activeRun = reconciled.activeRun;
          try {
            await this.sessionRegistry.save(this.captureSessionSnapshot(snapshot.name));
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
      this.messages = previous.messages;
      this.turnCount = previous.turnCount;
      this.sessionTokens = previous.sessionTokens;
      this.sessionPromptTokens = previous.sessionPromptTokens;
      this.sessionCompletionTokens = previous.sessionCompletionTokens;
      this.tokenUsageSource = previous.tokenUsageSource;
      this.compactionCount = previous.compactionCount;
      this.activeRun = previous.activeRun;
      this.recoveryController.restoreState(previous.recoveryState);
      this.sessionId = previous.sessionId;
      this.sessionCreatedAt = previous.sessionCreatedAt;
      this.config = previous.config;
      this.hookManager.setWorkspaceDir(this.getWorkspaceDir());
      this.pipeline.setSessionId(previous.sessionId);
      this.memoryStore.resetSession();
      this.sectionRegistry.clearCache();
      this.sessionLease = previous.lease;
      if (targetLease && targetLease !== previous.lease) targetLease.release();
      throw error;
    }
  }

  private ensureSessionLease(): void {
    if (this.sessionLease?.sessionId === this.sessionId) {
      this.sessionLease.assertOwned();
      return;
    }
    this.sessionLease = this.acquireSessionLease(this.sessionId, this.getWorkspaceDir());
  }

  private acquireSessionLease(sessionId: string, workspaceDir: string): SessionLease | null {
    if (process.env.QLING_FEATURES_RELIABILITY_V2 !== "true") return null;
    if (this.sessionLease?.sessionId === sessionId) {
      this.sessionLease.assertOwned();
      return this.sessionLease;
    }
    return SessionLease.acquire({
      stateDir: this.runtimeRootDir,
      sessionId,
      workspaceDir,
    });
  }

  private assertSessionSwitchSafe(): void {
    if (process.env.QLING_FEATURES_RELIABILITY_V2 !== "true") return;
    this.sessionLease?.assertOwned();
    const unsettled = getBackgroundTaskRegistry(this.runtimeRootDir).listUnsettledOwned({
      workspaceDir: this.getWorkspaceDir(),
      sessionId: this.sessionId,
      leaseToken: this.sessionLease?.token,
    });
    if (unsettled.length > 0) {
      throw new Error(`当前会话仍有未结算后台任务，不能切换或分叉：${unsettled.map((task) => task.taskId).join(", ")}`);
    }
  }

  private async prepareSessionSwitch(): Promise<void> {
    if (this.runAbortController || this.activeRun) {
      throw new Error("当前前台任务尚未结束，不能切换或分叉会话");
    }
    await this.waitForBackgroundTerminations();
    const staleActor = this.sessionActor;
    this.sessionActor = null;
    this.sessionActorId = null;
    if (staleActor) await staleActor.close();
    await this.sessionActorReset;
    this.sessionActorReset = null;
    this.runtimeJournal?.close();
    this.runtimeJournal = null;
    this.assertSessionSwitchSafe();
  }

  private async ensureSessionActor(): Promise<SessionActor> {
    await this.sessionActorReset;
    this.ensureSessionLease();
    if (this.sessionActor && this.sessionActorId === this.sessionId) return this.sessionActor;
    if (this.sessionActor) await this.sessionActor.close();
    this.runtimeJournal?.close();

    const journal = new RuntimeEventJournal({
      stateDir: path.join(this.runtimeRootDir, "runtime"),
      sessionId: this.sessionId,
    });
    await journal.init();
    const restored = await journal.restore();
    const interrupted = await journal.inspectInterruptedTools();
    const initialSnapshot = projectSessionEvents(restored.snapshot, restored.events);
    if (initialSnapshot.activeRun || interrupted.unknownOutcome.length > 0 || (initialSnapshot.state === "queued" && initialSnapshot.promptQueue.length > 0)) {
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
      initialSnapshot.pauseReason = interrupted.unknownOutcome.length > 0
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
      sessionId: this.sessionId,
      journal,
      initialSnapshot,
      snapshotEveryEvents: 1,
      executePrompt: async ({ prompt, signal }) => {
        const cancel = () => this.cancelActiveRun();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          this.addUserMessage(prompt);
          const outcome = await this.runDetailed();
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
    this.runtimeJournal = journal;
    this.sessionActor = actor;
    this.sessionActorId = this.sessionId;
    return actor;
  }

  /** 自我反思循环 (v0.5 M2) */
  private async reflectiveThink(tc: ToolCall) {
    return reflectiveThink(tc, (systemPrompt, overrides) => this.chat(systemPrompt, overrides ?? {}));
  }

  private async buildSystemPrompt(): Promise<string> {
    const structured = await assembleStructuredSystemPrompt({
      baseSystemPrompt: this.config.systemPrompt,
      sectionRegistry: this.sectionRegistry,
      memoryStore: this.memoryStore,
      messages: this.messages,
      provider: this.config.provider,
      endpoint: this.config.endpoint,
      workspaceDir: this.config.runtime?.workspaceDir,
      fileCacheDir: this.config.runtime?.fileCacheDir,
      fileStateDir: this.config.runtime?.fileStateDir,
      runtimeRootDir: this.runtimeRootDir,
    });
    if (this.isPlanMode()) {
      const addon = buildPlanModeSystemAddon();
      this.lastPromptCache = {
        ...structured.promptCache,
        dynamicSuffix: [structured.promptCache.dynamicSuffix, addon].filter(Boolean).join("\n\n"),
      };
      this.compactor.setPromptCache(this.lastPromptCache);
      return `${structured.rendered}\n\n${addon}`;
    }
    this.lastPromptCache = structured.promptCache;
    this.compactor.setPromptCache(this.lastPromptCache);
    return structured.rendered;
  }

  private async chat(systemPrompt: string, overrides: Record<string, any> = {}): Promise<LlmChatResponse> {
    const requestTools = process.env.QLING_FEATURES_RELIABILITY_V2 === "true"
      ? selectToolsForRequest(
          this.config.tools,
          this.messages.slice(-6).map((message) => message.content).join("\n"),
          8
        )
      : this.config.tools;
    this.lastSystemPrompt = systemPrompt;
    this.lastRequestTools = requestTools;
    const promptLayers = buildPromptInspectSnapshot(systemPrompt, this.messages);
    await this.maybeDumpInspect("prompt", {
      turn: this.turnCount,
      model: this.config.model,
      layers: promptLayers,
      prompt: systemPrompt,
    });
    await this.maybeDumpInspect("request", {
      model: this.config.model,
      systemPrompt,
      messageCount: this.messages.length,
      toolCount: requestTools.length,
      totalToolCount: this.config.tools.length,
      overrides,
    });

    const policy = resolveModelRetryPolicy();
    const basePrimary = this.stickyModel || this.config.model;
    const hasMutations = this.messages.some(
      (m) =>
        m.role === "assistant" &&
        (m.tool_calls?.some((tc) =>
          ["write", "patch", "patch_anchored", "edit", "multiedit", "apply_patch", "bash"].includes(
            tc.function.name
          )
        ) ?? false)
    );
    const tierSelection = resolveTemporalTierSelection(
      { primaryModel: basePrimary, env: process.env },
      {
        turnIndex: this.turnCount + 1,
        lockedTier: this.lockedTemporalTier,
        hasMutations,
      }
    );
    this.lockedTemporalTier = tierSelection.lockedTier;
    if (this.killSwitch.isActive()) {
      throw new Error("KILL_SWITCH_ACTIVE: agent execution halted by KillSwitch");
    }
    const primary = tierSelection.model;
    const models = [primary, ...policy.fallbackModels.filter((model) => model !== primary)];
    let partial = false;
    const response = await callModelWithRetry({
      policy,
      models,
      signal: this.runAbortController?.signal,
      runBudget: this.modelRetryBudget,
      costExhausted: () => this.isCostBudgetExhausted(),
      call: (model) => {
        partial = false;
        return this.llmClient.chatCompletions({
          model,
          systemPrompt,
          messages: this.messages,
          tools: requestTools,
          overrides,
          promptCache: this.lastPromptCache,
          signal: this.runAbortController?.signal,
          stream: Boolean(this.config.experimental?.streaming),
          onTextDelta: (delta) => {
            partial = true;
            try { this.emit("response_delta", delta); } catch { /* TUI rendering is best-effort */ }
          },
          onStreamFallback: (reason) => {
            this.llmActivityNotice = "stream→non-stream";
            try { this.emit("stream_fallback", reason); } catch { /* TUI rendering is best-effort */ }
          },
        });
      },
      onEvent: (event) => this.noteModelRetry(event, partial),
    });
    if (response.usage) {
      const usedModel = this.stickyModel || primary;
      this.costLedger.recordUsage(this.sessionId, usedModel, response.usage);
      if (process.env.QLING_DURABLE_EVENT_LOG === "1" && !this.durableEventLog) {
        this.durableEventLog = new DurableEventLog(path.join(this.runtimeRootDir, "agent-durable.sqlite"));
        this.durableEventLog.startRun(this.sessionId, this.sessionId, { source: "agent-loop" });
      }
      this.durableEventLog?.appendEvent(this.sessionId, "llm_turn", {
        model: usedModel,
        usage: response.usage,
      });
    }
    return response;
  }

  private isCostBudgetExhausted(): boolean {
    return resolveCostBudgetSignal({
      promptTokens: this.sessionPromptTokens,
      completionTokens: this.sessionCompletionTokens,
    }).exhausted;
  }

  private modelRetryTelemetryHost(): ModelRetryTelemetryHost {
    return {
      sessionId: this.sessionId,
      getActiveRunId: () => this.activeRun?.runId,
      incrementRetryCount: () => { this.retryCountTotal++; },
      setLlmActivityNotice: (notice) => { this.llmActivityNotice = notice; },
      setStickyModel: (model) => { this.stickyModel = model; },
      emit: (event, ...args) => this.emit(event, ...args),
      emitExecutionEvent: (ev) => this.executionEventBus.emit(ev),
    };
  }

  private noteModelRetry(event: ModelRetryEvent, partialText: boolean): void {
    handleModelRetryTelemetry(this.modelRetryTelemetryHost(), event, partialText);
  }

  private emitModelRetryExecution(
    type: string,
    modelRetry: NonNullable<ExecutionEvent["modelRetry"]>,
  ): void {
    emitModelRetryExecutionEvent(this.modelRetryTelemetryHost(), type, modelRetry);
  }

  /** Exposed for doctor / status: current staged verification plan. */
  getVerificationStagesSummary(): string {
    return stagesSummary(this.verificationCommand);
  }

  async persistVerificationCommand(): Promise<void> {
    await persistVerificationCommandFile(this.getWorkspaceDir(), this.verificationCommand);
  }

  async loadVerificationCommand(): Promise<void> {
    this.verificationCommand = await loadVerificationCommandFile(this.getWorkspaceDir());
  }

  runVerificationCommand(cmd: string, runtime: "native" | "wsl" = "native"): Promise<{ code: number; stdout: string; stderr: string }> {
    return runShellCommand(cmd, this.getWorkspaceDir(), runtime);
  }

  private async checkAutoDream(): Promise<void> {
    try {
      const changedCount = await runAutoDream({
        messages: this.messages,
        turnCount: this.turnCount,
        memoryStore: this.memoryStore,
        memoryDreamLLMEnabled: this.memoryDreamLLMEnabled,
        memoryDreamTurnThreshold: this.memoryDreamTurnThreshold,
        memoryMaxEntries: this.memoryMaxEntries,
        model: this.config.model,
        apiKey: this.config.apiKey,
        endpoint: this.config.endpoint ?? "https://api.deepseek.com",
      });
      if (changedCount > 0) {
        console.error("[AutoDream] " + changedCount + " 项长期记忆已整理并保存");
      }
    } catch {
      // ignore
    }
  }

  private async maybeDumpInspect(kind: "prompt" | "request", payload: unknown): Promise<void> {
    if (kind === "prompt" && !this.loggingConfig.inspectPrompt) return;
    if (kind === "request" && !this.loggingConfig.inspectRequest) return;
    try {
      const includeContent = process.env.QLING_INSPECT_INCLUDE_CONTENT === "true";
      const sanitize = (value: unknown, key = ""): unknown => {
        if (typeof value === "string") {
          if (/(?:authorization|cookie|token|secret|password|credential|api.?key|database.?url)/i.test(key)) return "[REDACTED]";
          const redacted = redactPromptDiagnostics(value);
          if (!includeContent && /^(?:prompt|systemPrompt|content|arguments|input|output)$/i.test(key)) {
            return { sha256: createHash("sha256").update(redacted).digest("hex"), length: redacted.length };
          }
          return redacted;
        }
        if (Array.isArray(value)) return value.map((item) => sanitize(item));
        if (value && typeof value === "object") {
          if (!includeContent && /^(?:arguments|input|output)$/i.test(key)) {
            const serialized = redactPromptDiagnostics(JSON.stringify(value));
            return { sha256: createHash("sha256").update(serialized).digest("hex"), length: serialized.length };
          }
          return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [childKey, sanitize(child, childKey)]));
        }
        return value;
      };
      await fs.mkdir(this.loggingConfig.inspectDumpDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.loggingConfig.inspectDumpDir, 0o700).catch(() => undefined);
      const file = path.join(
        this.loggingConfig.inspectDumpDir,
        `${String(this.turnCount).padStart(4, "0")}_${Date.now()}_${kind}.json`
      );
      await fs.writeFile(file, JSON.stringify(sanitize(payload), null, 2), { encoding: "utf-8", mode: 0o600 });
    } catch {
      // inspect dump failure should not block execution
    }
  }

  private resolveLlmRequestTimeout(): number {
    const envValue = Number(process.env.QLING_LLM_REQUEST_TIMEOUT_MS ?? "120000");
    if (Number.isFinite(envValue) && envValue > 0) {
      return envValue;
    }
    return this.config.runtime?.timeoutMs ?? 120_000;
  }

  private cancelBackgroundSkillReview(): void {
    if (this.skillReviewAbortController) {
      this.skillReviewAbortController.abort();
      this.skillReviewAbortController = null;
    }
  }

  private maybeTriggerBackgroundSkillReview(iterationBudget: {
    modelTurns: number;
    initialToolCalls: number;
  }): void {
    if (!this.skillReviewEnabled || this.skillReviewInterval <= 0) return;
    if (!this.config.apiKey || ["chatgpt", "grok-account"].includes(this.config.provider ?? "")) return;
    const toolCallsInTurn = this.toolCallTotal - iterationBudget.initialToolCalls;
    if (toolCallsInTurn <= 0) return;
    this.itersSinceSkill += Math.max(1, iterationBudget.modelTurns);
    if (this.itersSinceSkill < this.skillReviewInterval) return;
    this.itersSinceSkill = 0;
    void this.scheduleBackgroundSkillReview();
  }

  private async scheduleBackgroundSkillReview(focus?: string): Promise<SkillReviewOutcome> {
    this.cancelBackgroundSkillReview();
    const controller = new AbortController();
    this.skillReviewAbortController = controller;
    const snapshot = this.messages.map((m) => ({ ...m }));
    try {
      const outcome = await runBackgroundSkillReview({
        messages: snapshot,
        model: process.env.QLING_SKILL_REVIEW_MODEL?.trim() || this.stickyModel || this.config.model,
        focus,
        signal: controller.signal,
        chatCompletions: (input) => this.llmClient.chatCompletions(input),
      });
      if (outcome.actions.length > 0 && !outcome.aborted) {
        this.emit("skill_review", { actions: outcome.actions });
      }
      return outcome;
    } catch {
      return { actions: [], aborted: controller.signal.aborted, iterations: 0, finalText: "" };
    } finally {
      if (this.skillReviewAbortController === controller) {
        this.skillReviewAbortController = null;
      }
    }
  }

  async runSkillReviewNow(focus?: string): Promise<SkillReviewOutcome> {
    await this.initPromise;
    return this.scheduleBackgroundSkillReview(focus);
  }

}
