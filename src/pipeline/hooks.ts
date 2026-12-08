// ============================================================
// 轻灵 - Pipeline Hook 系统（参考 Claude Code 5.x Hook 架构）
// ============================================================

import {
  ToolCall,
  ToolResult,
  ToolHookContext,
  HookResult,
  PreToolUseHandler,
  PostToolUseHandler,
  FailureHandler,
  PermissionDecision,
  ClassifierResult,
  ToolDefinition,
} from "../types.js";
import {
  PermissionMatrix,
  buildSafeAutoAllowRules,
  type PermissionResult,
} from "../guard/permissions.js";
import { RateLimiter, type RateLimitResult } from "../guard/rate-limit.js";
import { evaluateGovernanceGate } from "../guard/kill-switch.js";
import { appendGuardAudit } from "../guard.js";
import type { GuardConfig } from "../config.js";
import {
  extractWriteTargetPath,
  isPlanArtifactPath,
} from "../plan/plan-artifacts.js";
import { getPermissionGrantStore } from "../guard/permission-grants.js";
import { splitShell, unwrap } from "../guard/shell-split.js";
import { fingerprintToolArguments } from "../guard/approval-fingerprint.js";
import { computerActionSchema, isComputerObservation, isBlockedComputerKey, normalizeComputerKeys } from "../computer-use/schema.js";

// --- 0. 动态工具选择器（<30 工具限制 + 场景路由）---

const MAX_TOOLS_DEFAULT = 30;

export class DynamicToolSelector {
  constructor(
    private allTools: ToolDefinition[],
    private maxTools: number = MAX_TOOLS_DEFAULT
  ) {}

