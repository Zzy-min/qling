// ============================================================
// Phase 3.0 — 工具结果上下文卫生
// 默认折叠超长 tool output，保留头尾 + 元数据，避免每轮 payload 膨胀。
// QLING_TOOL_RESULT_MAX_CHARS: 默认 6000；0 = 不截断
//
// 2026-11 上下文工程升级（对标 Grok Build / Codex / OpenHands 的 observation
// 处理思路，按思路用 TypeScript 重写）：
//   1. 错误优先：失败输出保留尾部（堆栈/断言/退出码总在末尾），成功输出保留头部。
//   2. 路径感知预算：源码文件保留更多，日志/构建产物保留更少。
//   3. 折叠标记可被模型执行（显式给出 read 偏移量，而不是只写"已截断"）。
//   4. 同轮重复观察去重 / 旧观察被新观察取代（stale observation supersede）。
// ============================================================

export interface ToolOutputSummaryOptions {
  /** 超过此字符数则折叠。0 或负数 = 不截断。 */
  maxChars?: number;
  headChars?: number;
  tailChars?: number;
  /** 失败输出：尾部比头部更重要（错误栈、断言、退出码都在末尾）。 */
  preferTail?: boolean;
  /** 折叠标记里给出的续读提示（例如 "read(path, offset=240)"）。 */
  continuationHint?: string;
}

export interface ContextLayerEstimate {
  historyChars: number;
  toolOutputChars: number;
  otherChars: number;
  totalChars: number;
  historyPct: number;
  toolOutputPct: number;
  otherPct: number;
  messageCount: number;
  toolMessageCount: number;
  /** G2.5 分类占用（对标 Grok /context breakdown） */
  systemChars: number;
  messagesChars: number;
  toolsChars: number;
  freeChars: number;
  budgetChars: number;
  systemPct: number;
  messagesPct: number;
  toolsPct: number;
  freePct: number;
  userMessageCount: number;
  assistantMessageCount: number;
}

const DEFAULT_MAX = 6000;
const DEFAULT_HEAD = 2400;
const DEFAULT_TAIL = 1200;

export function resolveToolResultMaxChars(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): number {
  const raw = env.QLING_TOOL_RESULT_MAX_CHARS;
  if (raw === undefined || raw === "") return DEFAULT_MAX;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX;
  if (n <= 0) return 0;
  return Math.floor(n);
}

/**
 * 按观察对象类型给出折叠预算（字符）。
 *
 * 依据：同一份字符预算对不同类型的观察价值差异极大。源码片段、补丁、diff
 * 往往需要完整上下文才能改对；而构建日志、测试日志、搜索结果列表只要头尾
 * 和错误行。返回 null 表示使用调用方传入的 maxChars。
 */
export function resolveToolResultBudgetForPath(
  filePath: string | undefined,
  baseMaxChars: number
): { maxChars: number; tier: "code" | "log" | "data" | "default" } {
  if (!Number.isFinite(baseMaxChars) || baseMaxChars <= 0) {
    return { maxChars: baseMaxChars, tier: "default" };
  }
  const normalized = String(filePath ?? "").replace(/\\/g, "/").toLowerCase();
  // 构建产物目录优先判断：dist/agent-loop.js 是产物，不该按源码给足预算。
  // 用 (^|/) 而不是 / 开头，才能同时匹配 "dist/a.js" 和 "x/dist/a.js"。
  if (/(?:^|\/)(?:dist|build|coverage|node_modules|\.next|out|target|vendor)\//.test(normalized)) {
    return { maxChars: Math.max(1200, Math.floor(baseMaxChars * 0.5)), tier: "log" };
  }
  const ext = normalized.includes(".") ? normalized.slice(normalized.lastIndexOf(".")) : "";
  if (/\.(?:log|out|err|ndjson|jsonl)$/.test(ext)) {
    return { maxChars: Math.max(1200, Math.floor(baseMaxChars * 0.5)), tier: "log" };
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|sh|ps1|sql|vue|svelte)$/.test(ext)) {
    return { maxChars: Math.floor(baseMaxChars * 1.5), tier: "code" };
  }
  if (/\.(?:json|ya?ml|toml|ini|csv|tsv|xml)$/.test(ext)) {
    return { maxChars: Math.floor(baseMaxChars * 0.75), tier: "data" };
  }
  return { maxChars: baseMaxChars, tier: "default" };
}

