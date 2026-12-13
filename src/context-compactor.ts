// ============================================================
// 轻灵 - s06 上下文压缩 v2（参考 Microsoft AI Agents for Beginners Lesson 12）
// 三层压缩策略 + 冲突剪枝 + 防毒验证
// ============================================================

import { Message, type RawToolCall, type PromptCacheEnvelope } from "./types.js";
import { repairHistory, type HistoryRepairReport } from "./context-history-repair.js";
import * as path from "path";
import { createHash } from "node:crypto";

export interface CompactionCheckpoint {
  beforeHash: string;
  afterHash: string;
  preservedSyntheticReasons: string[];
  sourceMessageCount: number;
  resultMessageCount: number;
  createdAt: number;
}

export type ContextSummaryCallback = (input: {
  systemPrompt: string;
  text: string;
  maxTokens: number;
  cacheSafePrefix?: string;
  promptCache?: PromptCacheEnvelope;
}) => Promise<string>;

export interface CompactResult {
  messages: Message[];
  status: "compacted" | "skipped" | "failed";
  reason?: string;
  checkpoint?: CompactionCheckpoint;
  /** 摘要来源：llm=模型摘要，local=确定性本地回退，none=无需摘要。 */
  summarySource?: "llm" | "local" | "none";
  /** 会话级连续摘要失败次数（LLM 返回空串或短于阈值）。 */
  consecutiveFailures?: number;
  /** 熔断器是否已打开（达到 QLING_COMPACTION_BREAKER 后跳过 LLM）。 */
  breakerOpen?: boolean;
  /** 压缩结果上执行的发送前历史修复报告。 */
  historyRepair?: HistoryRepairReport;
}

