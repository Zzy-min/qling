// ============================================================
// AgentLoop Provider 会话切换、系统提示组装、LLM 调用与重试遥测
// ============================================================

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import type { buildDefaultRegistry } from "../pipeline/sections.js";
type SectionRegistry = ReturnType<typeof buildDefaultRegistry>;
import type { MemoryStore } from "../memory.js";
import type { ContextCompactor } from "../context-compactor.js";
import { VerificationAgent } from "../pipeline/verification.js";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { TaskCostLedger } from "../metrics/task-cost-ledger.js";
import { DurableEventLog } from "../session/durable-event-log.js";
import type { ExecutionEventBus } from "../execution/event-bus.js";
import type { ExecutionEvent } from "../execution/types.js";
import { buildPlanModeSystemAddon } from "../plan/plan-artifacts.js";
import { apiKeyRequiredForEndpoint, isLoopbackEndpoint } from "../providers/presets.js";
import {
  captureGenericCredentialOrigin,
  isHttpEndpoint,
  isUsableApiKey,
  normalizeLlmEndpoint,
  publishProcessLlmSession,
  resolveTemporalTierSelection,
  validateModelName,
  type LlmFieldSources,
  type TemporalTier,
} from "../providers/resolve-llm.js";
import type { LlmChatResponse, LlmHttpClient } from "../providers/llm-client.js";
import { pruneHistoricalMessageImages } from "../providers/multimodal.js";
import { callModelWithRetry, resolveModelRetryPolicy, type ModelRetryEvent } from "../providers/model-retry.js";
import { resolveCostBudgetSignal } from "../cost-budget.js";
import { redactPromptDiagnostics } from "../harness/prompt-envelope.js";
import { selectToolsForRequest } from "../harness/tool-capability.js";
import { assembleStructuredSystemPrompt, buildPromptInspectSnapshot } from "./system-prompt.js";
import {
  emitModelRetryExecutionEvent,
  handleModelRetryTelemetry,
  type ModelRetryTelemetryHost,
} from "./telemetry-bridge.js";
import type { AgentConfig, Message, PromptCacheEnvelope, ToolDefinition } from "../types.js";

export interface LlmSessionPatch {
  model?: string;
  provider?: string;
  endpoint?: string;
  apiKey?: string;
}

export interface ProviderSessionHost {
  sessionId: string;
  runtimeRootDir: string;
  config: AgentConfig;
  loggingConfig: NonNullable<AgentConfig["logging"]>;
  messages: Message[];
  turnCount: number;
  sessionPromptTokens: number;
  sessionCompletionTokens: number;
  llmSources: LlmFieldSources;
  llmClient: LlmHttpClient;
  verifier: VerificationAgent;
  compactor: ContextCompactor;
  sectionRegistry: SectionRegistry;
  memoryStore: MemoryStore;
  killSwitch: KillSwitchController;
  costLedger: TaskCostLedger;
  durableEventLog: DurableEventLog | null;
  executionEventBus: ExecutionEventBus;
  activeRun: { runId: string; sessionId: string; originalTask: string; startedAt: number } | null;
  runAbortController: AbortController | null;
  modelRetryBudget: { remaining: number };
  stickyModel: string | null;
  llmActivityNotice: string | null;
  retryCountTotal: number;
  lastSystemPrompt: string | undefined;
  lastPromptCache: PromptCacheEnvelope | undefined;
  lastRequestTools: ToolDefinition[];
  lockedTemporalTier: TemporalTier | undefined;

  isPlanMode(): boolean;
  emit(event: string, ...args: unknown[]): void;
}

export interface ProviderSessionOps {
  refreshCompactor(): void;
  configureCompactorSummarizer(): void;
}

/** 本地 loopback / ollama 允许空 key，用占位符满足 OpenAI 兼容 Authorization 头 */
export function resolveSessionApiKey(raw: string, endpoint: string, provider: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed) return trimmed;
  if (!apiKeyRequiredForEndpoint(endpoint, provider) || isLoopbackEndpoint(endpoint)) {
    return "local";
  }
  return "";
}

export function resolveLlmRequestTimeoutForHost(host: Pick<ProviderSessionHost, "config">): number {
  const envValue = Number(process.env.QLING_LLM_REQUEST_TIMEOUT_MS ?? "120000");
  if (Number.isFinite(envValue) && envValue > 0) {
    return envValue;
  }
  return host.config.runtime?.timeoutMs ?? 120_000;
}