/**
 * 折叠超长纯文本工具输出。短文本原样返回。
 */
export function summarizeToolOutputForContext(
  output: string,
  options: ToolOutputSummaryOptions = {}
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX;
  if (maxChars <= 0) return output;
  if (output.length <= maxChars) return output;

  const lines = output.split("\n").length;
  const requestedHead = Math.max(0, options.headChars ?? DEFAULT_HEAD);
  const requestedTail = Math.max(0, options.tailChars ?? DEFAULT_TAIL);
  const hint = options.continuationHint ? `；${options.continuationHint}` : "";
  const markerFor = (omitted: number) =>
    `\n…[已截断: 共 ${output.length} 字符 / ${lines} 行，省略约 ${Math.max(0, omitted)} 字符${hint}` +
    `；需要全文请用 read/search 定位，或调高 QLING_TOOL_RESULT_MAX_CHARS]…\n`;

  let marker = markerFor(output.length);
  if (marker.length >= maxChars) {
    return `…[已截断 ${output.length} 字符]…`.slice(0, maxChars);
  }

  const requestedTotal = requestedHead + requestedTail;
  const bodyBudget = maxChars - marker.length;
  let headChars: number;
  let tailChars: number;
  if (options.preferTail) {
    // 失败输出：预算重心放到尾部。头部只留极少量上下文（最多 10% 且不超过 240 字符），
    // 保证错误栈 / 断言 / 退出码这些"真正能定位问题的行"完整可见。
    const headCap = Math.min(240, Math.floor(maxChars * 0.1));
    headChars = Math.min(requestedHead, Math.max(0, headCap));
    tailChars = Math.max(0, bodyBudget - headChars);
  } else if (requestedTotal > 0) {
    headChars = Math.min(requestedHead, Math.ceil((bodyBudget * requestedHead) / requestedTotal));
    tailChars = Math.min(requestedTail, bodyBudget - headChars);
  } else {
    headChars = Math.ceil(bodyBudget / 2);
    tailChars = bodyBudget - headChars;
  }

  marker = markerFor(output.length - headChars - tailChars);
  const overflow = headChars + marker.length + tailChars - maxChars;
  if (overflow > 0) {
    const trimTail = Math.min(tailChars, overflow);
    tailChars -= trimTail;
    headChars = Math.max(0, headChars - (overflow - trimTail));
  }

  return output.slice(0, headChars) + marker + output.slice(-tailChars || output.length);
}

/**
 * 将 tool 消息 content（可能是 JSON.stringify(result)）做卫生处理。
 * 保持 is_error / tool_call_id 等结构字段。
 */
export function prepareToolResultContent(
  content: string,
  options: ToolOutputSummaryOptions = {}
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX;
  if (maxChars <= 0) return content;

  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && typeof parsed.output === "string") {
      const next = {
        ...parsed,
        output: summarizeToolOutputForContext(parsed.output, {
          ...options,
          preferTail: options.preferTail ?? parsed.is_error === true,
        }),
      };
      return JSON.stringify(next);
    }
  } catch {
    // plain text tool content
  }
  return summarizeToolOutputForContext(content, options);
}

function messageChars(msg: { role?: string; content?: string; tool_calls?: unknown }): number {
  let n = typeof msg.content === "string" ? msg.content.length : 0;
  if (msg.tool_calls) {
    try {
      n += JSON.stringify(msg.tool_calls).length;
    } catch {
      // ignore
    }
  }
  return n;
}

/**
 * 上下文字符预算（本地估计，非 provider token）。
 * QLING_CONTEXT_CHAR_BUDGET 可覆盖；默认约 4 万字符量级。
 */
export function resolveContextCharBudget(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): number {
  const raw = env.QLING_CONTEXT_CHAR_BUDGET;
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return 40_000;
}

/**
 * 本地字符层估计（非 provider token）。用于 /context harness 可见性。
 */
