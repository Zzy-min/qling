import { randomUUID } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { TaskCompletionStatus } from "../execution/types.js";
import type { TaskExecutionDomain, ToolProgressActionKind } from "../types.js";
import type { StructuredTaskPlan } from "../plan/task-plan.js";
import { isPlanRelevantToPrompt, summarizeTaskPlan } from "../plan/task-plan.js";
import { resolveWorkspaceStatePath } from "../runtime-paths.js";
import {
  detectPrematureStopDetailed,
  type PrematureStopDetailedMatch,
} from "./premature-stop.js";

export type { TaskCompletionStatus };
export type EvidenceVerdict = "pass" | "fail" | "partial" | "unknown";
export type EvidenceSource =
  | "command"
  | "tool"
  | "filesystem"
  | "git"
  | "process"
  | "http"
  | "rule"
  | "llm_judge"
  | "side_effect";
export type DeliverableVerifier =
  | "file"
  | "git_diff"
  | "syntax"
  | "command"
  | "http"
  | "process"
  | "rule";

export interface DeliverableContract {
  id: string;
  claim: string;
  verifier?: DeliverableVerifier;
  required: boolean;
  freshnessMs?: number;
  /** @deprecated Use freshnessMs. */
  maxAgeMs?: number;
  allowLlmJudge?: boolean;
}

export interface EvidenceRecord {
  id: string;
  claim: string;
  source: EvidenceSource;
  commandOrTool?: string;
  artifactHash?: string;
  observedAt: number;
  verdict: EvidenceVerdict;
  scope: string;
  deterministic: boolean;
  redacted: boolean;
  sideEffect?: "none" | "workspace" | "process" | "network" | "external";
}

export interface OutcomeContract {
  objective: string;
  deliverables: DeliverableContract[];
  prohibitedSideEffects: Array<"workspace" | "process" | "network" | "external">;
  budget: {
    maxWallClockMs?: number;
    maxTokens?: number;
    maxToolCalls?: number;
    maxFailures?: number;
  };
}

export interface OutcomeEvaluation {
  status: "active" | "achieved" | "blocked";
  reason: string;
  missing: string[];
  failed: string[];
}

export class EvidenceLedger {
  private readonly records: EvidenceRecord[] = [];
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  record(
    input: Omit<EvidenceRecord, "id" | "redacted"> & { id?: string; redacted?: boolean }
  ): EvidenceRecord {
    const record: EvidenceRecord = {
      ...input,
      id: input.id ?? `evidence_${randomUUID()}`,
      redacted: input.redacted ?? false,
      observedAt: input.observedAt ?? this.now(),
    };
    this.records.push(record);
    return { ...record };
  }

  list(): EvidenceRecord[] {
    return this.records.map((record) => ({ ...record }));
  }
}

export function evaluateOutcomeContract(
  contract: OutcomeContract,
  evidence: readonly EvidenceRecord[],
  options: { now?: number } = {}
): OutcomeEvaluation {
  const now = options.now ?? Date.now();
  const prohibited = evidence.find(
    (record) =>
      record.source === "side_effect" &&
      record.sideEffect !== undefined &&
      contract.prohibitedSideEffects.includes(
        record.sideEffect as "workspace" | "process" | "network" | "external"
      )
  );
  if (prohibited) {
    return {
      status: "blocked",
      reason: `prohibited side effect observed: ${prohibited.sideEffect}`,
      missing: [],
      failed: [prohibited.claim],
    };
  }

  const missing: string[] = [];
  const failed: string[] = [];
  for (const deliverable of contract.deliverables.filter((item) => item.required)) {
    const freshnessMs = deliverable.freshnessMs ?? deliverable.maxAgeMs;
    const matching = evidence
      .filter((record) => record.claim === deliverable.claim)
      .filter((record) => freshnessMs === undefined || now - record.observedAt <= freshnessMs)
      .filter((record) => {
        if (!deliverable.verifier) return true;
        const expectedSources: Record<DeliverableVerifier, EvidenceSource[]> = {
          file: ["filesystem"],
          git_diff: ["git"],
          syntax: ["command", "tool"],
          command: ["command", "tool"],
          http: ["http"],
          process: ["process"],
          rule: ["rule"],
        };
        return expectedSources[deliverable.verifier].includes(record.source);
      })
      .sort((left, right) => right.observedAt - left.observedAt);
    if (matching.some((record) => record.deterministic && record.verdict === "fail")) {
      failed.push(deliverable.claim);
      continue;
    }
    const passing = matching.some(
      (record) =>
        record.verdict === "pass" &&
        (record.deterministic ||
          (deliverable.allowLlmJudge === true && record.source === "llm_judge"))
    );
    if (!passing) missing.push(deliverable.claim);
  }

  if (failed.length > 0) {
    return {
      status: "blocked",
      reason: `deterministic evidence failed: ${failed.join(", ")}`,
      missing,
      failed,
    };
  }
  if (missing.length > 0) {
    return {
      status: "active",
      reason: `required evidence missing or stale: ${missing.join(", ")}`,
      missing,
      failed,
    };
  }
  return {
    status: "achieved",
    reason: "all required deliverables have fresh passing evidence",
    missing,
    failed,
  };
}

// ============================================================
// 阶段四：独立结果判定体系 (Result Evaluator & Pre-Final Self-Check Gate)
// ============================================================

export type TaskDomainKind =
  | "document_artifact"
  | "file_operation"
  | "code_development"
  | "gui_automation"
  | "information_retrieval"
  | "data_processing"
  | "multi_step_automation"
  | "general_qa";

export interface ToolExecutionEvidenceItem {
  tool: string;
  /** Original executed command and exit status, never inferred from assistant prose. */
  command?: string;
  exitCode?: number | null;
  verificationKind?: "test" | "build" | "lint" | "typecheck" | "deliverable" | "general";
  verificationBaseFingerprint?: string;
  workspaceFingerprint?: string;
  targetPath?: string;
  changedPaths?: string[];
  output?: string;
  failed: boolean;
  /** Permission/approval refusal: the tool never ran, so it is not execution failure. */
  blocked?: boolean;
  mutation?: "created" | "updated";
  isVerification?: boolean;
  verificationVerdict?: "pass" | "fail" | "blocked";
  domain?: TaskExecutionDomain;
  actionKind?: ToolProgressActionKind;
  stateChanged?: boolean;
  inputDispatchAttempted?: boolean;
  failureCode?: string;
}

export interface ClaimAuditFinding {
  kind:
    | "unbacked_file_mutation_claim"
    | "missing_target_file_on_disk"
    | "empty_target_file_on_disk"
    | "invalid_file_format_on_disk"
    | "file_validation_unavailable"
    | "unbacked_verification_claim"
    | "unresolved_tool_failure"
    | "unresolved_gui_action_failure";
  claim: string;
  detail: string;
}

