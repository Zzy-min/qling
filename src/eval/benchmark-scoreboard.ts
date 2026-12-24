// ============================================================
// Phase D / Wave 10.1: 公开基准统一成绩单聚合器
// 拆分验证覆盖率、已验证通过率与全部任务已确认解决比例；
// 缺失成本与缓存命中保持 null（未知），保留真实 0 值。
// ============================================================

export type BenchmarkEvaluationKind = "official_benchmark" | "fixture_adapter";

export interface BenchmarkTaskMetric {
  suite: "swe-bench-verified" | "swe-bench-multilingual" | "waa" | "osworld-v2";
  taskId: string;
  resolved: boolean;
  patchGenerated?: boolean;
  evaluationStatus?: "verified" | "pending_official_eval";
  durationMs: number;
  cacheHitRate?: number | null;
  costUsd?: number | null;
  costCny?: number | null;
}

export interface BenchmarkSuiteSummary {
  suite: BenchmarkTaskMetric["suite"];
  totalTasks: number;
  resolvedTasks: number;
  /** Backward-compatible alias for confirmedResolveRate (resolvedTasks / totalTasks). */
  resolveRate: number;
  /** Fraction of all tasks confirmed resolved (resolvedTasks / totalTasks). */
  confirmedResolveRate: number;
  /** Fraction of verified tasks that passed (null when verifiedTasks === 0). */
  verifiedResolveRate: number | null;
  /** Fraction of tasks with completed verification (verifiedTasks / totalTasks). */
  verificationCoverage: number;
  pendingTasks: number;
  patchGeneratedTasks: number;
  patchGeneratedRate: number;
  verifiedTasks: number;
  knownCacheHitTasks: number;
  avgCacheHitRate: number | null;
  meetsCacheTarget: boolean | null;
  medianDurationMs: number;
  knownCostTasks: number;
  avgCostUsd: number | null;
  avgCostCny: number | null;
}

