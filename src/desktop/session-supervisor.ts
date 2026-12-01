// ============================================================
// Qling Desktop — Multi-Session Agent Supervisor & RPC Dispatcher
// Single source of truth connecting Desktop UI to real Qling AgentLoop,
// ApprovalGate, SessionRegistry, MissionManager, MCP, Skills, Permissions, Memory & Doctor.
// ============================================================

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import axios from "axios";

import { AgentLoop, type LlmSessionPatch } from "../agent-loop.js";
import { applyConfigToProcessEnv, loadQlingConfig, type QlingConfig } from "../config.js";
import { loadHostEnvFiles } from "./host.js";
import { buildDoctorReport } from "../doctor.js";
import type { ExecutionEvent, RecoveryState, RunOutcome } from "../execution/types.js";
import { listMcpPresets } from "../mcp/presets.js";
import {
  addCustomMcpToStore,
  addMcpPresetToStore,
  loadMcpStore,
  removeMcpFromStore,
  saveMcpStore,
} from "../mcp/store.js";
import {
  buildLocalMemoryReport,
  searchLocalMemoryEntries,
} from "../memory-report.js";
import { MissionManager } from "../mission/manager.js";
import type { Mission } from "../mission/types.js";
import { getPackageVersion } from "../package-version.js";
import { enqueueFileOperation } from "../persistence/atomic-json.js";
import {
  buildLocalPermissionsReport,
  explainLocalPermissionDecision,
} from "../permissions-report.js";
import { lookupModelWindow } from "../providers/presets.js";
import { isHttpEndpoint, normalizeLlmEndpoint } from "../providers/resolve-llm.js";
import { managedRequestHeaders } from "../providers/managed-auth.js";
import { hasInterruptedReminder, INTERRUPTED_RUN_REMINDER } from "../session/interrupted-run.js";
import { SessionRegistry, type SavedSessionSummary } from "../session/session-registry.js";
import { deriveSessionTitle, isInternalUserNoise } from "../session/session-title.js";
import { listSkills } from "../skills/registry.js";
import { buildToolRegistry } from "../tools/index.js";
import { getSkillDirs } from "../tools/skill.js";
import type { AgentConfig, Message } from "../types.js";
import {
  DesktopApprovalBroker,
  DesktopChannel,
  summarizeToolArguments,
} from "./channel.js";
import {
  buildSanitizedSettingsSnapshot,
  persistProviderEnvFile,
} from "./env-settings.js";
import { isDesktopMainSession } from "./session-history.js";
import type {
  DesktopAgentMode,
  DesktopAttachment,
  DesktopBootstrapPayload,
  DesktopChatMessage,
  DesktopEventCursor,
  DesktopMcpServerItem,
  DesktopMessagePartToolCall,
  DesktopMissionDetailPayload,
  DesktopPermissionMode,
  DesktopPushEvent,
  DesktopSessionDetail,
  DesktopSessionListItem,
  DesktopSettingsSnapshot,
  DesktopSkillItem,
  DesktopTimelineNode,
  DesktopTimelineStatus,
} from "./protocol.js";
import type { ComputerUseDriver } from "../computer-use/controller.js";
import { DesktopComputerUseService } from "./computer-use-service.js";
import {
  extractGeneratedDocumentPath,
  previewDesktopDocument,
  renderDesktopPdfPage,
} from "./document-preview-service.js";
import {
  getGitBranch,
  getWorkspaceGitDiff,
  listWorkspaceArtifacts,
  listWorkspaceTree,
  readWorkspaceFileSafe,
} from "./workspace-service.js";

export interface DesktopAgentLike {
  waitForInit(): Promise<void>;
  getSessionId(): string;
  getWorkspaceDir(): string;
  getModel(): string;
  getProvider(): string;
  getEndpoint(): string;
  getApiKey(): string;
  getToolCount(): number;
  getPermissionMode(): DesktopPermissionMode;
  setPermissionMode(mode: DesktopPermissionMode): void;
  isPlanMode(): boolean;
  setPlanMode(enabled: boolean): void;
  isTurboMode?(): boolean;
  setTurboMode?(enabled: boolean): void;
  validateLlmSessionPatch(patch: LlmSessionPatch): void;
  applyLlmSession(patch: LlmSessionPatch): { provider: string; endpoint: string; model: string };
  setChannel(channel: DesktopChannel): void;
  addUserMessage(content: string, displayText?: string): void;
  runDetailed(): Promise<RunOutcome>;
  cancelActiveRun(): boolean;
  pauseActiveRun(): boolean;
  applyRecoveryAction(action: "retry" | "next" | "edit" | "cancel"): {
    state: RecoveryState;
    prompt?: string;
  };
  getRecoveryState(): RecoveryState | null;
  getMessagesSnapshot(): Message[];
  getSessionStats(): {
    sessionId: string;
    turnCount: number;
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    compactions: number;
  };
  getRecentRunTrace(sessionId?: string, runId?: string): Promise<ExecutionEvent[]>;
  saveSession(name?: string): Promise<string>;
  restoreSession(nameOrSessionId: string): Promise<SavedSessionSummary | null>;
  listSessionsDetailed(): Promise<SavedSessionSummary[]>;
  forkSession(nameHint?: string): Promise<SavedSessionSummary>;
  rewindTurns(turns?: number): Promise<{ removedTurns: number; remainingTurns: number }>;
  compactSessionNow(options?: {
    focus?: string;
    auto?: boolean;
  }): Promise<{ compacted: boolean; beforeCount: number; afterCount: number; reason?: string }>;
  subscribeExecutionEvents(listener: (event: ExecutionEvent) => void): () => void;
  on(event: string, handler: (...args: any[]) => void): () => void;
  shutdown(): Promise<void>;
}

export interface DesktopSupervisorOptions {
  workspaceDir: string;
  stateDir?: string;
  envFile?: string;
  onPushEvent: (event: DesktopPushEvent) => void;
  eventCursor?: () => DesktopEventCursor;
  agentFactory?: (options: { workspaceDir: string; stateDir: string }) => Promise<DesktopAgentLike>;
  computerUseDriver?: ComputerUseDriver;
  computerUseDriverPath?: string | null;
}

interface ManagedSession {
  sessionId: string;
  name: string;
  workspaceDir: string;
  agent: DesktopAgentLike;
  channel: DesktopChannel;
  mode: DesktopAgentMode;
  runStatus: DesktopTimelineStatus | "idle";
  activeRunId: string | null;
  activeAssistantMessageId: string | null;
  messages: DesktopChatMessage[];
  timeline: DesktopTimelineNode[];
  openToolStack: Array<{ toolCallId: string; toolName: string; startedAt: number; nodeId: string }>;
  streamBuffer: string;
  streamFlushTimer: ReturnType<typeof setTimeout> | null;
  unsubscribers: Array<() => void>;
  interruptedRunNotice: string | null;
}

const STREAM_BATCH_MS = 32;
const MAX_TIMELINE_NODES = 400;

export function mapExecutionEventToTimelineStatus(event: ExecutionEvent): DesktopTimelineStatus {
  if (event.status === "awaiting_approval") return "awaiting_approval";
  if (event.status === "paused") return "paused";
  if (event.status === "recovering") return "retrying";
  if (event.status === "failed" || event.status === "exhausted") return "failed";
  if (event.status === "succeeded") return "succeeded";
  if (event.status === "canceled" || event.status === "interrupted") return "canceled";
  if (event.status === "queued") return "queued";
  if (
    event.decisionStage === "understand" ||
    event.decisionStage === "gather" ||
    event.decisionStage === "analyze" ||
    event.decisionStage === "plan_decide" ||
    event.stage === "plan"
  ) {
    return "planning";
  }
  return "running";
}

function timelineTitleForEvent(event: ExecutionEvent): string {
  if (event.tool) {
    const target = event.toolTarget ? ` · ${event.toolTarget}` : "";
    return `${event.tool}${target}`;
  }
  if (event.decisionStage) {
    const labels: Record<string, string> = {
      understand: "理解任务目标",
      gather: "收集上下文信息",
      analyze: "分析执行路径",
      plan_decide: "制定执行计划",
      act: "执行工具操作",
      observe: "检查执行结果",
      verify: "验证任务产物",
      update_replan: "调整执行策略",
      finish: "汇总任务结果",
    };
    return labels[event.decisionStage] ?? `阶段 · ${event.decisionStage}`;
  }
  if (event.type === "run_started") return "开始执行任务";
  if (event.type === "run_completed") return "任务执行结束";
  if (event.recoveryAction) return `恢复策略 · ${event.recoveryAction}`;
  return event.stage ? `${event.stage} · ${event.type}` : event.type;
}

