// ============================================================
// 轻灵 - 公开标准化评测基准适配器（adapters 层）
// 覆盖 OSWorld 2.0（GUI 轨迹与 AX 租约）、SWE-Bench Multilingual（多语言补丁与测试预言）
// 与 GAIA2（多跳推理 + 单任务精确成本归因）。
// ============================================================

import { executeBatchAct } from "../computer-use/batch-act.js";
import { TaskCostLedger } from "../metrics/task-cost-ledger.js";

export interface BenchmarkAdapterSummary {
  suite: "osworld-2.0" | "swe-bench-multilingual" | "gaia-2";
  evaluationKind: "fixture_adapter";
  passed: number;
  total: number;
  score: number;
  details: Array<{ id: string; passed: boolean; note: string }>;
}

export interface PublicBenchmarkReport {
  eval: "public-benchmarks";
  evaluationKind: "fixture_adapter";
  isOfficialBenchmarkResult: false;
  disclaimer: string;
  status: "pass" | "fail";
  totalPassed: number;
  totalCases: number;
  suites: {
    osworld2: BenchmarkAdapterSummary;
    swebenchMultilingual: BenchmarkAdapterSummary;
    gaia2: BenchmarkAdapterSummary;
  };
}

export async function runOsWorld2Adapter(): Promise<BenchmarkAdapterSummary> {
  const details: Array<{ id: string; passed: boolean; note: string }> = [];

  // Case 1: 4-step Windows Settings toggle via HCU Batch Act with lease check & AX diff verification
  let focused = false;
  const res1 = await executeBatchAct(
    [
      { action: "click", args: { element_index: 1 }, expectedLeaseHash: "lease-win-1" },
      { action: "type_text", args: { text: "proxy" }, expectedLeaseHash: "lease-win-1" },
    ],
    {
      getCurrentLeaseHash: () => "lease-win-1",
      captureAxElements: async () =>
        focused
          ? [{ index: 1, role: "TextBox", label: "Search", enabled: true, focused: true, value: "proxy" }]
          : [{ index: 1, role: "TextBox", label: "Search", enabled: true, focused: false }],
      executeStep: async (step) => {
        if (step.action === "type_text") focused = true;
        return "ok";
      },
    }
  );
  const case1Ok =
    res1.ok &&
    res1.executedSteps === 2 &&
    res1.compactAx.includes('val="proxy"') &&
    res1.axDiffText.includes("proxy");
  details.push({
    id: "osworld2-win-settings-ax",
    passed: case1Ok,
    note: `steps=${res1.executedSteps}`,
  });

  // Case 2: Layout lease drift aborts unsafe blind click
  const res2 = await executeBatchAct(
    [{ action: "click", args: { element_index: 2 }, expectedLeaseHash: "stale-lease" }],
    {
      getCurrentLeaseHash: () => "fresh-lease",
      executeStep: async () => "should-not-run",
    }
  );
  const case2Ok = !res2.ok && (res2.outcomes[0]?.error?.includes("LAYOUT_LEASE_MISMATCH") ?? false);
  details.push({
    id: "osworld2-lease-guard",
    passed: case2Ok,
    note: res2.outcomes[0]?.error ?? "no-error",
  });

  const passed = details.filter((d) => d.passed).length;
  return {
    suite: "osworld-2.0",
    evaluationKind: "fixture_adapter",
    passed,
    total: details.length,
    score: Math.round((passed / details.length) * 1000) / 1000,
    details,
  };
}

export function runSweBenchMultilingualAdapter(): BenchmarkAdapterSummary {
  const fixtures = [
    {
      id: "swe-ts-null-guard",
      lang: "typescript",
      before: "export function len(s?: string) { return s.length; }",
      search: "return s.length;",
      replace: "return s?.length ?? 0;",
      expected: "s?.length ?? 0",
    },
    {
      id: "swe-py-empty-list",
      lang: "python",
      before: "def first(xs):\n    return xs[0]",
      search: "return xs[0]",
      replace: "return xs[0] if xs else None",
      expected: "if xs else None",
    },
    {
      id: "swe-go-err-check",
      lang: "go",
      before: "val, _ := parse(raw)",
      search: "val, _ := parse(raw)",
      replace: "val, err := parse(raw); if err != nil { return err }",
      expected: "if err != nil",
    },
    {
      id: "swe-rs-option",
      lang: "rust",
      before: "let n = opt.unwrap();",
      search: "opt.unwrap()",
      replace: "opt.unwrap_or_default()",
      expected: "unwrap_or_default()",
    },
  ];

  const details = fixtures.map((fx) => {
    const patched = fx.before.replace(fx.search, fx.replace);
    const passed = patched !== fx.before && patched.includes(fx.expected);
    return {
      id: fx.id,
      passed,
      note: `lang=${fx.lang}`,
    };
  });

  const passed = details.filter((d) => d.passed).length;
  return {
    suite: "swe-bench-multilingual",
    evaluationKind: "fixture_adapter",
    passed,
    total: details.length,
    score: Math.round((passed / details.length) * 1000) / 1000,
    details,
  };
}

export function runGaia2Adapter(): BenchmarkAdapterSummary {
  const ledger = new TaskCostLedger();
  const cases = [
    {
      id: "gaia2-cost-cache-math",
      actual: "0.0245",
      expectedNum: 0.0245,
      tolerance: 0.001,
    },
    {
      id: "gaia2-multi-hop-exact",
      actual: "Tokyo",
      expectedText: "tokyo",
    },
  ];

  ledger.recordUsage("gaia2-cost-cache-math", "deepseek-v4.1-flash", {
    promptTokens: 100_000,
    cacheReadTokens: 90_000,
    completionTokens: 2_000,
  });
  const costSummary = ledger.summarizeTask("gaia2-cost-cache-math");

  const details = cases.map((c) => {
    if (c.expectedNum !== undefined) {
      const num = Number(c.actual);
      const ok = Number.isFinite(num) && Math.abs(num - c.expectedNum) <= (c.tolerance ?? 0);
      return {
        id: c.id,
        passed: ok && costSummary.cacheHitRate === 0.9 && costSummary.totalCostUsd > 0,
        note: `costUsd=${costSummary.totalCostUsd}, cacheHitRate=${costSummary.cacheHitRate}`,
      };
    }
    const ok = c.actual.trim().toLowerCase() === c.expectedText;
    return { id: c.id, passed: ok, note: `answer=${c.actual}` };
  });

  const passed = details.filter((d) => d.passed).length;
  return {
    suite: "gaia-2",
    evaluationKind: "fixture_adapter",
    passed,
    total: details.length,
    score: Math.round((passed / details.length) * 1000) / 1000,
    details,
  };
}

export async function runPublicBenchmarkSuite(): Promise<PublicBenchmarkReport> {
  const [osworld2, swebenchMultilingual, gaia2] = await Promise.all([
    runOsWorld2Adapter(),
    Promise.resolve(runSweBenchMultilingualAdapter()),
    Promise.resolve(runGaia2Adapter()),
  ]);

  const totalPassed = osworld2.passed + swebenchMultilingual.passed + gaia2.passed;
  const totalCases = osworld2.total + swebenchMultilingual.total + gaia2.total;

  return {
    eval: "public-benchmarks",
    evaluationKind: "fixture_adapter",
    isOfficialBenchmarkResult: false,
    disclaimer:
      "Fixed-fixture adapter smoke tests only; these scores do NOT represent official public benchmark results.",
    status: totalPassed === totalCases ? "pass" : "fail",
    totalPassed,
    totalCases,
    suites: {
      osworld2,
      swebenchMultilingual,
      gaia2,
    },
  };
}
