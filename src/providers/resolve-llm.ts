// Provider-scoped LLM settings. A key is only eligible for its own provider.
import {
  getProviderPreset,
  listProviderPresets,
  lookupModelWindow,
  apiKeyRequiredForEndpoint,
  isLoopbackEndpoint,
  type ProviderPreset,
} from "./presets.js";
import type { AuthProfile } from "../auth/types.js";

export type LlmFieldSource = "default" | "file" | "env" | "cli" | "preset" | "session";

export interface LlmFieldSources {
  provider: LlmFieldSource;
  endpoint: LlmFieldSource;
  model: LlmFieldSource;
  apiKey: LlmFieldSource;
  /** True only for explicit user/global endpoint selection, never automatic project config. */
  endpointTrusted?: boolean;
}

/** Provider id → env var. QLING_LLM_API_KEY is not in this map; it is startup-provider scoped. */
export const PROVIDER_API_KEY_ENV: Record<string, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  xai: "XAI_API_KEY",
  dashscope: "DASHSCOPE_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  zhipu: "ZHIPU_API_KEY",
  minimax: "MINIMAX_API_KEY",
  mimo: "MIMO_API_KEY",
  siliconflow: "SILICONFLOW_API_KEY",
  mistral: "MISTRAL_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export interface ResolveProviderApiKeyOptions {
  /** Provider the process booted with. QLING_LLM_API_KEY is eligible only for this provider. */
  startupProvider?: string;
  sessionApiKey?: string;
  sameProvider?: boolean;
  explicitApiKey?: string;
  endpoint?: string;
  currentProvider?: string;
  currentEndpoint?: string;
  /** Explicit user/global custom endpoints may use their configured credential. */
  allowCustomEndpoint?: boolean;
}

export interface ResolvedProviderApiKey {
  apiKey: string;
  source: LlmFieldSource | "none";
  envVar?: string;
  refused: boolean;
  message?: string;
}

type EnvLike = NodeJS.ProcessEnv | Record<string, string | undefined>;

function normalizeProviderId(provider: string | undefined): string {
  return String(provider ?? "").trim().toLowerCase();
}

function providerMatchesPreset(provider: string, preset: ProviderPreset): boolean {
  const normalized = normalizeProviderId(provider);
  const selected = getProviderPreset(normalized);
  return normalizeProviderId(preset.provider) === normalized ||
    preset.id === normalized ||
    Boolean(selected && (selected.provider === preset.provider || selected.id === preset.id));
}

/** Full base URL is the credential boundary, including a proxy's routing path. */
export function normalizeLlmEndpoint(endpoint?: string): string {
  try { return new URL(String(endpoint)).href.replace(/\/+$/, ""); }
  catch { return String(endpoint ?? "").trim().replace(/\/+$/, ""); }
}

export function isUsableApiKey(key?: string): boolean {
  const value = String(key ?? "").trim();
  return Boolean(value && value !== "local" && !value.startsWith("qling-auth:"));
}

/** Capture user-input credential ownership before publishing mutable session settings.
 * Dedicated fields survive child processes; provider-specific BASE_URL hints never
 * rewrite the generic key's original connection.
 */
export function captureGenericCredentialOrigin(env: EnvLike = process.env, provider?: string, endpoint?: string): void {
  if (env.QLING_LLM_API_KEY_PROVIDER || env.QLING_LLM_API_KEY_ENDPOINT) return;
  const owner = normalizeProviderId(env.QLING_LLM_STARTUP_PROVIDER || env.QLING_LLM_PROVIDER || provider);
  const base = String(env.QLING_LLM_ENDPOINT || endpoint || getProviderPreset(owner)?.endpoint || "");
  if (!owner || !base) return;
  env.QLING_LLM_API_KEY_PROVIDER = owner;
  env.QLING_LLM_API_KEY_ENDPOINT = normalizeLlmEndpoint(base);
}

export function providerApiKeyEnv(provider: string): string | undefined {
  return PROVIDER_API_KEY_ENV[normalizeProviderId(provider)];
}

export function endpointHost(endpoint: string | null | undefined): string {
  const raw = String(endpoint ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return "";
  }
}

