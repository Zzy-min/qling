// ============================================================
// AgentLoop 启动装配、MCP 连接/继承、生命周期关闭与纠错记忆
// ============================================================

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { WriteAheadLog } from "../memory/wal.js";
import type { MemoryStore } from "../memory.js";
import { MCPRegistry } from "../mcp/registry.js";
import { mcpToolsToNativeDefinitions } from "../mcp/bridge.js";
import { MCP_CATALOG_TOOLS } from "../tools/mcp-catalog.js";
import type { ApprovalGate } from "../guard/approval.js";
import type { HookManager } from "../pipeline/hooks.js";
import { buildSkillsSection, type buildDefaultRegistry } from "../pipeline/sections.js";
type SectionRegistry = ReturnType<typeof buildDefaultRegistry>;
import type { ExecutionEventBus } from "../execution/event-bus.js";
import type { Channel } from "../channels/types.js";
import type { WorkflowRuntime } from "../workflow-runtime.js";
import type { DiscoveryRegistry } from "../discovery-registry.js";
import type { MissionManager } from "../mission/manager.js";
import type { RuntimeServices } from "../runtime-services.js";
import type { RuntimeEventJournal } from "../runtime/event-journal.js";
import type { SessionActor } from "../runtime/session-actor.js";
import type { SessionLease } from "../runtime/session-lease.js";
import type { AgentRuntimeMode } from "../runtime/mode.js";
import type { AgentConfig, MCPServerConfig } from "../types.js";
import type { GuardConfig } from "../config.js";
import { MetricsCollector } from "../metrics/collector.js";
import { AgentTelemetry } from "../metrics/agent-telemetry.js";
import { createOtelTraceBridge, type OtelTraceBridge } from "../execution/otel-trace.js";
import { getPackageVersion } from "../package-version.js";
import { getSkillDirs } from "../tools/skill.js";
import { listSkills } from "../skills/registry.js";
import { setCustomPatterns } from "../guard/content-filter.js";
import { installJsonHooks, type JsonHookRunner } from "../hooks/json-hooks.js";
import { claimUntrustedWorkspaceHint } from "../guard/workspace-trust.js";
import { loadRoleCatalog } from "../agents/role-loader.js";
import {
  filterToolsForRole,
  normalizeSubAgentRole,
  roleAllowlistIncludesMcp,
} from "../agents/roles.js";
import { executeAgentShutdown } from "./lifecycle-shutdown.js";

export interface BootstrapHost {
  sessionId: string;
  runtimeRootDir: string;
  memoryDir: string;
  agentRuntimeMode: AgentRuntimeMode;
  config: AgentConfig;
  loggingConfig: NonNullable<AgentConfig["logging"]>;
  guardConfig: GuardConfig;
  hookManager: HookManager;
  sectionRegistry: SectionRegistry;
  memoryStore: MemoryStore;
  discoveryRegistry: DiscoveryRegistry;
  missionManager: MissionManager;
  workflowRuntime: WorkflowRuntime;
  runtimeServices: RuntimeServices;
  executionEventBus: ExecutionEventBus;
  approvalGate: ApprovalGate;
  channel: Channel | null;
  initPromise: Promise<void>;
  activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  sessionLease: SessionLease | null;
  sessionActor: SessionActor | null;
  sessionActorId: string | null;
  runtimeJournal: RuntimeEventJournal | null;
  jsonHookRunner: JsonHookRunner | null;
  wal: WriteAheadLog | null;
  memoryWalEnabled: boolean;
  memoryDreamLLMEnabled: boolean;
  memoryDreamTurnThreshold: number;
  memoryMaxEntries: number;
  metricsCollector: MetricsCollector | null;
  metricsFlushTimer: ReturnType<typeof setInterval> | null;
  telemetry: AgentTelemetry | null;
  dashboardServer: { start(): Promise<void>; stop(): void } | null;
  otelTraceBridge: OtelTraceBridge | null;
  unsubscribeOtelEvents: (() => void) | null;
  messages: { length: number };

  getWorkspaceDir(): string;
  emit(event: string, ...args: unknown[]): void;
  cancelActiveRun(): boolean;
  loadVerificationCommand(): Promise<void>;
}