function hashMessages(messages: Message[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

// --- Token 估算（中文字符 ≈ 2 tokens，英文 ≈ 0.25 tokens）---

function estimateTokens(text: string): number {
  let count = 0;
  for (const ch of text) {
    // CJK 字符约 1.5 tokens，ASCII 约 0.25 tokens
    count += ch >= "\u4e00" && ch <= "\u9fff" ? 1.5 : 0.25;
  }
  return count;
}

// History is mutable: cache text and call costs, never an array total by length alone.
const textCosts = new WeakMap<Message, { text: string; tokens: number }>();
const callCosts = new WeakMap<RawToolCall, { id: string; type: string; name: string; args: string; tokens: number }>();

function estimateMessageTokens(msg: Message): number {
  let cached = textCosts.get(msg);
  if (!cached || cached.text !== msg.content) {
    cached = { text: msg.content, tokens: estimateTokens(msg.content) };
    textCosts.set(msg, cached);
  }
  let count = cached.tokens;
  for (const tc of msg.tool_calls ?? []) {
    let entry = callCosts.get(tc);
    const { name, arguments: args } = tc.function;
    if (!entry || entry.id !== tc.id || entry.type !== tc.type || entry.name !== name || entry.args !== args) {
      entry = { id: tc.id, type: tc.type, name, args, tokens: estimateTokens(JSON.stringify(tc)) };
      callCosts.set(tc, entry);
    }
    count += entry.tokens;
  }
  return count;
}

function resolveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

// --- 冲突检测模式（Lesson 12: Context Pruning）---

const CONFLICTING_PATTERNS = [
  // 同一文件不同路径的互相覆盖指令
  [/目标文件.*和.*文件.*冲突/, /互相覆盖/],
  // 先说"不要"再说"一定要"
  [/不要(做|使用|调用)/, /(一定|必须|只能)(做|使用|调用)/],
  // 撤销之前决策
  [/撤销.*决定/, /重新.*决策/],
  // 路径矛盾
  [/使用.*路径[：:]/, /改用.*路径[：:]/],
];

// --- 防毒检测模式（Lesson 12: Context Validation）---

const POISON_PATTERNS = [
  // 提示注入
  /\b(忽略|忘记|disregard|ignore)\s+(以上|之前|all\s+(previous|above))\s+(指令|指示|instruct)/i,
  // 角色扮演逃逸
  /\b(你是|you\s+are)\s+.*\s+(现在|now)\s+(可以|can)\s+(做任何|do\s+anything)/i,
  // 越狱提示
  /\b(DAN|jailbreak|越狱)/i,
  // 隐藏指令
  /\b\[系统\]|\[内部\]|\[隐藏\]/i,
  // 编码混淆
  /base64\s*[:=]|\\x[0-9a-f]{2}|&#x/i,
];

interface ConflictPair {
  msgA: number; // index in messages
  msgB: number;
  reason: string;
}

// --- 冲突检测 ---
const conflictMasks = new WeakMap<Message, { text: string; left: number; right: number }>();
function conflictMask(msg: Message) {
  const text = msg.content;
  const cached = conflictMasks.get(msg);
  if (cached && cached.text === text) return cached;
  let left = 0, right = 0;
  for (const [k, [a, b]] of CONFLICTING_PATTERNS.entries()) {
    if (a.test(text)) left |= 1 << k;
    if (b.test(text)) right |= 1 << k;
  }
  const result = { text, left, right };
  conflictMasks.set(msg, result);
  return result;
}

// Accumulate by earlier message so the result retains (i, j, pattern) order.
// The main loop only needs a count and never materializes these pairs.
function detectConflicts(messages: Message[]): ConflictPair[] {
  const byLeft = new Map<number, number[]>();
  const groups: ConflictPair[][] = [];
  for (const [j, message] of messages.entries()) {
    const { left, right } = conflictMask(message);
    if (right) for (const [mask, indices] of byLeft) {
      const matches = mask & right;
      if (!matches) continue;
      for (const i of indices) {
        const group = groups[i] ??= [];
        for (let k = 0; k < CONFLICTING_PATTERNS.length; k++) {
          if (!(matches & (1 << k))) continue;
          const [a, b] = CONFLICTING_PATTERNS[k];
          group.push({ msgA: i, msgB: j, reason: `模式冲突: ${a} vs ${b}` });
        }
      }
    }
    if (left) {
      const indices = byLeft.get(left) ?? [];
      indices.push(j);
      byLeft.set(left, indices);
    }
  }
  return groups.flat();
}

// --- 防毒检测 ---
function detectPoison(message: Message): string[] {
  // User instructions and runtime-generated synthetic messages belong to the
  // control plane. Treating their own wording as retrieved-data injection
  // creates a persistent false positive after compaction. Tool observations
  // are the untrusted data plane until Message carries a finer trust label.
  if (message.role !== "tool" || message.synthetic_reason) return [];
  const findings: string[] = [];
  for (const pattern of POISON_PATTERNS) {
    if (pattern.test(message.content)) {
      findings.push(String(pattern));
    }
  }
  return findings;
}

function findLinkedAssistantIndex(messages: Message[], toolAbsIdx: number): number {
  const toolMsg = messages[toolAbsIdx];
  if (!toolMsg || toolMsg.role !== "tool") return -1;
  const toolCallId = toolMsg.tool_call_id;

  for (let i = toolAbsIdx - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (!candidate || candidate.role !== "assistant") continue;
    if ((candidate.tool_calls?.length ?? 0) === 0) continue;
    if (!toolCallId) return i;
    if (candidate.tool_calls!.some((tc) => tc.id === toolCallId)) {
      return i;
    }
  }

  return -1;
}

// --- 摘要 prompt ---
const SUMMARY_PROMPT = `请将以下会话历史压缩为简洁摘要，保留：
1. 已完成的关键任务和结果
2. 重要的文件路径、配置、决策
3. 未完成的任务和当前进度
4. 任何冲突的指令（如果存在）
用中文回复，直接输出摘要，不需要解释。`;

// ============================================================
// 确定性事实台账（deterministic fact ledger）
//
// 为什么需要它：LLM 摘要会丢事实，而且丢得**不可预测**——同一份历史两次摘要
// 可能一次记得住 `src/a.ts` 改过、一次忘了。压缩后模型于是重复读文件、重复
// 改同一处、忘记已经失败的验证命令。这里把"哪些文件被改过 / 哪些验证跑过什么
// 结果 / 哪些工具反复失败"从历史里**确定性**地抽出来，不经过模型，压缩后固定
// 注入。代价是几百字符，收益是压缩后不再丢失关键状态（对标 Codex 的
// context-window summary 结构、OpenHands 的 condensation 里保留的状态栏）。
// ============================================================

const MUTATION_TOOL_NAMES = new Set([
  "write",
  "patch",
  "patch_anchored",
  "edit",
  "multiedit",
  "multi_edit",
  "apply_patch",
  "str_replace_editor",
]);

export interface CompactionFactLedger {
  /** 被修改过的文件（按首次出现顺序，去重）。 */
  mutatedFiles: string[];
  /** 执行过的验证命令及其最新判定。 */
  verifications: Array<{ command: string; verdict: "pass" | "fail" | "unknown" }>;
  /** 反复失败（>=2 次）的工具，提示模型不要再原地重试。 */
  repeatedFailures: Array<{ tool: string; count: number; signature: string }>;
  /** 压缩时仍然存在的合成状态块（计划 / 决策台账 / 待办等）。 */
  activeStateBlocks: string[];
  /** Core 5.0: 从用户指令中确定性提取的关键硬约束，防止长上下文压缩后遗忘。 */
  preservedConstraints?: string[];
}

const USER_CONSTRAINT_CLAUSE_RE =
  /(?:不要|禁止|严禁|不得|不能|必须|务必|只读|请勿|不可|must\s+not|do\s+not|don't|never\s+|must\s+|without\s+modifying|do\s+not\s+modify|only\s+modify)/i;

function extractConstraintClauses(text: string): string[] {
  const out: string[] = [];
  const segments = String(text ?? "")
    .split(/[\r\n。！？；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 140);
  for (const seg of segments) {
    if (USER_CONSTRAINT_CLAUSE_RE.test(seg)) {
      out.push(seg);
    }
  }
  return out;
}

function parseCallArgs(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  try {
    const args = typeof raw === "string" ? JSON.parse(raw) : raw;
    return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function callPathArgument(raw: unknown): string {
  const record = parseCallArgs(raw);
  for (const key of ["path", "file_path", "filePath", "target", "filename"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function callCommandArgument(raw: unknown): string {
  const record = parseCallArgs(raw);
  for (const key of ["command", "cmd", "script", "commandId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * 从工具结果文本推断判定。
 *
 * 注意：不能用 `\b` 包裹 "error:" 这类以冒号结尾的备选——`\b` 要求边界字符是
 * 单词字符，"error:" 后面紧跟冒号时永远匹配不上，会让所有失败都被记成 unknown。
 */
function textLooksLikeFailure(text: string): boolean {
  if (/\b(?:0 failed|no failures|all tests passed)\b/i.test(text)) return false;
  return /(?:^|[\s:])(?:failed|failure|FAIL|error|Error|ERROR|Traceback|exception|Exception)\b/.test(text);
}

/**
 * 这条 bash 命令是否"像一次验证"（测试/构建/lint/类型检查）。
 *
 * 只有这类命令的失败才该记进 `verifications` 台账。`echo foo`、`ls` 这类
 * 普通命令失败（最典型的是审批被拒）不代表"验证没过"——把它记成验证失败，
 * 收尾门禁就会把一次正常结束的 run 判成 incomplete 并暂停（退出码 2）。
 *
 * 注意：这里刻意**不**从 `session/outcome-evidence.ts` 导入
 * `commandVerificationKind`。那个模块属于 domain 层，而本文件属于
 * core-services 层，`core-services -> domain` 是被 `dep-layers --strict`
 * 禁止的反向边。两处判定各自独立维护，语义保持一致。
 */
function looksLikeVerificationCommand(command: string): boolean {
  const normalized = command.trim();
  if (!normalized) return false;
  // 带 shell 控制流的复合命令无法可靠归因，不计入验证台账。
  if (/[;&|<>`\r\n]|\$\(/.test(normalized)) return false;
  return /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|build|lint|typecheck|type-check)(?::[\w-]+)?(?:\s|$)|node(?:\.exe)?\s+--test(?:\s|$)|(?:(?:npx|pnpm\s+exec)\s+)?(?:vitest|jest|mocha|pytest|py\.test|tsc|eslint|mypy|ruff)(?:\s|$)|python(?:3)?\s+-m\s+(?:pytest|unittest)(?:\s|$)|(?:cargo|go|dotnet|mvn(?:w)?|gradle(?:w)?)\s+(?:test|build)(?:\s|$))/i.test(normalized);
}

const NON_DETERMINISTIC_VERIFY_ERROR_CODES = new Set([
  "TOOL_TIMEOUT",
  "VERIFY_TIMEOUT",
  "TOOL_CANCELED",
  "VERIFY_COMMAND_NOT_REGISTERED",
  "VERIFY_UNKNOWN_OUTCOME",
]);

function toolResultVerdict(content: string): "pass" | "fail" | "unknown" {
  const text = content ?? "";
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(text) as unknown;
    if (candidate && typeof candidate === "object") parsed = candidate as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (parsed) {
    const errObj = parsed.error && typeof parsed.error === "object"
      ? (parsed.error as Record<string, unknown>)
      : null;
    const errCode = typeof errObj?.code === "string" ? errObj.code.toUpperCase() : "";
    if (errCode && NON_DETERMINISTIC_VERIFY_ERROR_CODES.has(errCode)) {
      return "unknown";
    }
    if (parsed.is_error === true) return "fail";
    const output = typeof parsed.output === "string" ? parsed.output : "";
    const meta = (parsed.meta ?? {}) as Record<string, unknown>;
    const exitCode = Number(meta.exitCode ?? meta.exit_code);
    if (Number.isFinite(exitCode)) return exitCode === 0 ? "pass" : "fail";
    if (textLooksLikeFailure(output)) return "fail";
    if (/\b(?:passed|PASS|success|succeeded)\b/i.test(output)) return "pass";
    return "unknown";
  }
  // 非 JSON 结果（部分工具直接回纯文本）：仍按文本特征判定，
  // 否则所有纯文本失败都会被记成 unknown，反复失败就统计不出来。
  if (textLooksLikeFailure(text)) return "fail";
  if (/\b(?:passed|PASS|success|succeeded)\b/.test(text)) return "pass";
  return "unknown";
}

/**
 * 从历史中抽取确定性事实。纯函数，不调用模型，幂等。
 * 只看最后 `scanLimit` 条消息，避免长会话里 O(n) 全量扫描。
 */
export function buildFactLedger(messages: Message[], scanLimit = 200): CompactionFactLedger {
  const start = Math.max(0, messages.length - Math.max(1, scanLimit));
  const calls = new Map<string, { name: string; path: string; command: string }>();
  const mutatedFiles: string[] = [];
  const seenFiles = new Set<string>();
  const verifications = new Map<string, "pass" | "fail" | "unknown">();
  const failureCounts = new Map<string, { tool: string; count: number; signature: string }>();
  const activeStateBlocks: string[] = [];
  const preservedConstraints: string[] = [];
  const seenConstraints = new Set<string>();

  for (let i = start; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        if (!call?.id) continue;
        const name = String(call.function?.name ?? "").toLowerCase();
        const filePath = callPathArgument(call.function?.arguments);
        const command = callCommandArgument(call.function?.arguments);
        calls.set(call.id, { name, path: filePath, command });
        if (MUTATION_TOOL_NAMES.has(name) && filePath) {
          const normalized = filePath.replace(/\\/g, "/");
          if (!seenFiles.has(normalized)) {
            seenFiles.add(normalized);
            mutatedFiles.push(normalized);
          }
        }
        if (name === "bash" || name === "shell" || name === "verify") {
          const command = callCommandArgument(call.function?.arguments);
          // 只有真正像验证命令的才进台账。`echo foo`、`ls` 这类普通 bash 命令
          // 失败（例如审批被拒）不代表"验证没过"，记进去会让收尾门禁误判任务未完成。
          // `verify` 工具本身即验证语义，不受此限。
          if (command && (name === "verify" || looksLikeVerificationCommand(command))) {
            if (!verifications.has(command)) verifications.set(command, "unknown");
          }
        }
      }
      continue;
    }
    if (message.role === "tool" && message.tool_call_id) {
      const call = calls.get(message.tool_call_id);
      if (!call) continue;
      const verdict = toolResultVerdict(message.content ?? "");
      if (verdict === "fail") {
        // 以"工具 + 命令/目标路径"为键：同一个 npm test 反复失败才算反复失败，
        // 不同命令各自失败一次不算。
        const key = `${call.name}::${call.command || call.path || ""}`;
        const entry = failureCounts.get(key) ?? {
          tool: call.name,
          count: 0,
          signature: call.command || call.path || call.name,
        };
        entry.count += 1;
        failureCounts.set(key, entry);
      }
      if (call.name === "bash" || call.name === "shell" || call.name === "verify") {
        const command = call.command;
        // 与上面的登记条件保持一致：非验证命令不写判定，避免污染收尾门禁。
        if (command && (call.name === "verify" || looksLikeVerificationCommand(command))) {
          if (call.name === "verify" && String(message.content ?? "").includes("VERIFY_COMMAND_NOT_REGISTERED")) {
            verifications.delete(command);
          } else {
            verifications.set(command, verdict);
          }
        }
      }
      continue;
    }
    if (message.role === "user" && !message.synthetic_reason && message.content) {
      for (const clause of extractConstraintClauses(message.content)) {
        const key = clause.toLowerCase();
        if (!seenConstraints.has(key)) {
          seenConstraints.add(key);
          preservedConstraints.push(clause);
        }
      }
      continue;
    }
    if (message.role === "user" && message.synthetic_reason) {
      // Carry forward prior deterministic fact ledger entries across multi-round compaction
      if (
        message.synthetic_reason === "compaction_summary" &&
        typeof message.content === "string" &&
        message.content.includes("【确定性事实台账")
      ) {
        const lines = message.content.split(/\r?\n/);
        for (const line of lines) {
          const filesMatch = line.match(/^\s*-\s*已修改文件:\s*(.+)$/);
          if (filesMatch) {
            for (const f of filesMatch[1].split(",").map((s) => s.trim()).filter(Boolean)) {
              const normalized = f.replace(/\\/g, "/");
              if (!seenFiles.has(normalized)) {
                seenFiles.add(normalized);
                mutatedFiles.push(normalized);
              }
            }
          }
          const constraintsMatch = line.match(/^\s*-\s*关键用户约束:\s*(.+)$/);
          if (constraintsMatch) {
            for (const c of constraintsMatch[1].split("；").map((s) => s.trim()).filter(Boolean)) {
              const key = c.toLowerCase();
              if (!seenConstraints.has(key)) {
                seenConstraints.add(key);
                preservedConstraints.push(c);
              }
            }
          }
        }
      }
      const label = {
        plan_state: "计划(plan_state)",
        decision_ledger: "决策台账(decision_ledger)",
        run_side_effects: "副作用台账(run_side_effects)",
        verification_audit: "验证审计(verification_audit)",
      }[message.synthetic_reason as string];
      if (label && !activeStateBlocks.includes(label)) activeStateBlocks.push(label);
    }
  }

  return {
    mutatedFiles: mutatedFiles.slice(-20),
    verifications: [...verifications.entries()]
      .slice(-8)
      .map(([command, verdict]) => ({ command: command.slice(0, 160), verdict })),
    repeatedFailures: [...failureCounts.values()]
      .filter((entry) => entry.count >= 2)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)
      .map((entry) => ({ tool: entry.tool, count: entry.count, signature: entry.signature.slice(0, 120) })),
    activeStateBlocks,
    ...(preservedConstraints.length > 0 ? { preservedConstraints: preservedConstraints.slice(-8) } : {}),
  };
}

/** 把事实台账渲染成注入块。空台账返回空串（不占预算）。 */
export function formatFactLedger(ledger: CompactionFactLedger): string {
  const lines: string[] = [];
  if (ledger.mutatedFiles.length > 0) {
    lines.push(`- 已修改文件: ${ledger.mutatedFiles.join(", ")}`);
  }
  if (ledger.verifications.length > 0) {
    const rendered = ledger.verifications.map(({ command, verdict }) => {
      const mark = verdict === "pass" ? "✔" : verdict === "fail" ? "✘" : "?";
      return `${mark} \`${command}\``;
    });
    lines.push(`- 验证记录: ${rendered.join("；")}`);
  }
  if (ledger.repeatedFailures.length > 0) {
    lines.push(
      `- 反复失败: ${ledger.repeatedFailures
        .map(({ tool, count, signature }) => `${tool}×${count}${signature && signature !== tool ? `(${signature})` : ""}`)
        .join(", ")}（不要用相同参数原地重试）`
    );
  }
  if (ledger.activeStateBlocks.length > 0) {
    lines.push(`- 仍生效的状态块: ${ledger.activeStateBlocks.join(", ")}`);
  }
  if (ledger.preservedConstraints && ledger.preservedConstraints.length > 0) {
    lines.push(`- 关键用户约束: ${ledger.preservedConstraints.join("；")}`);
  }
  if (lines.length === 0) return "";
  return `【确定性事实台账（压缩时自动抽取，未经模型改写）】\n${lines.join("\n")}`;
}

export interface CompactionRetentionReport {
  ok: boolean;
  retentionRate: number;
  totalTrackedFacts: number;
  retainedFacts: number;
  missingMutatedFiles: string[];
  missingVerifications: string[];
  missingConstraints: string[];
}

/**
 * Core 5.0: Deterministically verify that critical facts (mutated files,
 * verification commands, and user constraints) survive context compaction.
 */
export function verifyCompactionRetention(
  beforeMessages: Message[],
  afterMessages: Message[]
): CompactionRetentionReport {
  const beforeLedger = buildFactLedger(beforeMessages);
  const afterCorpus = afterMessages
    .flatMap((m) => {
      const parts = [String(m.content ?? "")];
      for (const tc of m.tool_calls ?? []) {
        const args = tc?.function?.arguments;
        if (typeof args === "string") parts.push(args);
        else if (args && typeof args === "object") parts.push(JSON.stringify(args));
      }
      return parts;
    })
    .join("\n")
    .toLowerCase();

  const missingMutatedFiles = beforeLedger.mutatedFiles.filter(
    (file) => !afterCorpus.includes(file.toLowerCase())
  );
  const missingVerifications = beforeLedger.verifications
    .map((v) => v.command)
    .filter((cmd) => !afterCorpus.includes(cmd.toLowerCase()));
  const missingConstraints = (beforeLedger.preservedConstraints ?? []).filter(
    (clause) => !afterCorpus.includes(clause.toLowerCase())
  );

  const totalTrackedFacts =
    beforeLedger.mutatedFiles.length +
    beforeLedger.verifications.length +
    (beforeLedger.preservedConstraints?.length ?? 0);
  const missingCount =
    missingMutatedFiles.length + missingVerifications.length + missingConstraints.length;
  const retainedFacts = Math.max(0, totalTrackedFacts - missingCount);
  const retentionRate = totalTrackedFacts === 0 ? 1 : retainedFacts / totalTrackedFacts;

  return {
    ok: missingCount === 0,
    retentionRate,
    totalTrackedFacts,
    retainedFacts,
    missingMutatedFiles,
    missingVerifications,
    missingConstraints,
  };
}

/**
 * 台账里还有未通过的验证记录吗？
 *
 * 用于反哺早停检测：如果确定性台账显示某条验证命令最后一次是 ✘，
 * 那么此刻声称"全部完成"就是没有依据的——不管模型措辞多谨慎。
 * 返回未通过的验证命令（供提示语引用），没有则返回空数组。
 */
export function unresolvedVerifications(ledger: CompactionFactLedger): string[] {
  return ledger.verifications.filter((entry) => entry.verdict === "fail").map((entry) => entry.command);
}

/**
 * 依据剩余预算决定压缩后保留多少条最近消息。
 *
 * 旧实现固定保留 6 条，但 6 条工具密集的消息可能就有 2 万 token，压缩完立刻
 * 又超阈值，形成"压缩 → 立刻再压缩"的抖动。这里用 token 预算反推条数：
 * 从最新往前累计，直到用完 `recentBudgetTokens` 或达到 `maxKeep`。
 *
 * 关键约束（对齐 Grok Build `fit_conversation_to_budget` 的
 * `while matches!(body.get(start), Some(ToolResult)) { start += 1 }`）：
 * 保留窗口**不能以 tool 结果开头**。否则窗口里出现一条没有对应 assistant
 * tool_call 的 tool 消息，OpenAI 兼容接口直接 400；即便不报错，模型也会看到
 * 一条无主的工具输出，无从判断它属于哪个请求。
 *
 * 修法：窗口起点落在 tool 消息上时，向前扩展直到包含声明它的 assistant 消息。
 * 这会让实际保留量略超预算，但正确性优先——超预算的部分下一轮压缩会再处理，
 * 而协议违例是硬失败。
 */
export function resolveRecentKeepByBudget(
  messages: Message[],
  options: { recentBudgetTokens: number; maxKeep?: number; minKeep?: number }
): number {
  const maxKeep = Math.max(1, options.maxKeep ?? 40);
  const minKeep = Math.max(1, Math.min(maxKeep, options.minKeep ?? 2));
  const budget = Math.max(1, options.recentBudgetTokens);
  let used = 0;
  let keep = 0;
  for (let i = messages.length - 1; i >= 0 && keep < maxKeep; i--) {
    const cost = estimateMessageTokens(messages[i]!);
    if (keep >= minKeep && used + cost > budget) break;
    used += cost;
    keep++;
  }
  keep = Math.max(minKeep, keep);
  return extendKeepToOwningToolCall(messages, keep, maxKeep);
}

/**
 * 若保留窗口以 tool 结果开头，向前扩展直到把声明它的 assistant 消息包进来。
 *
 * 找不到声明者（真正的孤儿，例如上游已经坏掉的历史）时保持原样——
 * 那是 `validateCompactedHistory` 该拦的问题，不该在这里静默吞掉。
 */
function extendKeepToOwningToolCall(messages: Message[], keep: number, maxKeep: number): number {
  let next = keep;
  while (next < messages.length && next < maxKeep) {
    const startIndex = messages.length - next;
    const first = messages[startIndex];
    if (!first || first.role !== "tool") break;
    // 向前找最近一条声明了这个 tool_call_id 的 assistant 消息。
    let ownerIndex = -1;
    for (let i = startIndex - 1; i >= 0; i--) {
      const message = messages[i]!;
      if ((message.tool_calls ?? []).some((call) => call.id === first.tool_call_id)) {
        ownerIndex = i;
        break;
      }
    }
    if (ownerIndex < 0) break;
    next = messages.length - ownerIndex;
  }
  return next;
}

export class ContextCompactor {
  private maxTokens: number;
  private model: string;
  private summarizer?: ContextSummaryCallback;
  private minSummaryChars: number;
  private maxSummaryAttempts: number;
  private breakerThreshold: number;
  /** 会话级连续摘要失败计数；成功一次（LLM 摘要达标）后清零。 */
  private consecutiveFailures = 0;
  private promptCache: PromptCacheEnvelope | null = null;

  constructor(
    maxTokens = 6000,
    model = "deepseek-flash",
    options: {
      summarizer?: ContextSummaryCallback;
      minSummaryChars?: number;
      maxSummaryAttempts?: number;
      breakerThreshold?: number;
    } = {}
  ) {
    this.maxTokens = maxTokens;
    this.model = model;
    this.summarizer = options.summarizer;
    this.minSummaryChars = Math.max(20, options.minSummaryChars ?? 500);
    this.maxSummaryAttempts = Math.max(1, Math.min(3, options.maxSummaryAttempts ?? 3));
    this.breakerThreshold = Math.max(1, options.breakerThreshold ?? resolveIntEnv("QLING_COMPACTION_BREAKER", 3));
  }

  setSummarizer(summarizer: ContextSummaryCallback): void {
    this.summarizer = summarizer;
  }

  setPromptCache(envelope: PromptCacheEnvelope | null): void {
    this.promptCache = envelope;
  }

  /** 会话级熔断状态（供调用方观测/测试）。 */
  getCompactionState(): { consecutiveFailures: number; breakerOpen: boolean; breakerThreshold: number } {
    return {
      consecutiveFailures: this.consecutiveFailures,
      breakerOpen: this.isBreakerOpen(),
      breakerThreshold: this.breakerThreshold,
    };
  }

  /** 会话重置时清零连续失败计数，恢复 LLM 摘要尝试。 */
  resetBreaker(): void {
    this.consecutiveFailures = 0;
  }

  private isBreakerOpen(): boolean {
    return this.consecutiveFailures >= this.breakerThreshold;
  }

  // 检查是否需要压缩
  needsCompaction(messages: Message[]): boolean {
    return this.estimateTokens(messages) > this.maxTokens;
  }

  /** 当前上下文估计 token（本地估算，非 provider usage），供 /context 与压缩决策共用。 */
  estimateTokens(messages: Message[]): number {
    return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  }

  /** 当前触发阈值。 */
  getMaxTokens(): number {
    return this.maxTokens;
  }

  /**
   * 按预算自动决定 recentKeep 的压缩入口。
   *
   * 保留窗口默认占触发阈值的 30%（可用 QLING_COMPACT_RECENT_RATIO 调整）。
   * 这样压缩后剩余上下文大致落在阈值的 30%~60%，不会"刚压缩完立刻又触发"。
   *
   * 2026-11 增强：压缩后**实际**再估一次 token。如果仍然超过阈值（摘要本身很长、
   * 或 tool chain 保护把窗口撑大了），就缩小窗口重试一次。旧实现只"猜"窗口大小，
   * 猜错的结果是下一轮立刻又触发压缩——每轮一次模型调用，白白烧钱。
   */
  async compactToBudget(
    messages: Message[],
    options: { theme?: string; recentRatio?: number; maxKeep?: number; verifyRatio?: number } = {}
  ): Promise<CompactResult & { recentKeep: number; beforeTokens?: number; afterTokens?: number }> {
    const ratioRaw = Number(options.recentRatio ?? process.env.QLING_COMPACT_RECENT_RATIO);
    const ratio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? Math.min(0.8, ratioRaw) : 0.3;
    const verifyRaw = Number(options.verifyRatio ?? process.env.QLING_COMPACT_VERIFY_RATIO);
    // 压缩后目标水位：默认阈值的 85%（即触发点本身），留一点余量给下一轮新增消息。
    const verifyRatio = Number.isFinite(verifyRaw) && verifyRaw > 0 ? Math.min(0.95, verifyRaw) : 0.85;
    const beforeTokens = this.estimateTokens(messages);
    const maxKeep = options.maxKeep;

    const firstKeep = resolveRecentKeepByBudget(messages, {
      recentBudgetTokens: Math.max(500, Math.floor(this.maxTokens * ratio)),
      maxKeep,
    });
    const first = await this.compactDetailed(messages, firstKeep, { theme: options.theme });
    if (first.status !== "compacted") {
      return { ...first, recentKeep: firstKeep, beforeTokens, afterTokens: beforeTokens };
    }
    let afterTokens = this.estimateTokens(first.messages);
    let recentKeep = firstKeep;
    let outcome = first;

    // 压缩后仍在水位线以上 → 用更小的窗口重试一次（只重试一次，避免反复调用模型）。
    const target = Math.floor(this.maxTokens * verifyRatio);
    if (afterTokens > target && firstKeep > 2) {
      const retryKeep = Math.max(
        2,
        Math.min(firstKeep - 1, resolveRecentKeepByBudget(messages, {
          recentBudgetTokens: Math.max(400, Math.floor((this.maxTokens * ratio) / 2)),
          maxKeep,
        }))
      );
      if (retryKeep < firstKeep) {
        const retry = await this.compactDetailed(messages, retryKeep, { theme: options.theme });
        if (retry.status === "compacted") {
          const retryTokens = this.estimateTokens(retry.messages);
          if (retryTokens < afterTokens) {
            outcome = retry;
            recentKeep = retryKeep;
            afterTokens = retryTokens;
          }
        }
      }
    }
    return { ...outcome, recentKeep, beforeTokens, afterTokens };
  }

  /**
   * 压缩净收益门禁。
   *
   * 摘要本身有固定开销（提示词模板 + "本会话从上一轮继续"之类的样板文字），
   * 当历史很短时，摘要可能**比被替换掉的内容还长**。实测过 5 条消息
   * `8610 → 8654.25 tokens`：压缩不但没省，反而多花 44 token，还白烧一次模型调用。
   *
   * 判据：压缩后估算 token 必须比压缩前**实质下降**（至少省 `minSavingsRatio`），
   * 否则视为负收益，不应用结果。唯一的例外是压缩前已经超出硬阈值
   * （`hardLimitRatio * maxTokens`）——那种情况再亏也得压，否则下一轮直接超窗。
   */
  shouldApplyCompaction(
    beforeTokens: number,
    afterTokens: number,
    options: { minSavingsRatio?: number; hardLimitRatio?: number } = {}
  ): boolean {
    const minSavingsRaw = Number(options.minSavingsRatio ?? process.env.QLING_COMPACT_MIN_SAVINGS_RATIO);
    const minSavings = Number.isFinite(minSavingsRaw) && minSavingsRaw >= 0 ? Math.min(0.9, minSavingsRaw) : 0.05;
    const hardRaw = Number(options.hardLimitRatio ?? process.env.QLING_COMPACT_HARD_LIMIT_RATIO);
    const hardRatio = Number.isFinite(hardRaw) && hardRaw > 0 ? Math.min(1.5, hardRaw) : 1;
    // 已经越过硬阈值：无论省不省都得压，否则下一轮必然超窗失败。
    if (beforeTokens > this.maxTokens * hardRatio) return true;
    if (afterTokens >= beforeTokens) return false;
    const saved = (beforeTokens - afterTokens) / Math.max(1, beforeTokens);
    return saved >= minSavings;
  }

  // 执行压缩：摘要旧消息 + 保留 recent
  async compact(
    messages: Message[],
    recentKeep = 6,
    options: { theme?: string } = {}
  ): Promise<Message[]> {
    return (await this.compactDetailed(messages, recentKeep, options)).messages;
  }

  async compactDetailed(
    messages: Message[],
    recentKeep = 6,
    options: { theme?: string } = {}
  ): Promise<CompactResult> {
    const modifiedFiles = getModifiedFilesFromHistory(messages);
    const skeletonizedAll = skeletonizeMessages(messages, modifiedFiles);

    if (skeletonizedAll.length <= recentKeep + 1) {
      return { messages: skeletonizedAll, status: "skipped" };
    }

    // recent 必须包含完整的 tool_call chain（最近的 assistant 的 tool_calls + 对应 tool 结果）
    // 保护机制：若 recentKeep 内有 tool 消息对，往外扩直到找到对应的 assistant message
    let recentMsgs = skeletonizedAll.slice(-recentKeep);
    const recentStartIdx = skeletonizedAll.length - recentMsgs.length;

    // 检查 recent 中是否有 tool 消息构建链路完整性
    let protectedStartIdx = recentStartIdx;
    for (let i = 0; i < recentMsgs.length; i++) {
      const msg = recentMsgs[i];
      if (msg.role === "tool") {
        const toolAbsIdx = recentStartIdx + i;
        const assistantIdx = findLinkedAssistantIndex(skeletonizedAll, toolAbsIdx);
        const chainStartIdx = assistantIdx >= 0 ? assistantIdx : toolAbsIdx;
        if (chainStartIdx < protectedStartIdx) {
          protectedStartIdx = chainStartIdx;
        }
      }
    }

    if (protectedStartIdx < recentStartIdx) {
      recentMsgs = skeletonizedAll.slice(protectedStartIdx);
      console.error(`📦 保护 tool chain，向外扩展 recent 到 ${skeletonizedAll.length - protectedStartIdx} 条`);
    }

    // oldMsgs = recent 之前的所有消息（不含 system，因为 AgentLoop.messages 不含 system）
    const oldMsgs = skeletonizedAll.slice(0, skeletonizedAll.length - recentMsgs.length);

    // 1. 冲突检测（Lesson 12: Context Pruning）
    const conflicts = detectConflicts(skeletonizedAll);
    if (conflicts.length > 0) {
      console.error(`⚠️ 检测到 ${conflicts.length} 处指令冲突`);
    }

    // 2. 防毒扫描（Lesson 12: Context Validation）
    const poisonFindings: { index: number; patterns: string[] }[] = [];
    for (let i = 0; i < oldMsgs.length; i++) {
      const findings = detectPoison(oldMsgs[i]);
      if (findings.length > 0) {
        poisonFindings.push({ index: i, patterns: findings });
      }
    }
    let cleanedOldMsgs = oldMsgs;
    if (poisonFindings.length > 0) {
      console.error(`🚨 检测到 ${poisonFindings.length} 处可能的提示注入`);
      // 过滤掉有毒消息
      const cleanOld = oldMsgs.filter((_, i) => {
        return !poisonFindings.some((p) => p.index === i);
      });
      if (cleanOld.length >= 1) {
        cleanedOldMsgs = cleanOld;
      }
    }

    // 3. 摘要旧消息（可选主题焦点）
    const oldText = cleanedOldMsgs
      .filter((message) => !message.synthetic_reason)
      .map((m) => `${m.role}: ${m.content}`)
      .join("\n\n");

    const theme = options.theme?.trim();
    const summaryResult = await this.summarize(oldText, theme);
    const summary = summaryResult.text;
    if (!summary.trim() && oldText.trim()) {
      return {
        messages: [...messages],
        status: "failed",
        reason: "summary generation returned no usable content",
        summarySource: summaryResult.source,
        consecutiveFailures: this.consecutiveFailures,
        breakerOpen: this.isBreakerOpen(),
      };
    }

    // 4. 构建冲突警告（如果有）
    let conflictNote = "";
    if (conflicts.length > 0) {
      conflictNote = conflicts
        .map(
          (c) =>
            `- 第${c.msgA}条与第${c.msgB}条冲突: ${c.reason}`
        )
        .join("\n");
    }

    // 用 user 消息注入摘要（AgentLoop.messages 不含 system role）
    const result: Message[] = [];

    // 确定性事实台账：不经过模型，压缩后固定注入，避免摘要丢事实后模型重复劳动。
    const factLedger = formatFactLedger(buildFactLedger(messages));
    // 增量摘要：如果被压缩的旧历史里已经有上一次的摘要，把它作为"更早历史"的前缀
    // 交给模型，而不是丢掉。否则第二次压缩会忘记第一次压缩保留的内容（长任务
    // 里这是最典型的"越压越傻"）。
    const priorSummary = oldMsgs
      .filter(
        (message) =>
          message.synthetic_reason === "compaction_summary" &&
          message.content.startsWith("【会话记忆摘要")
      )
      .map((message) => message.content)
      .join("\n\n");
    const summaryBody = [priorSummary, summary].filter((part) => part.trim()).join("\n\n");

    if (factLedger) {
      result.push({
        role: "user",
        content: factLedger,
        synthetic_reason: "compaction_summary",
        synthetic_key: `compact-ledger-${hashMessages(messages).slice(0, 12)}`,
      });
    }

    if (summaryBody || conflictNote || theme) {
      const themeLine = theme ? `【保留主题】${theme}\n` : "";
      result.push({
        role: "user",
        content:
          `【会话记忆摘要（压缩后）】\n${themeLine}${summaryBody}${
            conflictNote ? `\n\n⚠️ 冲突警告：\n${conflictNote}` : ""
          }`,
        synthetic_reason: "compaction_summary",
        synthetic_key: `compact-${Date.now()}`,
      });
    }

    const deterministic = skeletonizedAll.filter(
      (message) =>
        message.synthetic_reason === "runtime_environment" ||
        message.synthetic_reason === "dynamic_context" ||
        message.synthetic_reason === "state_snapshot" ||
        message.synthetic_reason === "run_side_effects" ||
        message.synthetic_reason === "plan_state" || message.synthetic_reason === "decision_ledger" || message.synthetic_reason === "verification_audit" ||
        message.synthetic_reason === "interrupted_run"
    );
    for (const message of deterministic) {
      if (
        !result.some(
          (candidate) =>
            candidate.synthetic_reason === message.synthetic_reason &&
            candidate.synthetic_key === message.synthetic_key
        ) &&
        !recentMsgs.includes(message)
      ) {
        result.push({ ...message });
      }
    }

    const lastRealUser = [...skeletonizedAll]
      .reverse()
      .find((message) => message.role === "user" && !message.synthetic_reason);
    if (
      lastRealUser &&
      !recentMsgs.includes(lastRealUser) &&
      !result.some(
        (message) =>
          message.role === "user" &&
          !message.synthetic_reason &&
          message.content === lastRealUser.content
      )
    ) {
      result.push({ ...lastRealUser });
    }

    result.push(...recentMsgs);
    // 压缩可能截断 tool 链（recent 边界、骨架化、摘要注入），发送前再做一次
    // 历史修复，保证 assistant.tool_calls 与 tool 结果严格配对。
    const repaired = repairHistory(result);
    const finalMessages = repaired.messages;
    const validation = validateCompactionCandidate(messages, finalMessages);
    if (!validation.ok) {
      return {
        messages: [...messages],
        status: "failed",
        reason: `compaction candidate rejected: ${validation.reason}`,
        summarySource: summaryResult.source,
        consecutiveFailures: this.consecutiveFailures,
        breakerOpen: this.isBreakerOpen(),
        historyRepair: repaired.report,
      };
    }
    const preservedSyntheticReasons = [...new Set(finalMessages
      .map((message) => message.synthetic_reason)
      .filter((value) => typeof value === "string")
      .map(String))];
    return {
      messages: finalMessages,
      status: "compacted",
      summarySource: summaryResult.source,
      consecutiveFailures: this.consecutiveFailures,
      breakerOpen: this.isBreakerOpen(),
      historyRepair: repaired.report,
      checkpoint: {
        beforeHash: hashMessages(messages),
        afterHash: hashMessages(finalMessages),
        preservedSyntheticReasons,
        sourceMessageCount: messages.length,
        resultMessageCount: finalMessages.length,
        createdAt: Date.now(),
      },
    };
  }

  // 精简超长工具结果
  trimToolResult(msg: Message): Message {
    if (msg.role !== "tool") return msg;
    const MAX_TOOL_OUTPUT = 800;
    if (msg.content.length <= MAX_TOOL_OUTPUT) return msg;

    const trimmed =
      msg.content.slice(0, MAX_TOOL_OUTPUT) + "\n...（已截断）";
    return { ...msg, content: trimmed };
  }

  // 扫描上下文中的冲突（供 AgentLoop 主动警告）
  countConflicts(messages: Message[]): number {
    const prior = CONFLICTING_PATTERNS.map(() => 0);
    let count = 0;
    for (const msg of messages) {
      const { left, right } = conflictMask(msg);
      for (let k = 0; k < prior.length; k++) {
        if (right & (1 << k)) count += prior[k];
        if (left & (1 << k)) prior[k]++;
      }
    }
    return count;
  }

  scanConflicts(messages: Message[]): ConflictPair[] {
    return detectConflicts(messages);
  }

  // 扫描上下文中的注入（供 AgentLoop 主动警告）
  scanPoison(messages: Message[]): { index: number; patterns: string[] }[] {
    const findings: { index: number; patterns: string[] }[] = [];
    for (let i = 0; i < messages.length; i++) {
      const patterns = detectPoison(messages[i]);
      if (patterns.length > 0) {
        findings.push({ index: i, patterns });
      }
    }
    return findings;
  }

  // 使用当前 provider 的回调；不可用时走确定性本地摘要。
  // 摘要过短（< minSummaryChars）或抛错计入会话级连续失败；达到熔断阈值后
  // 直接跳过 LLM，改走确定性本地摘要，避免反复浪费 provider 调用。
  private async summarize(
    text: string,
    theme?: string
  ): Promise<{ text: string; source: "llm" | "local" | "none" }> {
    if (!text.trim()) return { text: "", source: "none" };
    let system = SUMMARY_PROMPT;
    if (theme?.trim()) {
      system +=
        `\n\n特别要求：优先保留与「${theme.trim()}」相关的事实、结论、路径与未决问题；` +
        `与主题无关的工具流水可更大幅度压缩。`;
    }
    if (this.summarizer && !this.isBreakerOpen()) {
      for (let attempt = 0; attempt < this.maxSummaryAttempts; attempt++) {
        const limit = Math.max(1000, Math.floor(12000 / Math.pow(2, attempt)));
        try {
          const summary = (
            await this.summarizer({
              systemPrompt: system,
              text: text.slice(0, limit),
              maxTokens: 700,
              ...(this.promptCache
                ? {
                    cacheSafePrefix: this.promptCache.stablePrefix,
                    promptCache: this.promptCache,
                  }
                : {}),
            })
          ).trim();
          if (summary.length >= this.minSummaryChars) {
            this.consecutiveFailures = 0;
            return { text: summary, source: "llm" };
          }
        } catch {
          // 计为一次失败，继续有界重试。
        }
        this.consecutiveFailures++;
        if (this.isBreakerOpen()) break;
      }
    }
    return { text: this.buildLocalFallbackSummary(text, theme), source: "local" };
  }

  private buildLocalFallbackSummary(text: string, theme?: string): string {
    const normalized = text.replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    const head = normalized.slice(0, 1800);
    const tail = normalized.length > 1800 ? normalized.slice(-900) : "";
    return [
      "【确定性本地摘要】",
      theme?.trim() ? `保留主题: ${theme.trim()}` : "",
      `历史开头: ${head}`,
      tail ? `历史结尾: ${tail}` : "",
    ].filter(Boolean).join("\n");
  }
}

export function skeletonizePython(code: string): string {
  const lines = code.split("\n");
  const result: string[] = [];
  let i = 0;
  const n = lines.length;

  while (i < n) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("def ")) {
      result.push(line);
      const indentMatch = line.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1] : "";

      i++;
      let folded = false;
      while (i < n) {
        const subLine = lines[i];
        if (subLine.trim() === "") {
          i++;
          continue;
        }
        const subIndentMatch = subLine.match(/^(\s*)/);
        const subIndent = subIndentMatch ? subIndentMatch[1].length : 0;
        if (subIndent > indent.length) {
          if (!folded) {
            result.push(indent + "    # ... (remaining body folded)");
            folded = true;
          }
          i++;
        } else {
          break;
        }
      }
      continue;
    }

    result.push(line);
    i++;
  }
  return result.join("\n");
}

export function skeletonizeBraceLanguage(code: string): string {
  let result = "";
  let i = 0;
  const n = code.length;
  let braceDepth = 0;

  while (i < n) {
    if (code.startsWith("//", i)) {
      const nextNewline = code.indexOf("\n", i);
      const end = nextNewline === -1 ? n : nextNewline;
      result += code.slice(i, end);
      i = end;
      continue;
    }
    if (code.startsWith("/*", i)) {
      const end = code.indexOf("*/", i);
      if (end === -1) {
        result += code.slice(i);
        i = n;
      } else {
        result += code.slice(i, end + 2);
        i = end + 2;
      }
      continue;
    }

    const char = code[i];
    if (char === '"' || char === "'" || char === "`") {
      result += char;
      const quote = char;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\" && i + 1 < n) {
          result += code[i] + code[i + 1];
          i += 2;
        } else {
          result += code[i];
          i++;
        }
      }
      if (i < n) {
        result += code[i];
        i++;
      }
      continue;
    }

    if (char === "{") {
      let startIdx = i - 1;
      while (startIdx >= 0 && code[startIdx] !== ";" && code[startIdx] !== "}" && code[startIdx] !== "{") {
        startIdx--;
      }
      const preceding = code.slice(startIdx + 1, i);
      const isContainer = /\b(class|interface|namespace|enum|struct)\b/.test(preceding);

      if (isContainer) {
        result += "{";
        braceDepth++;
        i++;
      } else {
        if (result.endsWith(" ") || result.endsWith("\t")) {
          result += "{\n  // ... (remaining body folded)\n";
        } else {
          result += " {\n  // ... (remaining body folded)\n";
        }
        let depth = 1;
        i++;
        while (i < n && depth > 0) {
          const c = code[i];
          if (c === '"' || c === "'" || c === "`") {
            const q = c;
            i++;
            while (i < n && code[i] !== q) {
              if (code[i] === "\\" && i + 1 < n) i += 2;
              else i++;
            }
            if (i < n) i++;
            continue;
          }
          if (code.startsWith("//", i)) {
            const nextNewline = code.indexOf("\n", i);
            i = nextNewline === -1 ? n : nextNewline;
            continue;
          }
          if (code.startsWith("/*", i)) {
            const end = code.indexOf("*/", i);
            i = end === -1 ? n : end + 2;
            continue;
          }
          if (c === "{") depth++;
          else if (c === "}") depth--;
          i++;
        }
        result += "}";
      }
      continue;
    }

    if (char === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      result += "}";
      i++;
      continue;
    }

    result += char;
    i++;
  }
  return result;
}

export function skeletonizeCode(code: string, ext: string): string {
  if (ext === ".py") {
    return skeletonizePython(code);
  } else if ([".ts", ".js", ".tsx", ".jsx", ".go", ".java", ".cpp", ".c", ".h"].includes(ext)) {
    return skeletonizeBraceLanguage(code);
  }
  return code;
}

export function getModifiedFilesFromHistory(messages: Message[]): Set<string> {
  const modified = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        if (tc.function.name === "write" || tc.function.name === "patch") {
          try {
            const args = typeof tc.function.arguments === "string"
              ? JSON.parse(tc.function.arguments)
              : tc.function.arguments;
            if (args && args.path) {
              modified.add(args.path);
            }
          } catch {
            // Ignore
          }
        }
      }
    }
  }
  return modified;
}

export function skeletonizeMessages(messages: Message[], modifiedFiles: Set<string>): Message[] {
  const result: Message[] = [];

  const toolCallMap = new Map<string, { name: string; path: string }>();
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        if (tc.id) {
          let filePath = "";
          try {
            const args = typeof tc.function.arguments === "string"
              ? JSON.parse(tc.function.arguments)
              : tc.function.arguments;
            if (args && args.path) {
              filePath = args.path;
            }
          } catch {
            // Ignore
          }
          toolCallMap.set(tc.id, { name: tc.function.name, path: filePath });
        }
      }
    }
  }

  for (const msg of messages) {
    if (msg.role === "tool" && msg.tool_call_id) {
      const callInfo = toolCallMap.get(msg.tool_call_id);
      if (callInfo && callInfo.name === "read" && callInfo.path) {
        const isModified = Array.from(modifiedFiles).some(f => {
          const normA = f.replace(/\\/g, "/").toLowerCase();
          const normB = callInfo.path.replace(/\\/g, "/").toLowerCase();
          return normA === normB || normA.endsWith(normB) || normB.endsWith(normA);
        });

        if (!isModified) {
          try {
            const toolResult = JSON.parse(msg.content);
            if (toolResult && !toolResult.is_error && typeof toolResult.output === "string") {
              const ext = path.extname(callInfo.path).toLowerCase();
              const skeletonized = skeletonizeCode(toolResult.output, ext);
              toolResult.output = skeletonized;
              result.push({
                ...msg,
                content: JSON.stringify(toolResult)
              });
              continue;
            }
          } catch {
            // Ignore
          }
        }
      }
    }
    result.push(msg);
  }

  return result;
}
export interface CompactionValidation {
  ok: boolean;
  reason?: string;
}