export function isHttpEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Reject blank or whitespace model ids before they become a 404. */
export function validateModelName(name: string): string | null {
  if (!String(name ?? "").trim()) return "模型名不能为空";
  if (/\s/.test(name)) return "模型名不能包含空格";
  return null;
}

export function resolveProviderApiKey(
  provider: string,
  env: EnvLike = process.env,
  options: ResolveProviderApiKeyOptions = {}
): ResolvedProviderApiKey {
  const captureEndpoint = options.currentEndpoint ?? options.endpoint;
  const captureProvider = options.startupProvider ?? options.currentProvider ?? provider;
  // Never let an unowned custom destination become the generic key's origin
  // merely by asking for that destination. Explicit user/global endpoints and
  // official provider hosts are intentional exceptions.
  if (options.allowCustomEndpoint || !captureEndpoint ||
      isLoopbackEndpoint(captureEndpoint) ||
      isOfficialProviderEndpoint(captureProvider, captureEndpoint) ||
      Boolean(env.QLING_LLM_API_KEY_ENDPOINT)) {
    captureGenericCredentialOrigin(env, captureProvider, captureEndpoint);
  }
  if (["chatgpt","grok-account"].includes(normalizeProviderId(provider))) {
    return {apiKey:"",source:"none",refused:true,message:"Account mode requires qling login"};
  }
  const explicit = options.explicitApiKey?.trim();
  if (isUsableApiKey(explicit)) {
    return { apiKey: explicit!, source: "cli", refused: false };
  }

  const normalized = normalizeProviderId(provider);
  const preset = getProviderPreset(normalized);
  const keyProvider = normalizeProviderId(preset?.provider || normalized);
  const requiresKey = preset ? preset.requiresApiKey : !["ollama", "local"].includes(keyProvider);

  if (options.sameProvider) {
    const sessionKey = String(options.sessionApiKey ?? "").trim();
    if (isUsableApiKey(sessionKey) && (!options.endpoint ||
      (normalizeProviderId(options.currentProvider ?? provider) === keyProvider &&
       normalizeLlmEndpoint(options.currentEndpoint) === normalizeLlmEndpoint(options.endpoint)))) {
      return { apiKey: sessionKey, source: "session", refused: false };
    }
  }

  const startup = normalizeProviderId(
    options.startupProvider ?? env.QLING_LLM_STARTUP_PROVIDER ?? ""
  );
  const generic = String(env.QLING_LLM_API_KEY ?? "").trim();
  const genericOwner = normalizeProviderId(env.QLING_LLM_API_KEY_PROVIDER);
  const genericOwnedHere = genericOwner === keyProvider;
  const target = options.endpoint ? normalizeLlmEndpoint(options.endpoint) : undefined;
  const scopedEndpoint = providerScopedBaseUrl(keyProvider, env) ||
    (genericOwner === keyProvider ? String(env.QLING_LLM_API_KEY_ENDPOINT ?? "") : "");
  const switchingEndpoint = normalizeProviderId(options.currentProvider) === keyProvider &&
    normalizeLlmEndpoint(options.currentEndpoint) !== target;
  const specificOwnedHere = Boolean(options.allowCustomEndpoint) || !target || (scopedEndpoint
    ? normalizeLlmEndpoint(scopedEndpoint) === target
    : !switchingEndpoint && normalizeLlmEndpoint(preset?.endpoint) === target);
  const genericEndpointOwned = Boolean(options.allowCustomEndpoint) || !target ||
    normalizeLlmEndpoint(env.QLING_LLM_API_KEY_ENDPOINT) === target;
  // Keep the legacy unscoped startup lookup order; explicit destination switches
  // prefer the destination's provider variable before generic/vault fallback.
  if (!target && isUsableApiKey(generic) && genericOwnedHere) {
    return { apiKey: generic, source: "env", envVar: "QLING_LLM_API_KEY", refused: false };
  }

  const envVar = providerApiKeyEnv(keyProvider);
  const specific = envVar ? String(env[envVar] ?? "").trim() : "";
  if (isUsableApiKey(specific) && specificOwnedHere) {
    return { apiKey: specific, source: "env", envVar, refused: false };
  }
  if (isUsableApiKey(generic) && genericOwnedHere && genericEndpointOwned) {
    return { apiKey: generic, source: "env", envVar: "QLING_LLM_API_KEY", refused: false };
  }

  if (!requiresKey) {
    return { apiKey: "", source: "none", refused: false };
  }

  const hint = preset?.keyHint || `${keyProvider || "provider"} API Key`;
  const id = preset?.id || keyProvider || "provider";
  const crossProvider = Boolean(startup) && startup !== keyProvider;
  const needed = envVar || (crossProvider ? `${keyProvider.toUpperCase()}_API_KEY` : "QLING_LLM_API_KEY");
  return {
    apiKey: "",
    source: "none",
    envVar: envVar || (crossProvider ? needed : undefined),
    refused: true,
    message: `需要 ${hint}：设置 ${needed} 或 /model use ${id} 后 /login`,
  };
}

