// ============================================================
// 轻灵 - 企业级单任务精确成本归因与 OTel 指标台账（domain 层）
// 支持 DeepSeek-V4.1-Flash / MiniMax M3 / Claude / OpenAI / Gemini 费率映射、
// 缓存命中节省计算、USD/CNY 双币核算、预算告警与 OpenTelemetry Span 属性导出。
// ============================================================

import type { ChatUsage } from "../token-usage.js";

export interface ModelPricingRate {
  /** USD per 1M uncached input tokens */
  inputPerMillionUsd: number;
  /** USD per 1M cached-read input tokens */
  cacheReadPerMillionUsd: number;
  /** USD per 1M cache-write input tokens */
  cacheWritePerMillionUsd: number;
  /** USD per 1M output tokens */
  outputPerMillionUsd: number;
}

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricingRate> = {
  "deepseek-v4.1-flash": {
    inputPerMillionUsd: 0.14,
    cacheReadPerMillionUsd: 0.005,
    cacheWritePerMillionUsd: 0.14,
    outputPerMillionUsd: 0.28,
  },
  "deepseek-chat": {
    inputPerMillionUsd: 0.27,
    cacheReadPerMillionUsd: 0.07,
    cacheWritePerMillionUsd: 0.27,
    outputPerMillionUsd: 1.1,
  },
  "minimax-m3": {
    inputPerMillionUsd: 0.3,
    cacheReadPerMillionUsd: 0.03,
    cacheWritePerMillionUsd: 0.3,
    outputPerMillionUsd: 1.2,
  },
  "claude-sonnet-4-5": {
    inputPerMillionUsd: 3.0,
    cacheReadPerMillionUsd: 0.3,
    cacheWritePerMillionUsd: 3.75,
    outputPerMillionUsd: 15.0,
  },
  "gpt-5": {
    inputPerMillionUsd: 2.5,
    cacheReadPerMillionUsd: 0.25,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10.0,
  },
  "gemini-2.5-pro": {
    inputPerMillionUsd: 1.25,
    cacheReadPerMillionUsd: 0.31,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
  },
};

export interface TaskCostRecord {
  taskId: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  costCny: number;
  cacheSavingsUsd: number;
  timestamp: number;
}

export interface TaskCostSummary {
  taskId: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  totalCostUsd: number;
  totalCostCny: number;
  totalCacheSavingsUsd: number;
  models: string[];
}

export class TaskCostLedger {
  private readonly records: TaskCostRecord[] = [];
  private readonly fxRateCny: number;
  private readonly pricingTable: Record<string, ModelPricingRate>;

  constructor(options?: {
    fxRateCny?: number;
    pricingOverrides?: Record<string, ModelPricingRate>;
  }) {
    this.fxRateCny = options?.fxRateCny ?? 7.2;
    this.pricingTable = {
      ...DEFAULT_MODEL_PRICING,
      ...(options?.pricingOverrides ?? {}),
    };
  }

  resolvePricing(model: string): ModelPricingRate {
    const key = model.trim().toLowerCase();
    if (this.pricingTable[key]) return this.pricingTable[key];
    if (key.includes("deepseek") && key.includes("flash")) return this.pricingTable["deepseek-v4.1-flash"];
    if (key.includes("deepseek")) return this.pricingTable["deepseek-chat"];
    if (key.includes("minimax")) return this.pricingTable["minimax-m3"];
    if (key.includes("claude")) return this.pricingTable["claude-sonnet-4-5"];
    if (key.includes("gemini")) return this.pricingTable["gemini-2.5-pro"];
    return this.pricingTable["gpt-5"];
  }

  recordUsage(taskId: string, model: string, usage: Partial<ChatUsage>): TaskCostRecord {
    const rate = this.resolvePricing(model);
    const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);
    const cacheWriteTokens = Math.max(0, usage.cacheCreationTokens ?? 0);
    const rawPrompt = Math.max(0, usage.promptTokens ?? 0);
    const uncachedInput = Math.max(0, rawPrompt - cacheReadTokens - cacheWriteTokens);
    const outputTokens = Math.max(0, usage.completionTokens ?? 0);

