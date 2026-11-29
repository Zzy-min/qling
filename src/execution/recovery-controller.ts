import { hasExecutionProgress } from "./progress-detector.js";
import { RecoveryStrategyPlanner } from "./recovery-strategy-planner.js";
import type {
  FailureClassification,
  ProgressSnapshot,
  RecoveryDecision,
  RecoverySideEffectContext,
  RecoveryState,
} from "./types.js";

export type RecoveryAction = "retry" | "next" | "edit" | "cancel";

export class RecoveryController {
  private readonly sameFingerprintLimit: number;
  private readonly strategyAttemptLimit: number;
  private readonly fingerprintCounts = new Map<string, number>();
  private readonly planner: RecoveryStrategyPlanner;
  private state: RecoveryState | undefined;

  constructor(options: { sameFingerprintLimit?: number; strategyAttemptLimit?: number; planner?: RecoveryStrategyPlanner } = {}) {
    this.sameFingerprintLimit = options.sameFingerprintLimit ?? 2;
    this.strategyAttemptLimit = options.strategyAttemptLimit ?? 4;
    this.planner = options.planner ?? new RecoveryStrategyPlanner();
  }

  startRun(input: { runId: string; sessionId: string; originalTask: string }): RecoveryState {
    this.fingerprintCounts.clear();
    this.state = {
      ...input,
      status: "running",
      strategyAttempts: 0,
      remainingStrategyAttempts: this.strategyAttemptLimit,
      attemptedStrategies: [],
    };
    return this.getRecoveryState();
  }

  recordFailure(
    failure: FailureClassification,
    progress: ProgressSnapshot,
    sideEffectContext?: RecoverySideEffectContext
  ): RecoveryDecision {
    if (!this.state) throw new Error("recovery run has not started");
    const fingerprint = failure.fingerprint ?? "unknown";
    const count = (this.fingerprintCounts.get(fingerprint) ?? 0) + 1;
    this.fingerprintCounts.set(fingerprint, count);
    const madeProgress = hasExecutionProgress(this.state.lastProgress, progress);
    const strategyAttempts = this.state.strategyAttempts + 1;
    const remainingStrategyAttempts = Math.max(0, this.strategyAttemptLimit - strategyAttempts);
    const hardStop = ["provider_terminal", "permission_required", "permission_denied", "sandbox_denied", "repeated_action", "user_canceled"].includes(failure.category);
    const unsafeExternalUnknownSideEffect =
      sideEffectContext?.outcomeUnknown === true &&
      sideEffectContext.idempotent === false &&
      sideEffectContext.sideEffect === "external";
    const attempted = this.state.attemptedStrategies;
    // 同一失败指纹重复出现且没有进展 → 上一轮用的策略已被证伪，记入该指纹的排除表，
    // 下一轮规划自动跳过它（而不是把整条链路再走一遍）。
    const previous = this.state.lastFailure;
    if (previous?.fingerprint === fingerprint && !madeProgress && this.state.currentStrategy) {
      this.planner.noteIneffective(fingerprint, this.state.currentStrategy);
    }
    const recommendedStrategy = this.planner.next(failure.category, attempted, fingerprint, sideEffectContext);
    let decision: RecoveryDecision;

    if (unsafeExternalUnknownSideEffect) {
      decision = {
        action: "pause",
        category: failure.category,
        reason: "unsafe_unknown_side_effect",
        remainingStrategyAttempts,
      };
    } else if (hardStop) {
      decision = { action: "pause", category: failure.category, reason: failure.category, remainingStrategyAttempts };
    } else if (failure.category === "context_exhausted") {
      // 上下文耗尽不是"再试一次工具"能解决的：先做一次压缩。压缩策略只允许
      // 触发一次（attemptedStrategies 去重），之后若无进展仍按无进展熔断。
      decision = recommendedStrategy
        ? {
            action: "recover",
            category: failure.category,
            reason: "context_compaction_required",
            remainingStrategyAttempts,
            recommendedStrategy,
          }
        : { action: "pause", category: failure.category, reason: "context_compaction_exhausted", remainingStrategyAttempts };
    } else if (strategyAttempts > this.strategyAttemptLimit) {
      // 预算检查放在"用尽"之后：第 N 次失败仍应给出第 N 条策略，第 N+1 次才熔断。
      decision = { action: "pause", category: failure.category, reason: "strategy_budget_exhausted", remainingStrategyAttempts };
    } else if (!recommendedStrategy) {
      decision = { action: "pause", category: failure.category, reason: "no_recovery_strategy", remainingStrategyAttempts };
    } else if (count >= this.sameFingerprintLimit && !madeProgress) {
      // 同一失败点重复出现且没有进展：先看该指纹下是否还有**没试过**的策略。
      // 有就继续（这正是"换一种恢复方式"），没有才熔断转人工。
      decision = recommendedStrategy
        ? { action: "recover", category: failure.category, reason: "same_failure_new_strategy", remainingStrategyAttempts, recommendedStrategy }
        : { action: "pause", category: "no_progress", reason: "same_failure_without_progress", remainingStrategyAttempts };
    } else {
      decision = { action: "recover", category: failure.category, reason: "recovery_available", remainingStrategyAttempts, recommendedStrategy };
    }

    const nextState = {
      ...this.state,
      status: decision.action === "recover" ? "recovering" : "paused",
      strategyAttempts,
      remainingStrategyAttempts,
      lastFailure: failure,
      lastProgress: { ...progress, failingTests: progress.failingTests ? [...progress.failingTests] : undefined },
    } satisfies RecoveryState;
    if (decision.recommendedStrategy) {
      nextState.currentStrategy = decision.recommendedStrategy;
      nextState.attemptedStrategies = [...attempted, decision.recommendedStrategy];
    }
    this.state = nextState;
    return decision;
  }