export interface TodoCompletionState {
  total: number;
  completed: number;
  pending: number;
  inProgress: number;
  pendingTitles: string[];
}

export interface ResultEvaluationInput {
  userPrompt: string;
  finalText: string;
  workspaceDir?: string | null;
  toolExecutions: readonly ToolExecutionEvidenceItem[];
  activeMutationId?: string;
  latestVerificationVerdict?: "pass" | "fail" | "blocked";
  activePlan?: StructuredTaskPlan | null;
  todoState?: TodoCompletionState | null;
  outcomeContract?: OutcomeContract | null;
  evidenceRecords?: readonly EvidenceRecord[];
  requireDeterministicVerification?: boolean;
  /** Explicit opt-out for hosts that own their own completion policy (SDK/tests). */
  enforce?: boolean;
  /**
   * 收尾自检已被驳回的次数（由调用方维护）。用于区分"第一次提醒模型补证据"和
   * "模型已经反复无法自证"——后者不应无限循环，而应升级为诚实的未完成/阻塞报告。
   */
  remediationRounds?: number;
  /**
   * 确定性事实台账里仍为 ✘ 的验证命令（由 `unresolvedVerifications` 抽取）。
   *
   * 与 `latestVerificationVerdict` 的区别：后者只看"最近一次验证"，而台账记录的是
   * **每条命令各自最后一次**的结果。`npm test` 红过、之后只跑了 `npx tsc` 且通过时，
   * 只看最近一次会误判为"已验证"。台账能抓住这种"用别的命令的成功掩盖这条命令的失败"。
   */
  unresolvedVerifications?: readonly string[];
}

/**
 * 证据分级（evidence tier）。
 *
 * 旧实现只有一个布尔 `verified`，于是"模型自己说做完了"和"测试真的跑过了"
 * 在报告里长得一样。分级后调用方可以据此决定提示语强度、UI 展示和是否允许
 * 直接收尾：
 * - deterministic：确定性验证通过（命令退出码 0 / 契约达成 / 文件确实落盘）
 * - filesystem：有落盘事实，但没有确定性验证
 * - observation：只有工具观察（读了、搜了），没有变更也没有验证
 * - self_report：只有模型自述，没有任何工具证据
 * - none：连自述都没有
 */
export type EvidenceTier =
  | "deterministic"
  | "filesystem"
  | "observation"
  | "self_report"
  | "none";

export interface ResultEvaluationReport {
  completionStatus: TaskCompletionStatus;
  domain: TaskDomainKind;
  verified: boolean;
  allowFinish: boolean;
  summary: string;
  evidence: string[];
  unmetCriteria: string[];
  claimAuditFindings: ClaimAuditFinding[];
  prematureStop: PrematureStopDetailedMatch | null;
  remediationPrompt?: string;
  /** 本次判定的证据等级。 */
  evidenceTier?: EvidenceTier;
  /**
   * 模型已诚实报告阻塞（而不是谎称完成）。调用方应把它当作合法的终态
   * （blocked / partially_completed），而不是继续催促"再试一次"。
   */
  honestBlocked?: boolean;
}

const MUTATION_TOOLS = new Set(["write", "patch", "patch_anchored", "edit", "notebook_edit"]);
const READ_SEARCH_TOOLS = new Set([
  "read",
  "read_anchored",
  "search",
  "glob",
  "ls",
  "repo_map",
  "repo_query",
  "code_symbols",
  "impact_analysis",
  "web_search",
  "web_fetch",
  "deepseek_search",
  "deepseek_fetch",
  "url_fetch",
]);


const REPO_SOURCE_PATH_RE =
  /^(?:src|lib|app|packages|tests?|desktop\/src|server|client|cmd|internal|pkg|crates)\//i;
const REPO_MANIFEST_NAME_RE =
  /(?:^|\/)(?:package\.json|tsconfig\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?)$/i;
const DOCUMENT_ARTIFACT_PROMPT_RE =
  /(?:(?:生成|制作|撰写|编写|导出|输出|整理|做一份|做个|写一份|做一个).{0,24}(?:ppt|pptx|幻灯片|演示文稿|word|docx|pdf|excel|xlsx|商业计划书|研究报告|分析报告|结课作业|简历|海报|路演))|(?:\b(?:create|generate|build|make|export|prepare|produce|write)\b.{0,28}\b(?:ppt|pptx|slides?|deck|presentation|docx|word\s+doc(?:ument)?|pdf|xlsx|spreadsheet|business\s+plan|pitch\s+deck)\b)/i;
const DOCUMENT_DELIVERABLE_EXT_RE =
  /\.(?:pptx|ppt|docx|doc|pdf|xlsx|xls|md|markdown|png|jpg|jpeg|webp|svg)$/i;
const EXPLICIT_CODE_TASK_PROMPT_RE =
  /(?:修复|重构|编写代码|单元测试|编译|构建|\bbugs?\b|\bfix(?:es)?\b|\brefactor\b|\bunit\s+tests?\b|\bcompile\b|\btypescript\b|\brust\b)/i;

function touchesRepoSourcePath(changedPaths: readonly string[]): boolean {
  return changedPaths.some((raw) => {
    const normalized = String(raw ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || normalized.startsWith("<")) return false;
    return REPO_SOURCE_PATH_RE.test(normalized) || REPO_MANIFEST_NAME_RE.test(normalized);
  });
}