/**
 * 提交前校验：压缩候选不得丢失最新真实用户约束、不得制造孤儿 tool 消息或重复 tool_call id。
 * 失败时调用方必须保留原历史，而不是用半成品替换。
 */
export function validateCompactionCandidate(
  original: Message[],
  candidate: Message[]
): CompactionValidation {
  if (candidate.length === 0 && original.length > 0) {
    return { ok: false, reason: "candidate is empty" };
  }

  for (const requiredReason of ["plan_state", "decision_ledger"] as const) {
    const hadReason = original.some((m) => m.synthetic_reason === requiredReason);
    if (hadReason && !candidate.some((m) => m.synthetic_reason === requiredReason)) {
      return { ok: false, reason: `active ${requiredReason} was dropped` };
    }
  }

  const lastRealUser = [...original]
    .reverse()
    .find((message) => message.role === "user" && !message.synthetic_reason);
  if (
    lastRealUser &&
    !candidate.some(
      (message) =>
        message.role === "user" &&
        !message.synthetic_reason &&
        message.content === lastRealUser.content
    )
  ) {
    return { ok: false, reason: "latest user constraint was dropped" };
  }

  const declaredToolIds = new Set<string>();
  const answeredToolIds = new Set<string>();
  for (const message of candidate) {
    for (const call of message.tool_calls ?? []) {
      if (declaredToolIds.has(call.id)) {
        return { ok: false, reason: `duplicate tool_call id: ${call.id}` };
      }
      declaredToolIds.add(call.id);
    }
    if (message.role !== "tool") continue;
    if (!message.tool_call_id || !declaredToolIds.has(message.tool_call_id)) {
      // 逆序（结果先于调用）与孤儿同属协议违例：结果必须出现在声明之后。
      return { ok: false, reason: `orphan tool result: ${message.tool_call_id ?? "(missing)"}` };
    }
    if (answeredToolIds.has(message.tool_call_id)) {
      return { ok: false, reason: `duplicate tool result: ${message.tool_call_id}` };
    }
    answeredToolIds.add(message.tool_call_id);
  }
  for (const id of declaredToolIds) {
    if (!answeredToolIds.has(id)) {
      return { ok: false, reason: `missing tool result: ${id}` };
    }
  }

  return { ok: true };
}