export interface SwitchCredentialResolution {
  ok: boolean;
  /** 目标连接可直接使用的凭证；undefined 表示沿用当前会话凭证。 */
  apiKey?: string;
  message?: string;
}

/**
 * 跨连接切换模型（provider/endpoint 变化）时必须带目标端点的专属凭证，
 * 否则旧凭证会被发往新端点。返回可直接并入 LlmSessionPatch 的 apiKey。
 */
export function resolveSwitchCredential(
  target: { provider?: string; endpoint?: string },
  current: { provider: string; endpoint: string },
  env: EnvLike = process.env
): SwitchCredentialResolution {
  const provider = String(target.provider ?? "").trim();
  const endpoint = String(target.endpoint ?? "").trim();
  if (!provider && !endpoint) return { ok: true };

  const targetProvider = provider || current.provider;
  const targetEndpoint = endpoint || current.endpoint;
  const sameTarget =
    normalizeProviderId(targetProvider) === normalizeProviderId(current.provider) &&
    normalizeLlmEndpoint(targetEndpoint) === normalizeLlmEndpoint(current.endpoint);
  if (sameTarget) return { ok: true };

  if (!apiKeyRequiredForEndpoint(targetEndpoint, targetProvider)) {
    // 免 Key 连接（本地/回环）必须清掉旧凭证，避免把上个服务商的 Key 发出去。
    return { ok: true, apiKey: "" };
  }

  const resolved = resolveProviderApiKey(targetProvider, env, {
    endpoint: targetEndpoint,
    sameProvider: false,
  });
  if (!resolved.refused && isUsableApiKey(resolved.apiKey)) {
    return { ok: true, apiKey: resolved.apiKey };
  }

  const preset = getProviderPreset(targetProvider);
  const label = preset?.displayName || targetProvider;
  const envVar = resolved.envVar || providerApiKeyEnv(targetProvider) || "该服务商的 API Key";
  return {
    ok: false,
    message: `切换到 ${label} 需要该连接自己的凭证：请先在「设置 → 模型与 API 连接」中填写 ${envVar}，再切换模型。`,
  };
}

export function hasAnyConfiguredApiKey(env: EnvLike): boolean {
  if (String(env.QLING_LLM_API_KEY ?? "").trim()) return true;
  for (const name of Object.values(PROVIDER_API_KEY_ENV)) {
    if (String(env[name] ?? "").trim()) return true;
  }
  return false;
}

export function isSameLlmTarget(
  preset: Pick<ProviderPreset, "provider" | "endpoint" | "model">,
  current: { provider?: string; endpoint?: string; model?: string }
): boolean {
  return (
    normalizeProviderId(preset.provider) === normalizeProviderId(current.provider) &&
    normalizeLlmEndpoint(preset.endpoint) === normalizeLlmEndpoint(current.endpoint) &&
    preset.model === String(current.model ?? "")
  );
}

export function activePresetIds(current: {
  provider?: string;
  endpoint?: string;
  model?: string;
}): string[] {
  return listProviderPresets()
    .filter((preset) => isSameLlmTarget(preset, current))
    .map((preset) => preset.id);
}

function providerScopedBaseUrl(provider: string, env: EnvLike): string {
  const id = normalizeProviderId(provider);
  if (id === "openai" && String(env.OPENAI_BASE_URL ?? "").trim()) {
    return String(env.OPENAI_BASE_URL).trim();
  }
  if (id === "deepseek" && String(env.DEEPSEEK_BASE_URL ?? "").trim()) {
    return String(env.DEEPSEEK_BASE_URL).trim();
  }
  return "";
}