export function classifyTaskDomain(
  userPrompt: string,
  toolsUsed: readonly string[] = [],
  changedPaths: readonly string[] = []
): TaskDomainKind {
  const prompt = userPrompt.trim();
  const hasMutationTool = toolsUsed.some((t) => MUTATION_TOOLS.has(t));
  const hasRepoSourceEdit = touchesRepoSourcePath(changedPaths);

  if (
    /(?:分步|多步骤|依次|先.*再.*最后|step\s*by\s*step|pipeline|workflow|自动化流程)/i.test(prompt) &&
    toolsUsed.length >= 3
  ) {
    return "multi_step_automation";
  }
  if (
    (toolsUsed.includes("computer_use") ||
      /(?:\bcomputer[\s_-]*use\b|桌面操作|桌面控制|操控窗口|GUI\s*自动化|用画图|mspaint)/i.test(prompt)) &&
    !toolsUsed.includes("verify") &&
    !hasRepoSourceEdit
  ) {
    return "gui_automation";
  }
  if (
    !hasRepoSourceEdit &&
    !EXPLICIT_CODE_TASK_PROMPT_RE.test(prompt) &&
    (DOCUMENT_ARTIFACT_PROMPT_RE.test(prompt) ||
      (changedPaths.length > 0 &&
        changedPaths.some((p) => DOCUMENT_DELIVERABLE_EXT_RE.test(p)) &&
        !toolsUsed.includes("verify")))
  ) {
    return "document_artifact";
  }
  if (
    /(?:修复|重构|实现|编写代码|单元测试|编译|构建|\bbugs?\b|\bfix(?:es)?\b|\brefactor\b|\bimplement\b|\btests?\b|\bcompile\b|\btypescript\b|\bpython\b|\brust\b)/i.test(
      prompt
    ) ||
    toolsUsed.includes("verify") ||
    toolsUsed.includes("patch") ||
    toolsUsed.includes("patch_anchored")
  ) {
    return "code_development";
  }
  if (
    /(?:创建文件|新建文件|写入文件|修改文件|保存为|重命名|删除文件|create\s+file|write\s+to\s+file|save\s+to)/i.test(
      prompt
    ) ||
    hasMutationTool || userExplicitlyRequiresFileMutation(prompt)
  ) {
    return "file_operation";
  }
  if (
    /(?:统计|汇总|计算|转换|解析\s*(?:csv|json|日志|数据)|清洗|聚合|parse|aggregate|calculate|dataset)/i.test(
      prompt
    )
  ) {
    return "data_processing";
  }
  if (
    /(?:查找|搜索|检索|查询|分析.*源码|列出|find|search|locate|list\s+all|inspect|新闻|news|资讯|头条|weather|天气)/i.test(prompt) ||
    toolsUsed.some((t) => READ_SEARCH_TOOLS.has(t))
  ) {
    return "information_retrieval";
  }
  return "general_qa";
}

function extractClaimedFilePaths(text: string): string[] {
  const paths = new Set<string>();
  const patterns = [
    /(?:已创建|已写入|已生成|已保存|已修改|已更新|创建了|写入了|生成了|修改了|更新了)\s*(?:文件\s*)?[`"']([^`"'\r\n]+\.[A-Za-z0-9]{1,8})[`"']/gu,
    /(?:已创建|已写入|已生成|已保存|已修改|已更新|创建了|写入了|生成了|修改了|更新了)\s*(?:文件\s*)?([\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]{1,8})/gu,
    /(?:created|wrote|written\s+to|updated|modified|saved\s+to|generated)\s+(?:file\s+)?[`"']([^`"'\r\n]+\.[A-Za-z0-9]{1,8})[`"']/giu,
    /(?:created|wrote|written\s+to|updated|modified|saved\s+to|generated)\s+(?:file\s+)?([\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]{1,8})/giu,
  ];
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const candidate = match[1]?.trim();
      if (
        candidate &&
        !candidate.startsWith("http") &&
        !/^(?:e\.g\.|i\.e\.|etc\.|node\.js|v\d+\.\d+)$/i.test(candidate)
      ) {
        paths.add(candidate);
      }
    }
  }
  return [...paths];
}

function extractPromptTargetFilePaths(prompt: string): string[] {
  const paths = new Set<string>();
  const patterns = [
    /(?:创建|新建|修改|更新|写入到|写入|生成|保存(?:为|到)?)\s*(?:文件\s*)?[`"']([^`"'\r\n]+\.[A-Za-z0-9]{1,8})[`"']/gu,
    /(?:创建|新建|修改|更新|写入到|写入|生成|保存(?:为|到)?)\s*(?:文件\s*)?([\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]{1,8})/gu,
    /(?:create|modify|update|edit|write(?:\s+to)?|save(?:\s+to|\s+as)?|generate)\s+(?:a\s+)?(?:new\s+)?(?:file\s+)?[`"']([^`"'\r\n]+\.[A-Za-z0-9]{1,8})[`"']/giu,
    /(?:create|modify|update|edit|write(?:\s+to)?|save(?:\s+to|\s+as)?|generate)\s+(?:a\s+)?(?:new\s+)?(?:file\s+)?([\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]{1,8})/giu,
  ];
  const actionablePrompt = mutationRequestClauses(prompt).join("\n");
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(actionablePrompt)) !== null) {
      const candidate = match[1]?.trim();
      if (
        candidate &&
        !candidate.startsWith("http") &&
        !/^(?:e\.g\.|i\.e\.|etc\.|node\.js|v\d+\.\d+)$/i.test(candidate)
      ) {
        paths.add(candidate);
      }
    }
  }
  return [...paths];
}

export function hasHonestPartialOrBlockedReport(text: string): boolean {
  return /(?:部分完成|暂未完成|尚未完成|未完成部分|仍然失败|仍然报错|依旧失败|仍然不通过|仍不通过|因.*(?:缺少|未配置|阻塞|无法|无权限)|待.*(?:提供|授权|确认|恢复)后(?:继续|执行)|partially\s+completed|blocked\s+(?:by|due\s+to)|(?:cannot|can't|unable\s+to).{0,80}(?:permission|read.only)|(?:still|remains?)\s+fail(?:s|ing|ed)?|remaining\s+steps?\s+(?:are\s+)?(?:blocked|pending|incomplete))/i.test(
    text
  );
}

/**
 * 更严格的"诚实阻塞"判定：必须同时出现 ①阻塞/失败陈述 ②具体原因或已完成部分。
 *
 * 只写一句"无法完成"不算诚实报告——那是早停话术（premature-stop 会单独拦截）。
 * 真正值得放行的阻塞报告要能让用户看懂"卡在哪、已经做完什么、下一步需要什么"。
 */
export function isHonestBlockedReport(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 20) return false;
  if (!hasHonestPartialOrBlockedReport(trimmed)) return false;
  const hasConcreteReason =
    /(?:缺少|缺失|没有|未安装|未配置|未授权|无权限|权限不足|网络|超时|不存在|找不到|版本不兼容|环境变量|凭据|API\s*key|token|依赖|missing|not\s+(?:installed|configured|found|available)|no\s+such|permission\s+denied|timed?\s*out|network\s+(?:error|unavailable)|requires?\s+)/i.test(
      trimmed
    );
  const hasCompletedPart =
    /(?:已完成|已修改|已创建|已生成|已更新|已经完成|完成了|done|completed|implemented|updated|created)/i.test(
      trimmed
    );
  return hasConcreteReason || hasCompletedPart;
}

