import { loadActiveProfile, resolveProfileCredential } from "./auth/service.js";
import { validateProfile } from "./auth/types.js";
import {
  canSendCredentialToEndpoint,
  captureGenericCredentialOrigin,
  normalizeLlmEndpoint,
  providerApiKeyEnv,
  resolveProviderApiKey,
} from "./providers/resolve-llm.js";
import { isManagedProvider, AUTH_MARKER_PREFIX } from "./providers/managed-auth.js";
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import * as os from "os";
import * as path from "path";
import YAML from "yaml";
import {
  alignLoadedLlmConfig,
  type LlmFieldSource,
  type LlmFieldSources,
} from "./providers/resolve-llm.js";
import { getProviderPreset, lookupRetiredModel } from "./providers/presets.js";
import { isTrustAllWorkspaces, isWorkspaceTrusted } from "./utils/workspace-trust.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFormat = "text" | "json";

export interface GuardConfig {
  enabled: boolean;
  network: {
    url_fetch: {
      allowed_url_prefixes: string[];
      deny_private_ips: boolean;
      follow_redirects: boolean;
    };
  };
  redaction: {
    enabled: boolean;
    patterns: string[];
  };
  audit: {
    jsonl_path: string;
  };
  rate_limit: {
    enabled: boolean;
    max_per_minute: number;
  };
  content_filter: {
    enabled: boolean;
    pii_detection: boolean;
    injection_detection: boolean;
    custom_patterns: string[];
  };
  permissions: {
    default: "allow" | "deny" | "ask";
    rules: Array<{
      tool_pattern: string;
      decision: "allow" | "deny" | "ask";
      reason?: string;
      /** 参数级 glob（bash 为单段命令）；缺省 decision 的规则按 deny 解析 */
      arg_pattern?: string;
    }>;
  };
}

export interface WorkflowConfig {
  checkpoint_dir: string;
  retry_policy: {
    max_attempts: number;
    initial_delay_ms: number;
    backoff_factor: number;
  };
  max_parallel_states: number;
}

export interface VisionConfig {
  provider: string;
  model: string;
  max_image_size_mb: number;
  timeout_ms: number;
}

export interface DashboardConfig {
  enabled: boolean;
  port: number;
  auth_mode: "none" | "token";
}

export interface DiscoveryConfig {
  local_dirs: string[];
  remote_manifests: string[];
  allow_unsigned: boolean;
  require_signature?: boolean;
  trusted_keys?: Record<string, string>;
}

export interface QlingConfig {
  llm: {
    provider: string;
    model: string;
    endpoint: string;
    api_key: string;
    request_timeout_ms: number;
    max_retries?: number;
  };
  runtime: {
    workspace_dir: string | null;
    file_cache_dir: string;
    file_state_dir: string;
    code_runtime: "auto" | "native" | "wsl";
    max_steps: number;
    iteration_policy: "fixed" | "continuous";
    max_model_turns: number;
    parse_retries: number;
    tool_repeat_limit: number;
    timeout_ms: number;
  };
  context: {
    /** 0 means unknown and preserves the legacy 6000-token trigger. */
    window_tokens: number;
    compaction_trigger_ratio: number;
    compaction_min_summary_chars: number;
    compaction_max_attempts: number;
  };
  cost: {
    input_usd_per_million: string;
    output_usd_per_million: string;
  };
  experimental: {
    anchored_edit: boolean;
    streaming_chat: boolean;
  };
  hooks?: {
    enabled: boolean;
    manifest_path: string;
    timeout_ms: number;
    max_output_bytes: number;
    /** Automatic project-file hook settings must recheck trust before install. */
    trust_required?: boolean;
    workspace_dir?: string;
  };
  /**
   * Env QLING_TRUST_ALL_WORKSPACES only. Default false.
   * Project qling.config.* and --config inside a workspace cannot turn this on;
   * there is no auto-loaded user-level config file.
   */
  trust?: {
    all_workspaces: boolean;
  };
  features: {
    computer_use: boolean;
    semantic_memory: boolean;
    workflow_runtime: boolean;
    vision_tool: boolean;
    dashboard: boolean;
    dynamic_discovery: boolean;
    tool_spec_boost: boolean;
    harness_prompt: boolean;
    tool_capabilities: boolean;
    artifact_store: boolean;
    evidence_goals: boolean;
    memory_cards: boolean;
    reliability_v2: boolean;
    trust_boundary: boolean;
    controlled_subagents: boolean;
  };
  logging: {
    level: LogLevel;
    format: LogFormat;
    inspect_prompt: boolean;
    inspect_request: boolean;
    inspect_dump_dir: string;
  };
  tools: Record<string, { enabled: boolean }>;
  computer_use: { driver_path: string };
  memory: {
    wal_enabled: boolean;
    projection_interval_ms: number;
    dream_llm_enabled: boolean;
    dream_turn_threshold: number;
    max_memories: number;
    semantic: {
      provider: string;
      model: string;
      dim: number;
      top_k: number;
      rebuild_policy: "incremental" | "full";
    };
  };
  workflow: WorkflowConfig;
  vision: VisionConfig;
  dashboard: DashboardConfig;
  discovery: DiscoveryConfig;
  guard: GuardConfig;
  mcp: {
    servers: Record<string, {
      command: string;
      args: string[];
      env?: Record<string, string>;
      enabled: boolean;
      transport?: "stdio" | "http";
      url?: string;
      headers?: Record<string, string>;
      connection_timeout_ms?: number;
      call_timeout_ms?: number;
      /** Automatic project-file stdio servers must recheck workspace trust before spawn. */
      trust_required?: boolean;
      workspace_dir?: string;
    }>;
    connection_timeout_ms: number;
    call_timeout_ms: number;
    tool_exposure?: "eager" | "search";
    max_output_bytes?: number;
  };
  metrics: {
    enabled: boolean;
    dir: string;
    flush_interval_ms: number;
    retention_days: number;
    otel?: {
      enabled: boolean;
      endpoint: string;
      timeout_ms: number;
      batch_delay_ms: number;
    };
  };
  channels: {
    default: string;
    telegram: {
      token: string;
      poll_interval_ms: number;
      allowed_chat_ids: string[];
      allowed_user_ids: string[];
    };
    slack: {
      bot_token: string;
      app_token: string;
      channel_ids: string[];
      allowed_user_ids: string[];
      poll_interval_ms: number;
    };
    feishu_ws: {
      app_id: string;
      app_secret: string;
      domain?: string;
      allowed_operator_ids: string[];
    };
  };
  routes: {
    main_loop: {
      profile: string;
      fallback_profiles: string[];
    };
    plan_create: {
      profile: string;
      fallback_profiles: string[];
    };
    verify: {
      profile: string;
      fallback_profiles: string[];
    };
  };
  agents: {
    isolation: {
      mode: "worktree" | "off";
      require_git: boolean;
      non_git_policy: "warn" | "deny" | "off";
    };
  };
}