export function hydrateDesktopMessagesFromRaw(rawMessages: Message[]): DesktopChatMessage[] {
  const out: DesktopChatMessage[] = [];
  const toolCallIndex = new Map<string, DesktopMessagePartToolCall>();
  let turnIndex = 0;

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i];
    if (!msg || msg.role === "system") continue;
    if (msg.synthetic_reason || msg.synthetic_key) continue;

    if (msg.role === "user") {
      const displayText = typeof msg.display_text === "string" ? msg.display_text : String(msg.content ?? "");
      if (isInternalUserNoise(displayText)) continue;
      turnIndex++;
      out.push({
        id: `hist-u-${i}`,
        role: "user",
        content: displayText,
        timestamp: Date.now() - (rawMessages.length - i) * 1000,
        status: "complete",
        turnIndex,
      });
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls: DesktopMessagePartToolCall[] = [];
      for (const tc of msg.tool_calls ?? []) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = { raw: tc.function?.arguments ?? "" };
        }
        const toolName = tc.function?.name ?? "tool";
        const part: DesktopMessagePartToolCall = {
          id: tc.id || `tc-${i}-${toolCalls.length}`,
          toolName,
          args: parsedArgs,
          summary: summarizeToolArguments(toolName, parsedArgs),
          status: "succeeded",
          startedAt: Date.now() - (rawMessages.length - i) * 1000,
        };
        toolCalls.push(part);
        toolCallIndex.set(part.id, part);
      }

      const savedContent = String(msg.content ?? "");
      const legacyFallback = toolCalls.length === 0 && typeof msg.reasoning_content === "string" &&
        savedContent.trim() === msg.reasoning_content.trim();
      const content = legacyFallback ? "" : savedContent;
      if (!content.trim() && toolCalls.length === 0) continue;
      const progressText = toolCalls.length > 0 ? content.trim() : "";

      const prev = out[out.length - 1];
      if (prev && prev.role === "assistant" && prev.turnIndex === turnIndex) {
        if (toolCalls.length > 0) {
          prev.toolCalls = [...(prev.toolCalls ?? []), ...toolCalls];
        }
        if (progressText) {
          prev.progressText = prev.progressText ? `${prev.progressText}\n\n${progressText}` : progressText;
        } else if (toolCalls.length === 0 && content.trim()) {
          prev.content = prev.content ? `${prev.content}\n\n${content}` : content;
        }
      } else {
        out.push({
          id: `hist-a-${i}`,
          role: "assistant",
          content: toolCalls.length > 0 ? "" : content,
          progressText: progressText || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          timestamp: Date.now() - (rawMessages.length - i) * 1000,
          status: "complete",
          turnIndex,
        });
      }
      continue;
    }

    if (msg.role === "tool" && msg.tool_call_id) {
      const part = toolCallIndex.get(msg.tool_call_id);
      if (part) {
        const text = String(msg.content ?? "");
        const isErr = /^Error:|\[Approval Denied\]|\[TOOL_ERROR\]/i.test(text);
        part.output = text.slice(0, 6000);
        part.isError = isErr;
        part.status = isErr ? "failed" : "succeeded";
      }
    }
  }

  return out;
}

function hydrateTimelineFromTrace(sessionId: string, events: ExecutionEvent[]): DesktopTimelineNode[] {
  return events.slice(-MAX_TIMELINE_NODES).map((ev, idx) => {
    const status = mapExecutionEventToTimelineStatus(ev);
    const kind: DesktopTimelineNode["kind"] = ev.tool
      ? "tool"
      : ev.category
        ? "error"
        : ev.decisionStage
          ? "plan"
          : ev.recoveryAction
            ? "retry"
            : ev.completionStatus
              ? "verdict"
              : "run";
    return {
      id: ev.eventId || `trace-${idx}`,
      sessionId,
      runId: ev.runId || "trace",
      title: timelineTitleForEvent(ev),
      status,
      kind,
      toolName: ev.tool,
      toolCallId: ev.toolCallId,
      inputSummary: ev.toolTarget,
      errorReason: ev.category,
      stage: ev.decisionStage ?? ev.stage,
      startedAt: ev.timestamp || Date.now(),
      durationMs: ev.durationMs,
      rawEvent: ev,
    };
  });
}

function parseToolResultPayload(name: string, output: string): {
  toolName: string;
  text: string;
  durationMs: number;
} {
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && "output" in parsed) {
      return {
        toolName: typeof parsed.tool === "string" ? parsed.tool : name,
        text: String(parsed.output ?? output),
        durationMs: typeof parsed.duration === "number" ? parsed.duration : 0,
      };
    }
  } catch {
    // plain text output
  }
  return { toolName: name, text: output, durationMs: 0 };
}

export class DesktopSessionSupervisor {
  private workspaceDir: string;
  /** Environment keys the active workspace contributed, so a project switch can retract them. */
  private injectedEnvKeys = new Set<string>();
  private readonly stateDir: string;
  private readonly envFile: string;
  private readonly onPushEvent: (event: DesktopPushEvent) => void;
  private readonly eventCursor?: () => DesktopEventCursor;
  private readonly customAgentFactory?: DesktopSupervisorOptions["agentFactory"];
  private readonly managedSessions = new Map<string, ManagedSession>();
  private readonly sessionRegistry: SessionRegistry;
  private readonly missionManager: MissionManager;
  private readonly approvalBroker: DesktopApprovalBroker;
  private readonly computerUseService: DesktopComputerUseService;
  private activeSessionId: string | null = null;
  private loadedConfig: QlingConfig | null = null;
  private lastAgentMode: DesktopAgentMode | null = null;

  private get preferencesPath(): string {
    return path.join(this.stateDir, "desktop-preferences.json");
  }

