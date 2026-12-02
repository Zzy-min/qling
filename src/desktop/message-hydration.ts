// ============================================================
// Qling Desktop — Raw Message & Trace Timeline Hydration
// Extracted from session-supervisor.ts (adapters layer)
// ============================================================

import type { ExecutionEvent } from "../execution/types.js";
import { isInternalUserNoise } from "../session/session-title.js";
import type { Message } from "../types.js";
import { summarizeToolArguments } from "./channel.js";
import type {
  DesktopChatMessage,
  DesktopMessagePartToolCall,
  DesktopTimelineNode,
  DesktopTimelineStatus,
} from "./protocol.js";

export const MAX_TIMELINE_NODES = 400;

export function mapExecutionEventToTimelineStatus(event: ExecutionEvent): DesktopTimelineStatus {
  if (event.status === "awaiting_approval") return "awaiting_approval";
  if (event.status === "paused") return "paused";
  if (event.status === "recovering") return "retrying";
  if (event.status === "failed" || event.status === "exhausted") return "failed";
  if (event.status === "succeeded") return "succeeded";
  if (event.status === "canceled" || event.status === "interrupted") return "canceled";
  if (event.status === "queued") return "queued";
  if (
    event.decisionStage === "understand" ||
    event.decisionStage === "gather" ||
    event.decisionStage === "analyze" ||
    event.decisionStage === "plan_decide" ||
    event.stage === "plan"
  ) {
    return "planning";
  }
  return "running";
}

export function timelineTitleForEvent(event: ExecutionEvent): string {
  if (event.tool) {
    const target = event.toolTarget ? ` · ${event.toolTarget}` : "";
    return `${event.tool}${target}`;
  }
  if (event.decisionStage) {
    const labels: Record<string, string> = {
      understand: "理解任务目标",
      gather: "收集上下文信息",
      analyze: "分析执行路径",
      plan_decide: "制定执行计划",
      act: "执行工具操作",
      observe: "检查执行结果",
      verify: "验证任务产物",
      update_replan: "调整执行策略",
      finish: "汇总任务结果",
    };
    return labels[event.decisionStage] ?? `阶段 · ${event.decisionStage}`;
  }
  if (event.type === "run_started") return "开始执行任务";
  if (event.type === "run_completed") return "任务执行结束";
  if (event.recoveryAction) return `恢复策略 · ${event.recoveryAction}`;
  return event.stage ? `${event.stage} · ${event.type}` : event.type;
}

export function hydrateDesktopMessagesFromRaw(rawMessages: Message[]): DesktopChatMessage[] {
  const out: DesktopChatMessage[] = [];
  const toolCallIndex = new Map<string, DesktopMessagePartToolCall>();
  let turnIndex = 0;

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i];
    if (!msg || msg.role === "system") continue;
    if (msg.synthetic_reason || msg.synthetic_key) continue;

    if (msg.role === "user") {
      const displayText = typeof msg.display_text === "string" ? msg.display_text : String(msg.content ?? "");
      if (isInternalUserNoise(displayText)) continue;
      turnIndex++;
      out.push({
        id: `hist-u-${i}`,
        role: "user",
        content: displayText,
        timestamp: Date.now() - (rawMessages.length - i) * 1000,
        status: "complete",
        turnIndex,
      });
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls: DesktopMessagePartToolCall[] = [];
      for (const tc of msg.tool_calls ?? []) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = { raw: tc.function?.arguments ?? "" };
        }
        const toolName = tc.function?.name ?? "tool";
        const part: DesktopMessagePartToolCall = {
          id: tc.id || `tc-${i}-${toolCalls.length}`,
          toolName,
          args: parsedArgs,
          summary: summarizeToolArguments(toolName, parsedArgs),
          status: "succeeded",
          startedAt: Date.now() - (rawMessages.length - i) * 1000,
        };
        toolCalls.push(part);
        toolCallIndex.set(part.id, part);
      }

      const savedContent = String(msg.content ?? "");
      const legacyFallback = toolCalls.length === 0 && typeof msg.reasoning_content === "string" &&
        savedContent.trim() === msg.reasoning_content.trim();
      const content = legacyFallback ? "" : savedContent;
      if (!content.trim() && toolCalls.length === 0) continue;
      const progressText = toolCalls.length > 0 ? content.trim() : "";

      const prev = out[out.length - 1];
      if (prev && prev.role === "assistant" && prev.turnIndex === turnIndex) {
        if (toolCalls.length > 0) {
          prev.toolCalls = [...(prev.toolCalls ?? []), ...toolCalls];
        }
        if (progressText) {
          prev.progressText = prev.progressText ? `${prev.progressText}\n\n${progressText}` : progressText;
        } else if (toolCalls.length === 0 && content.trim()) {
          prev.content = prev.content ? `${prev.content}\n\n${content}` : content;
        }
      } else {
        out.push({
          id: `hist-a-${i}`,
          role: "assistant",
          content: toolCalls.length > 0 ? "" : content,
          progressText: progressText || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          timestamp: Date.now() - (rawMessages.length - i) * 1000,
          status: "complete",
          turnIndex,
        });
      }
      continue;
    }

    if (msg.role === "tool" && msg.tool_call_id) {
      const part = toolCallIndex.get(msg.tool_call_id);
      if (part) {
        const text = String(msg.content ?? "");
        const isErr = /^Error:|\[Approval Denied\]|\[TOOL_ERROR\]/i.test(text);
        part.output = text.slice(0, 6000);
        part.isError = isErr;
        part.status = isErr ? "failed" : "succeeded";
      }
    }
  }

  return out;
}

export function hydrateTimelineFromTrace(sessionId: string, events: ExecutionEvent[]): DesktopTimelineNode[] {
  return events.slice(-MAX_TIMELINE_NODES).map((ev, idx) => {
    const status = mapExecutionEventToTimelineStatus(ev);
    const kind: DesktopTimelineNode["kind"] = ev.tool
      ? "tool"
      : ev.category
        ? "error"
        : ev.decisionStage
          ? "plan"
          : ev.recoveryAction
            ? "retry"
            : ev.completionStatus
              ? "verdict"
              : "run";
    return {
      id: ev.eventId || `trace-${idx}`,
      sessionId,
      runId: ev.runId || "trace",
      title: timelineTitleForEvent(ev),
      status,
      kind,
      toolName: ev.tool,
      toolCallId: ev.toolCallId,
      inputSummary: ev.toolTarget,
      errorReason: ev.category,
      stage: ev.decisionStage ?? ev.stage,
      startedAt: ev.timestamp || Date.now(),
      durationMs: ev.durationMs,
      rawEvent: ev,
    };
  });
}

export function parseToolResultPayload(name: string, output: string): {
  toolName: string;
  text: string;
  durationMs: number;
} {
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && "output" in parsed) {
      return {
        toolName: typeof parsed.tool === "string" ? parsed.tool : name,
        text: String(parsed.output ?? output),
        durationMs: typeof parsed.duration === "number" ? parsed.duration : 0,
      };
    }
  } catch {
    // plain text output
  }
  return { toolName: name, text: output, durationMs: 0 };
}
