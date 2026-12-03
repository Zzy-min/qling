// ============================================================
// Phase D: 公开基准统一成绩单聚合器
// 同步统计 Resolve Rate、实测 cacheHitRate (目标 >= 75%)、中位耗时与单任务成本
// ============================================================

export interface BenchmarkTaskMetric {
  suite: "swe-bench-verified" | "swe-bench-multilingual" | "waa" | "osworld-v2";
  taskId: string;
  resolved: boolean;
  durationMs: number;
  cacheHitRate: number;
  costUsd: number;
  costCny?: number;
}

export interface BenchmarkSuiteSummary {
  suite: BenchmarkTaskMetric["suite"];
  totalTasks: number;
  resolvedTasks: number;
  resolveRate: number;
  avgCacheHitRate: number;
  meetsCacheTarget: boolean;
  medianDurationMs: number;
  avgCostUsd: number;
  avgCostCny: number;
}

export interface BenchmarkScoreboard {
  generatedAt: string;
  cacheHitTarget: number;
  suites: BenchmarkSuiteSummary[];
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
    const resolvedTasks = rows.filter((r) => r.resolved).length;
    const resolveRate = totalTasks > 0 ? resolvedTasks / totalTasks : 0;
    const avgCacheHitRate =
      totalTasks > 0 ? rows.reduce((s, r) => s + r.cacheHitRate, 0) / totalTasks : 0;
    const avgCostUsd = totalTasks > 0 ? rows.reduce((s, r) => s + r.costUsd, 0) / totalTasks : 0;
    const avgCostCny =
      totalTasks > 0
        ? rows.reduce((s, r) => s + (r.costCny ?? r.costUsd * 7.25), 0) / totalTasks
        : 0;
    suites.push({
      suite,
      totalTasks,
      resolvedTasks,
      resolveRate: Number(resolveRate.toFixed(4)),
      avgCacheHitRate: Number(avgCacheHitRate.toFixed(4)),
      meetsCacheTarget: avgCacheHitRate >= cacheHitTarget,
      medianDurationMs: Math.round(median(rows.map((r) => r.durationMs))),
      avgCostUsd: Number(avgCostUsd.toFixed(4)),
      avgCostCny: Number(avgCostCny.toFixed(4)),
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    cacheHitTarget,
    suites,
  };
}

export function renderScoreboardMarkdown(board: BenchmarkScoreboard): string {
  const lines = [
    "# Qling Public Benchmark Scoreboard",
    "",
    `Generated: ${board.generatedAt} | Cache Hit Target: ${(board.cacheHitTarget * 100).toFixed(0)}%`,
    "",
    "| Suite | Resolved | Resolve Rate | Avg Cache Hit | Target Met | Median Duration (ms) | Avg Cost (USD / CNY) |",
    "| --- | ---: | ---: | ---: | :---: | ---: | ---: |",
  ];
  for (const s of board.suites) {
    lines.push(
      `| ${s.suite} | ${s.resolvedTasks}/${s.totalTasks} | ${(s.resolveRate * 100).toFixed(1)}% | ${(s.avgCacheHitRate * 100).toFixed(1)}% | ${s.meetsCacheTarget ? "PASS" : "BELOW"} | ${s.medianDurationMs} | $${s.avgCostUsd.toFixed(4)} / ¥${s.avgCostCny.toFixed(3)} |`,
    );
  }
  return lines.join("\n") + "\n";
}
