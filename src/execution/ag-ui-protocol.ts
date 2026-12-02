// ============================================================
// 轻灵 - AG-UI 1.0 事件流与 A2UI 1.0 声明式卡片协议适配器（agent-runtime 层）
// 将内部 ExecutionEvent 映射为标准化 AG-UI 事件与 SSE 帧，并支持 A2UI 审批/Diff 卡片。
// ============================================================

import type { ExecutionEvent } from "./types.js";

export type AgUiEvent =
  | { type: "RUN_STARTED"; threadId: string; runId: string; timestamp: number }
  | { type: "RUN_FINISHED"; threadId: string; runId: string; timestamp: number; result?: unknown }
  | { type: "RUN_ERROR"; message: string; code?: string; timestamp: number }
  | { type: "TEXT_MESSAGE_START"; messageId: string; role: "assistant"; timestamp: number }
  | { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string; timestamp: number }
  | { type: "TEXT_MESSAGE_END"; messageId: string; timestamp: number }
  | {
      type: "TOOL_CALL_START";
      toolCallId: string;
      toolCallName: string;
      parentMessageId?: string;
      timestamp: number;
    }
  | { type: "TOOL_CALL_ARGS"; toolCallId: string; delta: string; timestamp: number }
  | {
      type: "TOOL_CALL_RESULT";
      toolCallId: string;
      content: string;
      role: "tool";
      timestamp: number;
    }
  | { type: "STATE_SNAPSHOT"; snapshot: Record<string, unknown>; timestamp: number }
  | {
      type: "STATE_DELTA";
      delta: Array<{ op: "replace" | "add" | "remove"; path: string; value?: unknown }>;
      timestamp: number;
    }
  | { type: "CUSTOM"; name: string; value: unknown; timestamp: number };

export type A2UiComponent =
  | { type: "text"; id: string; text: string }
  | { type: "markdown"; id: string; markdown: string }
  | { type: "diff"; id: string; file: string; added: number; removed: number; patch: string }
  | { type: "status_badge"; id: string; label: string; tone: "info" | "success" | "warning" | "danger" }
  | { type: "key_value"; id: string; items: Array<{ key: string; value: string }> }
  | {
      type: "action_button";
      id: string;
      label: string;
      action: string;
      style?: "primary" | "secondary" | "danger";
    };

export interface A2UiSurfacePayload {
  surfaceId: string;
  version: "1.0";
  title: string;
  severity: "info" | "warning" | "danger" | "success";
  components: A2UiComponent[];
  actions?: Array<{ id: string; label: string; action: string }>;
}

/** 将绝对路径裁剪为末尾两段相对形式，避免向外部 UI 协议泄露宿主机完整目录。 */
function redactTargetPath(target?: string): string | undefined {
  if (!target) return undefined;
  const normalized = target.replace(/\\/g, "/");
  if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) {
    return normalized;
  }
  const parts = normalized.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || "workspace-file";
}

export function mapExecutionEventToAgUi(event: ExecutionEvent): AgUiEvent {
  const threadId = event.sessionId ?? "default";
  const timestamp = event.timestamp ?? Date.now();
  const safeTarget = redactTargetPath(event.toolTarget);

  switch (event.type) {
    case "run_started":
      return {
        type: "RUN_STARTED",
        threadId,
        runId: event.runId,
        timestamp,
      };
    case "run_finished":
    case "run_succeeded":
      return {
        type: "RUN_FINISHED",
        threadId,
        runId: event.runId,
        timestamp,
        result: event.completionStatus ? { completionStatus: event.completionStatus } : undefined,
      };
    case "run_failed":
      return {
        type: "RUN_ERROR",
        message: event.recoveryAction ?? event.category ?? "Execution run failed",
        code: event.category,
        timestamp,
      };
    case "tool_started":
      return {
        type: "TOOL_CALL_START",
        toolCallId: event.toolCallId ?? event.eventId,
        toolCallName: event.tool ?? "unknown_tool",
        timestamp,
      };
    case "tool_finished":
      return {
        type: "TOOL_CALL_RESULT",
        toolCallId: event.toolCallId ?? event.eventId,
        content: JSON.stringify({
          tool: event.tool ?? "unknown_tool",
          target: safeTarget,
          durationMs: event.durationMs,
          category: event.category,
        }),
        role: "tool",
        timestamp,
      };
    case "progress_updated":
      return {
        type: "STATE_DELTA",
        delta: [
          {
            op: "replace",
            path: "/progress",
            value: {
              changed: event.progress?.changed,
              changedFiles: event.progress?.changedFiles,
              completedTodos: event.progress?.completedTodos,
              strategy: event.progress?.currentStrategy ?? event.strategyTier,
            },
          },
        ],
        timestamp,
      };
    default:
      return {
        type: "CUSTOM",
        name: `qling.${event.type}`,
        value: {
          runId: event.runId,
          stage: event.stage,
          decisionStage: event.decisionStage,
          status: event.status,
          tool: event.tool,
          target: safeTarget,
          category: event.category,
        },
        timestamp,
      };
  }
}

export function buildA2UiApprovalSurface(options: {
  requestId: string;
  toolName: string;
  reason: string;
  target?: string;
  timestamp?: number;
}): Extract<AgUiEvent, { type: "CUSTOM" }> {
  const safeTarget = redactTargetPath(options.target);
  const surface: A2UiSurfacePayload = {
    surfaceId: `approval-${options.requestId}`,
    version: "1.0",
    title: `Approval Required: ${options.toolName}`,
    severity: "warning",
    components: [
      {
        type: "status_badge",
        id: "badge",
        label: "AWAITING_APPROVAL",
        tone: "warning",
      },
      {
        type: "key_value",
        id: "meta",
        items: [
          { key: "requestId", value: options.requestId },
          { key: "tool", value: options.toolName },
          ...(safeTarget ? [{ key: "target", value: safeTarget }] : []),
        ],
      },
      {
        type: "markdown",
        id: "reason",
        markdown: options.reason,
      },
    ],
    actions: [
      { id: "allow", label: "Allow", action: `approval:${options.requestId}:allow` },
      { id: "deny", label: "Deny", action: `approval:${options.requestId}:deny` },
    ],
  };

  return {
    type: "CUSTOM",
    name: "a2ui.surface_update",
    value: surface,
    timestamp: options.timestamp ?? Date.now(),
  };
}

export function buildA2UiDiffSurface(options: {
  surfaceId: string;
  file: string;
  added: number;
  removed: number;
  patch: string;
  timestamp?: number;
}): Extract<AgUiEvent, { type: "CUSTOM" }> {
  const safeFile = redactTargetPath(options.file) ?? "file";
  const surface: A2UiSurfacePayload = {
    surfaceId: options.surfaceId,
    version: "1.0",
    title: `Diff Preview: ${safeFile}`,
    severity: "info",
    components: [
      {
        type: "diff",
        id: "diff-block",
        file: safeFile,
        added: options.added,
        removed: options.removed,
        patch: options.patch.slice(0, 8000),
      },
    ],
  };

  return {
    type: "CUSTOM",
    name: "a2ui.surface_update",
    value: surface,
    timestamp: options.timestamp ?? Date.now(),
  };
}

export function formatAgUiSseFrame(event: AgUiEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}
