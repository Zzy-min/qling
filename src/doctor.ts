import { existsSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";
import type { SlashCommandContext } from "./slash-context.js";
import { resolveGitBranch } from "./statusline.js";
import { sanitizeEndpoint } from "./config-report.js";
import { buildLocalMcpReport } from "./mcp-report.js";
import { guardConfigFromEnv, scanRuntimeDotEnvSecrets, type EnvSecretHit } from "./config.js";
import { buildLocalHooksReport } from "./hooks-report.js";
import { getLocalizedText } from "./i18n/index.js";
import { resolveOtelExportConfig } from "./metrics/otel-config.js";
import { resolveDefaultCuaDriverPath } from "./computer-use/driver.js";
import { stripTerminalEscapes } from "./ui-semantics.js";

const t = getLocalizedText();

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  summary: Record<DoctorStatus, number>;
  recommendations: string[];
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  gitBranch?: (workspaceDir?: string) => string | null;
  nodeVersion?: string;
  daemonProbe?: () => Promise<{ ok: boolean; detail: string }>;
  /** 注入 Ollama 探测结果；未提供时探测本机 loopback */
  ollamaProbe?: () => Promise<{ ok: boolean; detail: string }>;
}

const DEFAULT_STATE_DIR = join(homedir(), ".qling");
const DEFAULT_DAEMON_HEALTH_URL = "http://127.0.0.1:39871/health";

function summarize(checks: DoctorCheck[]): Record<DoctorStatus, number> {
  return checks.reduce<Record<DoctorStatus, number>>(
    (acc, check) => ({ ...acc, [check.status]: acc[check.status] + 1 }),
    { pass: 0, warn: 0, fail: 0 }
  );
}

