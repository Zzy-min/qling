// ============================================================
// AgentLoop 上下文压缩与恢复策略辅助
// ============================================================

import { createHash } from "node:crypto";
import { ContextCompactor } from "../context-compactor.js";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { MemoryStore } from "../memory.js";
import type { LlmHttpClient } from "../providers/llm-client.js";
import { callModelWithRetry, resolveModelRetryPolicy, type ModelRetryEvent } from "../providers/model-retry.js";
import { resolveAutoCompactConfig } from "../session/compact-auto.js";
import type { AgentConfig, Message, PromptCacheEnvelope, ToolDefinition } from "../types.js";

export interface CompactionHost {
  messages: Message[];
  config: AgentConfig;
  compactor: ContextCompactor;
  compactionCount: number;
  memoryStore: MemoryStore;
  memoryMaxEntries: number;
  killSwitch: KillSwitchController;
  stickyModel: string | null;
  lastSystemPrompt: string | undefined;
  lastPromptCache: PromptCacheEnvelope | undefined;
  lastRequestTools: ToolDefinition[];
  runAbortController: AbortController | null;
  modelRetryBudget: { remaining: number };
  llmClient: LlmHttpClient;
}

export interface CompactionOps {
  isCostBudgetExhausted(): boolean;
  noteModelRetry(event: ModelRetryEvent, partialText: boolean): void;
}

export function createRefreshedCompactor(model: string): ContextCompactor {
  const autoCfg = resolveAutoCompactConfig(process.env, model);
  const compactor = new ContextCompactor(autoCfg.maxTokens, model, {
    minSummaryChars: Number(process.env.QLING_COMPACTION_MIN_SUMMARY_CHARS) || 500,
    maxSummaryAttempts: Number(process.env.QLING_COMPACTION_MAX_ATTEMPTS) || 3,
    breakerThreshold: Number(process.env.QLING_COMPACTION_BREAKER) || 3,
  });
  compactor.resetBreaker();
  return compactor;
}

export async function compactSessionNow(
  host: CompactionHost,
  options: { recentKeep?: number; theme?: string } = {},
): Promise<{
  beforeCount: number;
  afterCount: number;
  changed: boolean;
  recentKeep: number;
  theme?: string;
  failureReason?: string;
  beforeTokens?: number;
  afterTokens?: number;
}> {
  const theme = options.theme?.trim() || undefined;
  const beforeCount = host.messages.length;
  const beforeTokens = host.compactor.estimateTokens(host.messages);
  const explicitKeep =
    options.recentKeep !== undefined && Number.isFinite(options.recentKeep)
      ? Math.max(1, Math.min(40, Math.floor(options.recentKeep)))
      : undefined;
  const budgeted =
    explicitKeep === undefined ? await host.compactor.compactToBudget(host.messages, { theme }) : undefined;
  const outcome =
    budgeted ?? (await host.compactor.compactDetailed(host.messages, explicitKeep ?? 6, { theme }));
  const recentKeep = explicitKeep ?? budgeted?.recentKeep ?? 6;
  const negativeGain =
    outcome.status === "compacted" &&
    budgeted !== undefined &&
    !host.compactor.shouldApplyCompaction(beforeTokens, budgeted.afterTokens ?? beforeTokens);
  const changed = outcome.status === "compacted" && !negativeGain;
  if (changed) {
    host.messages = outcome.messages;
    host.compactionCount++;
  }
  host.memoryStore.compactPersisted(host.memoryMaxEntries);
  return {
    beforeCount,
    afterCount: host.messages.length,
    changed,
    recentKeep,
    theme,
    failureReason:
      outcome.status === "failed"
        ? outcome.reason
        : negativeGain
          ? "压缩净收益为负，已跳过（避免无意义损耗）"
          : undefined,
    beforeTokens: Math.round(beforeTokens),
    afterTokens: Math.round(host.compactor.estimateTokens(host.messages)),
  };
}

export function configureCompactorSummarizer(host: CompactionHost, ops: CompactionOps): void {
  host.compactor.setSummarizer(async ({ systemPrompt, text, maxTokens, promptCache }) => {
    if (host.killSwitch.isActive()) {
      throw new Error("KILL_SWITCH_ACTIVE");
    }
    const policy = resolveModelRetryPolicy();
    const model = host.stickyModel || host.config.model;
    const canForkParentCache = Boolean(
      host.lastSystemPrompt && host.lastPromptCache && host.messages.length > 0,
    );
    if (canForkParentCache) {
      try {
        const forkMessages: Message[] = [
          ...host.messages,
          {
            role: "user",
            content:
              `[COMPACTION_REQUEST]\n${systemPrompt}\n\n` +
              `请仅输出压缩摘要正文，不要调用任何工具。待压缩历史片段：\n${text}`,
          },
        ];
        const forkedResp = await callModelWithRetry({
          policy,
          models: [model],
          allowFallback: false,
          retryCap: 1,
          signal: host.runAbortController?.signal,
          runBudget: host.modelRetryBudget,
          costExhausted: () => ops.isCostBudgetExhausted(),
          call: (nextModel) =>
            host.llmClient.chatCompletions({
              model: nextModel,
              systemPrompt: host.lastSystemPrompt!,
              messages: forkMessages,
              tools: host.lastRequestTools,
              overrides: { max_tokens: maxTokens, temperature: 0 },
              signal: host.runAbortController?.signal,
              promptCache: promptCache ?? host.lastPromptCache,
            }),
          onEvent: (event) => ops.noteModelRetry(event, false),
        });
        if (forkedResp.content.trim().length > 0) {
          return forkedResp.content;
        }
      } catch {
        // Fall back to standalone compact summarization if parent prefix fork overflows or errors.
      }
    }

    const compactHash = createHash("sha256").update(`compaction:${systemPrompt}`, "utf8").digest("hex");
    const isolatedCompactCache: PromptCacheEnvelope = {
      stablePrefix: systemPrompt,
      stableHash: compactHash,
      cacheKey: `qling:compact:${compactHash.slice(0, 24)}`,
    };
    const response = await callModelWithRetry({
      policy,
      models: [model],
      allowFallback: false,
      retryCap: 2,
      signal: host.runAbortController?.signal,
      runBudget: host.modelRetryBudget,
      costExhausted: () => ops.isCostBudgetExhausted(),
      call: (nextModel) =>
        host.llmClient.chatCompletions({
          model: nextModel,
          systemPrompt,
          messages: [{ role: "user", content: text }],
          tools: [],
          overrides: { max_tokens: maxTokens, temperature: 0 },
          signal: host.runAbortController?.signal,
          promptCache: isolatedCompactCache,
        }),
      onEvent: (event) => ops.noteModelRetry(event, false),
    });
    return response.content;
  });
}
