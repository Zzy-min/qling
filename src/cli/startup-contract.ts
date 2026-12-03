import type { CliGlobalOptions } from "../config.js";
import { formatFocusedHelp } from "../help-topics.js";
import { formatLocalGuidancePanel } from "./guidance-panel.js";
import { getLocalizedText } from "../i18n/index.js";
import { formatCliVersion, getPackageVersion } from "../package-version.js";

export type CliMode = "help" | "version" | "run" | "chat" | "repl" | "workflow" | "memory" | "dashboard" | "desktop" | "discovery" | "setup" | "bootstrap" | "mission" | "daemon" | "agents" | "logs" | "doctor" | "status" | "storage" | "exports" | "sessions" | "checkpoint" | "tasks" | "goal" | "privacy" | "context" | "shortcuts" | "statusline" | "recap" | "permissions" | "config" | "mcp" | "hooks" | "trust" | "untrust" | "knowledge" | "connect" | "acp" | "gui-worker" | "models" | "login" | "logout" | "auth" | "import";

const KNOWN_MODES: CliMode[] = ["help", "version", "run", "chat", "repl", "workflow", "memory", "dashboard", "desktop", "discovery", "setup", "bootstrap", "mission", "daemon", "agents", "logs", "doctor", "status", "storage", "exports", "sessions", "checkpoint", "tasks", "goal", "privacy", "context", "shortcuts", "statusline", "recap", "permissions", "config", "mcp", "hooks", "trust", "untrust", "knowledge", "connect", "acp", "gui-worker", "models", "login", "logout", "auth", "import"];
const MANAGEMENT_MODES: CliMode[] = ["help", "version", "workflow", "memory", "dashboard", "desktop", "discovery", "setup", "bootstrap", "mission", "daemon", "agents", "logs", "doctor", "status", "storage", "exports", "sessions", "checkpoint", "tasks", "goal", "privacy", "context", "shortcuts", "statusline", "recap", "permissions", "config", "mcp", "hooks", "trust", "untrust", "knowledge", "connect", "acp", "gui-worker", "models", "login", "logout", "auth", "import"];
const TOP_LEVEL_MODE_ALIASES: Record<string, CliMode> = {
  "帮助": "help",
  "版本": "version",
  "启动": "bootstrap",
  "初始化": "bootstrap",
  "诊断": "doctor",
  "状态": "status",
  "存储": "storage",
  "导出列表": "exports",
  "会话列表": "sessions",
  "检查点": "checkpoint",
  "任务": "tasks",
  "目标": "goal",
  "隐私": "privacy",
  "上下文": "context",
  "快捷键": "shortcuts",
  "状态线": "statusline",
  "回顾": "recap",
  "权限": "permissions",
  "配置": "config",
  "MCP": "mcp",
  "外部工具": "mcp",
  "钩子": "hooks",
  "信任": "trust",
  "取消信任": "untrust",
  "记忆": "memory",
  "使命": "mission",
  "代理": "agents",
  "日志": "logs",
  "知识": "knowledge",
  "知识库": "knowledge",
  "kb": "knowledge",
  "rag": "knowledge",
  "连接": "connect",
  "connect": "connect",
  "连接器": "connect",
  "ACP": "acp",
  "模型": "models",
  "gui": "desktop",
  "桌面": "desktop",
  "导入": "import",
};

interface TopLevelCommandSuggestion {
  command: string;
  helpTopic: string;
  score: number;
}

interface TopLevelCommandCandidate {
  command: string;
  helpTopic: string;
  rank: number;
}

const TOP_LEVEL_COMMAND_SUGGESTION_THRESHOLD = 0.74;
const TOP_LEVEL_COMMAND_CANDIDATES: TopLevelCommandCandidate[] = [
  ...KNOWN_MODES.map((mode) => ({ command: mode, helpTopic: mode, rank: 0 })),
  ...Object.keys(TOP_LEVEL_MODE_ALIASES).map((alias) => ({
    command: alias,
    helpTopic: alias,
    rank: 1,
  })),
];

function resolveTopLevelMode(arg: string): CliMode | null {
  if ((KNOWN_MODES as string[]).includes(arg)) {
    return arg as CliMode;
  }
  return TOP_LEVEL_MODE_ALIASES[arg] ?? null;
}

