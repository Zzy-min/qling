import { Message, ToolDefinition, ToolResult } from "../types.js";
import { runWithSkillReviewContext } from "../skills/skill-manager.js";
import type { LlmChatResponse } from "../providers/llm-client.js";
import { ALL_TOOLS, dispatch } from "../tools/index.js";

export const SKILL_REVIEW_WHITELIST = new Set<string>([
  "skill",
  "skill_manage",
  "read",
  "search",
  "read_anchored",
]);

export const DEFAULT_SKILL_REVIEW_INTERVAL = 10;
export const DEFAULT_SKILL_REVIEW_MAX_ITERATIONS = 6;

const LESSON_LAYER_BLOCK = `What a skill IS: reusable procedural instructions for doing a class of task efficiently and correctly — the workflow steps, concrete commands/tools, user preferences for output, and pitfalls that cost time.
  • Procedure first: steps in order with concrete commands and decision points; attach pitfalls to the step they affect.
  • Generalizable rule + WHY: imperative and self-contained without incident narration, PR/ticket numbers, or dates.
  • Deduplicate: search existing skills first; strengthen or clarify an existing rule rather than appending a duplicate.
  • Always-on rules live in SKILL.md; topical depth (decision tables, recipes, domain notes) goes in references/<topic>.md.
  • Fix wrong guidance in place rather than appending "UPDATE: actually..." underneath.`;

const DO_NOT_CAPTURE_BLOCK = `Do NOT capture as skills:
  • Environment-dependent failures (missing binaries, command not found, unconfigured credentials, path mismatches).
  • Negative claims about tools ("X tool is broken") that harden into permanent self-imposed refusals.
  • One-off task narratives ("summarize today's report", "analyze this single issue").
  • Unresolved failures where no working method was confirmed.
If a setup issue was resolved, capture the working FIX under a setup/troubleshooting skill — never "this tool does not work".`;

export const SKILL_REVIEW_PROMPT = `Review the conversation above and update the skill library if a durable procedural lesson emerged.

${LESSON_LAYER_BLOCK}

Signals that warrant a skill update:
  • User corrected your style, tone, format, verbosity, or workflow approach.
  • A non-trivial technique, fix, workaround, or debugging path succeeded.
  • An existing skill loaded during the session was wrong, outdated, or missing a step.

Preference order (pick the earliest that fits):
  1. UPDATE A CURRENTLY-LOADED SKILL: if a skill loaded via skill(...) covers this territory, patch it first.
  2. UPDATE AN EXISTING UMBRELLA SKILL: use skill(name="list") / skill(query=...) + skill(name=...) to find and patch a matching class-level skill.
  3. ADD A SUPPORT FILE under an existing umbrella via skill_manage(action="write_file", file_path="references/<topic>.md" | "templates/<name>" | "scripts/<name>"), and add a one-line pointer in SKILL.md.
  4. CREATE A NEW CLASS-LEVEL SKILL via skill_manage(action="create") only when no existing skill covers the class. Name at the class level (kebab-case), never a single-session artifact.

Read-before-write (ENFORCED): before patching or editing an existing skill's SKILL.md, call skill(name=...) or read(...) during THIS review. Content quoted earlier in the transcript does NOT count.

${DO_NOT_CAPTURE_BLOCK}

Only call whitelisted tools (skill, skill_manage, read, search, read_anchored). If the session ran smoothly with no corrections and no new reusable technique, reply "Nothing to save." and stop.`;

export function buildSkillReviewPrompt(focus?: string): string {
  const trimmed = (focus ?? "").trim();
  if (!trimmed) return SKILL_REVIEW_PROMPT;
  return `${SKILL_REVIEW_PROMPT}\n\nThe user explicitly requested this review with the following focus — prioritize it:\n${trimmed}`;
}

export function resolveSkillReviewInterval(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.QLING_SKILL_REVIEW_INTERVAL ?? String(DEFAULT_SKILL_REVIEW_INTERVAL));
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_SKILL_REVIEW_INTERVAL;
  return Math.floor(raw);
}

export function resolveSkillReviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.QLING_SKILL_REVIEW_ENABLED ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return resolveSkillReviewInterval(env) > 0;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join(" ");
  }
  return "";
}

/**
 * Compact older turns into a single synthetic user-role digest while keeping
 * the recent `tail` messages verbatim (extended if needed so `keep` never starts on `tool`).
 */