function hasProseMutationClaim(text: string): boolean {
  return (
    /(?:我已(?:经)?(?:成功)?(?:创建|写入|修改|更新|生成|保存)|文件已(?:创建|写入|修改|保存)|已(?:修改|更新)(?:该|此|这个)?文件|已完成(?:代码|文件)(?:修改|写入|创建))/.test(
      text
    ) ||
    /\bI\s+have\s+(?:successfully\s+)?(?:created|written|updated|modified|saved)\s+(?:the\s+)?(?:file|code|implementation)\b/i.test(
      text
    )
  );
}

type VerificationKind = NonNullable<ToolExecutionEvidenceItem["verificationKind"]>;

/** Only a top-level check with no shell control flow proves a verification family. */
export function commandVerificationKind(command: string | undefined): VerificationKind | undefined {
  if (!command || /[;&|<>`\r\n]|\$\(|^\s*#/.test(command)) return undefined;
  const normalized = command.trim();
  if (/\s(?:--(?:help|version|dry-run|listTests|collect-only|showConfig|list|if-present)|-[hV])(?:[=\s]|$)/i.test(normalized)) return undefined;
  // Package/project selectors can run an unrelated check while the shell cwd stays at the host root.
  // Without an explicit trusted scope mapping, that success is execution evidence only.
  if (/(?:^|\s)["']?--(?:prefix|workspaces?|filter|dir|cwd|project|rootdir)(?:[=\s"']|$)/i.test(normalized)
    || /(?:^|\s)["']?-[wCpF][^\s]*(?:\s|$)/i.test(normalized)) return undefined;
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test(?::[\w-]+)?(?:\s|$)|node(?:\.exe)?\s+--test(?:\s|$)|(?:(?:npx|pnpm\s+exec)\s+)?(?:vitest|jest|mocha|pytest|py\.test)(?:\s|$)|python(?:3)?\s+-m\s+(?:pytest|unittest)(?:\s|$)|(?:cargo|go|dotnet|mvn(?:w)?|gradle(?:w)?)\s+test(?:\s|$))/.test(normalized)) return "test";
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?build(?::[\w-]+)?(?:\s|$)|(?:cargo|go|dotnet)\s+build(?:\s|$))/.test(normalized)) return "build";
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?lint(?::[\w-]+)?(?:\s|$)|(?:(?:npx|pnpm\s+exec)\s+)?(?:eslint|ruff)(?:\s|$))/.test(normalized)) return "lint";
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:typecheck|type-check)(?:\s|$)|(?:(?:npx|pnpm\s+exec)\s+)?(?:tsc|mypy)(?:\s|$))/.test(normalized)) return "typecheck";
  return undefined;
}


function claimedVerificationKinds(text: string): VerificationKind[] {
  const kinds: VerificationKind[] = [];
  if (/(?:测试.{0,16}(?:通过|成功)|通过.{0,8}测试|\btests?\s+(?:(?:all|have|has|they|and|are)\s+)*pass(?:ed)?\b|\bran\s+(?:the\s+)?tests?\s+and\s+(?:they|all)\s+pass(?:ed)?\b)/i.test(text)) kinds.push("test");
  if (/(?:构建.{0,16}(?:通过|成功)|\bbuild\s+(?:passed|succeeded|successful)\b)/i.test(text)) kinds.push("build");
  if (/\blint\s+(?:passed|succeeded)\b/i.test(text)) kinds.push("lint");
  if (/(?:类型检查.{0,12}通过|\btype[ -]?check\s+(?:passed|succeeded)\b)/i.test(text)) kinds.push("typecheck");
  return kinds;
}

function requiredVerificationKinds(prompt: string): VerificationKind[] {
  const kinds = new Set<VerificationKind>();
  for (const clause of prompt.split(/[,，。;；\n]|\bbut\b|但是|但要/i)) {
    if (/(?:怎么|如何|为什么|解释|说明)|\b(?:how (?:do|can|to)|why|explain)\b/i.test(clause)) continue;
    if (/(?:不要|无需|不用|禁止)|\b(?:do not|don't|without|skip)\b/i.test(clause)) continue;
    if (!/(?:运行|执行|跑|验证|检查|^(?:请)?(?:构建|编译)|\b(?:run|execute|verify)\b|^(?:please\s+)?(?:build|compile|lint|typecheck)\b|\btest\s+(?:the|this|my)\b)/i.test(clause.trim())) continue;
    if (/(?:测试|\btests?\b|pytest|vitest|jest|--test)/i.test(clause)) kinds.add("test");
    if (/(?:构建|编译|\bbuild\b|\bcompile\b)/i.test(clause)) kinds.add("build");
    if (/\blint\b/i.test(clause)) kinds.add("lint");
    if (/(?:类型检查|\btype[ -]?check\b)/i.test(clause)) kinds.add("typecheck");
  }
  return [...kinds];
}

/** Latest check of each kind after the last mutation wins; an old pass cannot hide a failure. */
function freshVerificationEvidence(
  items: readonly ToolExecutionEvidenceItem[],
  domain?: TaskDomainKind
): Map<VerificationKind, ToolExecutionEvidenceItem> {
  const latest = new Map<VerificationKind, ToolExecutionEvidenceItem>();
  for (const item of items) {
    if (item.mutation || MUTATION_TOOLS.has(item.tool)) latest.clear();
    if (item.tool !== "bash" && item.tool !== "verify") continue;
    if (item.verificationKind === "deliverable") {
      latest.set("deliverable", item);
      continue;
    }
    const commandKind = commandVerificationKind(item.command);
    if (item.tool === "verify" && !commandKind && (item.failed || item.verificationVerdict === "blocked" || item.verificationVerdict === "fail")) latest.clear();
    let kind: VerificationKind | undefined =
      commandKind ??
      (item.tool === "verify" && item.command && item.verificationVerdict === "pass" ? "general" : undefined);
    if (
      !kind &&
      domain === "document_artifact" &&
      item.tool === "bash" &&
      !item.failed &&
      item.exitCode === 0 &&
      typeof item.command === "string" &&
      /(?:^|\s)(?:python3?|node)\s+["']?[^\s"']*(?:verify|check|validate)[^\s"']*\.(?:py|mjs|js)["']?(?:\s|$)/i.test(item.command)
    ) {
      kind = "deliverable";
    }
    if (!kind) continue;
    latest.set(kind, item);
  }
  for (const [kind, item] of latest) {
    const stable = !item.verificationBaseFingerprint || !item.workspaceFingerprint || item.verificationBaseFingerprint === item.workspaceFingerprint;
    const exitedSuccessfully = item.exitCode === 0;
    if (item.failed || item.verificationVerdict === "fail" || item.verificationVerdict === "blocked" || !stable || !exitedSuccessfully) latest.delete(kind);
  }
  return latest;
}

function mutationRequestClauses(prompt: string): string[] {
  return prompt.split(/[,，;；。\n]|\bbut\b|但是/i).filter(clause =>
    !/(?:不要|禁止|无需|不用|不必)\s*(?:创建|新建|写入|修改|更新|生成|保存)|\b(?:do not|don't|never|without|no need to)\s+(?:create|modify|update|edit|write|save)\b/i.test(clause)
    && !/^\s*(?:(?:please\s+)?(?:explain|describe|how\b|why\b)|(?:请)?(?:解释|说明|如何|怎么|为什么))/i.test(clause)
  );
}

function userExplicitlyRequiresFileMutation(prompt: string): boolean {
  return extractPromptTargetFilePaths(prompt).length > 0 || mutationRequestClauses(prompt).some(clause =>
    /(?:请(?:在|为|帮我)?(?:创建|新建|写入|生成|保存)(?:一个|一份)?文件|写入到\s*[`"']?[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+|create\s+(?:a\s+)?(?:new\s+)?file\s+[`"']?[A-Za-z0-9_./\\-]+)/i.test(
      clause
    )
  );
}