export interface BootstrapOps {
  agentLoopInstance: unknown;
  resolveMemoryDreamLlmEnabled(): boolean;
  ensureSessionActor(): Promise<SessionActor>;
  waitForBackgroundTerminations(): Promise<void>;
  cancelBackgroundSkillReview(): void;
  linkSessionGraph(): Promise<void>;
}

export function inheritSubagentMcpTools(
  host: BootstrapHost,
  subagent: NonNullable<AgentConfig["subagent"]>,
): void {
  const role = normalizeSubAgentRole(subagent.role);
  if (!roleAllowlistIncludesMcp(role)) return;
  const registry = subagent.mcpRegistry;
  if (!registry) return;
  host.runtimeServices.setMcpRegistry(registry as MCPRegistry, { own: false });
  const allowedNames = host.config.runtime?.toolAllowlist
    ? new Set(host.config.runtime.toolAllowlist)
    : null;
  const exposure = process.env.QLING_MCP_TOOL_EXPOSURE === "search" ? "search" : "eager";
  const candidates =
    exposure === "search"
      ? MCP_CATALOG_TOOLS.filter((tool) => !allowedNames || allowedNames.has(tool.name))
      : mcpToolsToNativeDefinitions(registry.getAllTools()).filter(
          (tool) => !allowedNames || allowedNames.has(tool.name),
        );
  const visible = filterToolsForRole(candidates, role);
  if (visible.length > 0) {
    host.config.tools = [...host.config.tools, ...visible];
  }
}

export async function connectConfiguredMcpServers(host: BootstrapHost): Promise<void> {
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
      host.runtimeServices.setMcpRegistry(registry);
      const results = await registry.connectAll();
      const allowedNames = host.config.runtime?.toolAllowlist
        ? new Set(host.config.runtime.toolAllowlist)
        : null;
      const mcpTools = mcpToolsToNativeDefinitions(registry.getAllTools()).filter(
        (tool) => !allowedNames || allowedNames.has(tool.name),
      );
      if (mcpTools.length > 0) {
        const exposure = process.env.QLING_MCP_TOOL_EXPOSURE === "search" ? "search" : "eager";
        host.config.tools = [
          ...host.config.tools,
          ...(exposure === "search"
            ? MCP_CATALOG_TOOLS.filter((tool) => !allowedNames || allowedNames.has(tool.name))
            : mcpTools),
        ];
        console.error(
          "[MCP] Connected " +
            results.filter((r) => r.status === "connected").length +
            " servers, " +
            mcpTools.length +
            " tools",
        );
      }
    }
  } catch (err) {
    console.error("[MCP] Init failed: " + (err as Error).message);
  }
}