function isManagementMode(mode: CliMode | null | undefined): boolean {
  return !!mode && MANAGEMENT_MODES.includes(mode);
}

function isHelpFlag(arg: string): boolean {
  return arg === "--help" || arg === "-h";
}

function isVersionFlag(arg: string): boolean {
  return arg === "--version" || arg === "-V" || arg === "-v";
}

/** 打印给 stdout 的版本行（qling/1.0.0） */
export function buildVersionText(binName = "qling"): string {
  return formatCliVersion(binName);
}

function resolveHelpTopicArgs(mode: CliMode | null, positional: string[]): string[] {
  if (mode && mode !== "help" && isManagementMode(mode)) {
    return [mode];
  }
  if (positional.length > 0) {
    return [positional.join(" ")];
  }
  return [];
}

function normalizeCommandName(value: string): string {
  return value.trim().replace(/^\/+/, "").toLowerCase();
}

function calculateEditDistance(sourceValue: string, targetValue: string): number {
  const source = Array.from(sourceValue);
  const target = Array.from(targetValue);
  const initialRow = Array.from({ length: target.length + 1 }, (_, index) => index);
  const finalRow = source.reduce(
    (previousRow, sourceChar, sourceIndex) =>
      target.reduce(
        (currentRow, targetChar, targetIndex) => [
          ...currentRow,
          Math.min(
            currentRow[targetIndex] + 1,
            previousRow[targetIndex + 1] + 1,
            previousRow[targetIndex] + (sourceChar === targetChar ? 0 : 1),
          ),
        ],
        [sourceIndex + 1],
      ),
    initialRow,
  );

  return finalRow[target.length];
}

function countCommandNameCharacters(value: string): number {
  return Array.from(value).length;
}

function scoreCommandCandidate(input: string, candidate: string): number {
  const normalizedInput = normalizeCommandName(input);
  const normalizedCandidate = normalizeCommandName(candidate);
  if (!normalizedInput || !normalizedCandidate) return 0;
  if (normalizedInput === normalizedCandidate) return 1;
  const inputLength = countCommandNameCharacters(normalizedInput);
  const candidateLength = countCommandNameCharacters(normalizedCandidate);
  const maxLength = Math.max(inputLength, candidateLength);

  if (normalizedCandidate.startsWith(normalizedInput) || normalizedInput.startsWith(normalizedCandidate)) {
    return 1 - Math.abs(inputLength - candidateLength) / maxLength;
  }

  const distance = calculateEditDistance(normalizedInput, normalizedCandidate);
  return 1 - distance / maxLength;
}

function findTopLevelCommandSuggestion(input: string): TopLevelCommandSuggestion | null {
  if (!input.trim() || input.startsWith("-")) return null;

  const suggestions = TOP_LEVEL_COMMAND_CANDIDATES.map((candidate) => ({
    ...candidate,
    score: scoreCommandCandidate(input, candidate.command),
  }))
    .filter((suggestion) => suggestion.score >= TOP_LEVEL_COMMAND_SUGGESTION_THRESHOLD)
    .sort((left, right) => right.score - left.score || left.rank - right.rank || left.command.localeCompare(right.command));

  const best = suggestions[0];
  if (!best) return null;
  return { command: best.command, helpTopic: best.helpTopic, score: best.score };
}