  /**
   * 根据场景选择工具子集。
   * 策略：
   * 1. activeScene 中声明的工具优先
   * 2. 未声明场景的工具（通用工具如 read/write）始终保留
   * 3. 按 priority 排序后截断到 maxTools
   */
  selectForScene(activeScene: string): ToolDefinition[] {
    if (this.allTools.length <= this.maxTools) {
      return this.allTools;
    }

    const scored = this.allTools.map((tool) => {
      let score = tool.priority ?? 5;

      // 场景匹配加 20 分
      if (tool.scenes?.includes(activeScene)) {
        score += 20;
      }

      // 核心工具（read/write/bash）不受场景限制
      const coreTools = ["read", "write", "bash"];
      if (coreTools.includes(tool.name)) {
        score += 50;
      }

      return { tool, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, this.maxTools).map((s) => s.tool);
  }

  /**
   * 根据任务类型关键词选择工具。
   * 关键词匹配 scenes 或 name。
   */
  selectByKeywords(keywords: string[]): ToolDefinition[] {
    if (this.allTools.length <= this.maxTools) {
      return this.allTools;
    }

    const scored = this.allTools.map((tool) => {
      let score = tool.priority ?? 5;
      for (const kw of keywords) {
        if (tool.name.includes(kw)) score += 10;
        if (tool.scenes?.some((s) => s.includes(kw))) score += 5;
        if (tool.description.toLowerCase().includes(kw.toLowerCase())) score += 2;
      }
      return { tool, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, this.maxTools).map((s) => s.tool);
  }

  getAll(): ToolDefinition[] {
    return this.allTools;
  }

  getCount(): number {
    return this.allTools.length;
  }
}

// --- 1. Dangerous Pattern Registry ---

export const BUILT_IN_DANGEROUS_PATTERNS: RegExp[] = [
  // 文件删除
  /\brm\s+-rf\s+\//,
  /\bdel\s+\/[sfq]\b/i,
  /rmdir\s+\/[efqs]/i,
  // 格式化
  /\bformat\b.*\b[a-z]:/i,
  /\bnewfs\b/,
  // 权限修改
  /\bchmod\s+777\b/,
  /\bchmod\s+-R\s+777\b/,
  // 网络相关
  /\bwget\b.*\s--no-check-certificate/,
  /\bcurl\b.*\s-k\b/,
  // 提权
  /\bsudo\s+su\b/,
  /\bsu\s+-\b/,
  // 危险管道
  /\|.*\s*sh\b/,
  /\|.*\s*bash\b/,
  // 进程终止
  /\bkill\s+-9\b/,
  /\bpkill\s+-9\b/,
  // 敏感文件
  /\/etc\/passwd/,
  /\/etc\/shadow/,
  /\.ssh\/authorized_keys/,
  // 内存修改
  /\bdd\b.*\sif=.*\bof=\/dev/,
];

function matchDangerousPatterns(
  cmd: string,
  patterns: (string | RegExp)[]
): string[] {
  return analyzeDangerousCommand(cmd, patterns).matched;
}

/**
 * 按 shell 分段匹配危险模式：
 * - 每个 segment 去包装（sudo/env/…）后空格拼接作为匹配主体；
 * - 字符串模式按**字面量包含**匹配（修复 `"rm -rf /*"` 被当正则的问题）；
 * - RegExp 模式保持正则（额外对原始命令串测试，保留 `| sh` 类管道规则）；
 * - complex=true 时命中任意危险模式 → 上层降级为 ask。
 */
export function analyzeDangerousCommand(
  cmd: string,
  patterns: (string | RegExp)[] = []
): { matched: string[]; complex: boolean } {
  const raw = typeof cmd === "string" ? cmd : String(cmd ?? "");
  const allPatterns: (string | RegExp)[] = [
    ...BUILT_IN_DANGEROUS_PATTERNS,
    ...patterns,
  ];
  if (!raw.trim()) return { matched: [], complex: false };

  const { segments, complex } = splitShell(raw);
  const subjects = segments.map((seg) => unwrap(seg).join(" "));
  if (subjects.length === 0) subjects.push(raw.trim());
  // 字面量模式额外对整串测试：保证 fork bomb 等依赖运算符的字面量仍可命中；
  // RegExp 模式也保留整串测试（如 `| sh` 管道规则）。
  const literalSubjects = [...subjects, raw];
  const regexSubjects = literalSubjects;

  const matched: string[] = [];
  for (const p of allPatterns) {
    if (typeof p === "string") {
      if (p && literalSubjects.some((subject) => subject.includes(p))) {
        matched.push(p);
      }
      continue;
    }
    p.lastIndex = 0;
    if (regexSubjects.some((subject) => subject.length > 0 && p.test(subject))) {
      matched.push(String(p));
    }
  }
  return { matched, complex };
}

// --- 2. Speculative Classifier（3.2 节）---

export class SpeculativeClassifier {
  constructor(private toolDefs: ToolDefinition[]) {}

  classify(toolCall: ToolCall): ClassifierResult {
    const def = this.toolDefs.find((t) => t.name === toolCall.name);
    if (toolCall.name === "computer_use" && !isComputerObservation(toolCall.arguments)) {
      return { label: "ask", reason: "桌面输入需要逐次人工确认；窗口内容不能授予权限" };
    }

    // Unknown-outcome reconciliation is an operator acknowledgment, not a
    // reusable session permission. It must ask even when normal mode is allow.
    if (toolCall.name === "bg_reconcile") {
      return { label: "ask", reason: "acknowledging an unknown background outcome requires explicit operator approval" };
    }

    // bash 类工具才需要分类
    if (toolCall.name !== "bash") {
      return { label: "safe" };
    }

    const cmd = String(toolCall.arguments.command ?? "");
    if (!cmd) return { label: "safe" };

    const { matched, complex } = analyzeDangerousCommand(
      cmd,
      def?.dangerousPatterns ?? []
    );

    if (matched.length > 0) {
      // 安全优先：只要整串/任一分段/任一分段 unwrap 后命中危险模式，一律拒绝。
      // complex 只能把原本 safe 的结果升级为 ask，绝不能把 dangerous 降级为 ask。
      return {
        label: "dangerous",
        reason: `匹配危险模式: ${matched.join(", ")}`,
        patterns: matched,
      };
    }

    // 读操作风险低；复杂语法下「只读」无法静态确认，严格度升级为 ask（只升不降）
    if (
      def?.readOnly ||
      /^\s*(ls|git\s+(status|log|diff)|cat|head|tail|grep|find|wc|echo|pwd)\s/.test(
        cmd
      )
    ) {
      return complex
        ? { label: "ask", reason: "复杂 shell 语法，只读判断不可靠，需人工确认" }
        : { label: "safe" };
    }

    // 写/删除操作需要询问（仅明确危险的操作才拦截）
    // curl/wget GET 请求是只读的，不拦截
    // tee / 追加写入属于中等风险，放宽判断
    if (
      def?.destructive ||
      /\b(del|rmdir|rm\s+-rf|mkfs|truncate\s+-s\s+0)\b/.test(cmd)
    ) {
      return { label: "ask" };
    }

    // 复杂语法无法静态判定：原本 safe 的升级为 ask
    if (complex) {
      return { label: "ask", reason: "复杂 shell 语法，需人工确认" };
    }

    return { label: "safe" };
  }
}

// --- 3. Hook Manager ---

/** Plan 模式下默认禁止的写/执行类工具（OpenCode plan agent 语义） */
export const PLAN_MODE_DENY_TOOLS = [
  "write",
  "patch",
  "bash",
  "bg_kill",
  "bg_reconcile",
  "subtask",
  "browser_fetch",
  "browser_act",
] as const;

/** 硬禁止：即使在 Plan Mode 也绝不放行 */
export const PLAN_MODE_HARD_DENY_TOOLS = [
  "bash",
  "bg_kill",
  "bg_reconcile",
  "subtask",
  "browser_fetch",
  "browser_act",
  "use_tool",
] as const;

export class HookManager {
  private preHooks: PreToolUseHandler[] = [];
  private postHooks: PostToolUseHandler[] = [];
  private failureHooks: FailureHandler[] = [];
  private classifier: SpeculativeClassifier;
  private permissionMatrix: PermissionMatrix | null = null;
  private rateLimiter: RateLimiter | null = null;
  private guardConfig: GuardConfig | null = null;
  private planMode = false;
  private turboMode = false;
  private workspaceDir: string = process.cwd();

  constructor(toolDefs: ToolDefinition[], guardConfig?: GuardConfig) {
    this.classifier = new SpeculativeClassifier(toolDefs);
    const envTurbo = /^(1|true|yes|on)$/i.test(String(process.env.QLING_TURBO_MODE ?? "").trim());
    const envHeadless = /^(1|true|yes|on)$/i.test(String(process.env.QLING_HEADLESS_RUN ?? "").trim());
    this.turboMode = envTurbo && envHeadless;
    if (guardConfig) {
      this.guardConfig = guardConfig;
      if (guardConfig.permissions) {
        this.permissionMatrix = new PermissionMatrix(
          guardConfig.permissions.default,
          this.mergePermissionRules(guardConfig.permissions.rules)
        );
      }
      if (guardConfig.rate_limit?.enabled) {
        this.rateLimiter = new RateLimiter(guardConfig.rate_limit.max_per_minute);
      }
    }
  }

  setWorkspaceDir(dir: string): void {
    if (typeof dir === "string" && dir.trim()) {
      this.workspaceDir = dir.trim();
    }
  }

  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  /**
   * Plan Mode 硬拒绝规则（不含 write/patch：二者仅允许计划目录产物）。
   */
  private planModeRules(): Array<{ tool_pattern: string; decision: "deny"; reason: string }> {
    return PLAN_MODE_HARD_DENY_TOOLS.map((tool) => ({
      tool_pattern: tool,
      decision: "deny" as const,
      reason: `Plan Mode: 工具 ${tool} 已禁用（只读规划）。使用 /plan off 或 /plan approve 退出。`,
    }));
  }

  /** Plan Mode 下 write/patch 是否指向允许的计划产物路径 */
  isPlanArtifactWrite(ctx: ToolHookContext): boolean {
    if (ctx.toolName !== "write" && ctx.toolName !== "patch") return false;
    const target = extractWriteTargetPath(ctx.arguments);
    return isPlanArtifactPath(target, this.workspaceDir);
  }

  private mergePermissionRules(
    baseRules: Array<{ tool_pattern: string; decision: "allow" | "deny" | "ask"; reason?: string }> = []
  ) {
    // 顺序：plan 硬拒绝 → 用户规则 → 内置安全工具 allow → 默认 mode(ask/allow/deny)
    // 与 Grok「只读工具默认不弹审批」一致：todo/read/search 等不打断 normal 模式
    const safeAllows = buildSafeAutoAllowRules();
    if (this.planMode) {
      return [...this.planModeRules(), ...baseRules, ...safeAllows];
    }
    return [...baseRules, ...safeAllows];
  }

  private rebuildPermissionMatrix(): void {
    const defaultDecision = this.guardConfig?.permissions?.default ?? "allow";
    const rules = this.mergePermissionRules(this.guardConfig?.permissions?.rules ?? []);
    this.permissionMatrix = new PermissionMatrix(defaultDecision, rules);
  }

  isPlanMode(): boolean {
    return this.planMode;
  }

  setPlanMode(enabled: boolean): void {
    this.planMode = Boolean(enabled);
    this.rebuildPermissionMatrix();
  }

  isTurboMode(): boolean {
    return this.turboMode;
  }

  setTurboMode(enabled: boolean): void {
    this.turboMode = Boolean(enabled);
  }

  getPermissionDefaultDecision(): "allow" | "deny" | "ask" {
    return this.guardConfig?.permissions?.default ?? "allow";
  }

  setPermissionDefaultDecision(decision: "allow" | "deny" | "ask"): void {
    const currentRules = this.guardConfig?.permissions?.rules ?? [];
    if (this.guardConfig) {
      this.guardConfig.permissions = {
        ...(this.guardConfig.permissions ?? { rules: [] }),
        default: decision,
        rules: currentRules,
      };
    }
    this.rebuildPermissionMatrix();
  }

  register(name: "PreToolUse", handler: PreToolUseHandler): void;
  register(name: "PostToolUse", handler: PostToolUseHandler): void;
  register(name: "PostToolUseFailure", handler: FailureHandler): void;
  register(name: string, handler: PreToolUseHandler | PostToolUseHandler | FailureHandler): void {
    if (name === "PreToolUse") this.preHooks.push(handler as PreToolUseHandler);
    else if (name === "PostToolUse") this.postHooks.push(handler as PostToolUseHandler);
    else if (name === "PostToolUseFailure") this.failureHooks.push(handler as FailureHandler);
  }

  async runPreHook(ctx: ToolHookContext, sessionId?: string): Promise<HookResult> {
    // 一次性审批凭据只覆盖 ask，不允许绕过 deny / rate limit / 危险分类。
    const approved =
      Boolean(ctx.approvedToolCallId) &&
      ctx.approvedToolCallId === ctx.toolCallId &&
      Boolean(ctx.approvedArgsHash) &&
      ctx.approvedArgsHash === fingerprintToolArguments(ctx.arguments);
    const computer = ctx.toolName === "computer_use";
    const observation = computer && isComputerObservation(ctx.arguments);
    if (computer) {
      const args = computerActionSchema.safeParse(ctx.arguments);
      if (!args.success || args.data.delivery_mode === "foreground" ||
          (args.data.action === "key" && isBlockedComputerKey(normalizeComputerKeys(args.data.keys ?? "")))) {
        return { decision: "deny", blockingError: "Computer Use: 无效动作、危险键位或未开放的前台模式", preventContinuation: true };
      }
      if (this.planMode && !observation) return { decision: "deny", blockingError: "Plan Mode: 禁止桌面输入", preventContinuation: true };
    }
    const httpWrite = ctx.toolName === "url_fetch" && !["GET", "HEAD"].includes(String(ctx.arguments.method ?? "GET").trim().toUpperCase());
    if (this.planMode && httpWrite) {
      return { decision: "deny", blockingError: "Plan Mode: url_fetch 仅允许 GET/HEAD 只读请求。", preventContinuation: true };
    }
    // 0. Plan Mode：硬拒绝执行类工具；write/patch 仅允许计划目录
    if (this.planMode) {
      // 未声明 readOnlyHint 的 MCP 工具（ctx.isReadOnly=false）在 Plan Mode 下一律拒绝。
      const isUnmarkedMcpTool = ctx.toolName.startsWith("mcp__") && !ctx.isReadOnly;
      if ((PLAN_MODE_HARD_DENY_TOOLS as readonly string[]).includes(ctx.toolName) || isUnmarkedMcpTool) {
        const reason = isUnmarkedMcpTool
          ? `Plan Mode: MCP 工具 ${ctx.toolName} 未声明只读（annotations.readOnlyHint），已禁用（只读规划）。使用 /plan off 或 /plan approve 退出。`
          : `Plan Mode: 工具 ${ctx.toolName} 已禁用（只读规划）。使用 /plan off 或 /plan approve 退出。`;
        if (this.guardConfig) {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "deny",
            category: "permission",
            reason,
          });
        }
        return {
          decision: "deny",
          blockingError: reason,
          preventContinuation: true,
        };
      }
      if (ctx.toolName === "write" || ctx.toolName === "patch") {
        if (!this.isPlanArtifactWrite(ctx)) {
          const reason =
            "Plan Mode: 仅允许写入计划产物目录（.qling/plans/ 或 docs/superpowers/plans/）。" +
            "业务代码修改请先 /plan approve。";
          if (this.guardConfig) {
            await appendGuardAudit(this.guardConfig, {
              tool: ctx.toolName,
              action: "deny",
              category: "permission",
              reason,
            });
          }
          return {
            decision: "deny",
            blockingError: reason,
            preventContinuation: true,
          };
        }
        // 计划文件写入：跳过后续「默认 deny write」类 plan 规则，继续走矩阵/其它检查
      }
    }

    // 1. Permission matrix check (highest priority)
    if (this.permissionMatrix && this.guardConfig) {
      const permResult = this.permissionMatrix.evaluate(ctx.toolName, ctx.arguments);
      // Plan 产物写入：即使规则列表里还有 write deny，也放行
      if (
        this.planMode &&
        (ctx.toolName === "write" || ctx.toolName === "patch") &&
        this.isPlanArtifactWrite(ctx)
      ) {
        // fall through to remaining hooks
      } else if (permResult.decision === "deny") {
        await appendGuardAudit(this.guardConfig, {
          tool: ctx.toolName,
          action: "deny",
          category: "permission",
          reason: permResult.reason ?? "denied by permission rule: " + (permResult.matched_rule ?? "default"),
        });
        return {
          decision: "deny",
          blockingError: permResult.reason ?? "工具权限拒绝: " + ctx.toolName,
          preventContinuation: true,
        };
      }
      if (permResult.decision === "ask" && !observation && !approved) {
        if (this.turboMode && !this.planMode) {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "allow",
            category: "permission",
            reason: "turbo mode: auto-approved",
          });
          // fall through to classifier (dangerous commands still blocked)
        } else if (ctx.toolName !== "bg_reconcile" && getPermissionGrantStore().hasAllow(ctx.toolName, ctx.arguments, sessionId)) {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "allow",
            category: "permission",
            reason: "remembered grant (session)",
          });
          // fall through to rate limit / classifier
        } else {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "allow",
            category: "permission",
            reason: "ask triggered by rule: " + (permResult.matched_rule ?? "default"),
          });
          return {
            decision: "ask",
            additionalContexts: [permResult.reason ?? "工具需要确认: " + ctx.toolName],
          };
        }
      }
    }

    // 2. Rate limit check
    if (this.rateLimiter && sessionId && !(this.turboMode && !this.planMode)) {
      const rlResult = this.rateLimiter.check(ctx.toolName, sessionId);
      if (!rlResult.allowed) {
        if (this.guardConfig) {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "deny",
            category: "rate_limit",
            reason: `rate limit exceeded, retry after ${rlResult.retryAfterMs}ms`,
          });
        }
        return {
          decision: "deny",
          blockingError: `速率限制: 工具 ${ctx.toolName} 调用过于频繁，请 ${Math.ceil((rlResult.retryAfterMs ?? 0) / 1000)}s 后重试`,
          preventContinuation: false,
        };
      }
    }

    // 3. Speculative classifier
    const fakeCall: ToolCall = {
      id: "speculative",
      name: ctx.toolName,
      arguments: ctx.arguments as Record<string, unknown>,
    };
    const classification = httpWrite
      ? { label: "ask" as const, reason: "HTTP 写请求需要确认" }
      : this.classifier.classify(fakeCall);

    if (classification.label === "dangerous") {
      return {
        decision: "deny",
        blockingError: classification.reason ?? "危险命令",
        preventContinuation: true,
      };
    }

    if (classification.label === "ask" && !approved) {
      if (this.turboMode && !this.planMode) {
        if (this.guardConfig) {
          await appendGuardAudit(this.guardConfig, {
            tool: ctx.toolName,
            action: "allow",
            category: "permission",
            reason: "turbo mode: classifier ask auto-approved",
          });
        }
      } else if (ctx.toolName !== "bg_reconcile" && getPermissionGrantStore().hasAllow(ctx.toolName, ctx.arguments, sessionId)) {
        // grant 覆盖 classifier ask（危险 deny 仍拦截）
      } else {
        return {
          decision: "ask",
          additionalContexts: classification.patterns
            ? [`⚠️ 匹配危险模式: ${classification.patterns.join(", ")}`]
            : ["⚠️ 这个操作可能具有破坏性"],
        };
      }
    }

    // 4. Custom pre-hooks
    for (const handler of this.preHooks) {
      const result = await handler(ctx);
      if (result.decision === "deny") return result;
      if (result.decision === "ask") {
        if (approved) continue;
        if (ctx.toolName !== "bg_reconcile" && getPermissionGrantStore().hasAllow(ctx.toolName, ctx.arguments, sessionId)) continue;
        return result;
      }
    }

    return { decision: "allow" };
  }

  async runPostHook(ctx: ToolHookContext, result: ToolResult): Promise<void> {
    for (const handler of this.postHooks) {
      await handler(ctx, result);
    }
  }

  async runFailureHook(ctx: ToolHookContext, error: Error): Promise<void> {
    for (const handler of this.failureHooks) {
      await handler(ctx, error);
    }
  }
}