    const inputCost = (uncachedInput / 1_000_000) * rate.inputPerMillionUsd;
    const cacheReadCost = (cacheReadTokens / 1_000_000) * rate.cacheReadPerMillionUsd;
    const cacheWriteCost = (cacheWriteTokens / 1_000_000) * rate.cacheWritePerMillionUsd;
    const outputCost = (outputTokens / 1_000_000) * rate.outputPerMillionUsd;

    const costUsd = Math.round((inputCost + cacheReadCost + cacheWriteCost + outputCost) * 1_000_000) / 1_000_000;
    const costCny = Math.round(costUsd * this.fxRateCny * 1_000_000) / 1_000_000;
    const uncachedBaselineForHits = (cacheReadTokens / 1_000_000) * rate.inputPerMillionUsd;
    const cacheSavingsUsd = Math.max(
      0,
      Math.round((uncachedBaselineForHits - cacheReadCost) * 1_000_000) / 1_000_000
    );

    const rec: TaskCostRecord = {
      taskId,
      model,
      inputTokens: uncachedInput,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      costUsd,
      costCny,
      cacheSavingsUsd,
      timestamp: Date.now(),
    };
    this.records.push(rec);
    return rec;
  }

  summarizeTask(taskId: string): TaskCostSummary {
    const matching = this.records.filter((r) => r.taskId === taskId);
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let totalCostUsd = 0;
    let totalCacheSavingsUsd = 0;
    const models = new Set<string>();

    for (const r of matching) {
      inputTokens += r.inputTokens;
      cacheReadTokens += r.cacheReadTokens;
      cacheWriteTokens += r.cacheWriteTokens;
      outputTokens += r.outputTokens;
      totalCostUsd += r.costUsd;
      totalCacheSavingsUsd += r.cacheSavingsUsd;
      models.add(r.model);
    }

    const totalInputDenominator = inputTokens + cacheReadTokens + cacheWriteTokens;
    const cacheHitRate =
      totalInputDenominator > 0
        ? Math.round((cacheReadTokens / totalInputDenominator) * 1000) / 1000
        : 0;
    totalCostUsd = Math.round(totalCostUsd * 1_000_000) / 1_000_000;

    return {
      taskId,
      turns: matching.length,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      cacheHitRate,
      totalCostUsd,
      totalCostCny: Math.round(totalCostUsd * this.fxRateCny * 1_000_000) / 1_000_000,
      totalCacheSavingsUsd: Math.round(totalCacheSavingsUsd * 1_000_000) / 1_000_000,
      models: [...models],
    };
  }

  checkBudget(taskId: string, maxUsd: number): { exceeded: boolean; remainingUsd: number } {
    const summary = this.summarizeTask(taskId);
    const remaining = Math.round((maxUsd - summary.totalCostUsd) * 1_000_000) / 1_000_000;
    return {
      exceeded: summary.totalCostUsd > maxUsd,
      remainingUsd: Math.max(0, remaining),
    };
  }

  exportOtelAttributes(taskId: string): Record<string, string | number> {
    const s = this.summarizeTask(taskId);
    return {
      "qling.task.id": s.taskId,
      "qling.task.turns": s.turns,
      "gen_ai.usage.input_tokens": s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens,
      "gen_ai.usage.output_tokens": s.outputTokens,
      "qling.usage.cache_read_tokens": s.cacheReadTokens,
      "qling.usage.cache_hit_rate": s.cacheHitRate,
      "qling.cost.usd": s.totalCostUsd,
      "qling.cost.cny": s.totalCostCny,
      "qling.cost.cache_savings_usd": s.totalCacheSavingsUsd,
    };
  }
}