export async function initAgentRuntime(host: BootstrapHost, ops: BootstrapOps): Promise<void> {
  const isSubagent = Boolean(host.config.subagent);
  await fs.mkdir(host.runtimeRootDir, { recursive: true });
  if (!isSubagent && host.agentRuntimeMode === "actor") {
    await ops.ensureSessionActor();
  }
  await fs.mkdir(host.memoryDir, { recursive: true });
  if (!isSubagent) {
    await host.missionManager.init();
  }
  await host.loadVerificationCommand();
  host.jsonHookRunner = await installJsonHooks({
    hookManager: host.hookManager,
    stateDir: host.runtimeRootDir,
    workspaceDir: host.getWorkspaceDir(),
    sessionId: host.sessionId,
    emitSessionStart: !isSubagent,
    knownToolNames: host.config.tools.map((tool) => tool.name),
  });

  if (!isSubagent && process.env.QLING_FEATURES_DYNAMIC_DISCOVERY === "true") {
    console.error("🔍 正在同步动态插件与技能...");
    await host.discoveryRegistry.syncAll();
    const discoveredTools = host.discoveryRegistry.getDiscoveredTools();
    const executableTools = host.discoveryRegistry.getExecutableTools();
    if (executableTools.length > 0) {
      host.config.tools = [...host.config.tools, ...executableTools];
    }
    if (discoveredTools.length > executableTools.length) {
      console.error(
        `📦 已发现 ${discoveredTools.length} 个工具定义；未绑定执行器，仅作为本地元数据展示`,
      );
    }
  }

  if (host.loggingConfig.inspectPrompt || host.loggingConfig.inspectRequest) {
    await fs.mkdir(host.loggingConfig.inspectDumpDir, { recursive: true });
  }

  const walEnabled = process.env.QLING_MEMORY_WAL_ENABLED !== "false";
  const projectionIntervalRaw = Number(process.env.QLING_MEMORY_PROJECTION_INTERVAL_MS ?? "5000");
  const projectionInterval =
    Number.isFinite(projectionIntervalRaw) && projectionIntervalRaw > 0 ? projectionIntervalRaw : 5000;
  const dreamLLM = ops.resolveMemoryDreamLlmEnabled();
  const dreamThresholdRaw = Number(process.env.QLING_MEMORY_DREAM_TURN_THRESHOLD ?? "24");
  const dreamThreshold =
    Number.isFinite(dreamThresholdRaw) && dreamThresholdRaw > 0 ? dreamThresholdRaw : 24;
  const memoryMaxEntriesRaw = Number(process.env.QLING_MEMORY_MAX_MEMORIES ?? "1000");
  host.memoryMaxEntries =
    Number.isFinite(memoryMaxEntriesRaw) && memoryMaxEntriesRaw > 0
      ? Math.floor(memoryMaxEntriesRaw)
      : 1000;
  host.memoryWalEnabled = walEnabled;
  host.memoryDreamLLMEnabled = dreamLLM;
  host.memoryDreamTurnThreshold = dreamThreshold;

  if (walEnabled && !isSubagent) {
    try {
      const workspaceMemoryDir = host.memoryStore.getWorkspaceMemoryDir();
      const walDir = path.join(workspaceMemoryDir, "wal");
      host.wal = new WriteAheadLog({
        walDir,
        checkpointPath: path.join(workspaceMemoryDir, "memory.json"),
      });
      await host.wal.init();
      host.memoryStore.setWAL(host.wal, { intervalMs: projectionInterval });

      const semanticEnabled = process.env.QLING_FEATURES_SEMANTIC_MEMORY === "true";
      if (semanticEnabled) {
        const { CognitiveIndex } = await import("../memory/cognitive-index.js");
        const { EmbeddingClient } = await import("../memory/embedding.js");

        const cognitiveIndex = new CognitiveIndex(host.memoryStore.getWorkspaceMemoryDir());
        let embedEndpoint = process.env.QLING_MEMORY_SEMANTIC_ENDPOINT || host.config.endpoint;
        if (!embedEndpoint) {
          embedEndpoint =
            host.config.provider === "openai"
              ? "https://api.openai.com/v1"
              : "https://api.deepseek.com/v1";
        } else if (!/\/v1\/?$/.test(embedEndpoint)) {
          embedEndpoint = embedEndpoint.replace(/\/$/, "") + "/v1";
        }
        const embeddingClient = new EmbeddingClient({
          getConnection: () => {
            const independentKey = process.env.QLING_MEMORY_SEMANTIC_API_KEY?.trim();
            const independentEndpoint = process.env.QLING_MEMORY_SEMANTIC_ENDPOINT?.trim();
            const account = ["chatgpt", "grok-account"].includes(host.config.provider ?? "");
            if (account && !(independentKey && independentEndpoint)) return null;
            const key = independentKey || host.config.apiKey;
            if (!key || key === "local" || key.startsWith("qling-auth:")) return null;
            let endpoint = independentEndpoint || host.config.endpoint || "";
            if (!endpoint) return null;
            if (!/\/v1\/?$/.test(endpoint)) endpoint = endpoint.replace(/\/$/, "") + "/v1";
            return { apiKey: key, endpoint };
          },
          apiKey: process.env.QLING_MEMORY_SEMANTIC_API_KEY || host.config.apiKey,
          endpoint: embedEndpoint,
          model: process.env.QLING_MEMORY_SEMANTIC_MODEL || "text-embedding-3-small",
          dimensions: Number(process.env.QLING_MEMORY_SEMANTIC_DIM) || 1536,
        });

        host.memoryStore.setCognitiveIndex(cognitiveIndex, embeddingClient);
        console.error("🧠 认知引擎模块已启动 (Triple-Path Retrieval Mode)");
      }

      host.memoryStore.startProjection();
      console.error("[Memory] WAL enabled, projection interval=" + projectionInterval + "ms");
    } catch (err) {
      console.error("[Memory] WAL init failed, falling back to direct writes: " + (err as Error).message);
      host.wal = null;
      host.memoryWalEnabled = false;
    }
  }

  try {
    await host.memoryStore.init(isSubagent ? { lightReadOnly: true } : undefined);
  } catch {
    // ignore
  }

  const metricsEnabled = process.env.QLING_METRICS_ENABLED === "true";
  const dashboardEnabled = process.env.QLING_FEATURES_DASHBOARD === "true";

  if (!isSubagent && (metricsEnabled || dashboardEnabled)) {
    try {
      const metricsDir = path.resolve(
        process.env.QLING_METRICS_DIR ?? path.join(host.runtimeRootDir, "metrics"),
      );
      const flushIntervalRaw = Number(process.env.QLING_METRICS_FLUSH_INTERVAL_MS ?? "10000");
      const flushIntervalMs =
        Number.isFinite(flushIntervalRaw) && flushIntervalRaw > 0 ? flushIntervalRaw : 10000;

      host.metricsCollector = new MetricsCollector(metricsDir, host.sessionId, flushIntervalMs);
      await host.metricsCollector.init();
      host.metricsFlushTimer = host.metricsCollector.startAutoFlush();
      host.telemetry = new AgentTelemetry(host.metricsCollector, host.sessionId);

      if (metricsEnabled) {
        console.error("[Metrics] enabled, dir=" + metricsDir);
      }

      if (dashboardEnabled) {
        try {
          const { DashboardServer } = await import("../dashboard-server.js");
          host.dashboardServer = new DashboardServer({
            port: Number(process.env.QLING_DASHBOARD_PORT) || 9999,
            collector: host.metricsCollector,
            workflowRuntime: host.workflowRuntime,
            agentLoop: ops.agentLoopInstance as any,
          });
          await host.dashboardServer.start();
        } catch (serverErr: any) {
          console.warn(`⚠️ Dashboard 启动跳过: ${serverErr.message}`);
          host.dashboardServer = null;
        }
      }
    } catch (err) {
      console.error("[Metrics/Dashboard] init failed: " + (err as Error).message);
    }
  }

  if (!isSubagent) {
    try {
      const otel = await createOtelTraceBridge({
        sessionId: host.sessionId,
        version: getPackageVersion(),
        onDisabled: () => console.error("[OTEL] metadata-only export disabled after exporter failure"),
      });
      host.otelTraceBridge = otel.bridge;
      if (otel.bridge) {
        host.unsubscribeOtelEvents = host.executionEventBus.subscribe((event) => otel.bridge?.record(event));
        console.error(`[OTEL] metadata-only export enabled: ${otel.config.displayEndpoint}`);
      } else if (otel.config.state === "armed" || otel.config.state === "invalid") {
        console.error(`[OTEL] metadata-only export not started: ${otel.config.reason}`);
      }
    } catch {
      console.error("[OTEL] metadata-only export disabled: initialization failed");
      host.otelTraceBridge = null;
    }
  }

  if (host.config.subagent) {
    inheritSubagentMcpTools(host, host.config.subagent);
  } else {
    await connectConfiguredMcpServers(host);
  }

  const workspaceForTrust = host.getWorkspaceDir();
  const trustHint = claimUntrustedWorkspaceHint(workspaceForTrust);
  if (trustHint) console.error(trustHint);
  try {
    const skillDirs = getSkillDirs({ cwd: workspaceForTrust });
    const skills = await listSkills(skillDirs);
    const section = buildSkillsSection(skills);
    if (trustHint) section.content = `${section.content}\n\n${trustHint}`;
    host.sectionRegistry.register(section);
  } catch {
    // ignore
  }
  const subtask = host.config.tools.find((tool) => tool.name === "subtask");
  if (subtask) {
    try {
      const roles = await loadRoleCatalog({
        workspaceDir: host.getWorkspaceDir(),
        stateDir: host.runtimeRootDir,
      });
      subtask.description =
        `Spawn an isolated sub-agent. Visible callable roles: ${[...roles.keys()].sort().join(", ")}. ` +
        "Unknown roles fail closed; nested subagents remain disabled.";
    } catch {
      // role discovery failure keeps the built-in static description
    }
  }

  if (host.guardConfig.content_filter?.custom_patterns?.length > 0) {
    setCustomPatterns(host.guardConfig.content_filter.custom_patterns);
  }
}