export function endpointProviderConflict(provider: string, endpoint: string): string | null {
  const host = endpointHost(endpoint);
  if (!host) return null;
  const owners = listProviderPresets({ includeAliases: true }).filter(
    (preset) => endpointHost(preset.endpoint) === host
  );
  if (owners.length === 0) return null;
  const normalized = normalizeProviderId(provider);
  const compatible = owners.some((owner) => providerMatchesPreset(normalized, owner));
  if (compatible) return null;
  return `provider=${provider} 与 endpoint 主机 ${host}（属于 ${owners[0].id}）不一致。`;
}

/** Official HTTPS provider hosts are safe destinations for their own keys. */
export function isOfficialProviderEndpoint(provider: string, endpoint: string): boolean {
  let target: URL;
  try {
    target = new URL(String(endpoint ?? "").trim());
  } catch {
    return false;
  }
  if (target.protocol !== "https:") return false;
  return listProviderPresets({ includeAliases: true }).some((preset) => {
    if (!providerMatchesPreset(provider, preset)) return false;
    try {
      const official = new URL(preset.endpoint);
      return official.protocol === "https:" && official.hostname === target.hostname;
    } catch {
      return false;
    }
  });
}

/**
 * Defense-in-depth for secondary LLM calls: a raw key may be sent only to an
 * official/loopback endpoint or to an explicitly recorded credential origin.
 */
export function canSendCredentialToEndpoint(
  provider: string,
  endpoint: string,
  env: EnvLike = process.env,
): boolean {
  if (!isHttpEndpoint(endpoint)) return false;
  if (isLoopbackEndpoint(endpoint) || isOfficialProviderEndpoint(provider, endpoint)) return true;
  const selected = getProviderPreset(provider);
  const keyProvider = normalizeProviderId(selected?.provider || provider);
  const owner = normalizeProviderId(env.QLING_LLM_API_KEY_PROVIDER);
  const origin = String(env.QLING_LLM_API_KEY_ENDPOINT ?? "").trim();
  return Boolean(
    origin && owner &&
    (owner === keyProvider || owner === normalizeProviderId(provider)) &&
    normalizeLlmEndpoint(origin) === normalizeLlmEndpoint(endpoint)
  );
}

export interface ResolveLlmSettingsInput {
  provider?: string;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  sources?: Partial<LlmFieldSources>;
}

export interface ResolvedLlmSettings {
  provider: string;
  endpoint: string;
  model: string;
  apiKey: string;
  sources: LlmFieldSources;
  warnings: string[];
  contextWindow: number | null;
  windowSource: "config" | "model" | "legacy";
}

function sourceOr(
  explicit: LlmFieldSource | undefined,
  fallback: LlmFieldSource
): LlmFieldSource {
  return explicit ?? fallback;
}