function quoteTaskForRun(task: string): string {
  return `"${task.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatTopLevelCommandSuggestion(input: string, suggestion: TopLevelCommandSuggestion): string {
  return formatLocalGuidancePanel({
    title: `未知命令: ${input}`,
    reason: "输入看起来像命令，但不是轻灵已注册的顶层命令。",
    next: `你是不是想用: qling ${suggestion.command}`,
    example: `qling help ${suggestion.helpTopic} 或 qling run ${quoteTaskForRun(input)}`,
    boundary: getLocalizedText().boundaries.localNoModel,
  });
}

export interface CliResolutionOk {
  kind: "ok";
  mode: CliMode;
  task?: string;
  outputFormat?: "json";
  subArgs: string[];
  global: CliGlobalOptions;
  warnings: string[];
}

export interface CliResolutionErr {
  kind: "error";
  code:
    | "CLI_INVALID_MODE_COMBINATION"
    | "CLI_MISSING_TASK"
    | "CLI_INVALID_OPTION_VALUE"
    | "CLI_UNKNOWN_COMMAND_SUGGESTION";
  message: string;
  exitCode: 2;
}

export type CliResolution = CliResolutionOk | CliResolutionErr;

export function formatCliError(code: string, message: string): string {
  const t = getLocalizedText();
  if (code === "QLING_API_KEY_MISSING") {
    return `Error: [${code}]\n${formatLocalGuidancePanel({
      title: message,
      reason: "当前模型服务商缺少 API Key。",
      next: "运行 `qling setup` 配置模型，并设置 QLING_LLM_API_KEY 或对应服务商的 API Key；本地 Ollama 可免密钥使用。",
      example: "qling setup",
      boundary: t.boundaries.localValidation,
    })}`;
  }
  if (message.includes("\n原因:") || message.includes(t.labels.reason + ":")) {
    return `Error: [${code}]\n${message}`;
  }
  return `Error: [${code}]\n${formatLocalGuidancePanel({
    title: message,
    reason: "命令参数组合或取值不符合轻灵 CLI 约定。",
    next: "运行 `qling help` 查看可用命令，或改用推荐的新手路径。",
    example: "qling help",
    boundary: t.boundaries.localValidation,
  })}`;
}

export function parseCliArgs(args: string[]): CliResolution {
  const global: CliGlobalOptions = {};
  const warnings: string[] = [];
  const positional: string[] = [];
  const subArgs: string[] = [];
  const jsonRequested = args.includes("--json");

  let hasHelp = false;
  let hasVersion = false;
  let modeFromSubcommand: CliMode | null = null;
  let modeFromAliasChat = false;
  let modeFromAliasRepl = false;
  let onceTask: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (isHelpFlag(arg)) {
      hasHelp = true;
      continue;
    }

    if (isVersionFlag(arg)) {
      hasVersion = true;
      continue;
    }

    if (!arg.startsWith("-") && modeFromSubcommand === null && positional.length === 0) {
      const resolvedMode = resolveTopLevelMode(arg);
      if (resolvedMode) {
        modeFromSubcommand = resolvedMode;
        if (isManagementMode(resolvedMode)) {
          subArgs.push(...args.slice(i + 1).filter((value) => value !== "--json"));
          break;
        }
        continue;
      }
    }

    if (arg === "--tui" || arg === "-t") {
      modeFromAliasChat = true;
      warnings.push("`--tui` is deprecated, use `qling chat` instead.");
      continue;
    }
    if (arg === "--tui-mode" || arg.startsWith("--tui-mode=")) {
      const inline = arg.startsWith("--tui-mode=") ? arg.slice("--tui-mode=".length) : null;
      const value = String(inline ?? args[i + 1] ?? "").trim().toLowerCase();
      if (!["auto", "fullscreen", "classic"].includes(value)) {
        return {
          kind: "error",
          code: "CLI_INVALID_OPTION_VALUE",
          message: "--tui-mode 仅支持 auto、fullscreen 或 classic。",
          exitCode: 2,
        };
      }
      global.tuiMode = value as "auto" | "fullscreen" | "classic";
      if (inline === null) i++;
      continue;
    }
    if (arg === "--code-runtime" || arg.startsWith("--code-runtime=")) {
      const inline = arg.startsWith("--code-runtime=") ? arg.slice("--code-runtime=".length) : null;
      const value = String(inline ?? args[i + 1] ?? "").trim().toLowerCase();
      if (!["auto", "native", "wsl"].includes(value)) {
        return {
          kind: "error",
          code: "CLI_INVALID_OPTION_VALUE",
          message: "--code-runtime 仅支持 auto、native 或 wsl。",
          exitCode: 2,
        };
      }
      global.codeRuntime = value as "auto" | "native" | "wsl";
      if (inline === null) i++;
      continue;
    }
    if (arg === "--repl" || arg === "-r") {
      modeFromAliasRepl = true;
      warnings.push("`--repl` is deprecated, use `qling repl` instead.");
      continue;
    }
    if (arg === "--once") {
      const next = args[i + 1];
      if (!next) {
        return {
          kind: "error",
          code: "CLI_MISSING_TASK",
          message: formatLocalGuidancePanel({
            title: "缺少任务内容",
            reason: "`--once` 后面需要一个任务字符串。",
            next: "改用推荐形式 `qling run \"任务\"`。",
            example: "qling run \"分析这个仓库\"",
            boundary: getLocalizedText().boundaries.localValidation,
          }),
          exitCode: 2,
        };
      }
      onceTask = next;
      warnings.push("`--once` is deprecated, use `qling run \"task\"` instead.");
      i++;
      continue;
    }
    if (arg.startsWith("--once=")) {
      const value = arg.slice("--once=".length).trim();
      if (!value) {
        return {
          kind: "error",
          code: "CLI_MISSING_TASK",
          message: formatLocalGuidancePanel({
            title: "缺少任务内容",
            reason: "`--once` 后面需要一个非空任务字符串。",
            next: "改用推荐形式 `qling run \"任务\"`。",
            example: "qling run \"分析这个仓库\"",
            boundary: getLocalizedText().boundaries.localValidation,
          }),
          exitCode: 2,
        };
      }
      onceTask = value;
      warnings.push("`--once` is deprecated, use `qling run \"task\"` instead.");
      continue;
    }

    if (arg === "--no-workspace") {
      global.noWorkspace = true;
      continue;
    }
    if (arg === "--json") {
      continue;
    }
    if (arg === "--continue") {
      global.continueSession = true;
      continue;
    }
    if (arg === "--resume" || arg.startsWith("--resume=")) {
      const resume = parseResumeOption(args, i, arg);
      if (resume.error) {
        return {
          kind: "error",
          code: resume.error.code,
          message: resume.error.message,
          exitCode: 2,
        };
      }
      global.resumeSession = resume.value;
      if (resume.consumeNext) i++;
      continue;
    }
    if (arg === "--inspect-prompt") {
      global.inspectPrompt = true;
      continue;
    }
    if (arg === "--inspect-request") {
      global.inspectRequest = true;
      continue;
    }

    const maybeErr = parseValueOption(args, i, arg, global);
    if (maybeErr) {
      if (maybeErr.consumeNext) i++;
      if (maybeErr.error) {
        return {
          kind: "error",
          code: maybeErr.error.code,
          message: maybeErr.error.message,
          exitCode: 2,
        };
      }
      continue;
    }

    positional.push(arg);
  }

  // --version / -V 优先于普通任务，但不覆盖 --help
  if (hasHelp) {
    return { kind: "ok", mode: "help", subArgs: resolveHelpTopicArgs(modeFromSubcommand, positional), global, warnings };
  }

  if (hasVersion || modeFromSubcommand === "version") {
    return { kind: "ok", mode: "version", subArgs: [], global, warnings };
  }

  if (modeFromSubcommand && modeFromSubcommand !== "help" && isManagementMode(modeFromSubcommand) && subArgs.some(isHelpFlag)) {
    return { kind: "ok", mode: "help", subArgs: [modeFromSubcommand], global, warnings };
  }

  const jsonCanResolveToRun =
    modeFromSubcommand === "run" ||
    onceTask !== null ||
    (modeFromSubcommand === null && !modeFromAliasChat && !modeFromAliasRepl && positional.length > 0);
  if (jsonRequested && !jsonCanResolveToRun) {
    return {
      kind: "error",
      code: "CLI_INVALID_MODE_COMBINATION",
      message: formatLocalGuidancePanel({
        title: "--json 仅支持单次 run 模式",
        reason: "结构化事件流需要一个明确的单次任务。",
        next: "将 --json 与 qling run 一起使用。",
        example: 'qling run "分析这个仓库" --json',
        boundary: getLocalizedText().boundaries.localValidation,
      }),
      exitCode: 2,
    };
  }

  if (global.continueSession && global.resumeSession) {
    const t = getLocalizedText();
    return {
      kind: "error",
      code: "CLI_INVALID_MODE_COMBINATION",
      message: formatLocalGuidancePanel({
        title: t.errors.cli.invalidModeTitle,
        reason: t.errors.cli.invalidModeReason,
        next: t.errors.cli.invalidModeNext,
        example: t.errors.cli.invalidModeExample,
        boundary: t.boundaries.localValidation,
      }),
      exitCode: 2,
    };
  }

  const hasOnce = onceTask !== null;
  const hasPositional = positional.length > 0;
  const hasModeByAlias = modeFromAliasChat || modeFromAliasRepl;
  const explicitModeCount =
    (modeFromSubcommand ? 1 : 0) + (modeFromAliasChat ? 1 : 0) + (modeFromAliasRepl ? 1 : 0) + (hasOnce ? 1 : 0);

  if (explicitModeCount > 1) {
    const t = getLocalizedText();
    return {
      kind: "error",
      code: "CLI_INVALID_MODE_COMBINATION",
      message: formatLocalGuidancePanel({
        title: t.errors.cli.invalidModeTitle,
        reason: t.errors.cli.invalidModeReason,
        next: t.errors.cli.invalidModeNext,
        example: t.errors.cli.invalidModeExample,
        boundary: t.boundaries.localValidation,
      }),
      exitCode: 2,
    };
  }

  if (modeFromSubcommand === "run") {
    if (global.continueSession || global.resumeSession) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: t.errors.cli.invalidModeReason,
          next: t.errors.cli.invalidModeNext,
          example: t.errors.cli.invalidModeExample,
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    const task = onceTask ?? positional.join(" ").trim();
    if (!task) {
      return {
        kind: "error",
        code: "CLI_MISSING_TASK",
        message: formatLocalGuidancePanel({
          title: "缺少任务内容",
          reason: "`run` 需要一个任务字符串。",
          next: "在命令后写清楚要执行的任务。",
          example: "qling run \"分析这个仓库\"",
          boundary: getLocalizedText().boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "run", task, outputFormat: jsonRequested ? "json" : undefined, subArgs: [], global, warnings };
  }

  if (isManagementMode(modeFromSubcommand)) {
    if (global.continueSession || global.resumeSession) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: t.errors.cli.invalidModeReason,
          next: t.errors.cli.invalidModeNext,
          example: t.errors.cli.invalidModeExample,
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: modeFromSubcommand!, subArgs, global, warnings };
  }

  if (modeFromSubcommand === "chat") {
    if (hasPositional) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: "`chat` 模式不接受单次任务字符串。",
          next: "使用 `qling run \"task\"` 执行单次任务。",
          example: "qling run \"分析这个仓库\"",
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "chat", subArgs: [], global, warnings };
  }

  if (modeFromSubcommand === "repl") {
    if (hasPositional) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: "`repl` 模式不接受单次任务字符串。",
          next: "使用 `qling run \"task\"` 执行单次任务。",
          example: "qling run \"分析这个仓库\"",
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "repl", subArgs: [], global, warnings };
  }

  if (modeFromAliasChat) {
    if (hasPositional) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: "`--tui` 模式不接受单次任务字符串。",
          next: "使用 `qling run \"task\"` 执行单次任务。",
          example: "qling run \"分析这个仓库\"",
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "chat", subArgs: [], global, warnings };
  }

  if (modeFromAliasRepl) {
    if (hasPositional) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: "`--repl` 模式不接受单次任务字符串。",
          next: "使用 `qling run \"task\"` 执行单次任务。",
          example: "qling run \"分析这个仓库\"",
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "repl", subArgs: [], global, warnings };
  }

  if (hasOnce) {
    if (global.continueSession || global.resumeSession) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: t.errors.cli.invalidModeReason,
          next: t.errors.cli.invalidModeNext,
          example: t.errors.cli.invalidModeExample,
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    return { kind: "ok", mode: "run", task: onceTask!, outputFormat: jsonRequested ? "json" : undefined, subArgs: [], global, warnings };
  }

  if (hasPositional) {
    if (global.continueSession || global.resumeSession) {
      const t = getLocalizedText();
      return {
        kind: "error",
        code: "CLI_INVALID_MODE_COMBINATION",
        message: formatLocalGuidancePanel({
          title: t.errors.cli.invalidModeTitle,
          reason: t.errors.cli.invalidModeReason,
          next: t.errors.cli.invalidModeNext,
          example: t.errors.cli.invalidModeExample,
          boundary: t.boundaries.localValidation,
        }),
        exitCode: 2,
      };
    }
    if (positional.length === 1) {
      const suggestion = findTopLevelCommandSuggestion(positional[0]);
      if (suggestion) {
        return {
          kind: "error",
          code: "CLI_UNKNOWN_COMMAND_SUGGESTION",
          message: formatTopLevelCommandSuggestion(positional[0], suggestion),
          exitCode: 2,
        };
      }
    }
    warnings.push("positional one-shot form is deprecated, prefer `qling run \"task\"`.");
    return { kind: "ok", mode: "run", task: positional.join(" "), outputFormat: jsonRequested ? "json" : undefined, subArgs: [], global, warnings };
  }

  return { kind: "ok", mode: "chat", subArgs: [], global, warnings };
}