export function estimateContextLayers(
  messages: Array<{ role?: string; content?: string; tool_calls?: unknown }>,
  options: {
    systemPrompt?: string;
    budgetChars?: number;
  } = {}
): ContextLayerEstimate {
  let historyChars = 0;
  let toolOutputChars = 0;
  let otherChars = 0;
  let toolMessageCount = 0;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let systemFromMessages = 0;

  for (const msg of messages) {
    const c = messageChars(msg);
    const role = msg.role ?? "";
    if (role === "tool") {
      toolOutputChars += c;
      toolMessageCount++;
    } else if (role === "user" || role === "assistant") {
      historyChars += c;
      if (role === "user") userMessageCount++;
      else assistantMessageCount++;
    } else if (role === "system") {
      systemFromMessages += c;
      otherChars += c;
    } else {
      otherChars += c;
    }
  }

  const systemChars =
    (typeof options.systemPrompt === "string" ? options.systemPrompt.length : 0) +
    systemFromMessages;
  const messagesChars = historyChars;
  const toolsChars = toolOutputChars;
  const usedWithoutFree = systemChars + messagesChars + toolsChars + Math.max(0, otherChars - systemFromMessages);
  const budgetChars = Math.max(
    usedWithoutFree,
    options.budgetChars ?? resolveContextCharBudget()
  );
  const freeChars = Math.max(0, budgetChars - usedWithoutFree);

  const totalChars = historyChars + toolOutputChars + otherChars || 1;
  const pct = (n: number, base = totalChars) =>
    Math.round((n / Math.max(1, base)) * 1000) / 10;
  const budgetPct = (n: number) => pct(n, budgetChars);

  return {
    historyChars,
    toolOutputChars,
    otherChars,
    totalChars: historyChars + toolOutputChars + otherChars,
    historyPct: pct(historyChars),
    toolOutputPct: pct(toolOutputChars),
    otherPct: pct(otherChars),
    messageCount: messages.length,
    toolMessageCount,
    systemChars,
    messagesChars,
    toolsChars,
    freeChars,
    budgetChars,
    systemPct: budgetPct(systemChars),
    messagesPct: budgetPct(messagesChars),
    toolsPct: budgetPct(toolsChars),
    freePct: budgetPct(freeChars),
    userMessageCount,
    assistantMessageCount,
  };
}

// ============================================================
// 观察去重 / 取代（stale observation supersede）
// ============================================================

export interface ToolObservationLike {
  role?: string;
  content?: string;
  tool_call_id?: string;
}

export interface ToolCallLike {
  id?: string;
  /** OpenAI 风格（历史消息里存的形态）。 */
  function?: { name?: string; arguments?: string | Record<string, unknown> };
  /** 运行时 ToolCall 形态：name + arguments 直接挂在对象上。 */
  name?: string;
  arguments?: string | Record<string, unknown>;
}

function callName(call: ToolCallLike): string {
  return call.function?.name ?? call.name ?? "";
}

function callArguments(call: ToolCallLike): Record<string, unknown> {
  return parseCallArguments(call.function?.arguments ?? call.arguments);
}

export interface ObservationSupersedeOptions {
  /** 只处理最后 N 条消息（默认 40），避免每次全量扫描。 */
  scanLimit?: number;
  /** 折叠后的占位内容最短长度保护，避免误伤很短的观察。 */
  minContentChars?: number;
}

export interface ObservationSupersedeReport {
  duplicates: number;
  superseded: number;
  changed: boolean;
}

/** 只读观察工具：重复调用同一参数 = 重复观察，没有新信息。 */
const OBSERVATION_TOOLS = new Set([
  "read",
  "read_anchored",
  "search",
  "grep",
  "glob",
  "repo_query",
  "repo_map",
  "impact_analysis",
  "web_search",
  "deepseek_search",
  "web_fetch",
  "deepseek_fetch",
  "url_fetch",
  "browser_fetch",
]);

/**
 * 幂等命令：同一命令在**工作区未变**时重复执行，结果必然相同。
 *
 * 只收录确定只读、不产生副作用的命令前缀。任何可能写盘、改状态、联网拉新数据的
 * 命令都不在此列——折叠它们会把真实的新结果误判成"重复"。
 */
const IDEMPOTENT_COMMAND_PREFIXES = [
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git rev-parse",
  "git remote",
  "ls",
  "dir",
  "pwd",
  "cat",
  "type",
  "head",
  "tail",
  "wc",
  "node --version",
  "npm --version",
  "pnpm --version",
  "python --version",
  "python3 --version",
  "which",
  "where",
  "echo",
];

