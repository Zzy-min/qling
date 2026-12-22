// ============================================================
// System prompt 组装 + 内省评估（从 AgentLoop 抽出）
// ============================================================

import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  buildRepoMapSection,
  buildSystemPrompt,
  buildReflectionPrompt,
} from "../pipeline/sections.js";
import type { PromptSectionRegistry, PromptCacheEnvelope } from "../types.js";
import type { Message, ToolCall } from "../types.js";
import {
  formatProjectProfile,
  inspectProjectProfileCached,
  type CodeRuntime,
} from "../runtime/project-profile.js";
import type { MemoryStore } from "../memory.js";
import type { LlmChatResponse } from "../providers/llm-client.js";
import { SECTION_IDS } from "../pipeline/sections.js";
import { upsertSyntheticMessage } from "./synthetic-messages.js";
import { buildPromptEnvelope, renderPromptEnvelope, type PromptEnvelope } from "../harness/prompt-envelope.js";
import { loadMandatoryRuleFiles, formatMandatoryRulesBlock } from "./rule-files.js";

const memoryPromptCache = new WeakMap<
  MemoryStore,
  { mutationVersion: number; lastUserMsg: string; memoryStr: string }
>();

const DYNAMIC_SECTION_IDS = new Set<string>([
  SECTION_IDS.REPOMAP,
  SECTION_IDS.SESSION,
  SECTION_IDS.MEMORY,
  SECTION_IDS.MCP,
  SECTION_IDS.SKILLS,
  SECTION_IDS.DYNAMIC,
]);

export function findLastUserMessageContent(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "user" && !messages[index].synthetic_reason) {
      return messages[index].content;
    }
  }
  return "";
}

/**
 * 跨平台工作区标签：只暴露最后一段目录名。
 * 不能依赖 path.basename(path.resolve(winPath))——在 Linux 上
 * `C:\repo` 不是绝对路径，basename 会整串保留成 `C:\repo`。
 */
export function sanitizeWorkspaceLabel(workspaceDir: string | null | undefined): string {
  if (!workspaceDir || typeof workspaceDir !== "string") return "(disabled)";
  const trimmed = workspaceDir.trim();
  if (!trimmed) return "(disabled)";
  // 统一分隔符后取末段；兼容 Windows 盘符路径在 POSIX 上的假相对路径
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return "(disabled)";
  // 去掉 "C:" 这类盘符段
  const last = parts[parts.length - 1]!;
  if (/^[A-Za-z]:$/.test(last)) return "(disabled)";
  return last;
}

export function buildRuntimeMetaSection(options: {
  provider?: string;
  endpoint?: string;
  workspaceDir?: string | null;
  fileCacheDir?: string;
  fileStateDir?: string;
  runtimeRootDir: string;
}): string {
  const workspace = sanitizeWorkspaceLabel(options.workspaceDir);
  return [
    "<user_info>",
    `platform=${process.platform}`,
    `shell=${process.env.ComSpec ? path.basename(process.env.ComSpec) : os.userInfo().shell || "unknown"}`,
    `workspace=${workspace}`,
    "Paths are resolved locally by tools; no home, cache, state, endpoint, or credential path is exposed here.",
    "</user_info>",
  ].join("\n");
}

export interface PromptInspectSnapshot {
  staticHash: string;
  staticChars: number;
  runtimeChars: number;
  dynamicChars: number;
}

export function buildPromptInspectSnapshot(
  systemPrompt: string,
  messages: Message[]
): PromptInspectSnapshot {
  const runtimeChars = messages
    .filter((message) => message.synthetic_reason === "runtime_environment")
    .reduce((sum, message) => sum + message.content.length, 0);
  const dynamicChars = messages
    .filter((message) => message.synthetic_reason === "dynamic_context")
    .reduce((sum, message) => sum + message.content.length, 0);
  const envelopeHash = systemPrompt.match(/<stable_prefix sha256="([a-f0-9]{64})">/)?.[1];
  return {
    staticHash: envelopeHash ?? createHash("sha256").update(systemPrompt, "utf8").digest("hex"),
    staticChars: systemPrompt.length,
    runtimeChars,
    dynamicChars,
  };
}

export function buildMandatoryRulesReference(rulesBlock: string): string {
  const digest = createHash("sha256").update(rulesBlock, "utf8").digest("hex").slice(0, 16);
  return `<mandatory_rules_ref sha256="${digest}">完整强制规则仅位于 system 的【强制规则】section；本引用不降低其优先级。</mandatory_rules_ref>`;
}

export interface AssembleSystemPromptOptions {
  baseSystemPrompt: string;
  sectionRegistry: PromptSectionRegistry;
  memoryStore: MemoryStore;
  messages: Message[];
  provider?: string;
  endpoint?: string;
  workspaceDir?: string | null;
  fileCacheDir?: string;
  fileStateDir?: string;
  runtimeRootDir: string;
}

