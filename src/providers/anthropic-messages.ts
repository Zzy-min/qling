// ============================================================
// 轻灵 - 原生 Anthropic /v1/messages 适配器（foundation 层）
// 支持 Prompt Caching（system/tools/trailing-user 断点）、tool_use/tool_result 往返与 SSE 流式解析。
// ============================================================

import type { AxiosInstance } from "axios";
import { extractProviderUsage, type ChatUsage } from "../token-usage.js";
import type { Message, PromptCacheEnvelope, RawToolCall, ToolDefinition } from "../types.js";
import { toAnthropicUserBlocks } from "./multimodal.js";
import type { LlmChatOverrides, LlmChatResponse, LlmStreamCallbacks } from "./llm-client.js";
import { resolveStreamIdleMs } from "./model-retry.js";

export function shouldUseAnthropicMessagesWire(provider?: string, endpoint?: string): boolean {
  const normProvider = String(provider ?? "").trim().toLowerCase();
  if (normProvider === "anthropic") return true;
  if (endpoint && /api\.anthropic\.com/i.test(endpoint)) return true;
  return false;
}

function safeParseToolInput(rawArgs: string): Record<string, unknown> {
  if (!rawArgs || !rawArgs.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw: rawArgs };
  }
}

export function buildAnthropicMessagesPayload(input: {
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: ToolDefinition[];
  overrides?: LlmChatOverrides;
  promptCache?: PromptCacheEnvelope;
  stream?: boolean;
}): Record<string, unknown> {
  const hasCachePrefix = Boolean(input.promptCache?.stablePrefix);
  let system: unknown;
  if (hasCachePrefix && input.promptCache) {
    const sysBlocks: Array<Record<string, unknown>> = [
      {
        type: "text",
        text: input.promptCache.stablePrefix,
        cache_control: { type: "ephemeral" },
      },
    ];
    if (input.promptCache.dynamicSuffix && input.promptCache.dynamicSuffix.trim().length > 0) {
      sysBlocks.push({
        type: "text",
        text: input.promptCache.dynamicSuffix,
      });
    }
    system = sysBlocks;
  } else if (input.systemPrompt.trim().length > 0) {
    system = input.systemPrompt;
  }

  const wireMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const msg of input.messages) {
    if (msg.role === "system") continue;

    if (msg.role === "tool") {
      const resultBlock = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id ?? "",
        content: msg.content,
      };
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(resultBlock);
      } else {
        wireMessages.push({ role: "user", content: [resultBlock] });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content && msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.tool_calls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: safeParseToolInput(tc.function.arguments),
        });
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      wireMessages.push({ role: "assistant", content: blocks });
      continue;
    }

    // user
    const userBlocks = toAnthropicUserBlocks(msg);
    const prev = wireMessages[wireMessages.length - 1];
    if (prev && prev.role === "user" && Array.isArray(prev.content)) {
      (prev.content as Array<Record<string, unknown>>).push(...userBlocks);
    } else {
      wireMessages.push({
        role: "user",
        content: userBlocks,
      });
    }
  }

  // Attach 3rd sliding cache breakpoint on the trailing user message
  if (hasCachePrefix && wireMessages.length > 0) {
    for (let i = wireMessages.length - 1; i >= 0; i--) {
      const m = wireMessages[i];
      if (m.role === "user" && Array.isArray(m.content) && m.content.length > 0) {
        const blocks = m.content as Array<Record<string, unknown>>;
        blocks[blocks.length - 1] = {
          ...blocks[blocks.length - 1],
          cache_control: { type: "ephemeral" },
        };
        break;
      }
    }
  }

  const tools = input.tools.map((t, idx, arr) => {
    const base: Record<string, unknown> = {
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    };
    if (hasCachePrefix && idx === arr.length - 1) {
      base.cache_control = { type: "ephemeral" };
    }
    return base;
  });

  const maxTokens =
    typeof input.overrides?.max_tokens === "number" && input.overrides.max_tokens > 0
      ? Math.floor(input.overrides.max_tokens)
      : 4096;

  return {
    model: input.model,
    max_tokens: maxTokens,
    ...(system !== undefined ? { system } : {}),
    messages: wireMessages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(typeof input.overrides?.temperature === "number"
      ? { temperature: input.overrides.temperature }
      : {}),
    ...(input.stream ? { stream: true } : {}),
  };
}