export function digestMessagesForReview(messages: readonly Message[], tail = 24): Message[] {
  const list = messages.filter((m) => m && m.role !== "system");
  if (list.length <= tail) {
    return list.map((m) => ({ ...m }));
  }

  let keepCount = tail;
  while (keepCount < list.length) {
    const head = list[list.length - keepCount];
    if (head && head.role !== "tool") break;
    keepCount++;
  }

  const older = list.slice(0, list.length - keepCount);
  const keep = list.slice(list.length - keepCount).map((m) => ({ ...m }));
  if (older.length === 0) return keep;

  const lines: string[] = [];
  for (const m of older) {
    const text = extractText(m.content).replace(/\s+/g, " ").trim();
    if (m.role === "user" && text) {
      lines.push(`USER: ${text.slice(0, 300)}`);
    } else if (m.role === "assistant") {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const names = m.tool_calls.map((tc) => tc.function?.name || "?").join(", ");
        lines.push(`ASSISTANT[tools: ${names}]`);
      }
      if (text) {
        lines.push(`ASSISTANT: ${text.slice(0, 200)}`);
      }
    }
  }

  const digest: Message = {
    role: "user",
    content: `[Earlier conversation digest — older turns summarized; recent turns follow verbatim.]\n${lines.join("\n")}`,
  };
  return [digest, ...keep];
}

export function getSkillReviewToolDefinitions(allTools: readonly ToolDefinition[] = ALL_TOOLS): ToolDefinition[] {
  return allTools.filter((t) => SKILL_REVIEW_WHITELIST.has(t.name));
}

export async function executeWhitelistedReviewTool(
  name: string,
  rawArgs: Record<string, unknown>,
  dispatcher: (toolName: string, args: Record<string, unknown>) => Promise<ToolResult> = (n, a) =>
    dispatch({ id: `review_${Date.now()}`, name: n, arguments: a }),
  toolCallId = `review_${Date.now()}`,
): Promise<ToolResult> {
  if (!SKILL_REVIEW_WHITELIST.has(name)) {
    return {
      tool_call_id: toolCallId,
      is_error: true,
      output: `Background skill review denied non-whitelisted tool "${name}". Allowed: ${Array.from(SKILL_REVIEW_WHITELIST).join(", ")}.`,
    };
  }
  const result = await dispatcher(name, rawArgs);
  return { ...result, tool_call_id: result.tool_call_id || toolCallId };
}

export interface RunSkillReviewOptions {
  messages: readonly Message[];
  model: string;
  systemPrompt?: string;
  focus?: string;
  maxIterations?: number;
  signal?: AbortSignal;
  chatCompletions: (input: {
    model: string;
    systemPrompt: string;
    messages: Message[];
    tools: ToolDefinition[];
    signal?: AbortSignal;
    stream?: boolean;
  }) => Promise<LlmChatResponse>;
  toolDispatcher?: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

export interface SkillReviewOutcome {
  actions: string[];
  aborted: boolean;
  iterations: number;
  finalText: string;
}

export async function runBackgroundSkillReview(
  options: RunSkillReviewOptions,
): Promise<SkillReviewOutcome> {
  const maxIterations = options.maxIterations ?? DEFAULT_SKILL_REVIEW_MAX_ITERATIONS;
  const tools = getSkillReviewToolDefinitions();
  const history = digestMessagesForReview(options.messages);
  history.push({ role: "user", content: buildSkillReviewPrompt(options.focus) });

  const systemPrompt =
    options.systemPrompt ||
    "You are Qling's background skill-review fork. Analyze the conversation and update reusable skills using only whitelisted tools.";

  const actions: string[] = [];
  let iterations = 0;
  let finalText = "";

  return runWithSkillReviewContext(async () => {
    while (iterations < maxIterations) {
      if (options.signal?.aborted) {
        return { actions, aborted: true, iterations, finalText };
      }
      iterations++;

      const resp = await options.chatCompletions({
        model: options.model,
        systemPrompt,
        messages: history,
        tools,
        signal: options.signal,
        stream: false,
      });

      finalText = resp.content ?? "";
      const toolCalls = resp.tool_calls ?? [];

      history.push({
        role: "assistant",
        content: finalText,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        break;
      }

      for (const tc of toolCalls) {
        if (options.signal?.aborted) {
          return { actions, aborted: true, iterations, finalText };
        }
        const toolName = tc.function?.name ?? "";
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }

        const result = await executeWhitelistedReviewTool(toolName, parsedArgs, options.toolDispatcher, tc.id);
        if (toolName === "skill_manage" && !result.is_error) {
          const action = String(parsedArgs.action ?? "");
          const skillName = String(parsedArgs.name ?? "");
          actions.push(`${action}:${skillName}`);
        }

        history.push({
          role: "tool",
          tool_call_id: tc.id,
          content: result.output,
        });
      }
    }

    return { actions, aborted: Boolean(options.signal?.aborted), iterations, finalText };
  });
}
