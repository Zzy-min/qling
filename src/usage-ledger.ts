import type { ChatUsage } from "./token-usage.js";

export const COST_TICKS_PER_USD = 10_000_000_000n;

export interface UsagePrice {
  inputUsdPerMillion?: string | number;
  outputUsdPerMillion?: string | number;
  cacheReadUsdPerMillion?: string | number;
}

export interface UsageLedgerSnapshot {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheHitRate?: number;
  costTicks?: string;
  costUsd?: string;
  costIsPartial: boolean;
  usageIsIncomplete: boolean;
  incompleteReasons: string[];
}

function decimalUsdToTicks(value: string | number | undefined): bigint | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return undefined;
  const [whole, fraction = ""] = raw.split(".");
  const frac = (fraction + "0000000000").slice(0, 10);
  return BigInt(whole) * COST_TICKS_PER_USD + BigInt(frac);
}

function ticksForTokens(tokens: number, usdPerMillionTicks: bigint): bigint {
  const numerator = BigInt(Math.max(0, Math.floor(tokens))) * usdPerMillionTicks;
  return (numerator + 500_000n) / 1_000_000n;
}

function formatTicksUsd(ticks: bigint): string {
  const whole = ticks / COST_TICKS_PER_USD;
  const fraction = (ticks % COST_TICKS_PER_USD).toString().padStart(10, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export class UsageLedger {
  private promptTokens = 0;
  private completionTokens = 0;
  private cacheReadTokens = 0;
  private cacheCreationTokens = 0;
  private costTicks = 0n;
  private hasCompleteCost = true;
  private incompleteReasons = new Set<string>();
  private price: UsagePrice;

  constructor(price: UsagePrice = {}) {
    this.price = price;
  }

  setPrice(price: UsagePrice): void {
    this.price = price;
  }

  record(
    usage: Pick<ChatUsage, "promptTokens" | "completionTokens" | "cacheReadTokens" | "cacheCreationTokens">,
  ): void {
    const prompt = Math.max(0, Math.floor(usage.promptTokens ?? 0));
    const completion = Math.max(0, Math.floor(usage.completionTokens ?? 0));
    const cacheRead = Math.max(0, Math.floor(usage.cacheReadTokens ?? 0));
    const cacheCreate = Math.max(0, Math.floor(usage.cacheCreationTokens ?? 0));
    this.promptTokens += prompt;
    this.completionTokens += completion;
    this.cacheReadTokens += cacheRead;
    this.cacheCreationTokens += cacheCreate;
    const inputPrice = decimalUsdToTicks(this.price.inputUsdPerMillion);
    const outputPrice = decimalUsdToTicks(this.price.outputUsdPerMillion);
    if (inputPrice === undefined || outputPrice === undefined) {
      this.hasCompleteCost = false;
      this.incompleteReasons.add("model_price_missing");
      return;
    }
    const cacheReadPrice = decimalUsdToTicks(this.price.cacheReadUsdPerMillion) ?? inputPrice;
    const uncachedPrompt = Math.max(0, prompt - cacheRead);
    this.costTicks +=
      ticksForTokens(uncachedPrompt, inputPrice) +
      ticksForTokens(cacheRead, cacheReadPrice) +
      ticksForTokens(completion, outputPrice);
  }

  merge(snapshot: UsageLedgerSnapshot): void {
    this.promptTokens += snapshot.promptTokens;
    this.completionTokens += snapshot.completionTokens;
    this.cacheReadTokens += Math.max(0, Math.floor(snapshot.cacheReadTokens ?? 0));
    this.cacheCreationTokens += Math.max(0, Math.floor(snapshot.cacheCreationTokens ?? 0));
    if (snapshot.costTicks && !snapshot.costIsPartial) {
      this.costTicks += BigInt(snapshot.costTicks);
    } else {
      this.hasCompleteCost = false;
    }
    if (snapshot.usageIsIncomplete) this.incompleteReasons.add("subagent_usage_incomplete");
    for (const reason of snapshot.incompleteReasons) this.incompleteReasons.add(reason);
  }

  markIncomplete(reason: string): void {
    this.incompleteReasons.add(reason);
  }

  reset(): void {
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.cacheReadTokens = 0;
    this.cacheCreationTokens = 0;
    this.costTicks = 0n;
    this.hasCompleteCost = true;
    this.incompleteReasons.clear();
  }

  snapshot(): UsageLedgerSnapshot {
    const incompleteReasons = [...this.incompleteReasons].sort();
    const usageIsIncomplete = incompleteReasons.some((reason) => reason !== "model_price_missing");
    const costIsPartial = !this.hasCompleteCost || usageIsIncomplete;
    const effectivePrompt = Math.max(this.promptTokens, this.cacheReadTokens);
    const cacheHitRate =
      effectivePrompt > 0 ? Math.min(1, Math.max(0, this.cacheReadTokens / effectivePrompt)) : 0;
    return {
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.promptTokens + this.completionTokens,
      ...(this.cacheReadTokens > 0 ? { cacheReadTokens: this.cacheReadTokens } : {}),
      ...(this.cacheCreationTokens > 0 ? { cacheCreationTokens: this.cacheCreationTokens } : {}),
      ...(effectivePrompt > 0 ? { cacheHitRate: Number(cacheHitRate.toFixed(4)) } : {}),
      ...(!costIsPartial
        ? { costTicks: this.costTicks.toString(), costUsd: formatTicksUsd(this.costTicks) }
        : {}),
      costIsPartial,
      usageIsIncomplete,
      incompleteReasons,
    };
  }
}