export function validateLlmSessionPatchForHost(
  host: ProviderSessionHost,
  patch: LlmSessionPatch,
): { providerChanged: boolean; endpointChanged: boolean } {
  const previousProvider = host.config.provider ?? "";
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
  const endpointChanged =
    typeof patch.endpoint === "string" &&
    Boolean(patch.endpoint.trim()) &&
    normalizeLlmEndpoint(patch.endpoint) !== normalizeLlmEndpoint(host.config.endpoint);
  if (
    endpointChanged &&
    patch.apiKey === undefined &&
    apiKeyRequiredForEndpoint(patch.endpoint!, patch.provider ?? previousProvider)
  ) {
    throw new Error("Endpoint change requires a destination-scoped credential; select a connection");
  }
  if (
    endpointChanged &&
    apiKeyRequiredForEndpoint(patch.endpoint!, patch.provider ?? previousProvider) &&
    patch.apiKey !== undefined &&
    !isUsableApiKey(patch.apiKey) &&
    !(["chatgpt", "grok-account"].includes(patch.provider ?? previousProvider) && patch.apiKey.startsWith("qling-auth:"))
  ) {
    throw new Error("Endpoint change requires a usable destination credential");
  }
  return { providerChanged, endpointChanged };
}

export function sanitizeMessagesForModelHandoff(
  messages: Message[],
  fromProvider: string,
  toProvider: string,
  options?: { force?: boolean },
): number {
  const from = String(fromProvider ?? "").trim().toLowerCase();
  const to = String(toProvider ?? "").trim().toLowerCase();
  const crossTarget = Boolean(options?.force) || (Boolean(from) && Boolean(to) && from !== to);
  if (!crossTarget) return 0;

  let changes = 0;
  const knownToolCallIds = new Set<string>();
  const orphanIndices: number[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const rec = msg as unknown as Record<string, unknown>;
      if ("reasoning_content" in rec && rec.reasoning_content !== undefined) {
        delete rec.reasoning_content;
        changes++;
      }
      if ("thinking" in rec && rec.thinking !== undefined) {
        delete rec.thinking;
        changes++;
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc?.id) knownToolCallIds.add(tc.id);
        }
      }
    } else if (msg.role === "tool" && msg.tool_call_id) {
      if (!knownToolCallIds.has(msg.tool_call_id)) {
        orphanIndices.push(i);
      }
    }
  }

  for (let j = orphanIndices.length - 1; j >= 0; j--) {
    messages.splice(orphanIndices[j], 1);
    changes++;
  }
  return changes;
}

export function applyLlmSessionForHost(
  host: ProviderSessionHost,
  ops: ProviderSessionOps,
  patch: LlmSessionPatch,
): { provider: string; endpoint: string; model: string } {
  const previousProvider = host.config.provider ?? "";
  const prevConfig = {
    provider: host.config.provider,
    endpoint: host.config.endpoint,
    model: host.config.model,
    apiKey: host.config.apiKey,
  };
  const prevSources = { ...host.llmSources };
  const prevEnv = {
    QLING_LLM_PROVIDER: process.env.QLING_LLM_PROVIDER,
    QLING_LLM_ENDPOINT: process.env.QLING_LLM_ENDPOINT,
    QLING_LLM_MODEL: process.env.QLING_LLM_MODEL,
  };
  const { providerChanged, endpointChanged } = validateLlmSessionPatchForHost(host, patch);
  captureGenericCredentialOrigin(process.env, host.config.provider, host.config.endpoint);
  if (typeof patch.provider === "string" && patch.provider.trim()) {
    host.config.provider = patch.provider.trim();
    process.env.QLING_LLM_PROVIDER = host.config.provider;
    host.llmSources.provider = "session";
  }
  if (typeof patch.endpoint === "string" && patch.endpoint.trim()) {
    host.config.endpoint = patch.endpoint.trim();
    process.env.QLING_LLM_ENDPOINT = host.config.endpoint;
    host.llmSources.endpoint = "session";
  }
  let modelChanged = false;
  if (typeof patch.model === "string" && patch.model.trim()) {
    host.config.model = patch.model.trim();
    process.env.QLING_LLM_MODEL = host.config.model;
    host.llmSources.model = "session";
    modelChanged = true;
  }
  if (typeof patch.apiKey === "string") {
    host.config.apiKey = resolveSessionApiKey(
      patch.apiKey,
      host.config.endpoint ?? "",
      host.config.provider ?? "",
    );
    host.llmSources.apiKey = "session";
  } else if (providerChanged || endpointChanged) {
    host.config.apiKey = resolveSessionApiKey(
      "",
      host.config.endpoint ?? "",
      host.config.provider ?? "",
    );
    host.llmSources.apiKey = "session";
  } else {
    const ensured = resolveSessionApiKey(
      host.config.apiKey ?? "",
      host.config.endpoint ?? "",
      host.config.provider ?? "",
    );
    if (ensured) host.config.apiKey = ensured;
  }

  try {
    host.llmClient.reconfigure({
      authStateDir: host.runtimeRootDir,
      endpoint: host.config.endpoint ?? "",
      apiKey: host.config.apiKey,
      timeoutMs: resolveLlmRequestTimeoutForHost(host),
      provider: host.config.provider,
    });
  } catch (err) {
    host.config.provider = prevConfig.provider;
    host.config.endpoint = prevConfig.endpoint;
    host.config.model = prevConfig.model;
    host.config.apiKey = prevConfig.apiKey;
    Object.assign(host.llmSources, prevSources);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    throw err;
  }

  if (modelChanged || providerChanged) {
    // Explicit switch always supersedes any prior fallback sticky model or temporal tier.
    host.stickyModel = null;
    host.lockedTemporalTier = undefined;
  }
  if (providerChanged || endpointChanged) {
    sanitizeMessagesForModelHandoff(host.messages, previousProvider, host.config.provider ?? "", {
      force: endpointChanged,
    });
  }
  if (modelChanged) ops.refreshCompactor();

  publishProcessLlmSession({
    provider: host.config.provider ?? "unknown",
    endpoint: host.config.endpoint ?? "",
    model: host.config.model,
    apiKey: host.config.apiKey,
    endpointTrusted: host.llmSources.endpointTrusted,
  });
  host.verifier = new VerificationAgent(host.llmClient, host.config.model);
  ops.configureCompactorSummarizer();

  return {
    provider: host.config.provider ?? "unknown",
    endpoint: host.config.endpoint ?? "",
    model: host.config.model,
  };
}

