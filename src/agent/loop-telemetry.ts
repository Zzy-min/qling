// ============================================================
// 主循环遥测、Token 统计与成功 Bash 实践蒸馏
// ============================================================

import {
  resolveRoundTokenUsage,
  type ChatUsage,
  type TokenUsageSource,
} from "../token-usage.js";
import type { Message, RawToolCall, ToolCall } from "../types.js";
import type { MemoryStore } from "../memory.js";
import type { UsageLedger } from "../usage-ledger.js";
import { findLastUserMessageContent } from "./system-prompt.js";

export interface TurnTelemetry {
  turn: number;
  toolCalls: number;
  toolFailures: number;
}

export interface TokenCounters {
  sessionTokens: number;
  sessionPromptTokens: number;
  sessionCompletionTokens: number;
  tokenUsageSource: TokenUsageSource;
}

/**
 * 对照 grok-build `WireErrorType::EmptyResponse`：模型既没有文本、也没有工具调用，
 * 属于可恢复的空响应，不能当成成功并继续空转。
 */
export function isEmptyAssistantTurn(
  content: string | null | undefined,
  toolCalls: RawToolCall[] | null | undefined,
  reasoningContent?: string | null | undefined,
): boolean {
  const hasContent = Boolean(String(content ?? "").trim());
  const hasReasoning = Boolean(String(reasoningContent ?? "").trim());
  const hasTools = Boolean(toolCalls && toolCalls.length > 0);
  return !hasContent && !hasReasoning && !hasTools;
}

export function applyProviderUsage(
  counters: TokenCounters,
  usage: ChatUsage | undefined,
  ledger?: UsageLedger,
): TokenCounters {
  const tokenUsage = resolveRoundTokenUsage(usage);
  if (tokenUsage.source !== "provider") {
    ledger?.markIncomplete("provider_usage_missing");
    return counters;
  }
  ledger?.record({
    promptTokens: tokenUsage.promptTokens,
    completionTokens: tokenUsage.completionTokens,
    cacheReadTokens: tokenUsage.cacheReadTokens,
    cacheCreationTokens: tokenUsage.cacheCreationTokens,
  });
  return {
    sessionTokens: counters.sessionTokens + tokenUsage.tokens,
    sessionPromptTokens: counters.sessionPromptTokens + tokenUsage.promptTokens,
    sessionCompletionTokens: counters.sessionCompletionTokens + tokenUsage.completionTokens,
    tokenUsageSource: "provider",
  };
}

export function logTurnTelemetry(
  metrics: TurnTelemetry,
  totals: {
    toolCallTotal: number;
    toolFailureTotal: number;
    compactionCount: number;
    retryCountTotal: number;
    format: "text" | "json";
  },
): { toolCallTotal: number; toolFailureTotal: number } {
  const toolCallTotal = totals.toolCallTotal + metrics.toolCalls;
  const toolFailureTotal = totals.toolFailureTotal + metrics.toolFailures;
  const turnFailureRate =
    metrics.toolCalls === 0 ? 0 : Math.round((metrics.toolFailures / metrics.toolCalls) * 100);
  const totalFailureRate =
    toolCallTotal === 0 ? 0 : Math.round((toolFailureTotal / toolCallTotal) * 100);

  if (totals.format === "json") {
    console.error(
      JSON.stringify({
        type: "observability",
        turn: metrics.turn,
        toolCalls: metrics.toolCalls,
        turnFailureRate,
        totalFailureRate,
        compactions: totals.compactionCount,
        retries: totals.retryCountTotal,
      }),
    );
  } else {
    console.error(
      "📊 [Obs] turn=" +
        metrics.turn +
        " tools=" +
        metrics.toolCalls +
        " turnFailRate=" +
        turnFailureRate +
        "% totalFailRate=" +
        totalFailureRate +
        "% compactions=" +
        totals.compactionCount +
        " retries=" +
        totals.retryCountTotal,
    );
  }
  return { toolCallTotal, toolFailureTotal };
}

function toolMessageIsError(messages: Message[], toolCallId: string): boolean {
  for (const m of messages) {
    if (m.tool_call_id !== toolCallId || m.role !== "tool") continue;
    try {
      return Boolean(JSON.parse(m.content!).is_error);
    } catch {
      return false;
    }
  }
  return false;
}

export function distillSuccessfulBashPractices(
  preparedCalls: Array<{ call: ToolCall; immediateResult?: { is_error?: boolean } }>,
  messages: Message[],
  memoryStore: MemoryStore,
): void {
  const hasError = preparedCalls.some(
    (p) =>
      Boolean(p.immediateResult?.is_error) ||
      (p.call.id ? toolMessageIsError(messages, p.call.id) : false),
  );
  if (hasError) return;

  const successfulCmds = preparedCalls
    .filter((p) => p.call.name === "bash")
    .map((p) => {
      const args = p.call.arguments as { cmd?: string; command?: string };
      return args.cmd || args.command;
    })
    .filter((cmd): cmd is string => Boolean(cmd));

  if (successfulCmds.length === 0) return;

  const lastUserMsg = findLastUserMessageContent(messages);
  if (
    /\bcomputer[\s_-]*use\b/i.test(lastUserMsg) ||
    preparedCalls.some((p) => p.call.name === "computer_use")
  ) {
    return;
  }
  const files = preparedCalls
    .map((p) => {
      const args = p.call.arguments as { path?: string; file?: string };
      return args.path || args.file;
    })
    .filter((f): f is string => Boolean(f));

  memoryStore.addPractice(lastUserMsg.slice(0, 100), successfulCmds, files);
  console.error(`✨ [认知] 已将 ${successfulCmds.length} 条成功指令蒸馏为最佳实践`);
}