export function buildHelpText(binName = "qling", topic?: string): string {
  if (topic?.trim()) {
    return formatFocusedHelp(topic, { surface: "cli", binName }).join("\n");
  }

  const version = getPackageVersion();
  return `
${binName} ${version} - 本地优先 AI Agent CLI 工作台

新手路径:
  ${binName} bootstrap                # 本机一键启动检查：目录、配置、诊断和下一步
  ${binName} setup                    # 快速配置 Provider / Model / Endpoint（密钥放系统环境变量）
  ${binName} run "分析这个仓库"        # 单次执行，验证模型和工具链
  ${binName}                          # 进入 TUI，输入 / 打开命令面板
  ${binName} doctor                   # 本地诊断
  ${binName} privacy                  # 查看本地数据边界

主要用法:
  ${binName}                          # 默认进入流式 TUI（chat）
  ${binName} chat                     # 显式进入流式 TUI
  ${binName} --tui-mode fullscreen    # 强制全屏 TUI（auto|fullscreen|classic）
  ${binName} --code-runtime auto      # 代码任务运行时（auto|native|wsl）
  ${binName} --continue               # 恢复最近一次交互会话
  ${binName} --resume <session>       # 恢复指定交互会话
  ${binName} repl                     # 简易 REPL
  ${binName} run "你的任务"            # 单次执行（推荐）
  ${binName} run "你的任务" --json     # 输出可供脚本解析的 NDJSON 事件流
  ${binName} acp                      # 启动 ACP v1 stdio 适配（stdout 仅协议）
  ${binName} bootstrap                # 本机一键启动检查
  ${binName} setup                    # 快速配置 LLM 提供商（不保存 API key 到 .env）
  ${binName} --version                # 打印版本（亦支持 -V / version）
  ${binName} help                     # 显示帮助

TUI 环境变量:
  QLING_TUI_MODE=auto|fullscreen|classic
  QLING_TUI_ICONS=unicode|nerd        # 默认 unicode；Nerd Font 需显式启用
  QLING_TUI_THEME=bamboo|night|mono

管理命令:
  ${binName} daemon start             # 启动后台守护进程
  ${binName} daemon status            # 查看守护进程状态
  ${binName} daemon stop              # 停止后台守护进程
  ${binName} doctor                   # 本地稳定性与数据留存诊断
  ${binName} status                   # 查看本地状态摘要
  ${binName} storage                  # 只读盘点本地 state/sessions/exports/cache
  ${binName} exports [count]          # 查看本地 Markdown 会话导出
  ${binName} sessions [count]         # 查看本地保存的会话快照
  ${binName} checkpoint [name]        # 复制最近会话为本地恢复检查点
  ${binName} tasks list [count]       # 查看本地持久化 loop/daemon 任务
  ${binName} tasks cancel <id>        # 取消本地持久化任务
  ${binName} goal status [session]    # 查看本地 session goal 状态
  ${binName} goal set "完成条件"       # 为最近会话设置 daemon goal
  ${binName} goal clear [session]     # 清除本地 session goal
  ${binName} privacy                  # 查看本地数据留存路径与隐私边界
  ${binName} context                  # 查看本地上下文与快照状态
  ${binName} shortcuts                # 查看 TUI 输入快捷键
  ${binName} statusline               # 查看本地状态线
  ${binName} recap [session|latest] [count] # 查看本地保存会话回顾
  ${binName} permissions              # 查看本地权限默认策略与规则
  ${binName} permissions explain <tool> # 解释指定工具的权限决策
  ${binName} login [chatgpt|grok]     # 账号登录或重新授权
  ${binName} logout [provider]        # 解除 Qling 连接（不退出 Grok 全局会话）
  ${binName} auth status              # 本地认证状态；不刷新或调用模型
  ${binName} config                   # 查看本地配置摘要（密钥脱敏）
  ${binName} models [--all]           # 默认只列当前服务商（远端失败回退该服务商预设，不打印 key）；--all 列出全部预设且不请求其他服务商
  ${binName} mcp                      # MCP 状态 / list / presets / add / remove
  ${binName} hooks                    # 查看本地 hooks/guard 配置摘要
  ${binName} hooks disable <name>     # 按名称禁用 JSON hook（不影响权限判定）
  ${binName} hooks enable <name>      # 重新启用 JSON hook
  ${binName} trust [dir]              # 将工作区标记为受信（默认当前目录）
  ${binName} trust --list             # 列出 ~/.qling/trusted-workspaces
  ${binName} untrust [dir]            # 取消工作区受信标记
  ${binName} agents                   # 按状态分组查看后台任务
  ${binName} 代理                     # agents 的中文别名
  ${binName} logs <id>                # 查看特定使命日志（top-level alias）
  ${binName} 日志 <id>                # logs 的中文别名
  ${binName} workflow resume <id>     # 从状态机 Checkpoint 恢复执行
  ${binName} memory status [count]    # 查看本地持久化记忆索引
  ${binName} memory list [count]      # memory status 的列表别名
  ${binName} memory search <query> [count] # 搜索本地持久化记忆
  ${binName} memory sources           # 查看本地上下文记忆来源与边界
  ${binName} memory practices [count] # 查看本地蒸馏实践摘要
  ${binName} memory graph [count]     # 查看本地知识图谱节点摘要
  ${binName} memory show <id>         # 查看指定本地记忆详情
  ${binName} memory reindex [--full]  # 重新构建语义记忆向量索引
  ${binName} dashboard [start] [--port] # 启动本地任务工作台（Mission Control）
  ${binName} desktop [--workspace dir]  # 启动 Qling Desktop 原生桌面端工作台
  ${binName} discovery sync           # 同步动态插件与技能

使命管理:
  ${binName} mission start "任务"      # 开启一个后台使命
  ${binName} mission list             # 列出当前所有使命
  ${binName} mission show <id>        # 查看特定使命详情
  ${binName} mission logs <id>        # 查看特定使命日志
  ${binName} mission attach <id>      # 以只读模式跟随使命输出直到结束
  ${binName} mission pause <id>       # 暂停待执行/运行中的使命
  ${binName} mission resume <id>      # 恢复已暂停的使命
  ${binName} mission cancel <id>      # 取消未完成的使命
  ${binName} mission stop <id>        # cancel 的直观别名
  ${binName} mission terminate <id>   # cancel 的安全控制面别名
  ${binName} mission retry <id>       # 从终态使命创建重试任务
  ${binName} mission respawn <id>     # retry 的直观别名
  ${binName} 使命 列表                # mission list 的中文别名
  ${binName} 使命 终止 <id>           # mission cancel 的中文别名
  ${binName} --help                   # 显示帮助
  ${binName} --version                # 显示版本

全局参数:
  --config <path>                     # 指定配置文件（json/yaml）
  --workspace <path>                  # 指定 workspace 根
  --no-workspace                      # 禁用 workspace 根
  --continue                          # 恢复最近一次 chat/repl 会话
  --resume <session>                  # 恢复指定 chat/repl 会话
  --file-cache-dir <path>             # 指定 file cache 根
  --file-state-dir <path>             # 指定 file state 根
  --inspect-prompt                    # 落盘 prompt 调试信息
  --inspect-request                   # 落盘 request 调试信息
  --json                              # 仅 run：输出 NDJSON 执行事件和终态结果
  --provider <name>                   # 覆盖 LLM 提供商（优先级高于配置文件与环境变量）
  --model <name>                      # 覆盖模型名
  --endpoint <url>                    # 覆盖 LLM endpoint
  --api-key <key>                     # 覆盖 API key（不落盘；优先使用环境变量或 setup）
  --version, -V                       # 打印版本并退出
  --log-format <text|json>            # 日志格式
  --log-level <debug|info|warn|error> # 日志级别

兼容别名:
  ${binName} --tui, --repl, --once "task", "task"
中文别名:
  ${binName} 帮助 | 诊断 | 状态 | 存储 | 导出列表 [count] | 会话列表 [count] | 检查点 [name] | 任务 | 目标 | 隐私 | 上下文 | 快捷键 | 状态线 | 回顾 | 权限 | 配置 | 外部工具 | 钩子 | 信任 | 取消信任 | 记忆 | 使命 | 代理 | 日志 <id>

本地边界:
  help / doctor / privacy / config 只读本地状态；不会调用模型或联网。
  setup 将 Key/账号凭据保存在状态目录的 auth/；Windows DPAPI 加密，其他平台私有文件权限保护。不会替换 .env。

模式冲突示例:
  ${binName} repl --once "x"          # Error: [CLI_INVALID_MODE_COMBINATION]
`.trim();
}