export async function buildSystemPromptForHost(host: ProviderSessionHost): Promise<string> {
  if (host.config.rawSystemPrompt) {
    const raw = host.config.systemPrompt;
    const stableHash = createHash("sha256").update(raw, "utf8").digest("hex");
    host.lastPromptCache = { stablePrefix: raw, stableHash, cacheKey: `qling:raw:${stableHash.slice(0, 24)}` };
    host.compactor.setPromptCache(host.lastPromptCache);
    return raw;
  }
  const structured = await assembleStructuredSystemPrompt({
    baseSystemPrompt: host.config.systemPrompt,
    sectionRegistry: host.sectionRegistry,
    memoryStore: host.memoryStore,
    messages: host.messages,
    provider: host.config.provider,
    endpoint: host.config.endpoint,
    workspaceDir: host.config.runtime?.workspaceDir,
    fileCacheDir: host.config.runtime?.fileCacheDir,
    fileStateDir: host.config.runtime?.fileStateDir,
    runtimeRootDir: host.runtimeRootDir,
  });
  if (host.isPlanMode()) {
    const addon = buildPlanModeSystemAddon();
    host.lastPromptCache = {
      ...structured.promptCache,
      dynamicSuffix: [structured.promptCache.dynamicSuffix, addon].filter(Boolean).join("\n\n"),
    };
    host.compactor.setPromptCache(host.lastPromptCache);
    return `${structured.rendered}\n\n${addon}`;
  }
  host.lastPromptCache = structured.promptCache;
  host.compactor.setPromptCache(host.lastPromptCache);
  return structured.rendered;
}

export function isCostBudgetExhaustedForHost(host: ProviderSessionHost): boolean {
  return resolveCostBudgetSignal({
    promptTokens: host.sessionPromptTokens,
    completionTokens: host.sessionCompletionTokens,
  }).exhausted;
}

export function createModelRetryTelemetryHost(host: ProviderSessionHost): ModelRetryTelemetryHost {
  return {
    sessionId: host.sessionId,
    getActiveRunId: () => host.activeRun?.runId,
    incrementRetryCount: () => {
      host.retryCountTotal++;
    },
    setLlmActivityNotice: (notice) => {
      host.llmActivityNotice = notice;
    },
    setStickyModel: (model) => {
      host.stickyModel = model;
    },
    emit: (event, ...args) => host.emit(event, ...args),
    emitExecutionEvent: (ev) => host.executionEventBus.emit(ev),
  };
}

export function noteModelRetryForHost(
  host: ProviderSessionHost,
  event: ModelRetryEvent,
  partialText: boolean,
): void {
  handleModelRetryTelemetry(createModelRetryTelemetryHost(host), event, partialText);
}

export function emitModelRetryExecutionForHost(
  host: ProviderSessionHost,
  type: string,
  modelRetry: NonNullable<ExecutionEvent["modelRetry"]>,
): void {
  emitModelRetryExecutionEvent(createModelRetryTelemetryHost(host), type, modelRetry);
}

