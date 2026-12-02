// ============================================================
// 轻灵 - LLM 增强记忆提取（结构化 Dream 蒸馏 + regex 兜底）
// domain 层：统一经 LlmHttpClient（foundation）发起请求
// ============================================================

import { LlmHttpClient } from "../providers/llm-client.js";
import { extractDreamMemories } from "../memory.js";
import type { LLMDreamConfig } from "../types.js";

export interface DreamFactCandidate {
  subject: string;
  relation: string;
  object: string;
  confidence?: number;
  evidence?: string;
}

export interface DreamInvalidation {
  subject: string;
  relation: string;
  old_object?: string;
  reason?: string;
}

export interface DreamPracticeCandidate {
  name: string;
  description: string;
  steps: string[];
  hit_count: number;
  confidence: number;
}

export interface DreamStructuredResult {
  add_facts: DreamFactCandidate[];
  invalidate_facts: DreamInvalidation[];
  practice_candidates: DreamPracticeCandidate[];
  legacy_memories: string[];
}

const DREAM_PROMPT = `你是一个记忆提取助手。从以下对话中提取值得长期记住的信息。

提取规则：
1. 项目决策（选用了什么技术/框架/方案）
2. 文件路径（重要的源文件、配置文件）
3. 用户偏好（编码风格、工具偏好）
4. 错误模式（遇到的 bug 及其解决方案）
5. 关键上下文（工作目录、环境信息）

可返回 JSON 对象：
{
  "add_facts": [{ "subject": "...", "relation": "...", "object": "...", "confidence": 0.9 }],
  "invalidate_facts": [{ "subject": "...", "relation": "...", "old_object": "...", "reason": "..." }],
  "practice_candidates": [{ "name": "...", "description": "...", "steps": ["..."], "hit_count": 3, "confidence": 0.9 }]
}
或返回简洁陈述的 JSON 数组（不超过50字）。如果没有值得记忆的内容，返回 []。只返回 JSON，不要其他文字。`;

function emptyStructuredResult(legacy_memories: string[] = []): DreamStructuredResult {
  return {
    add_facts: [],
    invalidate_facts: [],
    practice_candidates: [],
    legacy_memories,
  };
}

export function parseDreamStructuredResponse(content: string): DreamStructuredResult | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  const objMatch = trimmed.match(/\{[\s\S]*\}/);
  const arrMatch = trimmed.match(/\[[\s\S]*\]/);

  if (objMatch && (!arrMatch || trimmed.indexOf("{") <= trimmed.indexOf("["))) {
    try {
      const parsed = JSON.parse(objMatch[0]) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const add_facts: DreamFactCandidate[] = Array.isArray(parsed.add_facts)
          ? parsed.add_facts
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
              .map((f) => ({
                subject: String(f.subject ?? "").trim(),
                relation: String(f.relation ?? "").trim(),
                object: String(f.object ?? "").trim(),
                ...(typeof f.confidence === "number" && Number.isFinite(f.confidence)
                  ? { confidence: f.confidence }
                  : {}),
                ...(typeof f.evidence === "string" ? { evidence: f.evidence.trim() } : {}),
              }))
              .filter((f) => f.subject && f.relation && f.object)
          : [];

        const invalidate_facts: DreamInvalidation[] = Array.isArray(parsed.invalidate_facts)
          ? parsed.invalidate_facts
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
              .map((f) => ({
                subject: String(f.subject ?? "").trim(),
                relation: String(f.relation ?? "").trim(),
                ...(typeof f.old_object === "string" ? { old_object: f.old_object.trim() } : {}),
                ...(typeof f.reason === "string" ? { reason: f.reason.trim() } : {}),
              }))
              .filter((f) => f.subject && f.relation)
          : [];

        const practice_candidates: DreamPracticeCandidate[] = Array.isArray(parsed.practice_candidates)
          ? parsed.practice_candidates
              .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
              .map((p) => ({
                name: String(p.name ?? "").trim(),
                description: String(p.description ?? "").trim(),
                steps: Array.isArray(p.steps) ? p.steps.map(String).map((s) => s.trim()).filter(Boolean) : [],
                hit_count: typeof p.hit_count === "number" && Number.isFinite(p.hit_count) ? p.hit_count : 1,
                confidence: typeof p.confidence === "number" && Number.isFinite(p.confidence) ? p.confidence : 0,
              }))
              .filter((p) => p.name && p.steps.length > 0)
          : [];

        const legacy_memories = add_facts
          .map((f) => `${f.subject} ${f.relation} ${f.object}`.trim())
          .filter((s) => s.length > 0 && s.length <= 200);

        return {
          add_facts,
          invalidate_facts,
          practice_candidates,
          legacy_memories,
        };
      }
    } catch {
      // fall through to array parse
    }
  }

  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0]);
      if (Array.isArray(parsed)) {
        const legacy_memories = parsed
          .map((item: unknown) => String(item).trim())
          .filter((s: string) => s.length > 0 && s.length <= 200);
        return emptyStructuredResult(legacy_memories);
      }
    } catch {
      return null;
    }
  }

  return null;
}

export async function extractDreamStructuredLLM(
  transcript: string[],
  turnCount: number,
  config: LLMDreamConfig
): Promise<DreamStructuredResult> {
  if (!config.enabled || !config.apiKey || config.apiKey.startsWith("qling-auth:")) {
    const fallback = await extractDreamMemories(
      { turnCount, transcript },
      { enabled: true, turnThreshold: 24, transcriptWindow: 4 }
    );
    return emptyStructuredResult(fallback);
  }

  try {
    const recent = transcript.slice(-6);
    const combined = recent.join("\n---\n");

    const client = new LlmHttpClient({
      endpoint: config.endpoint,
      apiKey: config.apiKey,
      timeoutMs: 30_000,
    });
    const resp = await client.chatCompletions({
      model: config.model,
      systemPrompt: DREAM_PROMPT,
      messages: [{ role: "user", content: combined.slice(0, 4000) }],
      tools: [],
      overrides: {
        max_tokens: config.maxTokens,
        temperature: 0.3,
      },
    });

    const parsed = parseDreamStructuredResponse(resp.content ?? "");
    if (parsed) return parsed;

    const fallback = await extractDreamMemories(
      { turnCount, transcript },
      { enabled: true, turnThreshold: 24, transcriptWindow: 4 }
    );
    return emptyStructuredResult(fallback);
  } catch {
    const fallback = await extractDreamMemories(
      { turnCount, transcript },
      { enabled: true, turnThreshold: 24, transcriptWindow: 4 }
    );
    return emptyStructuredResult(fallback);
  }
}

export async function extractDreamMemoriesLLM(
  transcript: string[],
  turnCount: number,
  config: LLMDreamConfig
): Promise<string[]> {
  const result = await extractDreamStructuredLLM(transcript, turnCount, config);
  return result.legacy_memories;
}