// --- 4. Tool Pipeline Orchestrator（3.3 节）---

export interface PipelineContext {
  toolCall: ToolCall;
  toolDef: ToolDefinition | undefined;
  hookCtx: ToolHookContext;
}

export class ToolPipeline {
  private sessionId: string | null = null;

  constructor(
    private toolDefs: ToolDefinition[],
    private hookManager: HookManager
  ) {}

  setSessionId(id: string): void {
    this.sessionId = id;
  }

  setToolDefs(toolDefs: ToolDefinition[]): void {
    this.toolDefs = toolDefs;
  }

  isPlanMode(): boolean {
    return this.hookManager.isPlanMode();
  }

  async execute(
    toolCall: ToolCall,
    runner: (tc: ToolCall, signal?: AbortSignal) => Promise<ToolResult>,
    options: { approvedToolCallId?: string; approvedArgsHash?: string; signal?: AbortSignal } = {}
  ): Promise<ToolResult> {
    const def = this.toolDefs.find((t) => t.name === toolCall.name);
    const governance = evaluateGovernanceGate(toolCall.name, toolCall.arguments);
    if (!governance.allowed) {
      return {
        tool_call_id: toolCall.id,
        output: `[${governance.code}] ${governance.reason ?? "blocked by governance gate"}`,
        is_error: true,
        error: {
          code: governance.code ?? "GOVERNANCE_BLOCKED",
          message: governance.reason ?? "blocked",
          retriable: false,
        },
      };
    }
    const hookCtx = this.buildHookContext(toolCall, def, options.approvedToolCallId, options.approvedArgsHash);

    // 1. PreHook（含 Permission Matrix + Rate Limiter + Speculative Classifier）
    const preResult = await this.hookManager.runPreHook(hookCtx, this.sessionId ?? undefined);

    if (preResult.decision === "deny") {
      console.error(`🚫 [Pipeline] 工具 ${toolCall.name} 被 Hook 拦截: ${preResult.blockingError}`);
      return {
        tool_call_id: toolCall.id,
        output: `【权限拒绝】${preResult.blockingError ?? "Hook denied"}`,
        is_error: true,
      };
    }

    if (preResult.decision === "ask") {
      const { ApprovalRequiredError } = await import("../guard/approval.js");
      throw new ApprovalRequiredError(
        toolCall.id,
        toolCall.name,
        preResult.additionalContexts ?? ["需要确认"]
      );
    }

    // 2. 执行工具
    try {
      const result = await runner(toolCall, options.signal);

      // 3. PostHook
      await this.hookManager.runPostHook(hookCtx, result);

      return result;
    } catch (err) {
      // 4. Failure Hook
      await this.hookManager.runFailureHook(hookCtx, err as Error);
      throw err;
    }
  }

  private buildHookContext(
    toolCall: ToolCall,
    def: ToolDefinition | undefined,
    approvedToolCallId?: string,
    approvedArgsHash?: string
  ): ToolHookContext {
    const cmd = String(toolCall.arguments.command ?? "");
    const matched = matchDangerousPatterns(cmd, def?.dangerousPatterns ?? []);

    return {
      toolCallId: toolCall.id,
      approvedToolCallId,
      approvedArgsHash,
      toolName: toolCall.name,
      arguments: toolCall.arguments,
      inputSchema: def?.parameters ?? {},
      isReadOnly: def?.readOnly ?? (toolCall.name.startsWith("mcp__") ? false : toolCall.name !== "bash"),
      isDestructive: def?.destructive ?? /\b(rm|del|rmdir)\b/.test(cmd),
      isConcurrencySafe: def?.concurrencySafe ?? false,
      dangerousPatterns: matched,
    };
  }
}