export async function maybeDumpInspectForHost(
  host: ProviderSessionHost,
  kind: "prompt" | "request",
  payload: unknown,
): Promise<void> {
  if (kind === "prompt" && !host.loggingConfig.inspectPrompt) return;
  if (kind === "request" && !host.loggingConfig.inspectRequest) return;
  try {
    const includeContent = process.env.QLING_INSPECT_INCLUDE_CONTENT === "true";
    const sanitize = (value: unknown, key = ""): unknown => {
      if (typeof value === "string") {
        if (/(?:authorization|cookie|token|secret|password|credential|api.?key|database.?url)/i.test(key)) {
          return "[REDACTED]";
        }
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
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [
            childKey,
            sanitize(child, childKey),
          ]),
        );
      }
      return value;
    };
    await fs.mkdir(host.loggingConfig.inspectDumpDir, { recursive: true, mode: 0o700 });
    await fs.chmod(host.loggingConfig.inspectDumpDir, 0o700).catch(() => undefined);
    const file = path.join(
      host.loggingConfig.inspectDumpDir,
      `${String(host.turnCount).padStart(4, "0")}_${Date.now()}_${kind}.json`,
    );
    await fs.writeFile(file, JSON.stringify(sanitize(payload), null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch {
    // inspect dump failure should not block execution
  }
}

export async function chatForHost(
  host: ProviderSessionHost,
  systemPrompt: string,
  overrides: Record<string, any> = {},
): Promise<LlmChatResponse> {
  const requestTools =
    process.env.QLING_FEATURES_RELIABILITY_V2 === "true"
      ? selectToolsForRequest(
          host.config.tools,
          host.messages.slice(-6).map((message) => message.content).join("\n"),
          8,
        )
      : host.config.tools;
  host.lastSystemPrompt = systemPrompt;
  host.lastRequestTools = requestTools;
  const promptLayers = buildPromptInspectSnapshot(systemPrompt, host.messages);
  await maybeDumpInspectForHost(host, "prompt", {
    turn: host.turnCount,
    model: host.config.model,
    layers: promptLayers,
    prompt: systemPrompt,
  });
  await maybeDumpInspectForHost(host, "request", {
    model: host.config.model,
    systemPrompt,
    messageCount: host.messages.length,
    toolCount: requestTools.length,
    totalToolCount: host.config.tools.length,
    overrides,
  });

  const policy = resolveModelRetryPolicy();
  const basePrimary = host.stickyModel || host.config.model;
  const hasMutations = host.messages.some(
    (m) =>
      m.role === "assistant" &&
      (m.tool_calls?.some((tc) =>
        ["write", "patch", "patch_anchored", "edit", "multiedit", "apply_patch", "bash"].includes(
          tc.function.name,
        ),
      ) ?? false),
  );
  const tierSelection = resolveTemporalTierSelection(
    { primaryModel: basePrimary, env: process.env },
    {
      turnIndex: host.turnCount + 1,
      lockedTier: host.lockedTemporalTier,
      hasMutations,
    },
  );
  host.lockedTemporalTier = tierSelection.lockedTier;
  if (host.killSwitch.isActive()) {
    throw new Error("KILL_SWITCH_ACTIVE: agent execution halted by KillSwitch");
  }
  const primary = tierSelection.model;
  const models = [primary, ...policy.fallbackModels.filter((model) => model !== primary)];
  let partial = false;
  const maxRecentImages = host.config.maxRecentImages ?? Number(process.env.QLING_MAX_RECENT_IMAGES || 2);
  const prunedMessages = pruneHistoricalMessageImages(host.messages, maxRecentImages);
  const response = await callModelWithRetry({
    policy,
    models,
    signal: host.runAbortController?.signal,
    runBudget: host.modelRetryBudget,
    costExhausted: () => isCostBudgetExhaustedForHost(host),
    call: (model) => {
      partial = false;
      return host.llmClient.chatCompletions({
        model,
        systemPrompt,
        messages: prunedMessages,
        tools: requestTools,
        overrides,
        promptCache: host.lastPromptCache,
        signal: host.runAbortController?.signal,
        stream: Boolean(host.config.experimental?.streaming),
        onTextDelta: (delta) => {
          partial = true;
          try {
            host.emit("response_delta", delta);
          } catch {
            /* TUI rendering is best-effort */
          }
        },
        onStreamFallback: (reason) => {
          host.llmActivityNotice = "stream→non-stream";
          try {
            host.emit("stream_fallback", reason);
          } catch {
            /* TUI rendering is best-effort */
          }
        },
      });
    },
    onEvent: (event) => noteModelRetryForHost(host, event, partial),
  });
  if (response.usage) {
    const usedModel = host.stickyModel || primary;
    host.costLedger.recordUsage(host.sessionId, usedModel, response.usage);
    if (process.env.QLING_DURABLE_EVENT_LOG === "1" && !host.durableEventLog) {
      host.durableEventLog = new DurableEventLog(path.join(host.runtimeRootDir, "agent-durable.sqlite"));
      host.durableEventLog.startRun(host.sessionId, host.sessionId, { source: "agent-loop" });
    }
    host.durableEventLog?.appendEvent(host.sessionId, "llm_turn", {
      model: usedModel,
      usage: response.usage,
    });
  }
  return response;
}