export function resolveLlmSettings(
  input: ResolveLlmSettingsInput = {},
  env: EnvLike = process.env
): ResolvedLlmSettings {
  const warnings: string[] = [];
  const providerInput = input.provider?.trim() || "";
  const endpointInput = input.endpoint?.trim() || "";
  const modelInput = input.model?.trim() || "";
  const apiKeyInput = input.apiKey !== undefined ? String(input.apiKey).trim() : "";

  const sources: LlmFieldSources = {
    provider: sourceOr(
      input.sources?.provider,
      providerInput ? "session" : String(env.QLING_LLM_PROVIDER ?? "").trim() ? "env" : "default"
    ),
    endpoint: sourceOr(
      input.sources?.endpoint,
      endpointInput ? "session" : String(env.QLING_LLM_ENDPOINT ?? "").trim() ? "env" : "default"
    ),
    model: sourceOr(
      input.sources?.model,
      modelInput ? "session" : String(env.QLING_LLM_MODEL ?? "").trim() ? "env" : "default"
    ),
    apiKey: sourceOr(
      input.sources?.apiKey,
      input.apiKey !== undefined && String(input.apiKey).trim() ? "session" : "default"
    ),
    endpointTrusted: input.sources?.endpointTrusted,
  };
  if (sources.endpointTrusted === undefined) {
    sources.endpointTrusted = ["cli", "preset", "session"].includes(sources.endpoint);
  }

  let provider = providerInput || String(env.QLING_LLM_PROVIDER ?? "").trim() || "deepseek";
  let endpoint = endpointInput || String(env.QLING_LLM_ENDPOINT ?? "").trim() || "";
  let model = modelInput || String(env.QLING_LLM_MODEL ?? "").trim() || "";
  let apiKey = input.apiKey !== undefined ? apiKeyInput : "";
  const explicitEmptyKey =
    input.apiKey !== undefined && !apiKeyInput && sources.apiKey !== "default";

  if (!endpoint && sources.endpoint === "default") {
    const scoped = providerScopedBaseUrl(provider, env);
    if (scoped) {
      endpoint = scoped;
      sources.endpoint = "env";
    }
  }

  const preset = getProviderPreset(provider);
  if (!preset) {
    warnings.push(`未知 provider '${provider}'：未套用预设 endpoint/model。`);
  }

  if (preset && sources.provider !== "default") {
    if (!endpoint || sources.endpoint === "default") {
      endpoint = preset.endpoint;
      sources.endpoint = "preset";
    }
    if (!model || sources.model === "default") {
      model = preset.model;
      sources.model = "preset";
    }
  }

  if (!endpoint) {
    endpoint = preset?.endpoint || "https://api.deepseek.com";
  }
  if (!model) {
    model = preset?.model || "deepseek-flash";
  }

  if (!isHttpEndpoint(endpoint)) {
    warnings.push("endpoint 不是 http(s) URL。");
  } else if (sources.endpoint !== "default" && sources.endpoint !== "preset") {
    const conflict = endpointProviderConflict(provider, endpoint);
    if (conflict) warnings.push(conflict);
  }

  if (sources.endpointTrusted || canSendCredentialToEndpoint(provider, endpoint, env)) {
    captureGenericCredentialOrigin(env, provider, endpoint);
  }
  if (!apiKey && !explicitEmptyKey) {
    const resolved = resolveProviderApiKey(provider, env, {
      startupProvider: provider,
      endpoint,
      currentProvider: provider,
      currentEndpoint: preset?.endpoint,
      allowCustomEndpoint: sources.endpointTrusted === true,
    });
    if (resolved.apiKey) {
      apiKey = resolved.apiKey;
      sources.apiKey = resolved.source === "session" ? "session" : "env";
    }
  }

  const known = lookupModelWindow(model);
  return {
    provider,
    endpoint,
    model,
    apiKey,
    sources,
    warnings,
    contextWindow: known?.contextWindow ?? null,
    windowSource: known ? "model" : "legacy",
  };
}

export interface LoadedLlmSlice {
  provider: string;
  endpoint: string;
  model: string;
  api_key: string;
}

/** Fill preset endpoint/model when only the provider was set, and warn on host conflicts. */
export function alignLoadedLlmConfig(
  llm: LoadedLlmSlice,
  sources: LlmFieldSources,
  env: EnvLike,
  warnings: string[]
): void {
  const preset = getProviderPreset(llm.provider);
  if (!preset) {
    warnings.push(`未知 provider '${llm.provider}'：未套用预设 endpoint/model。`);
  }
  if (preset && sources.provider !== "default") {
    if (sources.endpoint === "default") {
      llm.endpoint = preset.endpoint;
      sources.endpoint = "preset";
    }
    if (sources.model === "default") {
      llm.model = preset.model;
      sources.model = "preset";
    }
  }
  if (!isHttpEndpoint(llm.endpoint)) {
    warnings.push(`endpoint 不是 http(s) URL：${endpointHost(llm.endpoint) || "无效地址"}。`);
  } else if (sources.endpoint !== "default" && sources.endpoint !== "preset") {
    const conflict = endpointProviderConflict(llm.provider, llm.endpoint);
    if (conflict) warnings.push(conflict);
  }
  if (sources.endpointTrusted || canSendCredentialToEndpoint(llm.provider, llm.endpoint, env)) {
    captureGenericCredentialOrigin(env, llm.provider, llm.endpoint);
  }
  if (!llm.api_key) {
    const resolved = resolveProviderApiKey(llm.provider, env, {
      startupProvider: llm.provider,
      endpoint: llm.endpoint,
      currentProvider: llm.provider,
      currentEndpoint: preset?.endpoint,
      allowCustomEndpoint: sources.endpointTrusted === true,
    });
    if (resolved.apiKey) {
      llm.api_key = resolved.apiKey;
      sources.apiKey = "env";
    }
  }
}