interface ValueOptionResult {
  consumeNext: boolean;
  error?: {
    code: "CLI_INVALID_OPTION_VALUE";
    message: string;
  };
}
function parseResumeOption(
  args: string[],
  index: number,
  arg: string
): ValueOptionResult & { value?: string } {
  if (arg.startsWith("--resume=")) {
    const value = arg.slice("--resume=".length).trim();
    if (!value) {
      return invalidOption("--resume", value);
    }
    return { consumeNext: false, value };
  }
  const next = args[index + 1];
  if (!next) {
    return invalidOption("--resume", "");
  }
  return { consumeNext: true, value: next };
}

function parseValueOption(
  args: string[],
  index: number,
  arg: string,
  global: CliGlobalOptions
): ValueOptionResult | null {
  const setValue = (
    name: string,
    setter: (value: string) => void,
    validator?: (value: string) => boolean
  ): ValueOptionResult => {
    if (arg.startsWith(`${name}=`)) {
      const v = arg.slice(name.length + 1).trim();
      if (!v || (validator && !validator(v))) {
        return invalidOption(name, v);
      }
      setter(v);
      return { consumeNext: false };
    }
    if (arg === name) {
      const next = args[index + 1];
      if (!next || (validator && !validator(next))) {
        return invalidOption(name, next ?? "");
      }
      setter(next);
      return { consumeNext: true };
    }
    return { consumeNext: false };
  };

  if (arg === "--config" || arg.startsWith("--config=")) {
    return setValue("--config", (v) => (global.configPath = v));
  }
  if (arg === "--workspace" || arg.startsWith("--workspace=")) {
    return setValue("--workspace", (v) => (global.workspaceDir = v));
  }
  if (arg === "--file-cache-dir" || arg.startsWith("--file-cache-dir=")) {
    return setValue("--file-cache-dir", (v) => (global.fileCacheDir = v));
  }
  if (arg === "--file-state-dir" || arg.startsWith("--file-state-dir=")) {
    return setValue("--file-state-dir", (v) => (global.fileStateDir = v));
  }
  if (arg === "--log-format" || arg.startsWith("--log-format=")) {
    return setValue(
      "--log-format",
      (v) => (global.logFormat = v as CliGlobalOptions["logFormat"]),
      (v) => v === "text" || v === "json"
    );
  }
  if (arg === "--log-level" || arg.startsWith("--log-level=")) {
    return setValue(
      "--log-level",
      (v) => (global.logLevel = v as CliGlobalOptions["logLevel"]),
      (v) => v === "debug" || v === "info" || v === "warn" || v === "error"
    );
  }
  if (arg === "--model" || arg.startsWith("--model=")) {
    return setValue("--model", (v) => (global.model = v));
  }
  if (arg === "--provider" || arg.startsWith("--provider=")) {
    return setValue("--provider", (v) => (global.provider = v));
  }
  if (arg === "--endpoint" || arg.startsWith("--endpoint=")) {
    return setValue("--endpoint", (v) => (global.endpoint = v));
  }
  if (arg === "--api-key" || arg.startsWith("--api-key=")) {
    return setValue("--api-key", (v) => (global.apiKey = v));
  }
  if (arg === "--image" || arg.startsWith("--image=")) {
    return setValue("--image", (v) => {
      global.images = [...(global.images ?? []), v];
    });
  }
  return null;
}

function invalidOption(name: string, value: string): ValueOptionResult {
  const t = getLocalizedText();
  const displayValue = value || "(empty)";
  const guidance = formatLocalGuidancePanel({
    title: t.errors.cli.invalidOptionTitle,
    reason: `${t.errors.cli.invalidOptionReason} (${name}=${displayValue})`,
    next: "检查选项值是否正确，使用 `qling help` 查看用法。",
    example: `${name}=<有效值>`,
    boundary: t.boundaries.localValidation,
  });
  return {
    consumeNext: false,
    error: {
      code: "CLI_INVALID_OPTION_VALUE",
      message: guidance,
    },
  };
}