  getRecoveryState(): RecoveryState {
    if (!this.state) throw new Error("recovery run has not started");
    return {
      ...this.state,
      attemptedStrategies: [...this.state.attemptedStrategies],
      lastFailure: this.state.lastFailure ? { ...this.state.lastFailure } : undefined,
      lastProgress: this.state.lastProgress
        ? { ...this.state.lastProgress, failingTests: this.state.lastProgress.failingTests ? [...this.state.lastProgress.failingTests] : undefined }
        : undefined,
    };
  }

  completeRun(status: "succeeded" | "failed" | "exhausted" | "canceled"): RecoveryState | null {
    if (!this.state) return null;
    this.fingerprintCounts.clear();
    if (status === "succeeded") {
      this.state = undefined;
      return null;
    }
    this.state = {
      ...this.state,
      status: status === "canceled" ? "canceled" : "failed",
    };
    return this.getRecoveryState();
  }

  restoreState(state: RecoveryState | null | undefined): void {
    this.fingerprintCounts.clear();
    this.state = state
      ? {
          ...state,
          attemptedStrategies: [...state.attemptedStrategies],
          lastFailure: state.lastFailure ? { ...state.lastFailure } : undefined,
          lastProgress: state.lastProgress ? { ...state.lastProgress } : undefined,
        }
      : undefined;
  }

  pauseActiveRun(): RecoveryState {
    if (!this.state) throw new Error("recovery run has not started");
    this.state = { ...this.state, status: "paused" };
    return this.getRecoveryState();
  }

  applyAction(action: RecoveryAction): RecoveryState {
    if (!this.state) throw new Error("recovery run has not started");
    if (action === "cancel") {
      this.state = { ...this.state, status: "canceled" };
      return this.getRecoveryState();
    }
    if (this.state.status !== "paused") {
      throw new Error("no active paused recovery task");
    }
    if (action === "edit") {
      this.state = { ...this.state, status: "canceled" };
    } else if (action === "next") {
      const category = this.state.lastFailure?.category;
      const strategy = category ? this.planner.next(category, this.state.attemptedStrategies) : undefined;
      this.state = strategy
        ? {
            ...this.state,
            status: "recovering",
            currentStrategy: strategy,
            attemptedStrategies: [...this.state.attemptedStrategies, strategy],
          }
        : { ...this.state, status: "paused" };
      if (!strategy) {
        throw new Error("no remaining recovery strategy");
      }
    } else {
      // retry: reuse currentStrategy without consuming another budget slot
      this.state = { ...this.state, status: "recovering" };
    }
    return this.getRecoveryState();
  }
}