export interface CliGlobalOptions {
  configPath?: string;
  workspaceDir?: string;
  noWorkspace?: boolean;
  continueSession?: boolean;
  resumeSession?: string;
  fileCacheDir?: string;
  fileStateDir?: string;
  inspectPrompt?: boolean;
  inspectRequest?: boolean;
  logFormat?: LogFormat;
  logLevel?: LogLevel;
  model?: string;
  provider?: string;
  endpoint?: string;
  apiKey?: string;
  tuiMode?: "auto" | "fullscreen" | "classic";
  codeRuntime?: "auto" | "native" | "wsl";
  images?: string[];
}

export interface LoadedConfig {
  config: QlingConfig;
  warnings: string[];
  usedConfigPath?: string;
  llmSources: LlmFieldSources;
}

export type { LlmFieldSource, LlmFieldSources };

const HOME = os.homedir();
export const DEFAULT_STATE_DIR = path.join(HOME, ".qling");
const DEFAULT_CACHE_DIR = path.join(DEFAULT_STATE_DIR, "cache");
export interface ModelRoleConfig {
  planner?: string;
  fast?: string;
  fallback?: string;
}

/** Resolve an optional role binding (`provider::model` or `model`) with safe fallback to primary LLM. */
export function resolveRoleModel(
  llm: { provider?: string; model: string; roles?: ModelRoleConfig },
  role: keyof ModelRoleConfig,
  env: NodeJS.ProcessEnv = process.env,
): { provider: string; model: string; source: "role" | "env" | "primary" } {
  const primaryProvider = (llm.provider ?? "deepseek").trim();
  const primaryModel = llm.model.trim();
  const envKey =
    role === "planner"
      ? "QLING_LLM_PLANNER_MODEL"
      : role === "fast"
        ? "QLING_LLM_FAST_MODEL"
        : "QLING_LLM_FALLBACK_MODEL";
  const fromConfig = llm.roles?.[role]?.trim();
  const fromEnv = env[envKey]?.trim();
  const raw = fromConfig || fromEnv;
  if (!raw) return { provider: primaryProvider, model: primaryModel, source: "primary" };
  const sep = raw.indexOf("::");
  if (sep > 0) {
    const p = raw.slice(0, sep).trim();
    const m = raw.slice(sep + 2).trim();
    if (p && m) return { provider: p, model: m, source: fromConfig ? "role" : "env" };
  }
  return { provider: primaryProvider, model: raw, source: fromConfig ? "role" : "env" };
}

export const DEFAULT_DAEMON_PORT = 9998;

/** Parse QLING_DAEMON_PORT safely into a valid TCP port (1–65535), falling back to 9998. */
export function resolveDaemonPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.QLING_DAEMON_PORT?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_DAEMON_PORT;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 1 && parsed <= 65535 ? parsed : DEFAULT_DAEMON_PORT;
}