/**
 * Audits model completion prose against actual tool execution evidence and workspace filesystem.
 */
type ClaimInput = Pick<ResultEvaluationInput,
  "userPrompt" | "finalText" | "workspaceDir" | "toolExecutions" | "latestVerificationVerdict">;
interface DiskTarget { file: string; claim: string; relative: string; }
const JSON_CHECK_LIMIT = 2 * 1024 * 1024;

function inspectTarget(input: ClaimInput, target: DiskTarget, info: Stats, json?: string): ClaimAuditFinding[] {
  const { claim, relative } = target;
  if (!info.isFile()) return [];
  if (!info.size && !/空文件|empty\s+file/i.test(input.userPrompt)) {
    return [{ kind: "empty_target_file_on_disk", claim, detail: `目标文件存在但内容为空 (0 bytes): ${relative}` }];
  }
  if (info.size && target.file.toLowerCase().endsWith(".json")) {
    if (json === undefined) return [{ kind: "file_validation_unavailable", claim, detail: `JSON 超出 2 MiB 自动校验上限，尚未验证: ${relative}` }];
    try { JSON.parse(json); } catch {
      return [{ kind: "invalid_file_format_on_disk", claim, detail: `目标 JSON 文件格式非法 (${relative})。` }];
    }
  }
  return [];
}

function needsJson(file: string, info: Stats) {
  return info.isFile() && info.size > 0 && info.size <= JSON_CHECK_LIMIT && file.toLowerCase().endsWith(".json");
}

function inaccessible(target: DiskTarget, error: unknown): ClaimAuditFinding {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? { kind: "missing_target_file_on_disk", claim: target.claim, detail: `目标文件不存在于工作区磁盘: ${target.relative}` }
    : { kind: "file_validation_unavailable", claim: target.claim, detail: `无法验证目标文件: ${target.relative}` };
}

export function auditClaimsAgainstEvidence(input: ClaimInput): ClaimAuditFinding[] {
  const targets: DiskTarget[] = [];
  const findings = collectClaims(input, targets);
  for (const target of targets) {
    try {
      const info = statSync(target.file);
      findings.push(...inspectTarget(input, target, info, needsJson(target.file, info) ? readFileSync(target.file, "utf8") : undefined));
    } catch (error) { findings.push(inaccessible(target, error)); }
  }
  return findings;
}