export interface BenchmarkScoreboard {
  generatedAt: string;
  evaluationKind: BenchmarkEvaluationKind;
  cacheHitTarget: number;
  suites: BenchmarkSuiteSummary[];
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function aggregateBenchmarkScoreboard(
  metrics: BenchmarkTaskMetric[],
  cacheHitTarget = 0.75,
  options: { evaluationKind?: BenchmarkEvaluationKind } = {},
): BenchmarkScoreboard {
  const bySuite = new Map<BenchmarkTaskMetric["suite"], BenchmarkTaskMetric[]>();
  for (const m of metrics) {
    const bucket = bySuite.get(m.suite) ?? [];
    bucket.push(m);
    bySuite.set(m.suite, bucket);
  }

  const suites: BenchmarkSuiteSummary[] = [];
  for (const [suite, rows] of bySuite.entries()) {
    const totalTasks = rows.length;
    const verifiedRows = rows.filter((r) => r.evaluationStatus !== "pending_official_eval");
    const verifiedTasks = verifiedRows.length;
    const pendingTasks = totalTasks - verifiedTasks;
    const resolvedTasks = verifiedRows.filter((r) => r.resolved).length;
    const confirmedResolveRate = totalTasks > 0 ? resolvedTasks / totalTasks : 0;
    const verifiedResolveRate = verifiedTasks > 0 ? resolvedTasks / verifiedTasks : null;
    const verificationCoverage = totalTasks > 0 ? verifiedTasks / totalTasks : 0;
    const patchGeneratedTasks = rows.filter((r) => r.patchGenerated ?? r.resolved).length;
    const patchGeneratedRate = totalTasks > 0 ? patchGeneratedTasks / totalTasks : 0;

    const knownCacheRows = rows.filter((r) => isFiniteNonNeg(r.cacheHitRate));
    const knownCacheHitTasks = knownCacheRows.length;
    const avgCacheHitRate =
      knownCacheHitTasks > 0
        ? Number((knownCacheRows.reduce((s, r) => s + (r.cacheHitRate as number), 0) / knownCacheHitTasks).toFixed(4))
        : null;
    const meetsCacheTarget = avgCacheHitRate === null ? null : avgCacheHitRate >= cacheHitTarget;

    const knownCostUsdRows = rows.filter((r) => isFiniteNonNeg(r.costUsd));
    const knownCostCnyRows = rows.filter((r) => isFiniteNonNeg(r.costCny) || isFiniteNonNeg(r.costUsd));
    const knownCostTasks = knownCostUsdRows.length;
    const avgCostUsd =
      knownCostTasks > 0
        ? Number((knownCostUsdRows.reduce((s, r) => s + (r.costUsd as number), 0) / knownCostTasks).toFixed(4))
        : null;
    const avgCostCny =
      knownCostCnyRows.length > 0
        ? Number(
            (
              knownCostCnyRows.reduce(
                (s, r) => s + (isFiniteNonNeg(r.costCny) ? r.costCny : (r.costUsd as number) * 7.25),
                0,
              ) / knownCostCnyRows.length
            ).toFixed(4),
          )
        : null;

    suites.push({
      suite,
      totalTasks,
      resolvedTasks,
      resolveRate: Number(confirmedResolveRate.toFixed(4)),
      confirmedResolveRate: Number(confirmedResolveRate.toFixed(4)),
      verifiedResolveRate: verifiedResolveRate === null ? null : Number(verifiedResolveRate.toFixed(4)),
      verificationCoverage: Number(verificationCoverage.toFixed(4)),
      pendingTasks,
      patchGeneratedTasks,
      patchGeneratedRate: Number(patchGeneratedRate.toFixed(4)),
      verifiedTasks,
      knownCacheHitTasks,
      avgCacheHitRate,
      meetsCacheTarget,
      medianDurationMs: Math.round(median(rows.map((r) => r.durationMs))),
      knownCostTasks,
      avgCostUsd,
      avgCostCny,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    evaluationKind: options.evaluationKind ?? "official_benchmark",
    cacheHitTarget,
    suites,
  };
}

export function renderScoreboardMarkdown(board: BenchmarkScoreboard): string {
  const kindLabel =
    board.evaluationKind === "fixture_adapter"
      ? "Fixture Adapter Test (NOT official benchmark score)"
      : "Official Benchmark Evaluation";
  const lines = [
    "# Qling Public Benchmark Scoreboard",
    "",
    `Generated: ${board.generatedAt} | Kind: ${kindLabel} | Cache Hit Target: ${(board.cacheHitTarget * 100).toFixed(0)}%`,
    "",
    "| Suite | Resolved | Resolve Rate | Verified Pass Rate | Coverage | Pending | Patch Generated | Avg Cache Hit | Target Met | Median Duration (ms) | Avg Cost (USD / CNY) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: |",
  ];
  for (const s of board.suites) {
    const verifiedPassText =
      s.verifiedResolveRate === null ? "N/A" : `${(s.verifiedResolveRate * 100).toFixed(1)}%`;
    const cacheText = s.avgCacheHitRate === null ? "N/A" : `${(s.avgCacheHitRate * 100).toFixed(1)}%`;
    const targetText =
      s.meetsCacheTarget === null ? "UNKNOWN" : s.meetsCacheTarget ? "PASS" : "BELOW";
    const costText =
      s.avgCostUsd === null || s.avgCostCny === null
        ? "N/A"
        : `$${s.avgCostUsd.toFixed(4)} / ¥${s.avgCostCny.toFixed(3)}`;
    lines.push(
      `| ${s.suite} | ${s.resolvedTasks}/${s.totalTasks} | ${(s.resolveRate * 100).toFixed(1)}% | ${verifiedPassText} | ${s.verifiedTasks}/${s.totalTasks} (${(s.verificationCoverage * 100).toFixed(1)}%) | ${s.pendingTasks} | ${s.patchGeneratedTasks}/${s.totalTasks} (${(s.patchGeneratedRate * 100).toFixed(1)}%) | ${cacheText} | ${targetText} | ${s.medianDurationMs} | ${costText} |`,
    );
  }
  return lines.join("\n") + "\n";
}