export function buildDefaultConfig(): QlingConfig {
  return {
    llm: {
      provider: "deepseek",
      model: "deepseek-flash",
      endpoint: "https://api.deepseek.com",
      api_key: "",
      request_timeout_ms: 120000,
      max_retries: 10,
    },
    runtime: {
      workspace_dir: process.cwd(),
      file_cache_dir: DEFAULT_CACHE_DIR,
      file_state_dir: DEFAULT_STATE_DIR,
      code_runtime: "auto",
      max_steps: 50,
      iteration_policy: "continuous",
      max_model_turns: 0,
      parse_retries: 2,
      tool_repeat_limit: 6,
      timeout_ms: 300000,
    },
    context: {
      window_tokens: 0,
      compaction_trigger_ratio: 0.85,
      compaction_min_summary_chars: 500,
      compaction_max_attempts: 3,
    },
    cost: {
      input_usd_per_million: "",
      output_usd_per_million: "",
    },
    experimental: {
      anchored_edit: false,
      streaming_chat: false,
    },
    hooks: {
      enabled: false,
      manifest_path: path.join(DEFAULT_STATE_DIR, "hooks.json"),
      timeout_ms: 5000,
      max_output_bytes: 16 * 1024,
    },
    trust: {
      all_workspaces: false,
    },
    features: {
      computer_use: false,
      semantic_memory: false,
      workflow_runtime: false,
      vision_tool: false,
      dashboard: false,
      dynamic_discovery: false,
      tool_spec_boost: false,
      harness_prompt: false,
      tool_capabilities: false,
      artifact_store: false,
      evidence_goals: false,
      memory_cards: false,
      reliability_v2: false,
      trust_boundary: false,
      controlled_subagents: false,
    },
    logging: {
      level: "info",
      format: "text",
      inspect_prompt: false,
      inspect_request: false,
      inspect_dump_dir: path.join(DEFAULT_STATE_DIR, "dump"),
    },
    computer_use: { driver_path: "" },
    tools: {
      bash: { enabled: true },
      read: { enabled: true },
      write: { enabled: true },
      todo: { enabled: true },
      skill: { enabled: true },
      search: { enabled: true },
      planner: { enabled: true },
      url_fetch: { enabled: true },
      deepseek_search: { enabled: true },
      deepseek_fetch: { enabled: true },
    },
    memory: {
      wal_enabled: true,
      projection_interval_ms: 5000,
      dream_llm_enabled: false,
      dream_turn_threshold: 24,
      max_memories: 1000,
      semantic: {
        provider: "openai",
        model: "text-embedding-3-small",
        dim: 1536,
        top_k: 5,
        rebuild_policy: "incremental",
      },
    },
    workflow: {
      checkpoint_dir: path.join(DEFAULT_STATE_DIR, "workflows"),
      retry_policy: {
        max_attempts: 3,
        initial_delay_ms: 1000,
        backoff_factor: 2,
      },
      max_parallel_states: 1,
    },
    vision: {
      provider: "deepseek",
      model: "deepseek-flash",
      max_image_size_mb: 10,
      timeout_ms: 60000,
    },
    dashboard: {
      enabled: false,
      port: 9999,
      auth_mode: "none",
    },
    discovery: {
      local_dirs: [path.join(DEFAULT_STATE_DIR, "plugins")],
      remote_manifests: [],
      allow_unsigned: false,
      require_signature: false,
      trusted_keys: {},
    },
    guard: {
      enabled: true,
      network: {
        url_fetch: {
          allowed_url_prefixes: ["https://"],
          deny_private_ips: true,
          // 默认跟随跳转：金融/门户站点 HTML 常 302；仍受前缀白名单与私网拦截约束
          follow_redirects: true,
        },
      },
      redaction: {
        enabled: true,
        patterns: [],
      },
      audit: {
        jsonl_path: path.join(DEFAULT_STATE_DIR, "guard", "audit", "guard_audit.jsonl"),
      },
      rate_limit: {
        enabled: false,
        max_per_minute: 30,
      },
      content_filter: {
        enabled: false,
        pii_detection: true,
        injection_detection: true,
        custom_patterns: [],
      },
      permissions: {
        // Grok normal：默认需确认（Mode:normal）；auto 由 /mode 或 Shift+Tab 切 allow
        default: "ask" as const,
        rules: [],
      },
    },
    mcp: {
      servers: {},
      connection_timeout_ms: 10000,
      call_timeout_ms: 30000,
      tool_exposure: "eager",
      max_output_bytes: 20 * 1024,
    },
    metrics: {
      enabled: false,
      dir: path.join(DEFAULT_STATE_DIR, "metrics"),
      flush_interval_ms: 10000,
      retention_days: 30,
      otel: {
        enabled: false,
        endpoint: "",
        timeout_ms: 3000,
        batch_delay_ms: 250,
      },
    },
    channels: {
      default: "console",
      telegram: {
        token: "",
        poll_interval_ms: 3000,
        allowed_chat_ids: [],
        allowed_user_ids: [],
      },
      slack: {
        bot_token: "",
        app_token: "",
        channel_ids: [],
        allowed_user_ids: [],
        poll_interval_ms: 3000,
      },
      feishu_ws: {
        app_id: "",
        app_secret: "",
        domain: "",
        allowed_operator_ids: [],
      },
    },
    routes: {
      main_loop: {
        profile: "default",
        fallback_profiles: [],
      },
      plan_create: {
        profile: "default",
        fallback_profiles: ["default"],
      },
      verify: {
        profile: "default",
        fallback_profiles: ["default"],
      },
    },
    agents: {
      isolation: {
        mode: "worktree",
        require_git: true,
        non_git_policy: "warn",
      },
    },
  };
}

