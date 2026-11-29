import type { FailureCategory, RecoverySideEffectContext } from "./types.js";

const BLIND_RETRY_STRATEGIES = new Set(["retry_tool_once", "transport_retry"]);

export function isUnsafeToBlindRetry(sideEffectContext?: RecoverySideEffectContext): boolean {
  if (!sideEffectContext) return false;
  if (sideEffectContext.idempotent !== false) return false;
  return sideEffectContext.outcomeUnknown === true || sideEffectContext.sideEffect === "external";
}

/** Deterministic recovery choices. Empty lists are deliberate hard stops. */
const STRATEGIES: Record<FailureCategory, readonly string[]> = {
  provider_transient: ["transport_retry"],
  provider_terminal: [],
  invalid_tool_arguments: ["repair_tool_arguments", "return_tool_schema"],
  permission_required: [],
  permission_denied: [],
  sandbox_denied: [],
  tool_not_found: ["inspect_command_environment", "use_supported_command"],
  tool_execution: ["inspect_tool_error", "retry_tool_once", "narrow_tool_scope", "return_tool_diagnostics"],
  verification_failed: ["targeted_verification_repair", "narrow_verification_scope"],
  context_exhausted: ["compact_context_once"],
  repeated_action: [],
  no_progress: [],
  user_canceled: [],
};

/**
 * 与指纹绑定的策略排除表。
 *
 * 背景：旧实现只按 category 记录"本 run 已尝试过的策略"，于是
 *   - 换了一个失败点（指纹变了），却仍被判为"这个策略已经试过了"；
 *   - 同一指纹第二次出现时，又会把已经证明无效的策略再排一遍。
 * 这里按 **指纹** 记录"该失败点下已经试过且无效的策略"，规划时跳过它们；
 * 指纹一变就自动恢复全部候选。这样既不会重复无效动作，也不会因为别处
 * 失败过就永久禁用某个策略。
 */
export type StrategyExclusionLog = Map<string, Set<string>>;

export class RecoveryStrategyPlanner {
  private readonly exclusions: StrategyExclusionLog = new Map();

  list(category: FailureCategory): string[] {
    return [...(STRATEGIES[category] ?? [])];
  }

  /** 记录某失败指纹下已尝试且未奏效的策略。 */
  noteIneffective(fingerprint: string, strategy: string): void {
    if (!fingerprint || !strategy) return;
    const set = this.exclusions.get(fingerprint) ?? new Set<string>();
    set.add(strategy);
    this.exclusions.set(fingerprint, set);
  }

  /** 该指纹下已排除的策略（只读快照，供报告/测试）。 */
  excludedFor(fingerprint: string): string[] {
    return [...(this.exclusions.get(fingerprint) ?? [])];
  }

  resetExclusions(): void {
    this.exclusions.clear();
  }

  next(
    category: FailureCategory,
    attempted: readonly string[] = [],
    fingerprint?: string,
    sideEffectContext?: RecoverySideEffectContext
  ): string | undefined {
    const excluded = fingerprint ? this.exclusions.get(fingerprint) : undefined;
    const blockBlindRetry = isUnsafeToBlindRetry(sideEffectContext);
    return this.list(category).find(
      (strategy) =>
        !attempted.includes(strategy) &&
        !excluded?.has(strategy) &&
        (!blockBlindRetry || !BLIND_RETRY_STRATEGIES.has(strategy))
    );
  }
}