export interface ProcessLlmSession {
  provider: string;
  endpoint: string;
  model: string;
  apiKey: string;
  endpointTrusted?: boolean;
}

export function publishProcessLlmSession(session: ProcessLlmSession, env: EnvLike = process.env): void {
  env.QLING_LLM_SESSION_PROVIDER = session.provider;
  env.QLING_LLM_SESSION_ENDPOINT = session.endpoint;
  env.QLING_LLM_SESSION_MODEL = session.model;
  if (session.endpointTrusted) env.QLING_LLM_SESSION_ENDPOINT_TRUSTED = "true";
  else delete env.QLING_LLM_SESSION_ENDPOINT_TRUSTED;
  if (session.apiKey && session.apiKey !== "local") {
    env.QLING_LLM_SESSION_API_KEY = session.apiKey;
  } else {
    delete env.QLING_LLM_SESSION_API_KEY;
  }
}

export function resolveActiveLlm(env: EnvLike = process.env): ResolvedLlmSettings {
  const provider = String(env.QLING_LLM_SESSION_PROVIDER ?? "").trim();
  const endpoint = String(env.QLING_LLM_SESSION_ENDPOINT ?? "").trim();
  const model = String(env.QLING_LLM_SESSION_MODEL ?? "").trim();
  if (provider && endpoint && model) {
    const apiKey = String(env.QLING_LLM_SESSION_API_KEY ?? "");
    const known = lookupModelWindow(model);
    return {
      provider,
      endpoint,
      model,
      apiKey,
      sources: {
        provider: "session",
        endpoint: "session",
        model: "session",
        apiKey: "session",
        endpointTrusted: env.QLING_LLM_SESSION_ENDPOINT_TRUSTED === "true",
      },
      warnings: [],
      contextWindow: known?.contextWindow ?? null,
      windowSource: known ? "model" : "legacy",
    };
  }
  return resolveLlmSettings({}, env);
}

export interface CredentialStatus {
  ready: boolean;
  requiresKey: boolean;
  badge: string;
  source: "env" | "session" | "none";
  message?: string;
}

export interface LocalConnectionEvidence {
  endpoint?: string;
  sessionApiKey?: string;
  currentProvider?: string;
  currentEndpoint?: string;
  authStateDir?: string;
  connection?: { profile: AuthProfile | null; status: "unconfigured" | "ready" | "needs_login" };
}

export function isProviderCredentialReady(
  provider: string,
  env: EnvLike = process.env,
  options: LocalConnectionEvidence = {}
): CredentialStatus {
  const norm = normalizeProviderId(provider);
  const preset = getProviderPreset(norm);
  const endpoint = options.endpoint ?? (options.currentProvider === norm ? options.currentEndpoint : undefined) ?? preset?.endpoint;
  const requiresKey = apiKeyRequiredForEndpoint(endpoint ?? "", norm);

  if (!requiresKey || norm === "ollama" || norm === "local") {
    return { ready: true, requiresKey: false, badge: "⚡ 免Key", source: "none" };
  }

  const connection = options.connection;
  const profile = connection?.profile;
  const matches = profile?.provider === norm &&
    normalizeLlmEndpoint(profile.endpoint) === normalizeLlmEndpoint(endpoint);
  if (matches && connection?.status === "ready" && profile?.method === "none") {
    return { ready: true, requiresKey: false, badge: "⚡ 免Key", source: "session" };
  }
  if (norm === "chatgpt" || norm === "grok-account") {
    const ready = Boolean(matches && connection?.status === "ready");
    return { ready, requiresKey: true, badge: ready ? "🔒 本地账号就绪" : "○ 需登录", source: ready ? "session" : "none",
      message: ready ? "账号凭据已附加；模型权限及推理尚未验证" : "账号缺失、已解除或需重新登录" };
  }
  if (matches && connection?.status === "ready" && profile?.method === "api_key") {
    return { ready: true, requiresKey: true, badge: "✓ 本地凭据", source: "session", message: "模型权限及推理尚未验证" };
  }
  const resolved = resolveProviderApiKey(norm, env, { ...options, endpoint,
    sameProvider: options.currentProvider === norm, startupProvider: env.QLING_LLM_STARTUP_PROVIDER ?? env.QLING_LLM_PROVIDER });
  if (!resolved.refused && isUsableApiKey(resolved.apiKey)) {
    return { ready: true, requiresKey: true, badge: "✓ 本地凭据", source: resolved.source === "session" ? "session" : "env", message: "模型权限及推理尚未验证" };
  }
  const envName = providerApiKeyEnv(norm);

  return {
    ready: false,
    requiresKey: true,
    badge: "○ 需配Key",
    source: "none",
    message: envName ? `未配置环境变量 ${envName}` : "缺少 API Key",
  };
}