function collectClaims(input: ClaimInput, targets: DiskTarget[]): ClaimAuditFinding[] {
  const findings: ClaimAuditFinding[] = [];
  const { userPrompt, finalText, workspaceDir, toolExecutions, latestVerificationVerdict } = input;

  const successfulMutations = toolExecutions.filter(
    (item) =>
      !item.failed &&
      (item.mutation === "created" || item.mutation === "updated")
  );
  const claimedPaths = extractClaimedFilePaths(finalText);
  const hasMutationClaim = hasProseMutationClaim(finalText) || claimedPaths.length > 0;
  const requestedPaths = extractPromptTargetFilePaths(userPrompt);
  if (hasMutationClaim || (userExplicitlyRequiresFileMutation(userPrompt) && !hasHonestPartialOrBlockedReport(finalText))) {
    const canonicalCache = new Map<string, string | null>();
    const canonical = (target: string): string => {
      const cached = canonicalCache.get(target);
      if (cached !== undefined) {
        if (cached === null) throw new Error("Task state path escapes the authorized workspace");
        return cached;
      }
      try {
        const absolute = workspaceDir
          ? resolveWorkspaceStatePath(workspaceDir, target.replace(/\\/g, "/"))
          : path.resolve(".", target.replace(/\\/g, "/"));
        const normalized = process.platform === "win32" ? absolute.toLowerCase() : absolute;
        canonicalCache.set(target, normalized);
        return normalized;
      } catch (err) {
        canonicalCache.set(target, null);
        throw err;
      }
    };
    const actualPaths = new Set(successfulMutations.flatMap(item =>
      [...(item.changedPaths ?? []), ...(item.targetPath ? [item.targetPath] : [])]
        .filter(target => !target.startsWith("<")).flatMap(target => {
          try { return [canonical(target)]; } catch { return []; }
        })
    ));
    const targets = new Set([...claimedPaths, ...requestedPaths]);
    const missing = [...targets].find(target => {
      try { return !actualPaths.has(canonical(target)); } catch { return true; }
    });
    if (missing || (targets.size === 0 && actualPaths.size === 0)) {
      findings.push({
        kind: "unbacked_file_mutation_claim",
        claim: missing ?? "file_mutation",
        detail: "本轮没有对应目标文件的成功写入或实际变更记录。",
      });
    }
  }

  // 2. Check target files on disk when workspaceDir is known
  // Always verify claimedPaths on disk (even if bash ran or no write tool ran),
  // plus user-prompt required file paths when the model claims mutation completion.
  if (workspaceDir) {
    const mutatedTargets = new Set<string>();
    for (const item of successfulMutations) {
      if (item.targetPath && !item.targetPath.startsWith("<")) mutatedTargets.add(item.targetPath);
    }
    for (const p of claimedPaths) {
      mutatedTargets.add(p);
    }
    if (
      userExplicitlyRequiresFileMutation(userPrompt) &&
      hasProseMutationClaim(finalText) &&
      !hasHonestPartialOrBlockedReport(finalText)
    ) {
      for (const p of extractPromptTargetFilePaths(userPrompt)) {
        mutatedTargets.add(p);
      }
    }
    const seenAbsPaths = new Set<string>();
    const resolvedWorkspace = path.resolve(workspaceDir);
    for (const relOrAbs of mutatedTargets) {
      const normalizedRef = relOrAbs.replace(/\\/g, "/");
      let absPath: string;
      try { absPath = resolveWorkspaceStatePath(resolvedWorkspace, normalizedRef); }
      catch { continue; } // No local file evidence may follow a workspace link outside its root.
      const canonicalKey = process.platform === "win32" ? absPath.toLowerCase() : absPath;
      if (seenAbsPaths.has(canonicalKey)) {
        continue;
      }
      seenAbsPaths.add(canonicalKey);
      // Only check files inside workspaceDir
      const relToWorkspace = path.relative(resolvedWorkspace, absPath);
      if (relToWorkspace.startsWith("..") || path.isAbsolute(relToWorkspace)) {
        continue;
      }
      targets.push({ file: absPath, claim: relOrAbs, relative: relToWorkspace });
    }
  }

  // 3. A generic verifier/build/syntax pass does not substantiate a test-pass claim.
  const verifiedKinds = freshVerificationEvidence(toolExecutions);
  for (const kind of claimedVerificationKinds(finalText)) {
    if (!verifiedKinds.has(kind) || latestVerificationVerdict === "fail" || latestVerificationVerdict === "blocked") {
      findings.push({
        kind: "unbacked_verification_claim",
        claim: kind,
        detail: `模型宣称 ${kind} 检查通过，但没有对应的最新成功命令和退出状态证据。`,
      });
    }
  }

  // 4. Check if the very last tool execution failed and was never followed by a successful recovery
  if (toolExecutions.length > 0) {
    const lastTool = toolExecutions[toolExecutions.length - 1]!;
    const allFailed = toolExecutions.every((t) => t.failed && !t.blocked);
    const diagnosticRequest = /(?:\bdiagnos(?:e|is|tic|tics)\b|\btroubleshoot\b|诊断|排查)/i.test(userPrompt);
    const observationOnly = diagnosticRequest && !/(?:修复|修改|重构|创建|实现|\b(?:fix|repair|change|create|implement)\b)/i.test(userPrompt)
      && requiredVerificationKinds(userPrompt).length === 0
      && !toolExecutions.some(item => item.mutation || MUTATION_TOOLS.has(item.tool) || item.isVerification || item.tool === "verify");
    const lastMutation = [...toolExecutions].reverse().find(item => item.mutation || MUTATION_TOOLS.has(item.tool));
    const unresolved = lastMutation?.failed && !lastMutation.blocked ? lastMutation : allFailed && !observationOnly ? lastTool : undefined;
    if (unresolved) {
      findings.push({
        kind: "unresolved_tool_failure",
        claim: unresolved.tool,
        detail: `工具 ${unresolved.tool} 执行失败，尚无对应的成功恢复记录。`,
      });
    }

    // 5. GUI / computer_use action-outcome audit:
    // Passive `capture` calls succeeding must NOT mask failed input dispatches.
    const guiMutations = toolExecutions.filter(
      (item) =>
        item.tool === "computer_use" &&
        (item.actionKind === "mutate" || item.inputDispatchAttempted === true)
    );
    if (guiMutations.length > 0) {
      const nonBlockedGuiMutations = guiMutations.filter((m) => !m.blocked);
      if (nonBlockedGuiMutations.length > 0) {
        const allGuiFailed = nonBlockedGuiMutations.every((m) => m.failed);
        if (allGuiFailed) {
          findings.push({
            kind: "unresolved_gui_action_failure",
            claim: "computer_use",
            detail: `桌面输入操作全部失败（0/${nonBlockedGuiMutations.length} 成功），未产生有效界面变更。`,
          });
        } else {
          const lastGuiMutation = nonBlockedGuiMutations[nonBlockedGuiMutations.length - 1]!;
          const lastGuiMutationIdx = toolExecutions.lastIndexOf(lastGuiMutation);
          const hasPostFailureGuiConfirm = toolExecutions
            .slice(lastGuiMutationIdx + 1)
            .some(
              (item) =>
                !item.failed &&
                item.tool === "computer_use" &&
                (item.verificationVerdict === "pass" || item.stateChanged === true)
            );
          if (lastGuiMutation.failed && !hasPostFailureGuiConfirm) {
            findings.push({
              kind: "unresolved_gui_action_failure",
              claim: "computer_use",
              detail: "最后一次桌面输入操作执行失败，且后续缺少成功的恢复操作或视觉确认。",
            });
          }
        }
      }
    }
  }

  return findings;
}

export function evaluateTaskResult(input: ResultEvaluationInput): ResultEvaluationReport {
  return evaluateAuditedResult(input, auditClaimsAgainstEvidence(input));
}

export async function evaluateTaskResultAsync(input: ResultEvaluationInput): Promise<ResultEvaluationReport> {
  const targets: DiskTarget[] = [];
  const findings = collectClaims(input, targets);
  const inspected = await Promise.all(
    targets.map(async (target) => {
      try {
        const info = await stat(target.file);
        return inspectTarget(input, target, info, needsJson(target.file, info) ? await readFile(target.file, "utf8") : undefined);
      } catch (error) {
        return [inaccessible(target, error)];
      }
    })
  );
  for (const chunk of inspected) {
    findings.push(...chunk);
  }
  return evaluateAuditedResult(input, findings);
}

