// ============================================================
// AgentLoop 后台学习：会话图谱关联、AutoDream 与后台 Skill 审阅
// ============================================================

import type { MemoryStore } from "../memory.js";
import { runAutoDream } from "../memory/lifecycle.js";
import type { LlmHttpClient } from "../providers/llm-client.js";
import { canSendCredentialToEndpoint } from "../providers/resolve-llm.js";
import type { AgentConfig, Message } from "../types.js";
import { runBackgroundSkillReview, type SkillReviewOutcome } from "./skill-review.js";

export interface BackgroundLearningHost {
  sessionId: string;
  messages: Message[];
  turnCount: number;
  config: AgentConfig;
  memoryStore: MemoryStore;
  memoryDreamLLMEnabled: boolean;
  memoryDreamTurnThreshold: number;
  memoryMaxEntries: number;
  stickyModel: string | null;
  llmClient: LlmHttpClient;
  toolCallTotal: number;
  itersSinceSkill: number;
  skillReviewEnabled: boolean;
  skillReviewInterval: number;
  skillReviewAbortController: AbortController | null;
  emit(event: string, ...args: unknown[]): void;
}

export async function linkSessionGraph(host: BackgroundLearningHost): Promise<void> {
  try {
    const cognitiveIndex = host.memoryStore.getCognitiveIndex();
    if (!cognitiveIndex) return;

    const sessionId = host.sessionId;
    let summary = "无摘要会话";
    if (
      host.memoryDreamLLMEnabled &&
      host.messages.length > 0 &&
      host.config.apiKey &&
      !["chatgpt", "grok-account"].includes(host.config.provider ?? "") &&
      !host.config.apiKey.startsWith("qling-auth:") &&
      canSendCredentialToEndpoint(host.config.provider ?? "", host.config.endpoint ?? "")
    ) {
      try {
        const axios = (await import("axios")).default;
        const userMessages = host.messages.filter((m) => m.role === "user").map((m) => m.content);
        const brief = userMessages.join("; ").slice(0, 500);
        const resp = await axios.post(
          host.config.endpoint + "/chat/completions",
          {
            model: host.config.model,
            messages: [
              {
                role: "system",
                content:
                  "你是一个会话摘要助手。请为用户的请求写一句极为简洁的中文总结（不超过20字，例如：修复多行换行渲染与退出超时bug）。只输出总结文本，不要其他内容。",
              },
              { role: "user", content: brief },
            ],
            max_tokens: 60,
            temperature: 0.3,
          },
          {
            headers: {
              Authorization: "Bearer " + host.config.apiKey,
              "Content-Type": "application/json",
            },
            timeout: 10_000,
          },
        );
        const content = resp.data.choices?.[0]?.message?.content?.trim();
        if (content) summary = content;
      } catch {
        summary = "执行了 " + host.turnCount + " 轮交互的任务";
      }
    } else {
      summary = "执行了 " + host.turnCount + " 轮交互的任务";
    }

    const fileRegex = /[/\w-]+\.(?:ts|js|py|md|json|yml|yaml|sh|mjs)/g;
    const files = new Set<string>();
    for (const msg of host.messages) {
      let match: RegExpExecArray | null;
      while ((match = fileRegex.exec(msg.content)) !== null) {
        files.add(match[0]);
      }
    }

    const userMessages = host.messages.filter((m) => m.role === "user").map((m) => m.content);
    const tasks: string[] = [];
    if (userMessages.length > 0) {
      tasks.push(userMessages[0].slice(0, 50));
    }

    host.memoryStore.linkSessionToEntities(sessionId, summary, Array.from(files), tasks);
    console.error(
      `[Memory] 已建立会话图谱关系链: ${summary} (关联了 ${files.size} 个文件, ${tasks.length} 个任务)`,
    );
  } catch (err) {
    console.error("[Memory] linkSessionGraph failed:", (err as Error).message);
  }
}

export async function checkAutoDream(host: BackgroundLearningHost): Promise<void> {
  try {
    const changedCount = await runAutoDream({
      messages: host.messages,
      turnCount: host.turnCount,
      memoryStore: host.memoryStore,
      memoryDreamLLMEnabled: host.memoryDreamLLMEnabled,
      memoryDreamTurnThreshold: host.memoryDreamTurnThreshold,
      memoryMaxEntries: host.memoryMaxEntries,
      model: host.config.model,
      provider: host.config.provider,
      apiKey: host.config.apiKey,
      endpoint: host.config.endpoint ?? "",
    });
    if (changedCount > 0) {
      console.error("[AutoDream] " + changedCount + " 项长期记忆已整理并保存");
    }
  } catch {
    // ignore
  }
}

export function cancelBackgroundSkillReview(host: BackgroundLearningHost): void {
  if (host.skillReviewAbortController) {
    host.skillReviewAbortController.abort();
    host.skillReviewAbortController = null;
  }
}

export function maybeTriggerBackgroundSkillReview(
  host: BackgroundLearningHost,
  iterationBudget: { modelTurns: number; initialToolCalls: number },
): void {
  if (!host.skillReviewEnabled || host.skillReviewInterval <= 0) return;
  if (!host.config.apiKey || ["chatgpt", "grok-account"].includes(host.config.provider ?? "")) return;
  const toolCallsInTurn = host.toolCallTotal - iterationBudget.initialToolCalls;
  if (toolCallsInTurn <= 0) return;
  host.itersSinceSkill += Math.max(1, iterationBudget.modelTurns);
  if (host.itersSinceSkill < host.skillReviewInterval) return;
  host.itersSinceSkill = 0;
  void scheduleBackgroundSkillReview(host);
}

export async function scheduleBackgroundSkillReview(
  host: BackgroundLearningHost,
  focus?: string,
): Promise<SkillReviewOutcome> {
  cancelBackgroundSkillReview(host);
  const controller = new AbortController();
  host.skillReviewAbortController = controller;
  const snapshot = host.messages.map((m) => ({ ...m }));
  try {
    const outcome = await runBackgroundSkillReview({
      messages: snapshot,
      model: process.env.QLING_SKILL_REVIEW_MODEL?.trim() || host.stickyModel || host.config.model,
      focus,
      signal: controller.signal,
      chatCompletions: (input) => host.llmClient.chatCompletions(input),
    });
    if (outcome.actions.length > 0 && !outcome.aborted) {
      host.emit("skill_review", { actions: outcome.actions });
    }
    return outcome;
  } catch {
    return { actions: [], aborted: controller.signal.aborted, iterations: 0, finalText: "" };
  } finally {
    if (host.skillReviewAbortController === controller) {
      host.skillReviewAbortController = null;
    }
  }
}