export async function performAgentShutdown(host: BootstrapHost, ops: BootstrapOps): Promise<void> {
  const isSubagent = Boolean(host.config.subagent);
  await executeAgentShutdown({
    sessionId: host.sessionId,
    runtimeRootDir: host.runtimeRootDir,
    activeRunId: host.activeRun?.runId,
    sessionLeaseToken: host.sessionLease?.token,
    initPromise: host.initPromise,
    getWorkspaceDir: () => host.getWorkspaceDir(),
    cancelActiveRun: () => host.cancelActiveRun(),
    waitForBackgroundTerminations: () => ops.waitForBackgroundTerminations(),
    releaseSessionLease: () => {
      host.sessionLease?.release();
      host.sessionLease = null;
    },
    emit: (event, ...args) => host.emit(event, ...args),
    cancelAllApprovals: () => host.approvalGate.cancelAll(),
    closeSessionActor: async () => {
      if (host.sessionActor) {
        await host.sessionActor.close();
        host.sessionActor = null;
        host.sessionActorId = null;
      }
    },
    closeRuntimeJournal: () => {
      host.runtimeJournal?.close();
      host.runtimeJournal = null;
    },
    notifyJsonHooksSessionEnd: async () => {
      if (!isSubagent && host.jsonHookRunner) {
        await host.jsonHookRunner.sessionEnd({ sessionId: host.sessionId, status: "shutdown" });
      }
    },
    stopMetricsAndPurge: async (retentionDays) => {
      if (isSubagent) return;
      if (host.metricsCollector && host.metricsFlushTimer) {
        host.metricsCollector.stopAutoFlush(host.metricsFlushTimer);
        host.metricsFlushTimer = null;
      }
      if (host.metricsCollector && retentionDays > 0) {
        await host.metricsCollector.purgeOldEntries(retentionDays);
      }
    },
    flushTelemetrySessionEnd: async () => {
      if (isSubagent) return;
      if (host.telemetry) {
        host.telemetry.recordSessionEnd();
        await host.telemetry.flush();
      }
    },
    cancelBackgroundSkillReview: () => ops.cancelBackgroundSkillReview(),
    shutdownOtelBridge: async () => {
      host.unsubscribeOtelEvents?.();
      host.unsubscribeOtelEvents = null;
      if (host.otelTraceBridge) {
        try {
          await host.otelTraceBridge.shutdown();
        } catch {
          console.error("[OTEL] metadata-only export shutdown incomplete");
        }
        host.otelTraceBridge = null;
      }
    },
    stopChannel: async () => {
      if (host.channel) {
        await host.channel.stop();
      }
    },
    shutdownRuntimeServices: () => host.runtimeServices.shutdown(),
    stopDashboardServer: () => {
      if (host.dashboardServer) {
        host.dashboardServer.stop();
      }
    },
    hasMessages: () => host.messages.length > 0,
    linkSessionGraph: () => (isSubagent ? Promise.resolve() : ops.linkSessionGraph()),
    shutdownMemoryStore: () => host.memoryStore.shutdown(),
    closeWal: async () => {
      if (host.wal) {
        await host.wal.close();
      }
    },
  });
}

export async function captureUserCorrectionIfAny(
  memoryStore: MemoryStore,
  content: string,
): Promise<void> {
  const text = String(content ?? "").trim();
  if (text.length < 4) return;
  const looksLikeCorrection =
    /(错了|不对|记错|是错的|数据错|纠正|更正|记不住|还犯错|不是\s*[\d.]+|你搞错|错误数据|别再用|不要再用)/.test(
      text,
    );
  if (!looksLikeCorrection) return;
  try {
    const remember = (
      memoryStore as { rememberUserCorrection?: (c: string) => Promise<string | null> }
    ).rememberUserCorrection;
    if (typeof remember === "function") {
      await remember.call(memoryStore, text);
    } else {
      memoryStore.add(`[用户纠错·必须遵守] ${text.slice(0, 800)}`, "user-correction", 0.99, "global");
      if (typeof (memoryStore as any).saveToDisk === "function") {
        await (memoryStore as any).saveToDisk();
      }
    }
  } catch {
    // 纠错落盘失败不阻断对话
  }
}