export function parseAnthropicMessagesResponse(data: unknown, streamed = false): LlmChatResponse {
  const root = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const contentBlocks = Array.isArray(root.content) ? (root.content as Array<Record<string, unknown>>) : [];

  let text = "";
  let thinking = "";
  const toolCalls: RawToolCall[] = [];

  for (const block of contentBlocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      thinking += block.thinking;
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      toolCalls.push({
        id: typeof block.id === "string" && block.id ? block.id : `toolu_${toolCalls.length + 1}`,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const stopReason = typeof root.stop_reason === "string" ? root.stop_reason : undefined;
  const finishReason =
    stopReason === "tool_use"
      ? "tool_calls"
      : stopReason === "end_turn"
        ? "stop"
        : stopReason;

  const usage = extractProviderUsage(root);
  return {
    content: text,
    ...(thinking ? { reasoning_content: thinking } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(usage ? { usage } : {}),
    streamed,
    ...(finishReason ? { finishReason } : {}),
  };
}

export async function streamAnthropicMessages(
  client: AxiosInstance,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  input: { signal?: AbortSignal } & LlmStreamCallbacks
): Promise<LlmChatResponse> {
  const response = await client.post("/messages", { ...payload, stream: true }, {
    headers,
    responseType: "stream",
    signal: input.signal,
  });

  const stream = response.data as AsyncIterable<Uint8Array> & { destroy?: () => void };
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let thinking = "";
  let stopReason: string | undefined;
  const rawUsage: Record<string, unknown> = {};
  const toolBlocks = new Map<number, { id: string; name: string; inputJson: string }>();

  const consumeEvent = (frame: string) => {
    const dataLines = frame
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!dataLines || dataLines === "[DONE]") return;
    const ev = JSON.parse(dataLines) as Record<string, unknown>;
    if (ev.type === "error") {
      const errObj = (ev.error ?? {}) as Record<string, unknown>;
      throw Object.assign(new Error(String(errObj.message ?? "Anthropic stream error")), {
        code: String(errObj.type ?? "stream_error"),
      });
    }
    if (ev.type === "message_start" && ev.message && typeof ev.message === "object") {
      const msg = ev.message as Record<string, unknown>;
      if (msg.usage && typeof msg.usage === "object") {
        Object.assign(rawUsage, msg.usage);
      }
    }
    if (ev.type === "content_block_start" && typeof ev.index === "number" && ev.content_block && typeof ev.content_block === "object") {
      const block = ev.content_block as Record<string, unknown>;
      if (block.type === "tool_use") {
        toolBlocks.set(ev.index, {
          id: String(block.id ?? `toolu_${ev.index}`),
          name: String(block.name ?? ""),
          inputJson: block.input && Object.keys(block.input as object).length > 0 ? JSON.stringify(block.input) : "",
        });
      }
    }
    if (ev.type === "content_block_delta" && typeof ev.index === "number" && ev.delta && typeof ev.delta === "object") {
      const delta = ev.delta as Record<string, unknown>;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        content += delta.text;
        try { input.onTextDelta?.(delta.text); } catch { /* best-effort */ }
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        thinking += delta.thinking;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tb = toolBlocks.get(ev.index);
        if (tb) tb.inputJson += delta.partial_json;
      }
    }
    if (ev.type === "message_delta") {
      const delta = (ev.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
      if (ev.usage && typeof ev.usage === "object") {
        Object.assign(rawUsage, ev.usage);
      }
    }
  };

  const idleMs = resolveStreamIdleMs();
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () =>
          finish(() => {
            stream.destroy?.();
            reject(Object.assign(new Error("LLM request canceled"), { name: "AgentRunCanceledError" }));
          });
        if (input.signal?.aborted) {
          onAbort();
          return;
        }
        input.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(
          () =>
            finish(() => {
              stream.destroy?.();
              reject(Object.assign(new Error("Anthropic stream idle timeout"), { code: "stream_interrupted" }));
            }),
          idleMs
        );
        iterator.next().then(
          (res) => finish(() => resolve(res)),
          (err) => finish(() => reject(err))
        );
      });
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        consumeEvent(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim()) consumeEvent(buffer);
  } finally {
    stream.destroy?.();
  }

  const tool_calls: RawToolCall[] = Array.from(toolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tb]) => ({
      id: tb.id,
      type: "function",
      function: {
        name: tb.name,
        arguments: tb.inputJson || "{}",
      },
    }));

  const usage: ChatUsage | undefined = extractProviderUsage({ usage: rawUsage });
  const finishReason =
    stopReason === "tool_use"
      ? "tool_calls"
      : stopReason === "end_turn"
        ? "stop"
        : stopReason ?? (tool_calls.length > 0 ? "tool_calls" : "stop");

  return {
    content,
    ...(thinking ? { reasoning_content: thinking } : {}),
    ...(tool_calls.length > 0 ? { tool_calls } : {}),
    ...(usage ? { usage } : {}),
    streamed: true,
    finishReason,
  };
}
