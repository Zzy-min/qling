// ============================================================
// 轻灵 — 运行级墙钟时间预算与优雅收尾提示
// ============================================================

export type TimeBudgetStage = "ok" | "wrap_up" | "exhausted";

export interface TimeBudgetState {
  stage: TimeBudgetStage;
  elapsedMs: number;
  remainingMs: number | null;
  ratio: number;
}

export function resolveRunTimeBudgetMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env.QLING_RUN_DEADLINE_MS ?? env.QLING_RUN_TIME_BUDGET_MS;
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export function evaluateTimeBudgetState(input: {
  startedAtMs: number;
  nowMs?: number;
  budgetMs: number | null;
  warnRatio?: number;
  hardStopRatio?: number;
}): TimeBudgetState {
  const nowMs = input.nowMs ?? Date.now();
  const elapsedMs = Math.max(0, nowMs - input.startedAtMs);
  if (input.budgetMs === null || !Number.isFinite(input.budgetMs) || input.budgetMs <= 0) {
    return { stage: "ok", elapsedMs, remainingMs: null, ratio: 0 };
  }
  const ratio = elapsedMs / input.budgetMs;
  const remainingMs = Math.max(0, input.budgetMs - elapsedMs);
  const warnRatio = input.warnRatio ?? 0.72;
  const hardStopRatio = input.hardStopRatio ?? 0.92;
  if (ratio >= hardStopRatio) {
    return { stage: "exhausted", elapsedMs, remainingMs, ratio };
  }
  if (ratio >= warnRatio) {
    return { stage: "wrap_up", elapsedMs, remainingMs, ratio };
  }
  return { stage: "ok", elapsedMs, remainingMs, ratio };
}

export function formatTimeBudgetWrapUpMessage(
  state: TimeBudgetState,
  hasWorkspaceMutation: boolean,
): string {
  const remainingSec = state.remainingMs !== null ? Math.max(1, Math.round(state.remainingMs / 1000)) : 0;
  const pct = Math.min(99, Math.round(state.ratio * 100));
  if (hasWorkspaceMutation) {
    return (
      `<time_budget_wrap_up>当前执行已消耗 ${pct}% 时间预算（剩余约 ${remainingSec}s）。` +
      `工作区已有修改：请立即停止继续发散探索，运行最小范围的定向验证确认修改无误，然后直接输出最终总结。</time_budget_wrap_up>`
    );
  }
  return (
    `<time_budget_wrap_up>当前执行已消耗 ${pct}% 时间预算（剩余约 ${remainingSec}s），且工作区尚未产生源码修改。` +
    `请立即停止继续泛读仓库，基于已掌握的定位信息优先使用 read_anchored / patch_anchored（或 edit）实施最小精确修复，并运行聚焦测试后尽快收尾。</time_budget_wrap_up>`
  );
}