  private async loadPreferredAgentMode(): Promise<DesktopAgentMode | null> {
    try {
      const raw = await readFile(this.preferencesPath, "utf8");
      const parsed = JSON.parse(raw) as { agentMode?: unknown };
      if (parsed?.agentMode === "agent" || parsed?.agentMode === "plan" || parsed?.agentMode === "auto" || parsed?.agentMode === "turbo") {
        return parsed.agentMode;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async savePreferredAgentMode(mode: DesktopAgentMode): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    const tmpPath = `${this.preferencesPath}.${randomUUID()}.tmp`;
    const body = JSON.stringify({ agentMode: mode, updatedAt: Date.now() }, null, 2);
    try {
      await writeFile(tmpPath, body, "utf8");
      await rename(tmpPath, this.preferencesPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  constructor(options: DesktopSupervisorOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.stateDir = options.stateDir
      ? path.resolve(options.stateDir)
      : path.join(os.homedir(), ".qling");
    this.envFile = options.envFile ?? path.join(this.stateDir, ".env");
    this.onPushEvent = options.onPushEvent;
    this.eventCursor = options.eventCursor;
    this.customAgentFactory = options.agentFactory;
    this.sessionRegistry = new SessionRegistry({ stateDir: this.stateDir });
    this.missionManager = new MissionManager(this.stateDir);
    this.approvalBroker = new DesktopApprovalBroker(
      this.stateDir,
      (item) => {
        const managed = this.managedSessions.get(item.sessionId);
        const node: DesktopTimelineNode = {
          id: `appr-${item.requestId}`,
          sessionId: item.sessionId,
          runId: item.runId ?? "run",
          title: `等待授权 · ${item.toolName}`,
          status: "awaiting_approval",
          kind: "approval",
          toolName: item.toolName,
          toolCallId: item.requestId,
          inputSummary: item.argSummary,
          errorReason: item.reason,
          startedAt: item.timestamp,
        };
        if (managed) {
          managed.runStatus = "awaiting_approval";
          this.pushTimelineNode(managed, node);
          const activeAssistant = this.findMessage(managed, managed.activeAssistantMessageId);
          const matchingTool = activeAssistant?.toolCalls?.find(
            (tc) => tc.status === "running" && tc.toolName === item.toolName
          );
          if (matchingTool) matchingTool.status = "awaiting_approval";
        }
        this.onPushEvent({
          type: "approval.request",
          sessionId: item.sessionId,
          approval: item,
          timelineNode: node,
        });
        this.scheduleSessionListBroadcast();
      },
      (item) => {
        const managed = this.managedSessions.get(item.sessionId);
        const node: DesktopTimelineNode = {
          id: `appr-res-${item.requestId}`,
          sessionId: item.sessionId,
          runId: item.runId ?? "run",
          title: item.status === "allowed" ? `已批准 · ${item.toolName}` : `已拒绝 · ${item.toolName}`,
          status: item.status === "allowed" ? "running" : "canceled",
          kind: "approval",
          toolName: item.toolName,
          toolCallId: item.requestId,
          inputSummary: item.argSummary,
          outputSummary: item.status === "allowed" ? "用户允许本次工具执行" : "用户拒绝本次工具执行",
          startedAt: item.resolvedAt ?? Date.now(),
          finishedAt: item.resolvedAt ?? Date.now(),
        };
        if (managed) {
          if (managed.runStatus === "awaiting_approval") {
            managed.runStatus = "running";
          }
          this.pushTimelineNode(managed, node);
        }
        this.onPushEvent({
          type: "approval.resolved",
          sessionId: item.sessionId,
          approval: item,
          timelineNode: node,
        });
        this.scheduleSessionListBroadcast();
      }
    );
    this.computerUseService = new DesktopComputerUseService({
      driver: options.computerUseDriver,
      driverPath: options.computerUseDriverPath,
      onPushEvent: this.onPushEvent,
      onTakeoverCancelActiveRun: (sessionId) => {
        const targetId = sessionId || this.activeSessionId;
        if (!targetId) return false;
        this.approvalBroker.denyAllForSession(targetId);
        const managed = this.managedSessions.get(targetId);
        if (!managed) return false;
        const canceled = managed.agent.cancelActiveRun();
        if (canceled) managed.runStatus = "canceled";
        return canceled;
      },
    });
    this.computerUseService.attachAgentTelemetry();
  }

  async init(): Promise<void> {
    this.lastAgentMode = await this.loadPreferredAgentMode();
    await this.missionManager.init();
    await this.ensureInitialSession();
  }

  async shutdown(): Promise<void> {
    await this.computerUseService.close().catch(() => {});
    for (const managed of this.managedSessions.values()) {
      if (managed.streamFlushTimer) clearTimeout(managed.streamFlushTimer);
      this.approvalBroker.denyAllForSession(managed.sessionId);
      for (const unsub of managed.unsubscribers) {
        try { unsub(); } catch { /* ignore */ }
      }
      try {
        await managed.agent.shutdown();
      } catch {
        // ignore shutdown error
      }
    }
    this.managedSessions.clear();
  }

  private async ensureInitialSession(): Promise<ManagedSession> {
    if (this.activeSessionId && this.managedSessions.has(this.activeSessionId)) {
      return this.managedSessions.get(this.activeSessionId)!;
    }
    const existing = await this.sessionRegistry.list(isDesktopMainSession);
    const latest = existing.find((session) => session.turnCount > 0 || session.messageCount > 0) ?? existing[0];
    if (latest) {
      const loaded = await this.loadSessionById(latest.sessionId);
      if (loaded) return loaded;
    }
    return this.createNewSession(this.workspaceDir);
  }

  private async instantiateAgent(workspaceDir: string): Promise<DesktopAgentLike> {
    if (this.customAgentFactory) {
      const agent = await this.customAgentFactory({ workspaceDir, stateDir: this.stateDir });
      await agent.waitForInit();
      return agent;
    }

    const envCuFlagBeforeConfig = String(process.env.QLING_FEATURES_COMPUTER_USE ?? "").trim().toLowerCase();
    const cuExplicitlyDisabled =
      envCuFlagBeforeConfig === "0" ||
      envCuFlagBeforeConfig === "false" ||
      envCuFlagBeforeConfig === "off" ||
      envCuFlagBeforeConfig === "no";

    const loaded = await loadQlingConfig({
      workspaceDir,
      fileStateDir: this.stateDir,
    });
    applyConfigToProcessEnv(loaded.config);
    this.loadedConfig = loaded.config;

    // Auto-wire local Computer Use driver in Desktop sessions when present and not explicitly disabled
    const detectedDriverPath = this.computerUseService.getStatus().driverPath;
    if (!cuExplicitlyDisabled && detectedDriverPath) {
      process.env.QLING_FEATURES_COMPUTER_USE = "true";
      if (!process.env.QLING_COMPUTER_USE_DRIVER_PATH) {
        process.env.QLING_COMPUTER_USE_DRIVER_PATH = detectedDriverPath;
      }
    }

    const staticEnabled: Record<string, boolean> = {};
    for (const [name, cfg] of Object.entries(loaded.config.tools)) {
      staticEnabled[name] = cfg.enabled;
    }
    const tools = buildToolRegistry({ staticEnabled });

    const agentConfig: Partial<AgentConfig> & {
      llmSources?: typeof loaded.llmSources;
    } = {
      apiKey: loaded.config.llm.api_key || "",
      allowReasoningFallback: false,
      llmSources: loaded.llmSources,
      provider: loaded.config.llm.provider,
      endpoint: loaded.config.llm.endpoint,
      model: loaded.config.llm.model,
      maxIterations: loaded.config.runtime.max_steps,
      iterationPolicy: loaded.config.runtime.iteration_policy,
      maxModelTurns: loaded.config.runtime.max_model_turns,
      tools,
      runtime: {
        workspaceDir,
        fileCacheDir: path.join(this.stateDir, "cache"),
        fileStateDir: this.stateDir,
        maxSteps: loaded.config.runtime.max_steps,
        parseRetries: loaded.config.runtime.parse_retries,
        toolRepeatLimit: loaded.config.runtime.tool_repeat_limit,
        timeoutMs: loaded.config.runtime.timeout_ms,
      },
      logging: {
        level: loaded.config.logging.level,
        format: loaded.config.logging.format,
        inspectPrompt: false,
        inspectRequest: false,
        inspectDumpDir: loaded.config.logging.inspect_dump_dir,
      },
      experimental: {
        streaming: true,
      },
    };

    const agent = new AgentLoop(agentConfig, { allowUnconfiguredStartup: true });
    await agent.waitForInit();
    // Default Desktop safety posture: ask for sensitive tools unless configured explicitly
    if (!process.env.QLING_GUARD_PERMISSIONS_DEFAULT && !process.env.QLING_PERMISSIONS_MODE) {
      agent.setPermissionMode("ask");
    }
    return agent as unknown as DesktopAgentLike;
  }

  private bindManagedSession(agent: DesktopAgentLike, workspaceDir: string, name?: string): ManagedSession {
    const sessionId = agent.getSessionId();
    if (this.lastAgentMode) {
      agent.setPlanMode(this.lastAgentMode === "plan");
      agent.setTurboMode?.(this.lastAgentMode === "turbo");
      agent.setPermissionMode(this.lastAgentMode === "auto" || this.lastAgentMode === "turbo" ? "allow" : "ask");
    }
    const managed: ManagedSession = {
      sessionId,
      name: name ?? sessionId,
      workspaceDir,
      agent,
      channel: null as unknown as DesktopChannel,
      mode: this.lastAgentMode ?? (
        agent.isPlanMode()
          ? "plan"
          : agent.isTurboMode?.()
            ? "turbo"
            : agent.getPermissionMode() === "allow"
              ? "auto"
              : "agent"
      ),
      runStatus: "idle",
      activeRunId: null,
      activeAssistantMessageId: null,
      messages: [],
      timeline: [],
      openToolStack: [],
      streamBuffer: "",
      streamFlushTimer: null,
      unsubscribers: [],
      interruptedRunNotice: null,
    };

    managed.channel = new DesktopChannel(
      () => managed.sessionId,
      () => managed.activeRunId,
      this.approvalBroker
    );
    agent.setChannel(managed.channel);

    const flushStream = () => {
      if (managed.streamFlushTimer) {
        clearTimeout(managed.streamFlushTimer);
        managed.streamFlushTimer = null;
      }
      if (!managed.streamBuffer) return;
      const delta = managed.streamBuffer;
      managed.streamBuffer = "";
      const assistant = this.findMessage(managed, managed.activeAssistantMessageId);
      if (assistant) {
        assistant.content += delta;
      }
      if (managed.activeRunId && managed.activeAssistantMessageId) {
        this.onPushEvent({
          type: "chat.delta",
          sessionId: managed.sessionId,
          runId: managed.activeRunId,
          assistantMessageId: managed.activeAssistantMessageId,
          delta,
          timestamp: Date.now(),
        });
      }
    };

    const unsubDelta = agent.on("response_delta", (delta: unknown) => {
      const text = String(delta ?? "");
      if (!text) return;
      if (managed.runStatus === "queued" || managed.runStatus === "planning") {
        managed.runStatus = "running";
      }
      managed.streamBuffer += text;
      if (managed.streamBuffer.length >= 256) {
        flushStream();
        return;
      }
      if (!managed.streamFlushTimer) {
        managed.streamFlushTimer = setTimeout(flushStream, STREAM_BATCH_MS);
      }
    });

    // AgentLoop emits public pre-tool content here, separately from provider reasoning_content.
    const unsubProgress = agent.on("thinking", (content: unknown) => {
      const text = String(content ?? "").trim();
      if (!text) return;
      flushStream();
      const assistant = this.findMessage(managed, managed.activeAssistantMessageId);
      if (assistant) {
        assistant.progressText = assistant.progressText ? `${assistant.progressText}\n\n${text}` : text;
      }
      if (managed.activeRunId && managed.activeAssistantMessageId) {
        this.onPushEvent({
          type: "chat.progress",
          sessionId: managed.sessionId,
          runId: managed.activeRunId,
          assistantMessageId: managed.activeAssistantMessageId,
          content: text,
          timestamp: Date.now(),
        });
      }
    });

    const unsubToolStart = agent.on("tool_start", (name: unknown, args: unknown) => {
      flushStream();
      const toolName = String(name ?? "tool");
      const safeArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
      const cleanArgs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(safeArgs)) {
        if (!k.startsWith("__qling_")) cleanArgs[k] = v;
      }
      const now = Date.now();
      const toolCallId = `tc-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const summary = summarizeToolArguments(toolName, cleanArgs);
      const toolPart: DesktopMessagePartToolCall = {
        id: toolCallId,
        toolName,
        args: cleanArgs,
        summary,
        status: "running",
        startedAt: now,
      };
      const assistant = this.findMessage(managed, managed.activeAssistantMessageId);
      if (assistant) {
        if (assistant.content.trim()) {
          assistant.progressText = assistant.progressText
            ? `${assistant.progressText}\n\n${assistant.content.trim()}`
            : assistant.content.trim();
          assistant.content = "";
        }
        assistant.toolCalls = [...(assistant.toolCalls ?? []), toolPart];
      }

      const node: DesktopTimelineNode = {
        id: `tl-${toolCallId}`,
        sessionId: managed.sessionId,
        runId: managed.activeRunId ?? "run",
        title: summary ? `${toolName} · ${summary}` : toolName,
        status: "running",
        kind: "tool",
        toolName,
        toolCallId,
        inputSummary: summary,
        startedAt: now,
      };
      managed.runStatus = "running";
      managed.openToolStack.push({ toolCallId, toolName, startedAt: now, nodeId: node.id });
      this.pushTimelineNode(managed, node);

      if (managed.activeRunId && managed.activeAssistantMessageId) {
        this.onPushEvent({
          type: "tool.start",
          sessionId: managed.sessionId,
          runId: managed.activeRunId,
          assistantMessageId: managed.activeAssistantMessageId,
          toolCall: toolPart,
          timelineNode: node,
        });
      }
    });

    const unsubToolResult = agent.on("tool_result", (name: unknown, output: unknown, isError: unknown) => {
      flushStream();
      const parsed = parseToolResultPayload(String(name ?? "tool"), String(output ?? ""));
      const failed = Boolean(isError);
      const now = Date.now();

      // Match the most recent open call for this tool
      let matchIdx = -1;
      for (let i = managed.openToolStack.length - 1; i >= 0; i--) {
        if (managed.openToolStack[i].toolName === parsed.toolName || managed.openToolStack[i].toolName === String(name ?? "")) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx < 0 && managed.openToolStack.length > 0) {
        matchIdx = managed.openToolStack.length - 1;
      }
      const popped = matchIdx >= 0 ? managed.openToolStack.splice(matchIdx, 1)[0] : null;
      const toolCallId = popped?.toolCallId ?? `tc-res-${now}`;
      const durationMs = parsed.durationMs > 0 ? parsed.durationMs : popped ? Math.max(1, now - popped.startedAt) : 0;
      const preview = parsed.text.slice(0, 6000);

      const assistant = this.findMessage(managed, managed.activeAssistantMessageId);
      const matchingTool = assistant?.toolCalls?.find((tc) => tc.id === toolCallId);
      if (matchingTool) {
        matchingTool.status = failed ? "failed" : "succeeded";
        matchingTool.output = preview;
        matchingTool.isError = failed;
        matchingTool.finishedAt = now;
        matchingTool.durationMs = durationMs;
      }

      const node: DesktopTimelineNode = {
        id: popped?.nodeId ?? `tl-res-${toolCallId}`,
        sessionId: managed.sessionId,
        runId: managed.activeRunId ?? "run",
        title: `${parsed.toolName} ${failed ? "失败" : "完成"}`,
        status: failed ? "failed" : "succeeded",
        kind: failed ? "error" : "tool",
        toolName: parsed.toolName,
        toolCallId,
        inputSummary: matchingTool?.summary,
        outputSummary: preview.slice(0, 320),
        errorReason: failed ? preview.slice(0, 240) : undefined,
        startedAt: popped?.startedAt ?? now,
        finishedAt: now,
        durationMs,
      };
      this.upsertTimelineNode(managed, node);

      if (managed.activeRunId && managed.activeAssistantMessageId) {
        const currentRunId = managed.activeRunId;
        this.onPushEvent({
          type: "tool.result",
          sessionId: managed.sessionId,
          runId: currentRunId,
          assistantMessageId: managed.activeAssistantMessageId,
          toolCallId,
          toolName: parsed.toolName,
          output: preview,
          isError: failed,
          durationMs,
          finishedAt: now,
          timelineNode: node,
        });

        if (!failed) {
          void extractGeneratedDocumentPath(
            managed.workspaceDir,
            parsed.toolName,
            matchingTool?.args,
            preview,
            popped?.startedAt ?? now
          )
            .then((hint) => {
              if (!hint) return;
              this.onPushEvent({
                type: "document.open",
                sessionId: managed.sessionId,
                runId: currentRunId,
                path: hint.relativePath,
                title: hint.title,
                reason: "generated",
                autoOpen: true,
                timestamp: Date.now(),
              });
            })
            .catch(() => {
              // ignore non-fatal deliverable inspection errors
            });
        }
      }
    });

    const unsubExec = agent.subscribeExecutionEvents((ev) => {
      const status = mapExecutionEventToTimelineStatus(ev);
      const desktopRunId = managed.activeRunId ?? ev.runId;
      if (managed.activeRunId && managed.runStatus !== "awaiting_approval") {
        managed.runStatus = status;
      }
      const node: DesktopTimelineNode = {
        id: ev.eventId || `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        sessionId: managed.sessionId,
        runId: desktopRunId,
        title: timelineTitleForEvent(ev),
        status,
        kind: ev.tool
          ? "tool"
          : ev.category
            ? "error"
            : ev.decisionStage
              ? "plan"
              : ev.recoveryAction
                ? "retry"
                : ev.completionStatus
                  ? "verdict"
                  : "run",
        toolName: ev.tool,
        toolCallId: ev.toolCallId,
        inputSummary: ev.toolTarget,
        errorReason: ev.category,
        stage: ev.decisionStage ?? ev.stage,
        startedAt: ev.timestamp || Date.now(),
        durationMs: ev.durationMs,
        rawEvent: ev,
      };
      // Avoid duplicating tool start/complete events already emitted by tool_start/tool_result
      if (!ev.tool || ev.category || ev.policyRedirect) {
        this.pushTimelineNode(managed, node);
      }
      this.onPushEvent({
        type: "execution.event",
        sessionId: managed.sessionId,
        runId: desktopRunId,
        status,
        timelineNode: node,
        rawEvent: ev,
      });
    });

    const unsubRetry = agent.on("model_retry", (info: any) => {
      managed.runStatus = "retrying";
      const detail = `模型重试第 ${info?.attempt ?? "?"}/${info?.max ?? "?"} 次${info?.kind ? ` (${info.kind})` : ""}`;
      const node: DesktopTimelineNode = {
        id: `retry-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        sessionId: managed.sessionId,
        runId: managed.activeRunId ?? "run",
        title: "模型请求重试",
        status: "retrying",
        kind: "retry",
        outputSummary: detail,
        startedAt: Date.now(),
      };
      this.pushTimelineNode(managed, node);
      this.onPushEvent({
        type: "run.notice",
        sessionId: managed.sessionId,
        runId: managed.activeRunId,
        level: "warn",
        title: "模型重试",
        detail,
        timelineNode: node,
        timestamp: Date.now(),
      });
    });

    const unsubRepair = agent.on("repair", (reason: unknown, action: unknown) => {
      const detail = `${String(reason ?? "")}${action ? ` · ${String(action)}` : ""}`;
      this.onPushEvent({
        type: "run.notice",
        sessionId: managed.sessionId,
        runId: managed.activeRunId,
        level: "warn",
        title: "执行自动修复",
        detail,
        timestamp: Date.now(),
      });
    });

    const unsubCompact = agent.on("context_compacted", (info: any) => {
      const detail = `上下文已压缩：${info?.beforeCount ?? "?"} → ${info?.afterCount ?? "?"} 条消息`;
      this.onPushEvent({
        type: "run.notice",
        sessionId: managed.sessionId,
        runId: managed.activeRunId,
        level: "info",
        title: "上下文压缩完成",
        detail,
        timestamp: Date.now(),
      });
    });

    const unsubRecoveryPaused = agent.on("recovery_paused", (state: RecoveryState) => {
      flushStream();
      managed.runStatus = "paused";
      const node: DesktopTimelineNode = {
        id: `rec-pause-${Date.now()}`,
        sessionId: managed.sessionId,
        runId: managed.activeRunId ?? state?.runId ?? "run",
        title: "恢复暂停，等待用户决策",
        status: "paused",
        kind: "error",
        errorReason: state?.lastFailure?.message ?? "执行连续遇到障碍，已暂停等待介入",
        startedAt: Date.now(),
      };
      this.pushTimelineNode(managed, node);
      this.onPushEvent({
        type: "run.recovery_paused",
        sessionId: managed.sessionId,
        runId: managed.activeRunId ?? state?.runId ?? null,
        recoveryState: state,
        timestamp: Date.now(),
      });
    });

    managed.unsubscribers.push(
      unsubDelta,
      unsubProgress,
      unsubToolStart,
      unsubToolResult,
      unsubExec,
      unsubRetry,
      unsubRepair,
      unsubCompact,
      unsubRecoveryPaused
    );

    this.managedSessions.set(sessionId, managed);
    return managed;
  }

  private findMessage(managed: ManagedSession, messageId: string | null): DesktopChatMessage | undefined {
    if (!messageId) return undefined;
    return managed.messages.find((m) => m.id === messageId);
  }

  private pushTimelineNode(managed: ManagedSession, node: DesktopTimelineNode): void {
    managed.timeline.push(node);
    if (managed.timeline.length > MAX_TIMELINE_NODES) {
      managed.timeline.splice(0, managed.timeline.length - MAX_TIMELINE_NODES);
    }
  }

  private upsertTimelineNode(managed: ManagedSession, node: DesktopTimelineNode): void {
    const idx = managed.timeline.findIndex((item) => item.id === node.id);
    if (idx >= 0) {
      managed.timeline[idx] = { ...managed.timeline[idx], ...node };
    } else {
      this.pushTimelineNode(managed, node);
    }
  }

  async createNewSession(workspaceDir = this.workspaceDir): Promise<ManagedSession> {
    const agent = await this.instantiateAgent(workspaceDir);
    const managed = this.bindManagedSession(agent, workspaceDir);
    this.activeSessionId = managed.sessionId;
    await agent.saveSession(managed.name);
    await this.broadcastSessionList();
    return managed;
  }

  async loadSessionById(sessionIdOrName: string): Promise<ManagedSession | null> {
    // First check already live managed sessions (preserves in-flight runs!)
    for (const live of this.managedSessions.values()) {
      if (live.sessionId === sessionIdOrName || live.name === sessionIdOrName) {
        this.activeSessionId = live.sessionId;
        return live;
      }
    }

    const saved = await this.sessionRegistry.load(sessionIdOrName);
    if (!saved || !isDesktopMainSession(saved)) return null;

    const targetWorkspace = saved.workspaceDir && (await this.dirExists(saved.workspaceDir))
      ? saved.workspaceDir
      : this.workspaceDir;

    const agent = await this.instantiateAgent(targetWorkspace);
    const restored = await agent.restoreSession(saved.sessionId);
    if (!restored) {
      await agent.shutdown();
      return null;
    }

    const managed = this.bindManagedSession(agent, targetWorkspace, saved.name);
    const rawMessages = agent.getMessagesSnapshot();
    managed.messages = hydrateDesktopMessagesFromRaw(rawMessages);
    const recentTrace = await agent.getRecentRunTrace(managed.sessionId);
    managed.timeline = hydrateTimelineFromTrace(managed.sessionId, recentTrace);
    managed.interruptedRunNotice = hasInterruptedReminder(rawMessages)
      ? INTERRUPTED_RUN_REMINDER
      : saved.activeRun
        ? `检测到未完成的任务「${saved.activeRun.originalTask.slice(0, 80)}」，可查看已有记录后继续执行。`
        : null;
    if (agent.getRecoveryState()?.status === "paused") {
      managed.runStatus = "paused";
    }

    this.activeSessionId = managed.sessionId;
    return managed;
  }

  private async dirExists(dirPath: string): Promise<boolean> {
    try {
      return (await stat(dirPath)).isDirectory();
    } catch {
      return false;
    }
  }

  private async getManagedSession(sessionId?: string): Promise<ManagedSession> {
    const targetId = sessionId ?? this.activeSessionId;
    if (targetId && this.managedSessions.has(targetId)) {
      return this.managedSessions.get(targetId)!;
    }
    if (targetId) {
      const loaded = await this.loadSessionById(targetId);
      if (loaded) return loaded;
    }
    if (sessionId) throw new Error(`未找到会话：${sessionId}`);
    return this.ensureInitialSession();
  }

  private buildSessionDetail(managed: ManagedSession): DesktopSessionDetail {
    const stats = managed.agent.getSessionStats();
    const model = managed.agent.getModel();
    const provider = managed.agent.getProvider();
    const win = lookupModelWindow(model);
    const derivedTitle = deriveSessionTitle(managed.agent.getMessagesSnapshot()) || managed.name;
    return {
      sessionId: managed.sessionId,
      name: managed.name,
      title: derivedTitle,
      workspaceDir: managed.workspaceDir,
      mode: managed.mode,
      permissionMode: managed.agent.getPermissionMode(),
      model,
      provider,
      endpoint: managed.agent.getEndpoint(),
      contextWindow: win?.contextWindow ?? null,
      sessionTokens: stats.tokens,
      promptTokens: stats.promptTokens,
      completionTokens: stats.completionTokens,
      turnCount: stats.turnCount,
      compactionCount: stats.compactions,
      runStatus: managed.runStatus,
      activeRunId: managed.activeRunId,
      recoveryState: managed.agent.getRecoveryState(),
      messages: managed.messages.map((m) => ({
        ...m,
        toolCalls: m.toolCalls?.map((tc) => ({ ...tc })),
        attachments: m.attachments?.map((a) => ({ ...a })),
      })),
      timeline: [...managed.timeline],
      pendingApprovals: this.approvalBroker.listPending(managed.sessionId),
      interruptedRunNotice: managed.interruptedRunNotice,
      toolCount: managed.agent.getToolCount(),
    };
  }

  async listSessions(): Promise<DesktopSessionListItem[]> {
    const disk = await this.sessionRegistry.list(isDesktopMainSession);
    return this.buildSessionList(disk);
  }

  /**
   * Broadcast-only variant of {@link listSessions}. A push is best-effort: if the state directory
   * is transiently unreadable (concurrent rm, permissions, I/O error) the broadcast degrades to an
   * empty list instead of rejecting, so a background push can never surface as an unhandled
   * rejection. Explicit `session.list` RPCs still use {@link listSessions} and report the error.
   */
  private async listSessionsSafely(): Promise<DesktopSessionListItem[]> {
    try {
      return await this.listSessions();
    } catch {
      return [];
    }
  }

  private buildSessionList(disk: SavedSessionSummary[]): DesktopSessionListItem[] {
    const byId = new Map<string, DesktopSessionListItem>();

    for (const item of disk) {
      if (byId.has(item.sessionId)) continue;
      const live = this.managedSessions.get(item.sessionId);
      byId.set(item.sessionId, {
        sessionId: item.sessionId,
        name: item.name,
        title: item.title,
        workspaceDir: item.workspaceDir,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        turnCount: live ? live.agent.getSessionStats().turnCount : item.turnCount,
        messageCount: live ? live.messages.length : item.messageCount,
        sessionTokens: live ? live.agent.getSessionStats().tokens : item.sessionTokens,
        compactionCount: live ? live.agent.getSessionStats().compactions : item.compactionCount,
        runStatus: live ? live.runStatus : "idle",
        hasPendingApproval: this.approvalBroker.listPending(item.sessionId).length > 0,
        hasInterruptedRun: Boolean(live?.interruptedRunNotice),
      });
    }

    for (const live of this.managedSessions.values()) {
      if (!byId.has(live.sessionId)) {
        const stats = live.agent.getSessionStats();
        byId.set(live.sessionId, {
          sessionId: live.sessionId,
          name: live.name,
          title: deriveSessionTitle(live.agent.getMessagesSnapshot()) || live.name,
          workspaceDir: live.workspaceDir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turnCount: stats.turnCount,
          messageCount: live.messages.length,
          sessionTokens: stats.tokens,
          compactionCount: stats.compactions,
          runStatus: live.runStatus,
          hasPendingApproval: this.approvalBroker.listPending(live.sessionId).length > 0,
          hasInterruptedRun: Boolean(live.interruptedRunNotice),
        });
      }
    }

    return Array.from(byId.values())
      .filter((session) =>
        session.sessionId === this.activeSessionId ||
        session.turnCount > 0 || session.messageCount > 0 || session.runStatus !== "idle"
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  /**
   * Fire-and-forget broadcast wrapper. Listing sessions touches the state directory, so a
   * concurrent `rm` during shutdown (or any transient fs error) rejects the promise. A bare
   * `void this.broadcastSessionList()` turns that into an unhandled rejection that can crash the
   * process, so every non-awaited call site goes through here and the failure is swallowed — a
   * failed session-list push must never take down the supervisor.
   */
  private scheduleSessionListBroadcast(): void {
    void this.broadcastSessionList().catch(() => undefined);
  }

  private async broadcastSessionList(): Promise<void> {
    const sessions = await this.listSessionsSafely();
    const active = this.activeSessionId ? this.managedSessions.get(this.activeSessionId) : null;
    this.onPushEvent({
      type: "session.updated",
      sessionId: this.activeSessionId ?? "",
      sessions,
      activeSessionSummary: active ? this.buildSessionDetail(active) : undefined,
    });
  }

  private buildSettingsSnapshot(managed: ManagedSession): DesktopSettingsSnapshot {
    return buildSanitizedSettingsSnapshot({
      provider: managed.agent.getProvider(),
      model: managed.agent.getModel(),
      endpoint: managed.agent.getEndpoint(),
      apiKey: managed.agent.getApiKey(),
      permissionMode: managed.agent.getPermissionMode(),
      workspaceDir: this.workspaceDir,
      stateDir: this.stateDir,
      envFile: this.envFile,
    });
  }

  private async formatPromptWithAttachments(
    text: string,
    attachments: DesktopAttachment[] | undefined
  ): Promise<string> {
    const trimmed = text.trim();
    if (!attachments || attachments.length === 0) return trimmed;

    const notes: string[] = [];
    for (const att of attachments.slice(0, 8)) {
      if (att.kind === "image") {
        notes.push(`[附加图片] ${att.name} (路径: ${att.path})`);
        continue;
      }
      try {
        const info = await stat(att.path);
        if (info.isFile() && info.size <= 32 * 1024) {
          const content = await readFile(att.path, "utf8");
          if (!content.includes("\0")) {
            notes.push(`[附加文件: ${att.name} (${att.path})]\n\`\`\`\n${content.slice(0, 8000)}\n\`\`\``);
            continue;
          }
        }
      } catch {
        // fallback to path reference
      }
      notes.push(`[附加文件] ${att.name} (路径: ${att.path})`);
    }
    return [trimmed, ...notes].filter(Boolean).join("\n\n");
  }

  private requireModelConnection(managed: ManagedSession): void {
    if (!managed.agent.getApiKey()) {
      throw new Error("请先在设置中配置模型连接，再发送任务。");
    }
  }

  private async startChatRun(
    managed: ManagedSession,
    text: string,
    attachments?: DesktopAttachment[]
  ): Promise<{ runId: string; assistantMessageId: string }> {
    this.requireModelConnection(managed);
    if (managed.activeRunId) {
      throw new Error("当前会话已有任务正在执行，请等待完成或先中止当前任务。");
    }

    const promptText = await this.formatPromptWithAttachments(text, attachments);
    if (!promptText) {
      throw new Error("消息内容不能为空");
    }
    if (managed.activeRunId) {
      throw new Error("当前会话已有任务正在执行，请等待完成或先中止当前任务。");
    }

    const runId = `run_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const userMessage: DesktopChatMessage = {
      id: `msg-u-${now}-${randomUUID().slice(0, 5)}`,
      role: "user",
      content: text.trim() || attachments?.map((a) => a.name).join(", ") || "",
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      timestamp: now,
      status: "complete",
    };
    const assistantMessageId = `msg-a-${now}-${randomUUID().slice(0, 5)}`;
    const assistantMessage: DesktopChatMessage = {
      id: assistantMessageId,
      role: "assistant",
      content: "",
      toolCalls: [],
      timestamp: now,
      status: "streaming",
    };

    managed.activeRunId = runId;
    managed.activeAssistantMessageId = assistantMessageId;
    managed.runStatus = "queued";
    managed.openToolStack = [];
    managed.streamBuffer = "";
    managed.interruptedRunNotice = null;
    managed.messages.push(userMessage, assistantMessage);

    this.onPushEvent({
      type: "chat.run_started",
      sessionId: managed.sessionId,
      runId,
      userMessage,
      assistantMessageId,
      timestamp: now,
    });
    this.scheduleSessionListBroadcast();

    // Launch real AgentLoop execution asynchronously so RPC returns immediately
    void this.executeManagedRun(managed, runId, assistantMessageId, promptText, userMessage.content);
    return { runId, assistantMessageId };
  }

  private async executeManagedRun(
    managed: ManagedSession,
    runId: string,
    assistantMessageId: string,
    promptText: string,
    displayText: string
  ): Promise<void> {
    let status: "succeeded" | "paused" | "exhausted" | "failed" | "canceled" = "succeeded";
    let finalText = "";
    let errorMessage: string | undefined;

    try {
      managed.runStatus = "running";
      managed.agent.addUserMessage(promptText, promptText === displayText ? undefined : displayText);
      const outcome = await managed.agent.runDetailed();
      status = outcome.status;
      finalText = outcome.text ?? "";
      if (outcome.status === "failed") {
        errorMessage = outcome.failure?.message ?? outcome.text;
      } else if (outcome.status === "canceled") {
        errorMessage = outcome.reason;
      }
    } catch (err) {
      status = "failed";
      errorMessage = err instanceof Error ? err.message : String(err);
      finalText = finalText || "";
    } finally {
      if (managed.streamFlushTimer) {
        clearTimeout(managed.streamFlushTimer);
        managed.streamFlushTimer = null;
      }
      if (managed.streamBuffer) {
        const assistant = this.findMessage(managed, assistantMessageId);
        if (assistant) assistant.content += managed.streamBuffer;
        managed.streamBuffer = "";
      }

      const assistant = this.findMessage(managed, assistantMessageId);
      if (assistant) {
        // Authoritative final text prevents duplicate/dropped stream chunks
        if (finalText.trim()) {
          assistant.content = finalText;
        }
        assistant.status =
          status === "failed"
            ? "error"
            : status === "canceled"
              ? "canceled"
              : "complete";
        if (errorMessage) {
          assistant.errorMessage = errorMessage;
        }
      }

      managed.runStatus =
        status === "succeeded"
          ? "succeeded"
          : status === "paused"
            ? "paused"
            : status === "canceled"
              ? "canceled"
              : "failed";
      try {
        await managed.agent.saveSession(managed.name);
      } catch {
        // non-fatal save failure
      }

      const stats = managed.agent.getSessionStats();
      managed.activeRunId = null;
      managed.activeAssistantMessageId = null;
      this.computerUseService.markRunFinished(managed.sessionId, runId);
      this.onPushEvent({
        type: "chat.run_finished",
        sessionId: managed.sessionId,
        runId,
        assistantMessageId,
        status,
        finalText: assistant?.content ?? finalText,
        errorMessage,
        sessionTokens: stats.tokens,
        promptTokens: stats.promptTokens,
        completionTokens: stats.completionTokens,
        turnCount: stats.turnCount,
        timestamp: Date.now(),
      });
      await this.broadcastSessionList();
    }
  }

  async dispatch(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case "app.bootstrap": {
        const initial = await this.ensureInitialSession();
        const workspace = this.workspaceDir;
        const [gitBranch, disk] = await Promise.all([
          getGitBranch(workspace),
          this.sessionRegistry.list(isDesktopMainSession),
        ]);
        await this.missionManager.refresh();
        const preferred = typeof params.sessionId === "string" ? this.managedSessions.get(params.sessionId) : undefined;
        const active = preferred ?? this.managedSessions.get(this.activeSessionId ?? "") ?? initial;
        const missions = this.missionManager.listMissions();
        const activeMissionsCount = missions.filter(
          (m) => m.status === "running" || m.status === "queued" || m.status === "blocked"
        ).length;
        const payload: DesktopBootstrapPayload = {
          cursor: this.eventCursor?.(),
          version: getPackageVersion(),
          platform: process.platform,
          nodeVersion: process.version,
          workspaceDir: this.workspaceDir,
          gitBranch: this.workspaceDir === workspace ? gitBranch : null,
          activeSession: this.buildSessionDetail(active),
          sessions: this.buildSessionList(disk),
          pendingApprovals: this.approvalBroker.listPending(),
          settings: this.buildSettingsSnapshot(active),
          missionsCount: missions.length,
          activeMissionsCount,
          missions: missions.map(({ id, name, sessionId, status, updatedAt }) => ({ id, name, sessionId, status, updatedAt })),
        };
        // Keep the projection stable while the host serializes the RPC response.
        return structuredClone(payload);
      }

      case "workspace.set": {
        const nextDir = String(params.workspaceDir ?? "").trim();
        if (!nextDir || !(await this.dirExists(nextDir))) {
          throw new Error("目标工作区目录不存在");
        }
        this.workspaceDir = path.resolve(nextDir);
        // The host only loaded .env files once at startup, so a project switch must refresh them:
        // drop what the previous workspace injected, then apply the new project's trusted values.
        const injected = new Set<string>();
        loadHostEnvFiles(this.workspaceDir, this.stateDir, {
          previousInjectedKeys: [...this.injectedEnvKeys],
          injectedKeys: injected,
        });
        this.injectedEnvKeys = injected;
        const branch = await getGitBranch(this.workspaceDir);
        const fresh = await this.createNewSession(this.workspaceDir);
        this.onPushEvent({
          type: "workspace.changed",
          workspaceDir: this.workspaceDir,
          gitBranch: branch,
        });
        return {
          workspaceDir: this.workspaceDir,
          gitBranch: branch,
          activeSession: this.buildSessionDetail(fresh),
          sessions: await this.listSessions(),
        };
      }

      case "workspace.tree": {
        const query = typeof params.query === "string" ? params.query : undefined;
        const maxDepth = typeof params.maxDepth === "number" ? params.maxDepth : 4;
        return {
          workspaceDir: this.workspaceDir,
          entries: await listWorkspaceTree(this.workspaceDir, { maxDepth, query }),
        };
      }

      case "workspace.readFile": {
        const relativePath = String(params.relativePath ?? "");
        return readWorkspaceFileSafe(this.workspaceDir, relativePath);
      }

      case "document.preview": {
        const targetPath = String(params.path ?? params.relativePath ?? "");
        return previewDesktopDocument(this.workspaceDir, this.stateDir, targetPath);
      }

      case "document.renderPdfPage": {
        const targetPath = String(params.path ?? params.relativePath ?? "");
        const page = typeof params.page === "number" ? params.page : Number(params.page ?? 1);
        const scale = typeof params.scale === "number" ? params.scale : Number(params.scale ?? 1.35);
        return renderDesktopPdfPage(this.workspaceDir, this.stateDir, targetPath, page, scale);
      }

      case "workspace.gitDiff": {
        return getWorkspaceGitDiff(this.workspaceDir);
      }

      case "workspace.artifacts": {
        return {
          artifacts: await listWorkspaceArtifacts(this.workspaceDir, this.stateDir),
        };
      }

      case "session.list": {
        return { sessions: await this.listSessions() };
      }

      case "session.create": {
        const dir = typeof params.workspaceDir === "string" && params.workspaceDir.trim()
          ? path.resolve(params.workspaceDir)
          : this.workspaceDir;
        const created = await this.createNewSession(dir);
        return this.buildSessionDetail(created);
      }

      case "session.load": {
        const sessionId = String(params.sessionId ?? "");
        const loaded = await this.loadSessionById(sessionId);
        if (!loaded) throw new Error(`未找到会话：${sessionId}`);
        return this.buildSessionDetail(loaded);
      }

      case "session.delete": {
        const sessionId = String(params.sessionId ?? "");
        const live = this.managedSessions.get(sessionId);
        if (live) {
          if (live.activeRunId) live.agent.cancelActiveRun();
          this.approvalBroker.denyAllForSession(sessionId);
          for (const unsub of live.unsubscribers) {
            try { unsub(); } catch { /* ignore */ }
          }
          await live.agent.shutdown().catch(() => {});
          this.managedSessions.delete(sessionId);
        }
        const saved = await this.sessionRegistry.load(sessionId);
        if (saved) {
          const sessionsDir = path.join(this.stateDir, "sessions");
          await rm(path.join(sessionsDir, `${saved.name}.json`), { force: true }).catch(() => {});
          await rm(path.join(sessionsDir, `${saved.name}.json.bak`), { force: true }).catch(() => {});
        }
        if (this.activeSessionId === sessionId) {
          this.activeSessionId = null;
          await this.ensureInitialSession();
        }
        const active = await this.ensureInitialSession();
        await this.broadcastSessionList();
        return {
          deleted: true,
          activeSession: this.buildSessionDetail(active),
          sessions: await this.listSessions(),
        };
      }

      case "session.fork": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const summary = await managed.agent.forkSession(
          typeof params.nameHint === "string" ? params.nameHint : undefined
        );
        const loaded = await this.loadSessionById(summary.sessionId);
        await this.broadcastSessionList();
        return loaded ? this.buildSessionDetail(loaded) : summary;
      }

      case "session.rewind": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const turns = Math.max(1, Number(params.turns ?? 1) || 1);
        const res = await managed.agent.rewindTurns(turns);
        managed.messages = hydrateDesktopMessagesFromRaw(managed.agent.getMessagesSnapshot());
        await managed.agent.saveSession(managed.name);
        await this.broadcastSessionList();
        return { ...res, session: this.buildSessionDetail(managed) };
      }

      case "session.compact": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const result = await managed.agent.compactSessionNow({
          focus: typeof params.focus === "string" ? params.focus : undefined,
          auto: false,
        });
        await managed.agent.saveSession(managed.name);
        await this.broadcastSessionList();
        return { ...result, session: this.buildSessionDetail(managed) };
      }

      case "session.trace": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const events = await managed.agent.getRecentRunTrace(managed.sessionId);
        return {
          sessionId: managed.sessionId,
          timeline: managed.timeline.length > 0 ? managed.timeline : hydrateTimelineFromTrace(managed.sessionId, events),
          rawEvents: events,
        };
      }

      case "chat.send": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const text = String(params.text ?? "");
        const attachments = Array.isArray(params.attachments)
          ? (params.attachments as DesktopAttachment[])
          : undefined;
        return this.startChatRun(managed, text, attachments);
      }

      case "chat.cancel": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        this.approvalBroker.denyAllForSession(managed.sessionId);
        const canceled = managed.agent.cancelActiveRun();
        if (canceled) {
          managed.runStatus = "canceled";
        }
        return { canceled };
      }

      case "chat.pause": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const paused = managed.agent.pauseActiveRun();
        if (paused) managed.runStatus = "paused";
        return { paused };
      }

      case "chat.recoveryAction": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const action = String(params.action ?? "cancel") as "retry" | "next" | "edit" | "cancel";
        if (!["retry", "next", "edit", "cancel"].includes(action)) {
          throw new Error(`无效恢复动作：${action}`);
        }
        const res = managed.agent.applyRecoveryAction(action);
        if (action === "cancel") {
          managed.runStatus = "canceled";
        }
        await this.broadcastSessionList();
        return res;
      }

      case "chat.regenerate": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        this.requireModelConnection(managed);
        const lastUser = [...managed.messages].reverse().find((m) => m.role === "user");
        if (!lastUser) throw new Error("没有可重新生成的用户消息");
        await managed.agent.rewindTurns(1).catch(() => {});
        managed.messages = hydrateDesktopMessagesFromRaw(managed.agent.getMessagesSnapshot());
        return this.startChatRun(managed, lastUser.content, lastUser.attachments);
      }

      case "approval.list": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        return { pending: this.approvalBroker.listPending(sessionId) };
      }

      case "approval.resolve": {
        const requestId = String(params.requestId ?? "");
        const decision = params.decision === "allow" ? "allow" : "deny";
        const resolved = this.approvalBroker.resolve(requestId, decision);
        if (!resolved) throw new Error(`未找到待审批请求：${requestId}`);
        return { resolved };
      }

      case "approval.audit": {
        const limit = Math.min(200, Math.max(10, Number(params.limit ?? 100) || 100));
        return { items: await this.approvalBroker.loadAuditHistory(limit) };
      }

      case "agent.setModel": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const applied = managed.agent.applyLlmSession({
          provider: typeof params.provider === "string" ? params.provider : undefined,
          endpoint: typeof params.endpoint === "string" ? params.endpoint : undefined,
          model: typeof params.model === "string" ? params.model : undefined,
        });
        await this.broadcastSessionList();
        return {
          ...applied,
          session: this.buildSessionDetail(managed),
          settings: this.buildSettingsSnapshot(managed),
        };
      }

      case "agent.setMode": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const mode = String(params.mode ?? "agent") as DesktopAgentMode;
        if (!["agent", "plan", "auto", "turbo"].includes(mode)) {
          throw new Error(`不支持的工作模式：${mode}`);
        }
        managed.mode = mode;
        managed.agent.setPlanMode(mode === "plan");
        managed.agent.setTurboMode?.(mode === "turbo");
        managed.agent.setPermissionMode(mode === "auto" || mode === "turbo" ? "allow" : "ask");
        this.lastAgentMode = mode;
        await this.savePreferredAgentMode(mode);
        await this.broadcastSessionList();
        return this.buildSessionDetail(managed);
      }

      case "agent.setPermissionMode": {
        const managed = await this.getManagedSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
        const mode = String(params.permissionMode ?? "ask") as DesktopPermissionMode;
        if (!["allow", "deny", "ask"].includes(mode)) {
          throw new Error(`不支持的权限模式：${mode}`);
        }
        if (mode !== "allow") {
          managed.agent.setTurboMode?.(false);
        }
        managed.agent.setPermissionMode(mode);
        managed.mode = managed.agent.isPlanMode()
          ? "plan"
          : mode === "allow"
            ? (managed.agent.isTurboMode?.() ? "turbo" : "auto")
            : "agent";
        this.lastAgentMode = managed.mode;
        await this.savePreferredAgentMode(managed.mode);
        await this.broadcastSessionList();
        return this.buildSessionDetail(managed);
      }

      case "mission.list": {
        await this.missionManager.refresh();
        return { missions: this.missionManager.listMissions() };
      }

      case "mission.create": {
        const name = String(params.name ?? "").trim() || "桌面任务";
        const description = String(params.description ?? "").trim();
        if (!description) throw new Error("Mission 任务描述不能为空");
        const active = await this.ensureInitialSession();
        const mission = await this.missionManager.createMission(
          name,
          description,
          typeof params.sessionId === "string" && params.sessionId ? params.sessionId : active.sessionId
        );
        const missions = this.missionManager.listMissions();
        this.onPushEvent({ type: "mission.updated", missions });
        return { mission, missions };
      }

      case "mission.detail": {
        const id = String(params.id ?? "");
        await this.missionManager.refresh();
        const mission = this.missionManager.getMissionOrThrow(id);
        const events = await this.missionManager.getMissionLogs(id);
        const payload: DesktopMissionDetailPayload = { mission, events };
        return payload;
      }

      case "mission.action": {
        const id = String(params.id ?? "");
        const action = String(params.action ?? "");
        await this.missionManager.refresh();
        let updated: Mission;
        if (action === "pause") updated = await this.missionManager.pauseMission(id, "desktop_gui");
        else if (action === "resume") updated = await this.missionManager.resumeMission(id, "desktop_gui");
        else if (action === "cancel") updated = await this.missionManager.cancelMission(id, "desktop_gui");
        else if (action === "retry") updated = await this.missionManager.retryMission(id);
        else throw new Error(`不支持的 Mission 动作：${action}`);
        const missions = this.missionManager.listMissions();
        this.onPushEvent({ type: "mission.updated", missions });
        return { mission: updated, missions };
      }

      case "settings.get": {
        const active = await this.ensureInitialSession();
        return this.buildSettingsSnapshot(active);
      }

      case "settings.saveProvider": {
        const provider = String(params.provider ?? "").trim();
        const model = String(params.model ?? "").trim();
        const endpoint = String(params.endpoint ?? "").trim();
        const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : undefined;
        if (!provider || !model || !endpoint) {
          throw new Error("Provider、Model 和 Endpoint 不能为空");
        }
        const active = await this.ensureInitialSession();
        const patch = { provider, endpoint, model, ...(apiKey ? { apiKey } : {}) };
        await enqueueFileOperation(this.envFile, async () => {
          const sessions = [...this.managedSessions.values()];
          for (const managed of sessions) managed.agent.validateLlmSessionPatch(patch);
          await persistProviderEnvFile(this.envFile, patch);
          for (const managed of sessions) managed.agent.applyLlmSession(patch);
        });
        await this.broadcastSessionList();
        return this.buildSettingsSnapshot(active);
      }

      case "settings.testConnection": {
        const active = await this.ensureInitialSession();
        const endpoint = String(params.endpoint ?? active.agent.getEndpoint()).replace(/\/+$/, "");
        if (!isHttpEndpoint(endpoint)) throw new Error("endpoint 必须是 http(s) URL");
        const provider = String(params.provider ?? active.agent.getProvider()).trim() || undefined;
        const sameAsActive =
          normalizeLlmEndpoint(endpoint) === normalizeLlmEndpoint(active.agent.getEndpoint())
          && (provider === undefined || provider === active.agent.getProvider());
        const apiKey = (typeof params.apiKey === "string" && params.apiKey.trim())
          ? params.apiKey.trim()
          : sameAsActive
            ? active.agent.getApiKey()
            : "";
        const started = Date.now();
        try {
          // Saved ChatGPT/Grok accounts carry a `qling-auth:<id>` marker instead of a bearer token.
          // Resolve the managed credential (and provider-specific headers) before hitting /models.
          let headers: Record<string, string>;
          try {
            headers = await managedRequestHeaders({
              provider: sameAsActive ? (provider ?? active.agent.getProvider()) : provider,
              endpoint,
              apiKey: apiKey || undefined,
              authStateDir: this.stateDir,
            });
          } catch (error) {
            return {
              ok: false,
              status: 0,
              latencyMs: Date.now() - started,
              message: `连接失败：${error instanceof Error ? error.message : String(error)}`,
            };
          }
          const resp = await axios.get(`${endpoint}/models`, {
            headers,
            timeout: 8000,
            maxRedirects: 0,
            validateStatus: () => true,
          });
          const latencyMs = Date.now() - started;
          const ok = resp.status >= 200 && resp.status < 300;
          return {
            ok,
            status: resp.status,
            latencyMs,
            message: ok
              ? `连接成功（HTTP ${resp.status} · ${latencyMs}ms）`
              : `端点返回 HTTP ${resp.status}（${latencyMs}ms），请检查 API Key 或端点路径`,
          };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            latencyMs: Date.now() - started,
            message: `连接失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case "mcp.list": {
        const store = await loadMcpStore(path.join(this.stateDir, "mcp-servers.json"));
        const servers: DesktopMcpServerItem[] = Object.entries(store.servers).map(([name, cfg]) => ({
          name,
          command: cfg.command,
          args: cfg.args ?? [],
          transport: cfg.transport ?? "stdio",
          url: cfg.url,
          enabled: cfg.enabled !== false,
          preset: cfg.preset,
          addedAt: cfg.addedAt,
        }));
        return { servers };
      }

      case "mcp.presets": {
        return {
          presets: listMcpPresets().map((p) => ({
            id: p.id,
            description: p.description,
            requiredEnv: p.requiredEnv ?? [],
            transport: p.server.transport ?? "stdio",
            command: p.server.command,
            args: p.server.args,
          })),
        };
      }

      case "mcp.addPreset": {
        const presetId = String(params.presetId ?? "");
        const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
        return addMcpPresetToStore(presetId, { name, stateDir: this.stateDir });
      }

      case "mcp.addCustom": {
        const name = String(params.name ?? "");
        const transport = params.transport === "http" ? "http" : "stdio";
        const command = String(params.command ?? "");
        const args = Array.isArray(params.args) ? params.args.map(String) : [];
        const url = typeof params.url === "string" ? params.url : undefined;
        return addCustomMcpToStore(
          name,
          { command, args, enabled: true, transport, url },
          { stateDir: this.stateDir }
        );
      }

      case "mcp.toggle": {
        const name = String(params.name ?? "");
        const storePath = path.join(this.stateDir, "mcp-servers.json");
        const store = await loadMcpStore(storePath);
        if (!store.servers[name]) throw new Error(`未找到 MCP Server: ${name}`);
        store.servers[name].enabled = !store.servers[name].enabled;
        await saveMcpStore(store, storePath);
        return { ok: true, name, enabled: store.servers[name].enabled };
      }

      case "mcp.remove": {
        const name = String(params.name ?? "");
        return removeMcpFromStore(name, { stateDir: this.stateDir });
      }

      case "skills.list": {
        const dirs = getSkillDirs({ cwd: this.workspaceDir });
        const skills = await listSkills(dirs);
        const items: DesktopSkillItem[] = skills.map((s) => ({
          name: s.name,
          description: s.description,
          tags: s.tags ?? [],
          triggers: s.triggers ?? [],
          path: s.path,
        }));
        return { skills: items, dirs };
      }

      case "skills.read": {
        const targetPath = path.resolve(String(params.path ?? ""));
        const dirs = getSkillDirs({ cwd: this.workspaceDir }).map((d) => path.resolve(d));
        const allowed = dirs.some((dir) => {
          const rel = path.relative(dir, targetPath);
          return !rel.startsWith("..") && !path.isAbsolute(rel);
        });
        if (!allowed) throw new Error("只能预览受信任技能目录中的 SKILL 文件");
        const content = await readFile(targetPath, "utf8");
        return { path: targetPath, content: content.slice(0, 200_000) };
      }

      case "permissions.get": {
        const active = await this.ensureInitialSession();
        const report = buildLocalPermissionsReport({
          defaultMode: active.agent.getPermissionMode(),
          rules: this.loadedConfig?.guard?.permissions?.rules,
        });
        return report;
      }

      case "permissions.explain": {
        const active = await this.ensureInitialSession();
        const toolName = String(params.toolName ?? "");
        return explainLocalPermissionDecision(
          {
            defaultMode: active.agent.getPermissionMode(),
            rules: this.loadedConfig?.guard?.permissions?.rules,
          },
          toolName
        );
      }

      case "memory.report": {
        return buildLocalMemoryReport(this.stateDir, {
          count: Math.min(50, Math.max(5, Number(params.limit ?? 20) || 20)),
        });
      }

      case "memory.search": {
        const query = String(params.query ?? "").trim();
        if (!query) return { query: "", totalMatches: 0, entries: [] };
        return searchLocalMemoryEntries(this.stateDir, {
          query,
          count: 20,
        });
      }

      case "system.doctor": {
        const active = await this.ensureInitialSession();
        const stats = active.agent.getSessionStats();
        return buildDoctorReport({
          workspaceDir: this.workspaceDir,
          agentLoop: {
            getWorkspaceDir: () => this.workspaceDir,
            getSessionStats: () => ({
              sessionId: stats.sessionId,
              turnCount: stats.turnCount,
              tokens: stats.tokens,
            }),
            getPermissionMode: () => active.agent.getPermissionMode(),
          },
          writeLine: () => {},
          writeError: () => {},
        });
      }

      case "system.overview": {
        const mem = process.memoryUsage();
        const active = await this.ensureInitialSession();
        const stats = active.agent.getSessionStats();
        return {
          version: getPackageVersion(),
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          pid: process.pid,
          uptimeSec: Math.floor(process.uptime()),
          rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
          workspaceDir: this.workspaceDir,
          stateDir: this.stateDir,
          activeSessionsCount: this.managedSessions.size,
          pendingApprovalsCount: this.approvalBroker.listPending().length,
          sessionTokens: stats.tokens,
          turnCount: stats.turnCount,
          toolCount: active.agent.getToolCount(),
        };
      }

      case "computerUse.status": {
        return this.computerUseService.getStatus();
      }

      case "computerUse.listWindows": {
        return this.computerUseService.listWindows();
      }

      case "computerUse.capture": {
        return this.computerUseService.captureWindow({
          pid: Number(params.pid),
          windowId: Number(params.windowId),
          windowTitle: typeof params.windowTitle === "string" ? params.windowTitle : undefined,
          appName: typeof params.appName === "string" ? params.appName : undefined,
        });
      }

      case "computerUse.startStream": {
        return this.computerUseService.startStream({
          pid: Number(params.pid),
          windowId: Number(params.windowId),
          windowTitle: typeof params.windowTitle === "string" ? params.windowTitle : undefined,
          appName: typeof params.appName === "string" ? params.appName : undefined,
          intervalMs: params.intervalMs !== undefined ? Number(params.intervalMs) : undefined,
        });
      }

      case "computerUse.stopStream": {
        return this.computerUseService.stopStream();
      }

      case "computerUse.pause": {
        return this.computerUseService.pause();
      }

      case "computerUse.resume": {
        return this.computerUseService.resume();
      }

      case "computerUse.takeover": {
        return this.computerUseService.takeover(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        );
      }

      default:
        throw new Error(`未知 Desktop RPC 方法：${method}`);
    }
  }
}
