// ============================================================
// 轻灵 — LLM 传输层共享类型定义（foundation 层）
// ============================================================

import type { ChatUsage } from "../token-usage.js";
import type { RawToolCall } from "../types.js";

export interface LlmChatOverrides {
  max_tokens?: number;
  temperature?: number;
  [key: string]: unknown;
}

export interface LlmChatResponse {
  content: string;
  reasoning_content?: string;
  tool_calls?: RawToolCall[];
  usage?: ChatUsage;
  streamed?: boolean;
  finishReason?: string;
}

export interface LlmStreamCallbacks {
  stream?: boolean;
  onTextDelta?: (delta: string) => void;
  onStreamFallback?: (reason: string) => void;
}