export interface StructuredSystemPromptResult {
  rendered: string;
  promptCache: PromptCacheEnvelope;
  envelope: PromptEnvelope;
}

export async function assembleStructuredSystemPrompt(
  options: AssembleSystemPromptOptions
): Promise<StructuredSystemPromptResult> {
  const cognitiveIndex = (options.memoryStore as { getCognitiveIndex?: () => { getAllSymbols: () => unknown } })
    .getCognitiveIndex?.();
  if (cognitiveIndex) {
    try {
      const symbols = cognitiveIndex.getAllSymbols() as Parameters<typeof buildRepoMapSection>[0];
      options.sectionRegistry.register(buildRepoMapSection(symbols));
    } catch {
      // ignore repomap failures
    }
  }

  let memoryStr = "";
  const lastUserMsg = options.messages.length > 0 ? findLastUserMessageContent(options.messages) : "";
  const getMutationVersion = (options.memoryStore as { getMutationVersion?: () => number }).getMutationVersion;
  const mutationVersion = typeof getMutationVersion === "function" ? getMutationVersion.call(options.memoryStore) : undefined;
  const cachedMemory =
    mutationVersion !== undefined ? memoryPromptCache.get(options.memoryStore) : undefined;
  if (
    cachedMemory &&
    cachedMemory.mutationVersion === mutationVersion &&
    cachedMemory.lastUserMsg === lastUserMsg
  ) {
    memoryStr = cachedMemory.memoryStr;
  } else {
    if (options.messages.length > 0) {
      const relevant = await options.memoryStore.getRelevant(lastUserMsg, 10);
      if (relevant.length > 0) {
        memoryStr = relevant.map((e) => "[" + e.source + "] " + e.content).join("\n");
      }
    }
    const alwaysVisibleCards = (options.memoryStore as {
      getAlwaysVisibleMemoryCards?: () => Array<{ kind: string; scope: string; content: string }>;
    }).getAlwaysVisibleMemoryCards?.() ?? [];
    if (alwaysVisibleCards.length > 0) {
      const stableMemory = alwaysVisibleCards
        .map((card) => `[${card.kind}:${card.scope}] ${card.content}`)
        .join("\n");
      memoryStr = [stableMemory, memoryStr].filter(Boolean).join("\n");
    }
    if (mutationVersion !== undefined) {
      memoryPromptCache.set(options.memoryStore, { mutationVersion, lastUserMsg, memoryStr });
    }
  }

  // 强制加载 user-rules / AGENTS.md 等（硬约束，非可选检索记忆）
  const ruleFiles = await loadMandatoryRuleFiles({
    workspaceDir: options.workspaceDir,
    stateDir: options.fileStateDir ?? path.join(os.homedir(), ".qling"),
    homeDir: os.homedir(),
  });
  const rulesBlock = formatMandatoryRulesBlock(ruleFiles);

  buildSystemPrompt(options.sectionRegistry, {
    memory: memoryStr || undefined,
    rules: rulesBlock,
  });
  const staticSections = options.sectionRegistry
    .getAll()
    .filter((section) => !section.dynamic && !DYNAMIC_SECTION_IDS.has(section.id))
    .map((section) => `【${section.title}】\n${section.content}`)
    .join("\n\n");
  const dynamicSections = options.sectionRegistry
    .getAll()
    .filter((section) => section.dynamic || DYNAMIC_SECTION_IDS.has(section.id))
    .map((section) => `【${section.title}】\n${section.content}`)
    .join("\n\n");

  upsertSyntheticMessage(
    options.messages,
    "runtime_environment",
    buildRuntimeMetaSection({
      provider: options.provider,
      endpoint: options.endpoint,
      workspaceDir: options.workspaceDir,
      fileCacheDir: options.fileCacheDir,
      fileStateDir: options.fileStateDir,
      runtimeRootDir: options.runtimeRootDir,
    }),
    "session-runtime-v1"
  );
  // 动态消息只携带规则引用，避免把完整硬规则重复注入上下文。
  const contextPayload = [
    buildMandatoryRulesReference(rulesBlock),
    dynamicSections.trim()
      ? `<dynamic_context>\n${dynamicSections}\n</dynamic_context>`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  upsertSyntheticMessage(
    options.messages,
    "dynamic_context",
    contextPayload,
    "mandatory-rules-v1"
  );
  if (process.env.QLING_FEATURES_RELIABILITY_V2 === "true" && options.workspaceDir) {
    try {
      const requestedRuntime = (process.env.QLING_CODE_RUNTIME ?? "auto") as CodeRuntime;
      const profile = await inspectProjectProfileCached({
        workspaceDir: options.workspaceDir,
        requestedRuntime: ["auto", "native", "wsl"].includes(requestedRuntime)
          ? requestedRuntime
          : "auto",
      });
      upsertSyntheticMessage(
        options.messages,
        "project_preflight",
        formatProjectProfile(profile),
        "project-preflight-v2"
      );
    } catch (error) {
      upsertSyntheticMessage(
        options.messages,
        "project_preflight",
        `<project_preflight status="degraded">Project inspection failed: ${error instanceof Error ? error.message : String(error)}</project_preflight>`,
        "project-preflight-v2"
      );
    }
  }

  const stableSourceSections = options.sectionRegistry
    .getAll()
    .filter(
      (section) =>
        section.id !== SECTION_IDS.RULES &&
        !section.dynamic &&
        !DYNAMIC_SECTION_IDS.has(section.id)
    )
    .map((section) => ({
      id: section.id,
      content: `【${section.title}】\n${section.content}`,
      source: "prompt_registry",
      priority: section.id === SECTION_IDS.RESTRICTIONS ? 90 : 50,
    }));
  if (options.baseSystemPrompt.trim()) {
    stableSourceSections.unshift({
      id: "base",
      content: options.baseSystemPrompt.trim(),
      source: "agent_config",
      priority: 100,
    });
  }
  const evidenceDigest = options.messages
    .filter((message) => message.synthetic_reason === "run_side_effects" || message.synthetic_reason === "state_snapshot")
    .slice(-4)
    .map((message) => message.content)
    .join("\n\n");
  const envelope = buildPromptEnvelope({
    stableSections: stableSourceSections,
    scopedRules: [{
      id: "mandatory_rules",
      content: rulesBlock,
      source: "rule_files",
      priority: 100,
    }],
    dynamicContext: dynamicSections,
    memoryContext: memoryStr,
    evidenceDigest,
  });

  const stablePrefix = [options.baseSystemPrompt.trim(), staticSections]
    .filter((p) => p && p.trim().length > 0)
    .join("\n\n");
  const dynamicSuffix = [dynamicSections, memoryStr, evidenceDigest]
    .filter((p) => p && p.trim().length > 0)
    .join("\n\n");
  const stableHash = createHash("sha256").update(stablePrefix, "utf8").digest("hex");
  const promptCache: PromptCacheEnvelope = {
    stablePrefix,
    ...(dynamicSuffix ? { dynamicSuffix } : {}),
    stableHash,
    cacheKey: `qling:sys:${stableHash.slice(0, 24)}`,
  };

  if (
    process.env.QLING_FEATURES_HARNESS_PROMPT !== "true" &&
    process.env.QLING_FEATURES_RELIABILITY_V2 !== "true"
  ) {
    return {
      rendered: stablePrefix,
      promptCache,
      envelope,
    };
  }

  upsertSyntheticMessage(
    options.messages,
    "dynamic_context",
    `${buildMandatoryRulesReference(rulesBlock)}\n<prompt_envelope_ref sha256="${envelope.stableHash}" />`,
    "mandatory-rules-v1"
  );
  return {
    rendered: renderPromptEnvelope(envelope),
    promptCache,
    envelope,
  };
}

export async function assembleSystemPrompt(options: AssembleSystemPromptOptions): Promise<string> {
  const result = await assembleStructuredSystemPrompt(options);
  return result.rendered;
}

export type ReflectionDecision = "proceed" | "ask" | "block" | "warn";

export function heuristicReflect(tc: ToolCall): { decision: ReflectionDecision; reason: string } {
  const args = tc.arguments as { cmd?: string; command?: string };
  const cmd = (args.cmd || args.command || "").toLowerCase();
  if (cmd.includes("rm ") || cmd.includes("del ")) {
    return { decision: "warn", reason: "启发式拦截：检测到可能的删除操作。" };
  }
  return { decision: "proceed", reason: "启发式通过。" };
}

/**
 * Self-reflective pre-check for high-risk tools.
 * Uses optional chat callback; falls back to heuristics on failure.
 */
export async function reflectiveThink(
  tc: ToolCall,
  chat: (systemPrompt: string, overrides?: Record<string, unknown>) => Promise<LlmChatResponse>
): Promise<{ decision: ReflectionDecision; reason: string }> {
  const prompt = buildReflectionPrompt(tc.name, tc.arguments);
  try {
    const resp = await chat(prompt, { max_tokens: 200, temperature: 0 });
    const jsonStr = resp.content.match(/\{[\s\S]*\}/)?.[0] || "{}";
    const analysis = JSON.parse(jsonStr) as { decision?: ReflectionDecision; reason?: string };
    return {
      decision: analysis.decision || "proceed",
      reason: analysis.reason || "评估完成。",
    };
  } catch {
    return heuristicReflect(tc);
  }
}