function checkLocalPath(id: string, label: string, path: string, exists: (path: string) => boolean): DoctorCheck {
  const resolved = resolve(path);
  const t = getLocalizedText();
  return exists(resolved)
    ? { id, label, status: "pass", detail: resolved }
    : { id, label, status: "warn", detail: `${resolved} ${t.doctor ? "不存在；首次运行或迁移前可能需要初始化。" : ""}` };
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

function envText(env: DoctorOptions["env"], name: string): string {
  const value = env?.[name];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function envNumber(env: DoctorOptions["env"], name: string): number {
  const value = Number(envText(env, name));
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function boolText(value: boolean): "on" | "off" {
  return value ? "on" : "off";
}

function envFlagOn(env: DoctorOptions["env"], name: string): boolean {
  const raw = envText(env, name).toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/** Phase 3 可选能力开关（informational） */
export function buildPhase3FeatureChecks(env: DoctorOptions["env"] = process.env): DoctorCheck[] {
  const browserAct = envFlagOn(env, "QLING_BROWSER_ACT");
  const parallel = envFlagOn(env, "QLING_SUBTASK_PARALLEL");
  const missionNotify = envText(env, "QLING_MISSION_NOTIFY").toLowerCase();
  const notifyOn = !(missionNotify === "off" || missionNotify === "0" || missionNotify === "false");
  const logMode = envText(env, "QLING_MISSION_NOTIFY_LOGS") || "milestone";
  const style = envText(env, "QLING_MISSION_NOTIFY_STYLE") || "rich";
  const hasTg = Boolean(envText(env, "QLING_CHANNEL_TELEGRAM_TOKEN"));
  const hasSlack = Boolean(envText(env, "QLING_CHANNEL_SLACK_BOT_TOKEN"));

  return [
    {
      id: "phase3_browser_act",
      label: "phase3:browser_act",
      status: browserAct ? "pass" : "warn",
      detail: browserAct
        ? "QLING_BROWSER_ACT=on（交互浏览已启用）"
        : "默认关闭；启用设 QLING_BROWSER_ACT=1，见 docs/web-routing.md",
    },
    {
      id: "phase3_subtask_parallel",
      label: "phase3:subtask_parallel",
      status: parallel ? "pass" : "warn",
      detail: parallel
        ? "QLING_SUBTASK_PARALLEL=on（explore 并行已启用）"
        : "默认关闭；启用设 QLING_SUBTASK_PARALLEL=1",
    },
    {
      id: "phase3_mission_notify",
      label: "phase3:mission_notify",
      status: notifyOn && (hasTg || hasSlack) ? "pass" : notifyOn ? "warn" : "pass",
      detail: `notify=${notifyOn ? "on" : "off"} style=${style} logs=${logMode} telegram=${hasTg ? "token" : "none"} slack=${hasSlack ? "token" : "none"}`,
    },
    {
      id: "phase4_lsp",
      label: "phase4:lsp",
      status: envFlagOn(env, "QLING_LSP") ? "pass" : "warn",
      detail: envFlagOn(env, "QLING_LSP")
        ? "QLING_LSP=on（TS LanguageService 语义查询已启用）"
        : "默认关闭；启用设 QLING_LSP=1（需 typescript 包）",
    },
  ];
}

/** Phase 5 韧性 / 验证管线（informational） */
export function buildPhase5FeatureChecks(
  env: DoctorOptions["env"] = process.env,
  options: {
    exists?: (path: string) => boolean;
    stateDir?: string;
    verificationStagesSummary?: string;
  } = {}
): DoctorCheck[] {
  const exists = options.exists ?? existsSync;
  const stateDir = options.stateDir || envText(env, "QLING_FILE_STATE_DIR") || DEFAULT_STATE_DIR;
  const runsDir = join(stateDir, "runs");
  const sameFp = envNumber(env, "QLING_RECOVERY_SAME_FINGERPRINT_LIMIT") || 2;
  const strategyBudget = envNumber(env, "QLING_RECOVERY_STRATEGY_LIMIT") || 4;
  const stagesSummary =
    options.verificationStagesSummary ||
    summarizeEnvVerificationStages(env);
  const verifyLlm = envFlagOn(env, "QLING_VERIFY_LLM");

  return [
    {
      id: "phase5_recovery_budget",
      label: "phase5:recovery_budget",
      status: "pass",
      detail: `same_fingerprint_limit=${sameFp} strategy_attempt_limit=${strategyBudget}（硬停: 审批/沙箱/重复动作）`,
    },
    {
      id: "phase5_run_traces",
      label: "phase5:run_traces",
      status: exists(runsDir) ? "pass" : "warn",
      detail: exists(runsDir)
        ? `trace_dir=${resolve(runsDir)}（脱敏 JSONL，30 天 / 50 MiB）`
        : `trace_dir=${resolve(runsDir)} 尚未创建；首次失败恢复后生成`,
    },
    {
      id: "phase5_verifier_stages",
      label: "phase5:verifier_stages",
      status: stagesSummary.startsWith("none") ? "warn" : "pass",
      detail: stagesSummary,
    },
    {
      id: "phase5_verify_llm_advisory",
      label: "phase5:verify_llm_advisory",
      status: verifyLlm ? "warn" : "pass",
      detail: verifyLlm
        ? "QLING_VERIFY_LLM=on（deprecated VerificationAgent LLM 旁路；不驱动恢复）"
        : "默认规则旁路；恢复闭环仅 StagedVerifier",
    },
  ];
}

function summarizeEnvVerificationStages(env: DoctorOptions["env"]): string {
  // Lazy import avoidance: inline minimal summary for doctor without agent loop
  const parts: string[] = [];
  const stages = envText(env, "QLING_VERIFY_STAGES");
  if (stages) parts.push(`QLING_VERIFY_STAGES set`);
  if (envText(env, "QLING_VERIFY_TYPECHECK_CMD")) parts.push("typecheck");
  if (envText(env, "QLING_VERIFY_TEST_CMD")) parts.push("test");
  if (envText(env, "QLING_VERIFY_FULL_CMD")) parts.push("full_gate");
  if (parts.length === 0) {
    return "none（可设 /verify set 或 QLING_VERIFY_TYPECHECK_CMD / QLING_VERIFY_TEST_CMD / QLING_VERIFY_STAGES）";
  }
  return parts.join(" + ");
}

function buildConfigCheck(env: DoctorOptions["env"]): DoctorCheck {
  const provider = envText(env, "QLING_LLM_PROVIDER") || "unset";
  const model = envText(env, "QLING_LLM_MODEL") || "unset";
  const endpoint = sanitizeEndpoint(envText(env, "QLING_LLM_ENDPOINT"));
  const apiKeyStatus = envText(env, "QLING_LLM_API_KEY") ? "set(redacted)" : "missing";

  return {
    id: "config",
    label: "config",
    status: apiKeyStatus === "missing" ? "warn" : "pass",
    detail: `provider=${provider} model=${model} endpoint=${endpoint} api_key=${apiKeyStatus}`,
  };
}

export function buildEnvHarmonyCheck(env: DoctorOptions["env"] = process.env): DoctorCheck {
  const issues: string[] = [];
  const provider = envText(env, "QLING_LLM_PROVIDER").toLowerCase();
  const model = envText(env, "QLING_LLM_MODEL").toLowerCase();
  if (
    (provider === "mistral" && model.startsWith("deepseek")) ||
    (provider === "deepseek" && (model.startsWith("mistral") || model.startsWith("claude-") || model.startsWith("gpt-"))) ||
    (provider === "openai" && (model.startsWith("deepseek-") || model.startsWith("claude-"))) ||
    (provider === "anthropic" && (model.startsWith("deepseek-") || model.startsWith("gpt-")))
  ) {
    issues.push(`provider(${provider})/model(${model}) 可能跨厂商冲突`);
  }

  const hasProxy = Boolean(envText(env, "HTTP_PROXY") || envText(env, "HTTPS_PROXY") || envText(env, "ALL_PROXY"));
  const nodeUseProxy = envText(env, "NODE_USE_ENV_PROXY");
  if (hasProxy && nodeUseProxy === "0") {
    issues.push("检测到 HTTP(S)_PROXY 与 NODE_USE_ENV_PROXY=0 同时存在（fetch 与 axios 代理行为可能不一致）");
  }

  return {
    id: "env_harmony",
    label: "env:harmony",
    status: issues.length > 0 ? "warn" : "pass",
    detail: issues.length > 0 ? issues.join("；") : "provider/model 与代理环境变量一致",
  };
}

export function buildComputerUseDoctorCheck(env: DoctorOptions["env"] = process.env): DoctorCheck {
  const driverPath = resolveDefaultCuaDriverPath(env as NodeJS.ProcessEnv);
  const flagOn = envFlagOn(env, "QLING_FEATURES_COMPUTER_USE");
  if (driverPath && flagOn) {
    return {
      id: "computer_use",
      label: "computer_use",
      status: "pass",
      detail: `enabled=on driver=${driverPath}`,
    };
  }
  if (driverPath) {
    return {
      id: "computer_use",
      label: "computer_use",
      status: "pass",
      detail: `driver=${driverPath}（Desktop 自动启用；CLI 可设 QLING_FEATURES_COMPUTER_USE=true）`,
    };
  }
  return {
    id: "computer_use",
    label: "computer_use",
    status: flagOn ? "warn" : "pass",
    detail: flagOn
      ? "QLING_FEATURES_COMPUTER_USE=on 但未检测到本机 cua-driver 可执行文件"
      : "未安装可选 cua-driver（桌面观察按需启用）",
  };
}

async function buildSecretsCheck(): Promise<DoctorCheck> {
  const hits: EnvSecretHit[] = await scanRuntimeDotEnvSecrets();
  if (hits.length === 0) {
    return {
      id: "secrets",
      label: "secrets",
      status: "pass",
      detail: "未在 ~/.qling/.env 或项目 .env 发现明文密钥变量",
    };
  }
  // Group by file, list only var names
  const byFile = new Map<string, string[]>();
  for (const h of hits) {
    if (!byFile.has(h.file)) byFile.set(h.file, []);
    byFile.get(h.file)!.push(h.varName);
  }
  const details = Array.from(byFile.entries())
    .map(([f, vars]) => `${f} → ${vars.join(", ")}`)
    .join(" | ");
  return {
    id: "secrets",
    label: "secrets",
    status: "warn",
    detail: `检测到明文密钥变量（仅列出变量名）: ${details}`,
  };
}

function buildRecommendations(checks: DoctorCheck[], env: DoctorOptions["env"] = process.env): string[] {
  const recommendations: string[] = [];
  const byId = new Map(checks.map((check) => [check.id, check]));

  if (byId.get("env_harmony")?.status === "warn") {
    recommendations.push(
      "- 环境一致性提醒：请检查系统环境变量与 `~/.qling/.env` 中的 `QLING_LLM_PROVIDER` / `QLING_LLM_MODEL` 及 `HTTP(S)_PROXY` / `NODE_USE_ENV_PROXY` 是否冲突。"
    );
  }

  if (byId.get("phase5_verifier_stages")?.status === "warn") {
    recommendations.push(
      "- 写操作恢复验证：`/verify set \"npm test\"` 或设置 `QLING_VERIFY_TYPECHECK_CMD` / `QLING_VERIFY_TEST_CMD`。"
    );
  }

  if (byId.get("config")?.status === "warn") {
    const text = getLocalizedText();
    recommendations.push("- 新用户优先运行 `qling bootstrap` 完成本机初始化检查。");
    recommendations.push("- 运行 `qling setup` 配置本地 Provider / Model / Endpoint。");
    recommendations.push(`- ${text.boundaries.setupSecret}`);
    recommendations.push(`  ${text.setup.windowsEnvExample}`);
  }

  const stateDir = byId.get("state_dir");
  const cacheDir = byId.get("cache_dir");
  if (stateDir?.status === "warn" || cacheDir?.status === "warn") {
    recommendations.push("- 首次运行会初始化本地数据目录；如需预先创建，可检查 `qling storage` 输出的路径。");
  }

  if (byId.get("daemon")?.status === "warn") {
    recommendations.push("- 如需后台任务或使命附着，运行 `qling daemon start` 后再执行 `qling doctor`。");
  }

  if (byId.get("git")?.status === "warn") {
    recommendations.push("- 在 Git 仓库内运行可获得更完整的分支和工作区诊断。");
  }

  if (byId.get("secrets")?.status === "warn") {
    recommendations.push("- 检测到运行时 .env 中的明文 API key/secret。");
    recommendations.push("  立即在 Provider 控制台轮换密钥。");
    recommendations.push("  将密钥迁移到系统用户环境变量（推荐）或安全的 secret store，删除 .env 中的对应行。");
    recommendations.push("  运行 `qling doctor` 再次确认。");
  }

  if (byId.get("ollama")?.status === "warn") {
    recommendations.push("- 本机未检测到 Ollama。若要用本地模型：安装并启动 Ollama，然后 `/model use ollama` 或 `qling setup` 选本地部署。");
    recommendations.push("  默认探测 http://127.0.0.1:11434 ；可用环境变量 QLING_OLLAMA_URL 覆盖。");
  }
  if (byId.get("ollama")?.status === "pass") {
    recommendations.push("- 已检测到本机 Ollama。可用 `/model use ollama` 切换到本地模型（无需 API key）。");
  }
  if (byId.get("otel")?.status === "warn") {
    recommendations.push("- OTEL 尚未安全启用：检查 metadata-only 双重确认和无凭据、无 query/hash 的 OTLP trace endpoint。");
  }

  const hasTelegram = Boolean(envText(env, "QLING_CHANNEL_TELEGRAM_TOKEN"));
  const hasSlack = Boolean(envText(env, "QLING_CHANNEL_SLACK_BOT_TOKEN"));
  const hasFeishu = Boolean(envText(env, "QLING_CHANNEL_FEISHU_APP_ID"));
  if (hasTelegram) {
    recommendations.push("- Telegram 已配置。使用 /connect telegram test 或 doctor 验证。");
  }
  if (hasSlack) {
    recommendations.push("- Slack 已配置。使用 /connect slack test 验证。");
  }
  if (hasTelegram || hasSlack || hasFeishu) {
    recommendations.push("  常见失败: token 无效/权限不足/网络。运行 /connect <平台> guide 获取向导。");
  }
  if (!hasTelegram && !hasSlack && !hasFeishu) {
    recommendations.push("- 未配置国内 IM 连接器。使用 /connect telegram guide 等获取中文准备向导。");
    recommendations.push("  优先完善 Telegram/Slack，Feishu/DingTalk/WeChat 规划中。");
  }
  recommendations.push("- 敏感 token: 绝不写入 .env，复用 scanner + doctor 警告。");

  return recommendations;
}

function buildMcpCheck(env: DoctorOptions["env"]): DoctorCheck {
  const report = buildLocalMcpReport(
    {
      servers: {},
      connection_timeout_ms: envNumber(env, "QLING_MCP_CONNECTION_TIMEOUT_MS"),
      call_timeout_ms: envNumber(env, "QLING_MCP_CALL_TIMEOUT_MS"),
    },
    env as Record<string, string | undefined>
  );

  return {
    id: "mcp",
    label: "MCP",
    status: "pass",
    detail: `enabled=${report.enabled}/${report.total} expose=${envText(env, "QLING_MCP_TOOL_EXPOSURE") || "eager"} output<=${envNumber(env, "QLING_MCP_MAX_OUTPUT_BYTES") || 20480}B connect=${report.connectionTimeoutMs}ms call=${report.callTimeoutMs}ms`,
  };
}

function buildHooksCheck(env: DoctorOptions["env"]): DoctorCheck {
  const report = buildLocalHooksReport(guardConfigFromEnv(env as NodeJS.ProcessEnv));

  return {
    id: "hooks",
    label: "hooks",
    status: report.guardEnabled ? "pass" : "warn",
    detail: `guard=${boolText(report.guardEnabled)} json_lifecycle=${boolText(envText(env, "QLING_JSON_HOOKS_ENABLED").toLowerCase() === "true")} permission=${report.permissionDefault} rules=${report.permissionRuleCount} rate_limit=${boolText(report.rateLimitEnabled)}(${report.rateLimitMaxPerMinute}/min) content_filter=${boolText(report.contentFilterEnabled)} custom=${report.customContentPatternCount}`,
  };
}

export function buildOtelCheck(env: DoctorOptions["env"] = process.env): DoctorCheck {
  const report = resolveOtelExportConfig(env ?? process.env);
  return {
    id: "otel",
    label: "OTEL metadata export",
    status: report.state === "enabled" || report.state === "off" ? "pass" : "warn",
    detail: `state=${report.state} endpoint=${report.displayEndpoint} metadata_only=true; ${report.reason}`,
  };
}

async function probeDaemon(env: DoctorOptions["env"]): Promise<{ ok: boolean; detail: string }> {
  const url = env?.QLING_DAEMON_HEALTH_URL ?? DEFAULT_DAEMON_HEALTH_URL;
  if (!isLoopbackUrl(url)) {
    return { ok: false, detail: "跳过：daemon health URL 不是本机 loopback。生产诊断不会访问公网。" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok
      ? { ok: true, detail: `${url} reachable` }
      : { ok: false, detail: `${url} HTTP ${response.status}` };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434/api/tags";

async function probeOllama(env: DoctorOptions["env"]): Promise<{ ok: boolean; detail: string }> {
  const raw = envText(env, "QLING_OLLAMA_URL") || DEFAULT_OLLAMA_URL;
  let url = raw;
  try {
    const parsed = new URL(raw);
    // 允许用户只给 base；自动补 /api/tags
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = "/api/tags";
      url = parsed.toString();
    }
  } catch {
    return { ok: false, detail: `无效 QLING_OLLAMA_URL: ${raw}` };
  }

  if (!isLoopbackUrl(url)) {
    return { ok: false, detail: "跳过：Ollama URL 不是本机 loopback。doctor 不会探测公网。" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return { ok: false, detail: `${url} HTTP ${response.status}` };
    }
    let modelHint = "";
    try {
      const body = (await response.json()) as { models?: Array<{ name?: string }> };
      const names = (body.models ?? []).map((m) => m.name).filter(Boolean) as string[];
      if (names.length > 0) {
        modelHint = ` models=${names.slice(0, 5).join(",")}${names.length > 5 ? "…" : ""}`;
      } else {
        modelHint = " models=(empty — 可 ollama pull llama3)";
      }
    } catch {
      modelHint = "";
    }
    return { ok: true, detail: `${url} reachable${modelHint}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `unreachable: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function buildDoctorReport(
  context: SlashCommandContext,
  options: DoctorOptions = {}
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const gitBranch = options.gitBranch ?? resolveGitBranch;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const stateDir = env.QLING_FILE_STATE_DIR || join(homedir(), ".qling");
  const cacheDir = env.QLING_FILE_CACHE_DIR || join(stateDir, "cache");
  const workspaceDir = context.workspaceDir || (context.agentLoop as any).getWorkspaceDir?.() || process.cwd();
  const stats = typeof (context.agentLoop as any).getSessionStats === "function"
    ? await (context.agentLoop as any).getSessionStats()
    : { sessionId: (context.agentLoop as any).getSessionId?.() ?? "" };
  const permissionMode = typeof (context.agentLoop as any).getPermissionMode === "function"
    ? (context.agentLoop as any).getPermissionMode()
    : env.QLING_GUARD_PERMISSIONS_DEFAULT;
  const rawBranch = gitBranch(workspaceDir);
  const branch = rawBranch ? stripTerminalEscapes(rawBranch) : null;
  const daemon = options.daemonProbe ? await options.daemonProbe() : await probeDaemon(env);
  const ollama = options.ollamaProbe ? await options.ollamaProbe() : await probeOllama(env);
  const secretsCheck = await buildSecretsCheck();

  const checks: DoctorCheck[] = [
    {
      id: "node",
      label: "Node runtime",
      status: nodeVersion ? "pass" : "fail",
      detail: nodeVersion ? `v${nodeVersion}` : "无法读取 Node 版本。",
    },
    checkLocalPath("workspace", "workspace", workspaceDir, exists),
    {
      id: "git",
      label: "git",
      status: branch ? "pass" : "warn",
      detail: branch ? `branch=${branch}` : "当前 workspace 不是 git 仓库或无法读取分支。",
    },
    checkLocalPath("state_dir", "本地 state 目录", stateDir || DEFAULT_STATE_DIR, exists),
    checkLocalPath("cache_dir", "本地 cache 目录", cacheDir, exists),
    {
      id: "session",
      label: "session",
      status: stats.sessionId ? "pass" : "warn",
      detail: stats.sessionId ? `sessionId=${stats.sessionId}` : "当前会话尚无 session id。",
    },
    {
      id: "permission",
      label: "permission",
      status: permissionMode ? "pass" : "warn",
      detail: permissionMode ? `mode=${permissionMode}` : "未显式配置权限默认策略。",
    },
    buildConfigCheck(env),
    buildEnvHarmonyCheck(env),
    buildComputerUseDoctorCheck(env),
    secretsCheck,
    buildMcpCheck(env),
    buildHooksCheck(env),
    buildOtelCheck(env),
    // P4 connectors
    {
      id: "channel_telegram",
      label: "channel:telegram",
      status: !!env.QLING_CHANNEL_TELEGRAM_TOKEN ? "pass" : "warn",
      detail: env.QLING_CHANNEL_TELEGRAM_TOKEN ? "token 已设置" : "未设置 QLING_CHANNEL_TELEGRAM_TOKEN",
    },
    {
      id: "channel_slack",
      label: "channel:slack",
      status: !!env.QLING_CHANNEL_SLACK_BOT_TOKEN ? "pass" : "warn",
      detail: env.QLING_CHANNEL_SLACK_BOT_TOKEN ? "bot token 已设置" : "未设置 Slack token",
    },
    {
      id: "daemon",
      label: "qlingd",
      status: daemon.ok ? "pass" : "warn",
      detail: daemon.detail,
    },
    {
      id: "ollama",
      label: "ollama",
      status: ollama.ok ? "pass" : "warn",
      detail: ollama.detail,
    },
    ...buildPhase3FeatureChecks(env),
    ...buildPhase5FeatureChecks(env, {
      exists,
      stateDir,
      verificationStagesSummary:
        typeof (context.agentLoop as any)?.getVerificationStagesSummary === "function"
          ? (context.agentLoop as any).getVerificationStagesSummary()
          : undefined,
    }),
  ];

  return {
    checks,
    summary: summarize(checks),
    recommendations: buildRecommendations(checks, env),
  };
}

function icon(status: DoctorStatus): string {
  if (status === "pass") return "PASS";
  if (status === "warn") return "WARN";
  return "FAIL";
}

export function formatDoctorReport(report: DoctorReport): string[] {
  const t = getLocalizedText();
  const doctorTitle = t.doctor?.title || "Doctor - 本地环境诊断";
  const lines = [
    "",
    `🩺 ${t.product.name} ${doctorTitle}`,
    "-----------------------------------------",
    `${t.doctor?.summary || "诊断摘要"}: pass=${report.summary.pass} warn=${report.summary.warn} fail=${report.summary.fail}`,
  ];
  for (const check of report.checks) {
    lines.push(`[${icon(check.status)}] ${check.label}: ${check.detail}`);
  }
  if (report.recommendations.length > 0) {
    lines.push("");
    lines.push(t.doctor?.recommendations || "建议");
    lines.push(...report.recommendations);
  }
  lines.push("-----------------------------------------");
  lines.push("说明: Doctor 只读取本地状态与本机 loopback，不上传诊断数据。");
  lines.push("");
  return lines.map((line) => stripTerminalEscapes(line));
}
