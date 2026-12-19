// ============================================================
// 记忆生命周期（从 AgentLoop 抽出）：auto-dream 整理
// domain 层 — 不依赖 agent-loop / TUI / CLI
// ============================================================

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message } from "../types.js";
import { MemoryStore, extractDreamMemories } from "../memory.js";
import {
  extractDreamStructuredLLM,
  type DreamPracticeCandidate,
} from "./memory-llm-dream.js";
import type { CognitiveIndex } from "./cognitive-index.js";
import { canSendCredentialToEndpoint } from "../providers/resolve-llm.js";

function sanitizeSkillSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * 将高频且高置信度的实践候选升格为 AAIF Skill 草稿（status: draft, auto_activate: false）。
 * 严禁自动激活或写入正式技能目录。
 */
export async function promotePracticeToSkillDraft(
  candidate: DreamPracticeCandidate,
  draftsDir: string
): Promise<{ created: boolean; path?: string; reason?: string }> {
  if (
    !Number.isFinite(candidate.hit_count) ||
    !Number.isFinite(candidate.confidence) ||
    candidate.hit_count < 3 ||
    candidate.confidence < 0.85
  ) {
    return { created: false, reason: "threshold_not_met" };
  }

  const slug = sanitizeSkillSlug(candidate.name);
  if (!slug || slug === "." || slug === "..") {
    return { created: false, reason: "invalid_skill_name" };
  }

  const skillDir = path.join(draftsDir, slug);
  const skillPath = path.join(skillDir, "SKILL.md");
  await mkdir(skillDir, { recursive: true });

  const bodySteps = candidate.steps.map((s, idx) => `${idx + 1}. ${s}`).join("\n");
  const content = [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(candidate.description || candidate.name)}`,
    "status: draft",
    "auto_activate: false",
    "source: dream-distillation",
    `hit_count: ${candidate.hit_count}`,
    `confidence: ${candidate.confidence}`,
    "---",
    "",
    `# ${candidate.name}`,
    "",
    candidate.description ? `${candidate.description}\n` : "",
    "## Steps",
    bodySteps,
    "",
  ].join("\n");

  await writeFile(skillPath, content, "utf8");
  return { created: true, path: skillPath };
}

export interface AutoDreamOptions {
  messages: Message[];
  turnCount: number;
  memoryStore: MemoryStore;
  memoryDreamLLMEnabled: boolean;
  memoryDreamTurnThreshold: number;
  memoryMaxEntries: number;
  model: string;
  provider?: string;
  apiKey: string;
  endpoint: string;
  cognitiveIndex?: CognitiveIndex;
  draftsDir?: string;
}

/**
 * Run one auto-dream pass. Returns number of changed memory entries.
 * Failures are swallowed by the caller if desired; this function rethrows only unexpected errors.
 */
export async function runAutoDream(options: AutoDreamOptions): Promise<number> {
  const transcript = options.messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => m.content);

  let memories: string[];
  let changedCount = 0;

  const llmEndpointAllowed = canSendCredentialToEndpoint(
    options.provider ?? "deepseek",
    options.endpoint,
  );
  if (options.memoryDreamLLMEnabled && llmEndpointAllowed) {
    const structured = await extractDreamStructuredLLM(transcript, options.turnCount, {
      enabled: true,
      model: options.model,
      maxTokens: 300,
      apiKey: options.apiKey,
      endpoint: options.endpoint,
    });
    memories = structured.legacy_memories;

    const { consolidateMemoriesLLM } = await import("./consolidation.js");
    const existing = options.memoryStore.exportPersisted();
    const ops = await consolidateMemoriesLLM(memories, existing, {
      apiKey: options.apiKey,
      endpoint: options.endpoint,
      model: options.model,
      provider: options.provider,
    });

    changedCount = options.memoryStore.applyOperations(ops, "workspace");

    const cognitiveIndex = options.cognitiveIndex ?? options.memoryStore.getCognitiveIndex?.();
    if (cognitiveIndex) {
      for (const inv of structured.invalidate_facts) {
        cognitiveIndex.invalidateEdge(inv.subject, inv.relation, inv.old_object);
      }
      for (const fact of structured.add_facts) {
        cognitiveIndex.supersedeEdge(fact.subject, fact.relation, fact.object, {
          weight: fact.confidence ?? 1.0,
        });
      }
    }

    if (options.draftsDir && structured.practice_candidates.length > 0) {
      for (const candidate of structured.practice_candidates) {
        await promotePracticeToSkillDraft(candidate, options.draftsDir);
      }
    }
  } else {
    memories = await extractDreamMemories(
      { turnCount: options.turnCount, transcript },
      {
        enabled: true,
        turnThreshold: options.memoryDreamTurnThreshold,
        transcriptWindow: 4,
      }
    );
    const existingContents = new Set(options.memoryStore.exportPersisted().map((e) => e.content));
    const newMems = memories.filter((m) => !existingContents.has(m));
    for (const mem of newMems) {
      options.memoryStore.add(mem, "auto-dream", 0.6);
    }
    changedCount = newMems.length;
  }

  if (changedCount > 0) {
    options.memoryStore.compactPersisted(options.memoryMaxEntries);
    await options.memoryStore.saveToDisk();
  }

  return changedCount;
}