/** 命令里出现这些片段就认为可能写盘/联网，一律不折叠。 */
const MUTATING_COMMAND_HINTS = /(?:^|[;&|]\s*|\s)(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|curl|wget|npm\s+(?:i|install|ci|publish)|pnpm\s+(?:i|install|add)|yarn\s+(?:add|install)|git\s+(?:add|commit|push|pull|fetch|checkout|reset|clean|stash|merge|rebase))\b|\d?>>?\s*\S/;

function isIdempotentCommand(command: string): boolean {
  const normalized = command.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return false;
  if (MUTATING_COMMAND_HINTS.test(normalized)) return false;
  return IDEMPOTENT_COMMAND_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `)
  );
}

function parseCallArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 观察键：工具名 + 规范化后的参数（路径分隔符、大小写、空白）。 */
export function observationKey(call: ToolCallLike): string | null {
  const name = callName(call);
  const args = callArguments(call);
  if (!OBSERVATION_TOOLS.has(name)) {
    // bash 只折叠幂等命令；其余（测试、构建、脚本）每次执行都可能产生新结果。
    if (name !== "bash" && name !== "shell" && name !== "run_command") return null;
    const command = String(args.command ?? args.cmd ?? "").replace(/\s+/g, " ").trim();
    if (!isIdempotentCommand(command)) return null;
    // 工作目录不同 = 观察对象不同，不能合并。
    const cwd = String(args.cwd ?? args.working_dir ?? args.workdir ?? "").replace(/\\/g, "/").trim().toLowerCase();
    return `${name}:${JSON.stringify({ command: command.toLowerCase(), cwd })}`;
  }
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string") {
      normalized[key] = /path|file|dir|url|query/i.test(key)
        ? value.replace(/\\/g, "/").trim().toLowerCase()
        : value.trim();
    } else {
      normalized[key] = value;
    }
  }
  return `${name}:${JSON.stringify(normalized)}`;
}

function observationPlaceholder(reason: "duplicate" | "superseded"): string {
  return reason === "duplicate"
    ? "[重复观察已折叠：与同一轮内更早的同参数调用结果一致，内容未变化]"
    : "[旧观察已折叠：同一目标随后被重新读取，请以最新一次结果为准]";
}

/**
 * 折叠重复 / 过期的只读观察。
 *
 * 背景：一次长任务里同一文件常被 read 5~10 次，每次结果都完整留在上下文里，
 * 既挤占预算又制造"旧内容 vs 新内容"的歧义。这里只对**只读观察工具**生效：
 * - 同一观察键，同一轮（相邻 assistant 之间）出现多次 → 保留最后一次，其余折叠为占位；
 * - 同一观察键跨轮重复 → 旧的全部折叠，只保留最新一次。
 *
 * 幂等：已折叠的占位不会再被折叠（内容已变短且不匹配）。
 */
export function supersedeStaleObservations(
  messages: ToolObservationLike[],
  options: ObservationSupersedeOptions = {}
): ObservationSupersedeReport {
  const scanLimit = Math.max(1, options.scanLimit ?? 40);
  const minContentChars = Math.max(0, options.minContentChars ?? 400);
  const start = Math.max(0, messages.length - scanLimit);

  const callIndex = new Map<string, ToolCallLike>();
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    const calls = (message as { tool_calls?: ToolCallLike[] }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (call?.id) callIndex.set(call.id, call);
    }
  }

  // 观察键 → 该键下所有 tool 消息的下标（按出现顺序）
  const groups = new Map<string, number[]>();
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = callIndex.get(message.tool_call_id);
    if (!call) continue;
    const key = observationKey(call);
    if (!key) continue;
    const content = String(message.content ?? "");
    if (content.length < minContentChars) continue;
    if (content.startsWith("[重复观察已折叠") || content.startsWith("[旧观察已折叠")) continue;
    const list = groups.get(key) ?? [];
    list.push(i);
    groups.set(key, list);
  }

  let duplicates = 0;
  let superseded = 0;
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const keep = indices[indices.length - 1]!;
    // 同一轮（相邻 assistant 之间）重复出现算"重复观察"，跨轮算"旧观察被取代"。
    const sameTurn = indices.length > 1 && indices[0]! >= keep - 2;
    for (const index of indices) {
      if (index === keep) continue;
      const message = messages[index]!;
      message.content = observationPlaceholder(sameTurn ? "duplicate" : "superseded");
      if (sameTurn) duplicates++;
      else superseded++;
    }
  }
  return { duplicates, superseded, changed: duplicates + superseded > 0 };
}