function evaluateAuditedResult(input: ResultEvaluationInput, claimAuditFindings: ClaimAuditFinding[]): ResultEvaluationReport {
  if (input.enforce === false) {
    return {
      completionStatus: "unknown",
      domain: "general_qa",
      verified: false,
      allowFinish: true,
      summary: "结果评估已按调用方设置关闭。",
      evidence: [],
      unmetCriteria: [],
      claimAuditFindings: [],
      prematureStop: null,
    };
  }
  const toolsUsed = input.toolExecutions.map((t) => t.tool);
  const changedPathsFromTools = input.toolExecutions.flatMap((t) => [
    ...(t.changedPaths ?? []),
    ...(t.targetPath ? [t.targetPath] : []),
  ]);
  const domain = classifyTaskDomain(input.userPrompt, toolsUsed, changedPathsFromTools);
  const evidence: string[] = [];
  const unmetCriteria: string[] = [];

  // 1. Collect positive execution evidence
  const successfulTools = input.toolExecutions.filter((t) => !t.failed);
  const failedTools = input.toolExecutions.filter((t) => t.failed && !t.blocked);
  const verificationEvidence = freshVerificationEvidence(input.toolExecutions, domain);
  for (const item of successfulTools) {
    if (item.mutation && item.targetPath) {
      evidence.push(`file_${item.mutation}:${item.targetPath}`);
    } else if (!item.isVerification && item.tool !== "verify") {
      evidence.push(`tool_ok:${item.tool}${item.targetPath ? `(${item.targetPath})` : ""}`);
    }
  }
  if (input.latestVerificationVerdict !== "fail" && input.latestVerificationVerdict !== "blocked") {
    for (const [kind, item] of verificationEvidence) evidence.push(`verification_pass:${kind}:${item.command ?? item.tool}`);
    let latestGuiVerifyPass: ToolExecutionEvidenceItem | undefined;
    for (const item of input.toolExecutions) {
      if (item.tool !== "computer_use") continue;
      if (item.actionKind === "mutate") {
        latestGuiVerifyPass = undefined;
      } else if (!item.failed && item.verificationVerdict === "pass") {
        latestGuiVerifyPass = item;
      } else if (item.verificationVerdict === "fail" || item.verificationVerdict === "blocked") {
        latestGuiVerifyPass = undefined;
      }
    }
    if (latestGuiVerifyPass) {
      evidence.push("verification_pass:gui:computer_use");
    }
  }
  const requiredChecks = requiredVerificationKinds(input.userPrompt);
  for (const kind of requiredChecks) {
    if (!verificationEvidence.has(kind) || input.latestVerificationVerdict === "fail" || input.latestVerificationVerdict === "blocked") unmetCriteria.push(`必选验证尚未完成: ${kind}`);
  }

  // 2. Check OutcomeContract if provided
  if (input.outcomeContract && input.evidenceRecords) {
    const contractEval = evaluateOutcomeContract(input.outcomeContract, input.evidenceRecords);
    if (contractEval.status === "blocked") {
      unmetCriteria.push(`结果契约阻塞: ${contractEval.reason}`);
    } else if (contractEval.status === "active") {
      for (const m of contractEval.missing) {
        unmetCriteria.push(`缺失契约交付证据: ${m}`);
      }
    } else if (contractEval.status === "achieved") {
      evidence.push(`contract_achieved:${input.outcomeContract.objective}`);
    }
  }

  // 3. Check StructuredTaskPlan completion if active and relevant to current prompt
  const isPlanRelevant = input.activePlan
    ? isPlanRelevantToPrompt(input.activePlan, input.userPrompt)
    : false;
  let planSummary = input.activePlan && isPlanRelevant ? summarizeTaskPlan(input.activePlan) : null;
  if (planSummary && planSummary.totalSteps > 0 && !planSummary.isComplete) {
    unmetCriteria.push(
      `任务计划尚有 ${planSummary.unmetStepIds.length} 个未完成步骤 (${planSummary.unmetStepIds.slice(0, 5).join(", ")})`
    );
  } else if (planSummary && planSummary.isComplete) {
    evidence.push(`plan_completed:${planSummary.completedSteps}/${planSummary.totalSteps}`);
  }

  // 4. Check Todo completion state if active
  if (input.todoState && input.todoState.total > 0) {
    const unfinishedCount = input.todoState.pending + input.todoState.inProgress;
    if (unfinishedCount > 0) {
      unmetCriteria.push(
        `待办列表尚有 ${unfinishedCount} 项未完成 (${input.todoState.pendingTitles.slice(0, 3).join(", ")})`
      );
    } else {
      evidence.push(`todos_completed:${input.todoState.completed}/${input.todoState.total}`);
    }
  }

  // 5. Check active unverified mutation
  if (input.activeMutationId && input.latestVerificationVerdict !== "pass") {
    if (input.latestVerificationVerdict === "fail") {
      unmetCriteria.push(`代码/文件变更 (${input.activeMutationId}) 的验证未通过`);
    } else if (input.requireDeterministicVerification) {
      unmetCriteria.push(`代码/文件变更 (${input.activeMutationId}) 尚未完成确定性验证`);
    }
  }

  // 6. Claim-vs-Evidence audit
  for (const finding of claimAuditFindings) {
    unmetCriteria.push(finding.detail);
  }

  // 7. Premature stop / deflection detection
  const prematureStop = detectPrematureStopDetailed(input.finalText);
  if (prematureStop) {
    unmetCriteria.push(`检测到早停或甩锅话术 (${prematureStop.pattern}: "${prematureStop.matchedText}")`);
  }

  // 7b. 台账里还有 ✘ 的验证命令 → 不许声称完成。
  // 场景：`npm test` 失败过，之后只跑了 `npx tsc` 并通过，模型据此说"验证通过"。
  // 只看 latestVerificationVerdict 会放过这种情况；台账按命令分别记录，能抓住它。
  const unresolved = [...new Set((input.unresolvedVerifications ?? []).map((c) => c.trim()).filter(Boolean))];
  const unresolvedBlocksFinish = unresolved.length > 0 && !hasHonestPartialOrBlockedReport(input.finalText);
  if (unresolvedBlocksFinish) {
    unmetCriteria.push(
      `以下验证命令最后一次结果是失败，尚未重跑通过: ${unresolved.map((c) => `\`${c}\``).join("、")}`
    );
  }

  // 8. Determine 6-way TaskCompletionStatus
  let completionStatus: TaskCompletionStatus;
  const honestPartial = hasHonestPartialOrBlockedReport(input.finalText);
  // 诚实阻塞：模型明确说了卡在哪、做了什么，且没有伪造完成声明。
  // 这种情况不该被反复催促"再试一次"——它已经是用户可读的合法终态。
  const honestBlocked =
    isHonestBlockedReport(input.finalText) &&
    prematureStop === null &&
    !claimAuditFindings.some(
      (f) =>
        f.kind === "unbacked_file_mutation_claim" ||
        f.kind === "missing_target_file_on_disk" ||
        f.kind === "empty_target_file_on_disk" ||
        f.kind === "invalid_file_format_on_disk" ||
        f.kind === "file_validation_unavailable" ||
        f.kind === "unbacked_verification_claim"
    );
  if (honestPartial && unmetCriteria.length === 0) unmetCriteria.push("模型报告仍有未完成或阻塞步骤");

  if (
    input.latestVerificationVerdict === "fail" ||
    claimAuditFindings.some(
      (f) => f.kind === "unresolved_tool_failure" || f.kind === "unresolved_gui_action_failure"
    )
  ) {
    completionStatus =
      successfulTools.length > 0 &&
      honestPartial &&
      (planSummary?.isPartiallyComplete || (input.todoState?.completed ?? 0) > 0)
        ? "partially_completed"
        : "failed";
  } else if (
    claimAuditFindings.some(
      (f) =>
        f.kind === "unbacked_file_mutation_claim" ||
        f.kind === "missing_target_file_on_disk" ||
        f.kind === "empty_target_file_on_disk" ||
        f.kind === "invalid_file_format_on_disk" ||
        f.kind === "file_validation_unavailable" ||
        f.kind === "unbacked_verification_claim"
    ) ||
    prematureStop !== null
  ) {
    // False claims or premature stop deflections are never rewarded as partially_completed
    completionStatus = "incomplete";
  } else if (unmetCriteria.length > 0) {
    const hasVerifiedSubtaskProgress =
      Boolean(planSummary?.isPartiallyComplete) ||
      (input.todoState?.completed ?? 0) > 0 ||
      (successfulTools.length > 0 && honestPartial);
    completionStatus =
      hasVerifiedSubtaskProgress && honestPartial ? "partially_completed" : "incomplete";
  } else if (!input.finalText.trim() && successfulTools.length === 0 && failedTools.length === 0) {
    completionStatus = "unknown";
  } else {
    // No unmet criteria! Distinguish completed_verified vs completed_unverified
    const hasDeterministicVerification =
      evidence.some((e) => e.startsWith("verification_pass:") || e.startsWith("contract_achieved:"));

    if (hasDeterministicVerification) {
      completionStatus = "completed_verified";
    } else if (
      (domain === "file_operation" || domain === "document_artifact") &&
      evidence.some((e) => e.startsWith("file_created:") || e.startsWith("file_updated:"))
    ) {
      completionStatus = "completed_verified";
    } else if (
      (domain === "information_retrieval" || domain === "data_processing") &&
      successfulTools.length > 0 &&
      input.finalText.trim().length > 0
    ) {
      completionStatus = "completed_verified";
    } else if (
      domain === "code_development" &&
      (input.activeMutationId ||
        evidence.some((e) => e.startsWith("file_created:") || e.startsWith("file_updated:")))
    ) {
      completionStatus = "completed_unverified";
    } else if (successfulTools.length > 0) {
      completionStatus = "completed_unverified";
    } else {
      // Pure conversational / general QA turn without tool calls
      completionStatus = "completed_unverified";
    }
  }

  const verified = completionStatus === "completed_verified";
  let allowFinish =
    completionStatus === "completed_verified" || completionStatus === "completed_unverified";
  // 诚实阻塞报告是合法终态：模型已经说清"卡在哪、做完什么、需要什么"，
  // 再判它"未完成"只会让上层反复催问，用户也拿不到任何新信息。
  // 注意：只放行 honestBlocked（有具体原因或已完成部分），不含伪造完成声明。
  if (honestBlocked) allowFinish = true;

  // 证据分级：把"模型自述"与"确定性验证"分开，供调用方决定提示强度与 UI 展示。
  const evidenceTier: EvidenceTier = (() => {
    if (completionStatus === "unknown") return "none";
    if (
      evidence.some(
        (e) =>
          e.startsWith("verification_pass:") ||
          e.startsWith("contract_achieved:") ||
          e.startsWith("file_created:") ||
          e.startsWith("file_updated:")
      )
    ) {
      return evidence.some((e) => e.startsWith("verification_pass:") || e.startsWith("contract_achieved:"))
        ? "deterministic"
        : "filesystem";
    }
    if (successfulTools.length > 0) return "observation";
    if (input.finalText.trim()) return "self_report";
    return "none";
  })();

  const summary = allowFinish
    ? `结果判定: ${completionStatus} (证据等级=${evidenceTier}, 证据数=${evidence.length})`
    : `结果判定未通过 (${completionStatus}, 证据等级=${evidenceTier}): ${unmetCriteria.join("；")}`;

  let remediationPrompt: string | undefined;
  if (!allowFinish) {
    const rounds = Math.max(0, Math.floor(input.remediationRounds ?? 0));
    // 自检循环熔断：模型已经连续多轮无法补齐证据时，继续追问只会烧 token。
    // 第 2 轮起改成"要么给证据、要么诚实报告阻塞"的二选一，并明确告知这是最后机会。
    const escalate = rounds >= 2;
    remediationPrompt = [
      `<verification_audit status="${completionStatus}" tier="${evidenceTier}" round="${rounds + 1}"${escalate ? ' final="true"' : ""}>`,
      escalate
        ? "【收尾自检连续未通过 — 这是最后一次补证机会】"
        : "【收尾自检未通过 — 禁止提前宣布完成】",
      `当前状态: ${completionStatus}（证据等级: ${evidenceTier}）`,
      "未满足的完成条件：",
      ...unmetCriteria.map((item, idx) => `${idx + 1}. ${item}`),
      "",
      escalate
        ? [
            "请二选一，不要再重复之前的说法：",
            "A. 立即调用真实工具补齐上述缺失证据（运行命令 / 写入文件 / 重新验证），然后给出结论；",
            "B. 如果确实无法完成，请用一段话明确写出：已完成什么、卡在哪一步、缺什么条件才能继续。",
            "注意：重复声称完成而不提供新证据会被判定为失败。",
          ].join("\n")
        : [
            "请立即采取行动：",
            "- 若存在未完成的计划步骤或待办项，请继续调用工具执行并更新其状态；",
            "- 若声称创建/修改了文件或运行了测试但尚未实际调用工具，请立即调用真实工具完成操作与验证；",
            "- 若确实遇到无法克服的外部阻塞，请明确说明已完成部分、未完成部分及具体阻塞原因，不要伪装成全部完成。",
          ].join("\n"),
      "</verification_audit>",
    ].join("\n");
  }

  return {
    completionStatus,
    domain,
    verified,
    allowFinish,
    summary,
    evidence,
    unmetCriteria,
    claimAuditFindings,
    prematureStop,
    evidenceTier,
    honestBlocked,
    ...(remediationPrompt ? { remediationPrompt } : {}),
  };
}

export const evaluatePreFinalSelfCheck = evaluateTaskResult;

export type CustomDomainVerifier = (
  input: ResultEvaluationInput,
  baseReport: ResultEvaluationReport
) => ResultEvaluationReport;

export class ResultEvaluator {
  private readonly customVerifiers = new Map<TaskDomainKind, CustomDomainVerifier[]>();

  registerVerifier(domain: TaskDomainKind, verifier: CustomDomainVerifier): void {
    const list = this.customVerifiers.get(domain) ?? [];
    list.push(verifier);
    this.customVerifiers.set(domain, list);
  }

  evaluate(input: ResultEvaluationInput): ResultEvaluationReport {
    let report = evaluateTaskResult(input);
    const domainVerifiers = this.customVerifiers.get(report.domain) ?? [];
    for (const verifier of domainVerifiers) {
      report = verifier(input, report);
    }
    return report;
  }

  evaluatePreFinalSelfCheck(input: ResultEvaluationInput): ResultEvaluationReport {
    return this.evaluate(input);
  }
}