export async function loadQlingConfig(
  cli: CliGlobalOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<LoadedConfig> {
  const warnings: string[] = [];
  const defaults = buildDefaultConfig();
  let fromFile: Partial<QlingConfig> = {};
  let usedConfigPath: string | undefined;

  const explicitConfig = Boolean(cli.configPath?.trim());
  const workspaceDir = path.resolve(cli.workspaceDir?.trim() || process.cwd());
  const configPath = resolveConfigPath(cli.configPath);
  const automaticProjectConfig = Boolean(configPath && !explicitConfig);
  if (cli.configPath && configPath && !existsSync(configPath)) {
    throw new Error(`config file not found: ${configPath}`);
  }
  if (configPath && existsSync(configPath)) {
    const raw = await readFile(configPath, "utf-8");
    const expanded = expandEnvTemplate(raw, env, warnings, {
      allowSensitive: explicitConfig,
    });
    let parsedConfig = parseConfigByExt(configPath, expanded) as Partial<QlingConfig>;
    if (configRequestsTrustAll(parsedConfig) && parsedConfig.trust) {
      const trust: { all_workspaces?: boolean } = { ...parsedConfig.trust };
      delete trust.all_workspaces;
      if (Object.keys(trust).length === 0) delete parsedConfig.trust;
      else parsedConfig.trust = trust as QlingConfig["trust"];
      warnings.push(
        "忽略配置文件中的 trust.all_workspaces：该开关只接受环境变量 QLING_TRUST_ALL_WORKSPACES（当前没有自动加载的用户级配置文件）。"
      );
    }
    const trustedProjectConfig = !automaticProjectConfig || (
      isWorkspaceTrusted(path.dirname(configPath), { env }) &&
      isWorkspaceTrusted(workspaceDir, { env })
    );
    if (!trustedProjectConfig) {
      warnings.push(
        `忽略未受信工作区的项目配置：${configPath}。运行 qling trust [dir] 后重启以启用项目级配置。`
      );
    } else {
      fromFile = parsedConfig;
      usedConfigPath = configPath;
    }
  }

  const fromEnv = buildEnvConfig(env, defaults);
  const merged = deepMerge(deepMerge(defaults, fromFile), fromEnv);
  const withCli = applyCliOverrides(merged, cli);
  applyPermissionModeCompat(withCli);
  normalizeAgentsIsolationConfig(withCli);
  normalizeVisionConfig(withCli);
  const preserveExplicitCacheDir = Boolean(
    cli.fileCacheDir ||
    env.QLING_FILE_CACHE_DIR ||
    fromFile.runtime?.file_cache_dir,
  );
  normalizeRuntimeRoots(withCli, preserveExplicitCacheDir);
  if (automaticProjectConfig && usedConfigPath) {
    // Preserve the origin across config->env publication so consumers can
    // recheck trust at the actual spawn/install boundary.
    for (const name of Object.keys(fromFile.mcp?.servers ?? {})) {
      if (fromEnv.mcp?.servers?.[name]) continue;
      const server = withCli.mcp.servers[name];
      if (server) {
        withCli.mcp.servers[name] = {
          ...server,
          trust_required: true,
          workspace_dir: workspaceDir,
        };
      }
    }
    if (fromFile.hooks && withCli.hooks &&
        (fromEnv.hooks?.enabled === undefined || fromEnv.hooks?.manifest_path === undefined)) {
      withCli.hooks = {
        ...withCli.hooks,
        trust_required: true,
        workspace_dir: workspaceDir,
      };
    }
  }
  await mergeLocalMcpStore(withCli, warnings);
  const llmSources = detectLlmSources(fromFile, fromEnv, cli);
  llmSources.endpointTrusted = explicitConfig ||
    ["cli", "preset", "default"].includes(llmSources.endpoint);
  alignLoadedLlmConfig(withCli.llm, llmSources, env, warnings);
  await applyActiveAuthProfile(withCli, cli, env, llmSources, warnings);

  return {
    config: withCli,
    warnings,
    usedConfigPath,
    llmSources,
  };
}

/** Local startup resolution: account refresh is intentionally deferred until inference. */
export async function applyActiveAuthProfile(
  config: QlingConfig, cli: CliGlobalOptions, env: NodeJS.ProcessEnv,
  sources: LlmFieldSources, warnings: string[],
): Promise<void> {
  const profile = await loadActiveProfile(config.runtime.file_state_dir);
  if (!profile) return;
  validateProfile(profile);
  if (cli.provider && cli.provider !== profile.provider) {
    const preset=getProviderPreset(cli.provider);
    config.llm.endpoint=cli.endpoint || preset?.endpoint || config.llm.endpoint;
    config.llm.model=cli.model || preset?.model || config.llm.model;
    config.llm.api_key=resolveProviderApiKey(cli.provider,env,{
      startupProvider:env.QLING_LLM_STARTUP_PROVIDER || env.QLING_LLM_PROVIDER || profile.provider,
      explicitApiKey:cli.apiKey,
      endpoint:config.llm.endpoint,
      currentProvider:profile.provider,
      currentEndpoint:profile.endpoint,
      allowCustomEndpoint:Boolean(cli.endpoint),
    }).apiKey;
    sources.endpoint=cli.endpoint?"cli":preset?"preset":sources.endpoint;
    sources.endpointTrusted=Boolean(cli.endpoint) || sources.endpoint==="cli" || sources.endpoint==="preset";
    sources.model=cli.model?"cli":preset?"preset":sources.model;
    sources.apiKey=cli.apiKey?'cli':config.llm.api_key?'env':'default';
    return;
  }
  if (isManagedProvider(profile.provider) && ((cli.endpoint && cli.endpoint !== profile.endpoint) || cli.apiKey)) {
    throw Error('Account connection requires its official endpoint and account credential; select another connection');
  }
  config.llm.provider=profile.provider;
  config.llm.endpoint=cli.endpoint || profile.endpoint;
  config.llm.model=cli.model || profile.model;
  const endpointFromProfile = !cli.endpoint ||
    normalizeLlmEndpoint(cli.endpoint) === normalizeLlmEndpoint(profile.endpoint);
  sources.provider=cli.provider?'cli':'session';
  sources.endpoint=cli.endpoint?'cli':'session';
  sources.endpointTrusted=endpointFromProfile || Boolean(cli.endpoint);
  sources.model=cli.model?'cli':'session';
  config.llm.api_key=''; sources.apiKey='session';
  if (isManagedProvider(profile.provider)) {
    config.llm.api_key=AUTH_MARKER_PREFIX+profile.id;sources.apiKey='session';
  } else if(profile.method==='api_key') {
    const credentialEndpointAllowed = endpointFromProfile ||
      canSendCredentialToEndpoint(profile.provider, config.llm.endpoint, env);
    const name=providerApiKeyEnv(profile.provider);
    const specific=name ? env[name]?.trim() : '';
    const generic=env.QLING_LLM_API_KEY?.trim();
    const startup=env.QLING_LLM_STARTUP_PROVIDER || env.QLING_LLM_PROVIDER;
    const key=cli.apiKey || (credentialEndpointAllowed
      ? specific || (startup===profile.provider ? generic : '')
      : '');
    if(key) {config.llm.api_key=key;sources.apiKey=cli.apiKey?'cli':'env';}
    else if (credentialEndpointAllowed) {
      try { config.llm.api_key=await resolveProfileCredential(config.runtime.file_state_dir,profile);sources.apiKey='session'; }
      catch { warnings.push('Current connection has no usable API key; run qling setup'); }
    } else {
      warnings.push('Current connection endpoint is not bound to its credential; select the profile endpoint or an official provider endpoint');
    }
    if(config.llm.api_key.startsWith(AUTH_MARKER_PREFIX)){config.llm.api_key='';warnings.push('Reserved auth marker is not an API key');}
  }
}

function llmFieldDefined(
  partial: Partial<QlingConfig> | undefined,
  field: "provider" | "endpoint" | "model" | "api_key"
): boolean {
  return typeof partial?.llm?.[field] === "string";
}

function detectLlmFieldSource(
  fromCli: boolean,
  fromEnv: boolean,
  fromFile: boolean
): LlmFieldSource {
  if (fromCli) return "cli";
  if (fromEnv) return "env";
  if (fromFile) return "file";
  return "default";
}

function detectLlmSources(
  fromFile: Partial<QlingConfig>,
  fromEnv: Partial<QlingConfig>,
  cli: CliGlobalOptions
): LlmFieldSources {
  return {
    provider: detectLlmFieldSource(
      Boolean(cli.provider?.trim()),
      llmFieldDefined(fromEnv, "provider"),
      llmFieldDefined(fromFile, "provider")
    ),
    endpoint: detectLlmFieldSource(
      Boolean(cli.endpoint?.trim()),
      llmFieldDefined(fromEnv, "endpoint"),
      llmFieldDefined(fromFile, "endpoint")
    ),
    model: detectLlmFieldSource(
      Boolean(cli.model?.trim()),
      llmFieldDefined(fromEnv, "model"),
      llmFieldDefined(fromFile, "model")
    ),
    apiKey: detectLlmFieldSource(
      Boolean(cli.apiKey?.trim()),
      llmFieldDefined(fromEnv, "api_key"),
      llmFieldDefined(fromFile, "api_key")
    ),
  };
}

/** 合并 ~/.qling/mcp-servers.json；env/config 中同名 server 优先 */
async function mergeLocalMcpStore(config: QlingConfig, warnings: string[]): Promise<void> {
  try {
    const { loadMcpStore, defaultMcpStorePath } = await import("./mcp/store.js");
    const storePath = defaultMcpStorePath(config.runtime.file_state_dir);
    const store = await loadMcpStore(storePath);
    const storeCount = Object.keys(store.servers).length;
    if (storeCount === 0) return;
    config.mcp.servers = {
      ...store.servers,
      ...config.mcp.servers,
    };
  } catch (err) {
    warnings.push(
      `mcp store merge skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function applyConfigToProcessEnv(config: QlingConfig): void {
  if (canSendCredentialToEndpoint(config.llm.provider, config.llm.endpoint, process.env)) {
    captureGenericCredentialOrigin(process.env, config.llm.provider, config.llm.endpoint);
  }
  const startupProvider = process.env.QLING_LLM_STARTUP_PROVIDER || process.env.QLING_LLM_PROVIDER || config.llm.provider;
  // Publish only explicit keys. Project configuration can contain arbitrary extra
  // properties and must never be spread directly into the process environment.
  function publish<T extends object>(prefix: string, source: T, ...keys: Array<keyof T & string>) {
    for (const key of keys) {
      const value = source[key];
      const name = toQlingEnvName(prefix ? prefix + "." + key : key);
      if (value === undefined) delete process.env[name];
      else process.env[name] = typeof value === "object" ? JSON.stringify(value) : String(value);
    }
  }
  publish("llm", config.llm, "provider", "model", "endpoint", "request_timeout_ms");
  process.env.QLING_LLM_MAX_RETRIES = String(config.llm.max_retries ?? 10);
  if (!process.env.QLING_LLM_STARTUP_PROVIDER) process.env.QLING_LLM_STARTUP_PROVIDER = startupProvider;

  if (config.runtime.workspace_dir) process.env.QLING_WORKSPACE_DIR = config.runtime.workspace_dir;
  else delete process.env.QLING_WORKSPACE_DIR;
  publish("", config.runtime, "file_cache_dir", "file_state_dir", "code_runtime");
  publish("context", config.context, "window_tokens");
  publish("", config.context, ...compactionKeys);
  publish("cost", config.cost, "input_usd_per_million", "output_usd_per_million");
  publish("experimental", config.experimental, "anchored_edit", "streaming_chat");
  process.env.QLING_JSON_HOOKS_ENABLED = String(config.hooks?.enabled ?? false);
  process.env.QLING_JSON_HOOKS_MANIFEST = config.hooks?.manifest_path ?? path.join(config.runtime.file_state_dir, "hooks.json");
  process.env.QLING_JSON_HOOKS_TRUST_REQUIRED = String(config.hooks?.trust_required === true);
  process.env.QLING_JSON_HOOKS_WORKSPACE_DIR = config.hooks?.workspace_dir ?? config.runtime.workspace_dir ?? "";
  process.env.QLING_JSON_HOOKS_TIMEOUT_MS = String(config.hooks?.timeout_ms ?? 5000);
  process.env.QLING_JSON_HOOKS_MAX_OUTPUT_BYTES = String(config.hooks?.max_output_bytes ?? 16 * 1024);
  process.env.QLING_TRUST_ALL_WORKSPACES = String(config.trust?.all_workspaces === true || isTrustAllWorkspaces(process.env));

  const guard = config.guard;
  publish("guard", guard, "enabled");
  publish("guard.network.url_fetch", guard.network.url_fetch, "allowed_url_prefixes", "deny_private_ips", "follow_redirects");
  publish("guard.redaction", guard.redaction, "enabled", "patterns");
  publish("guard.audit", guard.audit, "jsonl_path");
  publish("guard.rate_limit", guard.rate_limit, "enabled", "max_per_minute");
  publish("guard.content_filter", guard.content_filter, "enabled");
  process.env.QLING_GUARD_CONTENT_FILTER_PII = String(guard.content_filter.pii_detection);
  process.env.QLING_GUARD_CONTENT_FILTER_INJECTION = String(guard.content_filter.injection_detection);
  process.env.QLING_GUARD_CONTENT_FILTER_CUSTOM = JSON.stringify(guard.content_filter.custom_patterns);
  publish("guard.permissions", guard.permissions, "default", "rules");
  process.env.QLING_PERMISSIONS_MODE = guard.permissions.default;

  publish("memory", config.memory, "wal_enabled", "projection_interval_ms", "dream_llm_enabled", "dream_turn_threshold", "max_memories");
  publish("memory.semantic", config.memory.semantic, "provider", "model", "dim", "top_k", "rebuild_policy");
  publish("features", config.features, "semantic_memory", "workflow_runtime", "vision_tool", "dashboard", "dynamic_discovery",
    "tool_spec_boost", "harness_prompt", "tool_capabilities", "artifact_store", "evidence_goals", "memory_cards",
    "reliability_v2", "trust_boundary", "controlled_subagents");
  process.env.QLING_FEATURES_COMPUTER_USE = String(config.features.computer_use ?? false);
  process.env.QLING_COMPUTER_USE_DRIVER_PATH = config.computer_use?.driver_path ?? "";
  publish("workflow", config.workflow, "checkpoint_dir", "max_parallel_states");
  publish("workflow.retry_policy", config.workflow.retry_policy, "max_attempts", "initial_delay_ms", "backoff_factor");
  publish("vision", config.vision, "provider", "model", "max_image_size_mb", "timeout_ms");
  publish("dashboard", config.dashboard, "enabled", "port", "auth_mode");
  publish("discovery", config.discovery, "local_dirs", "remote_manifests", "allow_unsigned");
  process.env.QLING_DISCOVERY_REQUIRE_SIGNATURE = String(config.discovery.require_signature ?? false);
  process.env.QLING_DISCOVERY_TRUSTED_KEYS = JSON.stringify(config.discovery.trusted_keys ?? {});
  publish("mcp", config.mcp, "servers", "connection_timeout_ms", "call_timeout_ms");
  process.env.QLING_MCP_TOOL_EXPOSURE = config.mcp.tool_exposure ?? "eager";
  process.env.QLING_MCP_MAX_OUTPUT_BYTES = String(config.mcp.max_output_bytes ?? 20 * 1024);
  publish("metrics", config.metrics, "enabled", "dir", "flush_interval_ms", "retention_days");
  const otel = config.metrics.otel;
  process.env.QLING_METRICS_OTEL_ENABLED = String(otel?.enabled ?? false);
  process.env.QLING_METRICS_OTEL_TIMEOUT_MS = String(otel?.timeout_ms ?? 3000);
  process.env.QLING_METRICS_OTEL_BATCH_DELAY_MS = String(otel?.batch_delay_ms ?? 250);
  if (otel?.endpoint) process.env.QLING_METRICS_OTEL_ENDPOINT = otel.endpoint;
  else delete process.env.QLING_METRICS_OTEL_ENDPOINT;
  publish("channel", config.channels, "default");
  publish("channel.telegram", config.channels.telegram, "token", "poll_interval_ms", "allowed_chat_ids", "allowed_user_ids");
  publish("channel.slack", config.channels.slack, "bot_token", "app_token", "channel_ids", "allowed_user_ids", "poll_interval_ms");
  publish("channel.feishu_ws", config.channels.feishu_ws, "app_id", "app_secret", "domain", "allowed_operator_ids");
  publish("agents.isolation", config.agents.isolation, "mode", "require_git", "non_git_policy");
}

const compactionKeys = ["compaction_trigger_ratio", "compaction_min_summary_chars", "compaction_max_attempts"] as const;

export function guardConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GuardConfig {
  const defaults = buildDefaultConfig().guard;
  const parseEnvBool = (raw: string | undefined, fb: boolean): boolean =>
    raw === undefined ? fb : Boolean(parseEnvValue(raw, fb));
  const parseEnvNum = (raw: string | undefined, fb: number): number =>
    raw === undefined ? fb : (parseEnvValue(raw, fb) as number);
  const parseEnvArr = (raw: string | undefined, fb: string[]): string[] =>
    raw === undefined ? fb : (parseEnvValue(raw, fb) as string[]);

  return {
    enabled: parseEnvBool(env.QLING_GUARD_ENABLED, defaults.enabled),
    network: {
      url_fetch: {
        allowed_url_prefixes: parseEnvArr(
          env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES,
          defaults.network.url_fetch.allowed_url_prefixes
        ),
        deny_private_ips: parseEnvBool(
          env.QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS,
          defaults.network.url_fetch.deny_private_ips
        ),
        follow_redirects: parseEnvBool(
          env.QLING_GUARD_NETWORK_URL_FETCH_FOLLOW_REDIRECTS,
          defaults.network.url_fetch.follow_redirects
        ),
      },
    },
    redaction: {
      enabled: parseEnvBool(env.QLING_GUARD_REDACTION_ENABLED, defaults.redaction.enabled),
      patterns: parseEnvArr(env.QLING_GUARD_REDACTION_PATTERNS, defaults.redaction.patterns),
    },
    audit: {
      jsonl_path: env.QLING_GUARD_AUDIT_JSONL_PATH ?? defaults.audit.jsonl_path,
    },
    rate_limit: {
      enabled: parseEnvBool(env.QLING_GUARD_RATE_LIMIT_ENABLED, defaults.rate_limit.enabled),
      max_per_minute: parseEnvNum(env.QLING_GUARD_RATE_LIMIT_MAX_PER_MINUTE, defaults.rate_limit.max_per_minute),
    },
    content_filter: {
      enabled: parseEnvBool(env.QLING_GUARD_CONTENT_FILTER_ENABLED, defaults.content_filter.enabled),
      pii_detection: parseEnvBool(env.QLING_GUARD_CONTENT_FILTER_PII, defaults.content_filter.pii_detection),
      injection_detection: parseEnvBool(env.QLING_GUARD_CONTENT_FILTER_INJECTION, defaults.content_filter.injection_detection),
      custom_patterns: parseEnvArr(env.QLING_GUARD_CONTENT_FILTER_CUSTOM, defaults.content_filter.custom_patterns),
    },
    permissions: {
      default: resolvePermissionMode(
        env.QLING_GUARD_PERMISSIONS_DEFAULT ?? env.QLING_PERMISSIONS_MODE,
        defaults.permissions.default
      ),
      rules: parsePermissionRules(env.QLING_GUARD_PERMISSIONS_RULES, defaults.permissions.rules),
    },
  };
}

/** Project and ad-hoc config files cannot opt the process into trusting every workspace. */
function configRequestsTrustAll(value: Partial<QlingConfig>): boolean {
  const flag = (value.trust as { all_workspaces?: unknown } | undefined)?.all_workspaces;
  if (flag === true || flag === 1) return true;
  return typeof flag === "string" && /^(1|true|yes|on)$/i.test(flag.trim());
}

function resolveConfigPath(input?: string): string | undefined {
  if (input && input.trim()) {
    return path.resolve(input.trim());
  }
  const candidates = ["qling.config.yaml", "qling.config.yml", "qling.config.json"];
  for (const p of candidates) {
    const abs = path.resolve(process.cwd(), p);
    if (existsSync(abs)) return abs;
  }
  return undefined;
}

function parseConfigByExt(filePath: string, raw: string): unknown {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") {
    return YAML.parse(raw) ?? {};
  }
  return JSON.parse(raw);
}

export function isSensitiveEnvTemplateName(name: string): boolean {
  return /API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i.test(name);
}

function expandEnvTemplate(
  raw: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
  options: { allowSensitive?: boolean } = {},
): string {
  return raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => {
    if (!options.allowSensitive && isSensitiveEnvTemplateName(name)) {
      warnings.push(`Blocked sensitive env template variable in project config: ${name}`);
      return "";
    }
    const val = env[name];
    if (val === undefined) {
      warnings.push(`Missing env variable in config template: ${name}`);
      return "";
    }
    return val;
  });
}

function buildEnvConfig(env: NodeJS.ProcessEnv, defaults: QlingConfig): Partial<QlingConfig> {
  const flatDefaults = flattenObject(defaults);
  const acc: Record<string, unknown> = {};
  for (const [key, defaultValue] of Object.entries(flatDefaults)) {
    const envName = toQlingEnvName(key);
    const raw = env[envName];
    if (raw === undefined) continue;
    setByPath(acc, key, parseEnvValue(raw, defaultValue));
  }

  applyLegacyRuntimeEnvAliases(acc, env);
  if (!env.QLING_RUNTIME_CODE_RUNTIME && /^(auto|native|wsl)$/.test(env.QLING_CODE_RUNTIME ?? "")) {
    setByPath(acc, "runtime.code_runtime", env.QLING_CODE_RUNTIME);
  }
  for (const key of compactionKeys) {
    const raw = env[toQlingEnvName(key)];
    const field = "context." + key;
    if (raw !== undefined && env[toQlingEnvName(field)] === undefined) {
      setByPath(acc, field, parseEnvValue(raw, defaults.context[key]));
    }
  }
  if (env.QLING_PERMISSIONS_MODE !== undefined) {
    setByPath(
      acc,
      "guard.permissions.default",
      resolvePermissionMode(env.QLING_PERMISSIONS_MODE, defaults.guard.permissions.default)
    );
  }
  if (env.QLING_GUARD_CONTENT_FILTER_CUSTOM !== undefined) {
    setByPath(
      acc,
      "guard.content_filter.custom_patterns",
      parseEnvValue(
        env.QLING_GUARD_CONTENT_FILTER_CUSTOM,
        defaults.guard.content_filter.custom_patterns
      )
    );
  }
  return acc as Partial<QlingConfig>;
}

function applyLegacyRuntimeEnvAliases(acc: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  if (env.QLING_WORKSPACE_DIR !== undefined) {
    setByPath(acc, "runtime.workspace_dir", env.QLING_WORKSPACE_DIR);
  }
  if (env.QLING_FILE_CACHE_DIR !== undefined) {
    setByPath(acc, "runtime.file_cache_dir", env.QLING_FILE_CACHE_DIR);
  }
  if (env.QLING_FILE_STATE_DIR !== undefined) {
    setByPath(acc, "runtime.file_state_dir", env.QLING_FILE_STATE_DIR);
  }
}

function toQlingEnvName(keyPath: string): string {
  return `QLING_${keyPath.replace(/[.-]/g, "_").toUpperCase()}`;
}

function parseEnvValue(raw: string, defaultValue: unknown): unknown {
  if (typeof defaultValue === "boolean") {
    return /^(1|true|yes|on)$/i.test(raw.trim());
  }
  if (typeof defaultValue === "number") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : defaultValue;
  }
  if (Array.isArray(defaultValue)) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : defaultValue;
      } catch {
        return defaultValue;
      }
    }
    return trimmed
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  if (typeof defaultValue === "object" && defaultValue !== null) {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null ? parsed : defaultValue;
    } catch {
      return defaultValue;
    }
  }
  return raw;
}

function parsePermissionRules(
  raw: string | undefined,
  fallback: Array<{ tool_pattern: string; decision: "allow" | "deny" | "ask"; reason?: string; arg_pattern?: string }>
): Array<{ tool_pattern: string; decision: "allow" | "deny" | "ask"; reason?: string; arg_pattern?: string }> {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const out: Array<{ tool_pattern: string; decision: "allow" | "deny" | "ask"; reason?: string; arg_pattern?: string }> = [];
      for (const r of parsed) {
        if (!r || typeof r !== "object") continue;
        if (typeof r.tool_pattern !== "string" || !r.tool_pattern.trim()) continue;
        // 安全默认（CWE-1188）：缺省/非法 decision 解析为 deny，而不是丢弃后落到默认 mode
        const decision: "allow" | "deny" | "ask" =
          r.decision === "allow" || r.decision === "ask" || r.decision === "deny"
            ? r.decision
            : "deny";
        const rule: { tool_pattern: string; decision: "allow" | "deny" | "ask"; reason?: string; arg_pattern?: string } = {
          tool_pattern: r.tool_pattern,
          decision,
        };
        if (typeof r.reason === "string" && r.reason.trim()) rule.reason = r.reason;
        if (typeof r.arg_pattern === "string" && r.arg_pattern.trim()) {
          rule.arg_pattern = r.arg_pattern;
        }
        out.push(rule);
      }
      return out;
    }
  } catch {
    // ignore
  }
  return fallback;
}

function resolvePermissionMode(
  raw: string | undefined,
  fallback: "allow" | "deny" | "ask"
): "allow" | "deny" | "ask" {
  if (!raw) return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "allow" || normalized === "deny" || normalized === "ask") {
    return normalized;
  }
  return fallback;
}

function applyPermissionModeCompat(config: QlingConfig): void {
  const raw = (config as any)?.permissions?.mode;
  const mapped = resolvePermissionMode(raw, config.guard.permissions.default);
  config.guard.permissions.default = mapped;
}

function normalizeAgentsIsolationConfig(config: QlingConfig): void {
  const defaults = buildDefaultConfig().agents.isolation;
  const isolation = (config as any)?.agents?.isolation ?? {};
  const modeRaw = String(isolation.mode ?? defaults.mode).toLowerCase();
  const nonGitPolicyRaw = String(isolation.non_git_policy ?? defaults.non_git_policy).toLowerCase();

  config.agents = config.agents ?? ({ isolation: defaults } as QlingConfig["agents"]);
  config.agents.isolation.mode = modeRaw === "off" ? "off" : "worktree";
  config.agents.isolation.require_git =
    typeof isolation.require_git === "boolean" ? isolation.require_git : defaults.require_git;
  config.agents.isolation.non_git_policy =
    nonGitPolicyRaw === "deny" || nonGitPolicyRaw === "off" ? (nonGitPolicyRaw as "deny" | "off") : "warn";
}

function normalizeVisionConfig(config: QlingConfig): void {
  const defaults = buildDefaultConfig().vision;
  const vision = config.vision ?? ({ ...defaults } as VisionConfig);
  const provider = String(vision.provider ?? defaults.provider).trim().toLowerCase() || "deepseek";
  const rawModel = String(vision.model ?? "").trim();
  const migrated = rawModel ? (lookupRetiredModel(rawModel) ?? rawModel) : "";
  const isLegacyOpenAiDefault =
    migrated.toLowerCase() === "gpt-4o" ||
    migrated.toLowerCase() === "gpt-4o-mini" ||
    migrated.toLowerCase() === "gpt-4-vision-preview";
  const model =
    provider === "deepseek"
      ? !migrated || isLegacyOpenAiDefault
        ? "deepseek-flash"
        : migrated
      : migrated || getProviderPreset(provider)?.model || "deepseek-flash";

  config.vision = {
    provider,
    model,
    max_image_size_mb:
      typeof vision.max_image_size_mb === "number" && vision.max_image_size_mb > 0
        ? vision.max_image_size_mb
        : defaults.max_image_size_mb,
    timeout_ms:
      typeof vision.timeout_ms === "number" && vision.timeout_ms > 0
        ? vision.timeout_ms
        : defaults.timeout_ms,
  };
}

function applyCliOverrides(config: QlingConfig, cli: CliGlobalOptions): QlingConfig {
  const next = deepClone(config);
  if (cli.workspaceDir) next.runtime.workspace_dir = path.resolve(cli.workspaceDir);
  if (cli.noWorkspace) next.runtime.workspace_dir = null;
  if (cli.fileCacheDir) next.runtime.file_cache_dir = path.resolve(cli.fileCacheDir);
  if (cli.fileStateDir) next.runtime.file_state_dir = path.resolve(cli.fileStateDir);
  if (cli.codeRuntime) next.runtime.code_runtime = cli.codeRuntime;
  if (cli.inspectPrompt !== undefined) next.logging.inspect_prompt = cli.inspectPrompt;
  if (cli.inspectRequest !== undefined) next.logging.inspect_request = cli.inspectRequest;
  if (cli.logFormat) next.logging.format = cli.logFormat;
  if (cli.logLevel) next.logging.level = cli.logLevel;
  if (cli.model) next.llm.model = cli.model;
  if (cli.provider) next.llm.provider = cli.provider;
  if (cli.endpoint) next.llm.endpoint = cli.endpoint;
  if (cli.apiKey) next.llm.api_key = cli.apiKey;
  return next;
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const rel = path.relative(normRoot, normTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeRuntimeRoots(config: QlingConfig, preserveExplicitCacheDir = false): void {
  config.runtime.file_state_dir = path.resolve(config.runtime.file_state_dir);
  config.runtime.file_cache_dir = path.resolve(config.runtime.file_cache_dir);
  if (config.runtime.workspace_dir) {
    config.runtime.workspace_dir = path.resolve(config.runtime.workspace_dir);
  }
  if (!preserveExplicitCacheDir && !isPathInsideDir(config.runtime.file_cache_dir, config.runtime.file_state_dir)) {
    config.runtime.file_cache_dir = path.join(config.runtime.file_state_dir, "cache");
  }
}

function flattenObject(input: unknown, parent = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    if (parent) out[parent] = input;
    return out;
  }
  const obj = input as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    const key = parent ? `${parent}.${k}` : k;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      flattenObject(v, key, out);
    } else {
      out[key] = v;
    }
  }
  return out;
}

function setByPath(target: Record<string, unknown>, keyPath: string, value: unknown): void {
  const parts = keyPath.split(".");
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (typeof cur[p] !== "object" || cur[p] === null || Array.isArray(cur[p])) {
      cur[p] = {};
    }
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function deepMerge<T>(base: T, override: Partial<T>): T {
  if (override === undefined || override === null) return deepClone(base);
  if (typeof base !== "object" || base === null) return deepClone(override as T);
  if (typeof override !== "object" || override === null) return deepClone(override as T);
  if (Array.isArray(base) || Array.isArray(override)) return deepClone(override as T);

  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    if (v === undefined) continue;
    const cur = out[k];
    if (
      typeof cur === "object" &&
      cur !== null &&
      !Array.isArray(cur) &&
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v)
    ) {
      out[k] = deepMerge(cur, v as Record<string, unknown>);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out as T;
}

/* ===== Runtime Secret Scanner (20260617) ===== */

const SECRET_VAR_NAME_REGEXES = [
  /API_KEY$/i,
  /^API_KEY$/i,
  /TOKEN$/i,
  /SECRET$/i,
  /AUTH_TOKEN$/i,
  /ACCESS_KEY$/i,
  /PRIVATE_KEY$/i,
];

export interface EnvSecretHit {
  file: string;
  varName: string;
}

/**
 * Pure scanner for a single .env file content.
 * Returns only varName + file. NEVER includes or logs the secret value.
 */
export function scanDotEnvContent(filePath: string, content: string): EnvSecretHit[] {
  const hits: EnvSecretHit[] = [];
  const lines = content.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const varName = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim();
    if (!value) continue;

    const looksLikeSecret = SECRET_VAR_NAME_REGEXES.some((re) => re.test(varName));
    if (looksLikeSecret) {
      hits.push({ file: filePath, varName });
    }
  }
  return hits;
}

/**
 * Scan common runtime locations for plaintext secrets in .env files.
 * Locations: ~/.qling/.env and process.cwd()/.env
 * Only reports hits; never emits values.
 */
/** 参与密钥扫描的 env 文件名（相对目录） */
export const SECRET_ENV_FILENAMES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  ".env.development.local",
  ".env.production.local",
];

export function listSecretScanCandidatePaths(
  cwd: string = process.cwd(),
  stateDir?: string
): string[] {
  const home = os.homedir();
  const qlingDir = stateDir || path.join(home, ".qling");
  const paths: string[] = [path.join(qlingDir, ".env")];
  for (const name of SECRET_ENV_FILENAMES) {
    paths.push(path.join(cwd, name));
  }
  // 去重
  return Array.from(new Set(paths.map((p) => path.resolve(p))));
}

export async function scanRuntimeDotEnvSecrets(stateDir?: string): Promise<EnvSecretHit[]> {
  const { readFile } = await import("fs/promises");
  const hits: EnvSecretHit[] = [];
  const candidates = listSecretScanCandidatePaths(process.cwd(), stateDir);

  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const content = await readFile(p, "utf8");
        hits.push(...scanDotEnvContent(p, content));
      }
    } catch {
      // best-effort scanner, ignore unreadable files
    }
  }
  return hits;
}