// ============================================================
// SWE-Router Temporal Tier Routing (Don't Break the Cache)
// ============================================================

export type TemporalTier = "explorer" | "flagship";

export interface TemporalTierPolicy {
  primaryModel: string;
  explorerModel?: string;
  explorerMaxTurns?: number;
  env?: EnvLike;
}

export interface TemporalTierInput {
  turnIndex: number;
  lockedTier?: TemporalTier;
  escalated?: boolean;
  complexity?: "low" | "medium" | "high";
  hasMutations?: boolean;
}

export interface TemporalTierSelection {
  tier: TemporalTier;
  model: string;
  lockedTier: TemporalTier;
  cacheBoundaryAction: "keep_prefix" | "fork_clean_subtask";
  reason: string;
}

export function resolveTemporalTierSelection(
  policy: TemporalTierPolicy,
  input: TemporalTierInput
): TemporalTierSelection {
  const fastRoleRaw = String(policy.env?.QLING_LLM_FAST_MODEL ?? "").trim();
  let fastRoleModel = "";
  if (fastRoleRaw) {
    if (fastRoleRaw.includes("::")) {
      const [fp, fm] = fastRoleRaw.split("::");
      const primaryProvider = String(policy.env?.QLING_LLM_PROVIDER ?? "").trim().toLowerCase();
      if (fm?.trim() && (!fp?.trim() || !primaryProvider || fp.trim().toLowerCase() === primaryProvider)) {
        fastRoleModel = fm.trim();
      }
    } else {
      fastRoleModel = fastRoleRaw;
    }
  }
  const explorerModel =
    policy.explorerModel?.trim() ||
    String(policy.env?.QLING_EXPLORER_MODEL ?? "").trim() ||
    fastRoleModel ||
    "";
  const explorerMaxTurns = Math.max(0, Math.floor(policy.explorerMaxTurns ?? 2));
  const turnIndex = Math.max(1, Math.floor(input.turnIndex || 1));

  // Once locked on flagship, never downgrade mid-session (Don't Break the Cache).
  if (input.lockedTier === "flagship" || !explorerModel || explorerModel === policy.primaryModel) {
    return {
      tier: "flagship",
      model: policy.primaryModel,
      lockedTier: "flagship",
      cacheBoundaryAction: "keep_prefix",
      reason:
        input.lockedTier === "flagship"
          ? "flagship_locked_preserve_kv_cache"
          : "no_distinct_explorer_model",
    };
  }

  const shouldEscalate =
    input.escalated === true ||
    input.complexity === "high" ||
    input.hasMutations === true ||
    turnIndex > explorerMaxTurns;

  if (shouldEscalate) {
    return {
      tier: "flagship",
      model: policy.primaryModel,
      lockedTier: "flagship",
      cacheBoundaryAction: input.lockedTier === "explorer" ? "fork_clean_subtask" : "keep_prefix",
      reason:
        input.hasMutations === true
          ? "mutations_detected_escalate"
          : input.complexity === "high"
            ? "high_complexity_escalate"
            : input.escalated === true
              ? "explicit_escalation"
              : "explorer_turn_budget_reached",
    };
  }

  return {
    tier: "explorer",
    model: explorerModel,
    lockedTier: "explorer",
    cacheBoundaryAction: "keep_prefix",
    reason: "explorer_phase",
  };
}
