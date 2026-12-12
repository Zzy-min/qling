// ============================================================
// G3.2 — 后台任务工具：bg_list / bg_wait / bg_kill / bg_reconcile
// ============================================================

import type { ToolResult } from "../types.js";
import { toolError, toolSuccess } from "./error-utils.js";
import {
  formatBgTaskLine,
  getBackgroundTaskRegistry,
  isBackgroundTaskOwnedBy,
} from "../runtime/background-tasks.js";
import { getRuntimeExecutionIdentity, getRuntimeRootsFromEnv } from "../runtime-paths.js";

function currentOwner() {
  const roots = getRuntimeRootsFromEnv();
  const { sessionId, leaseToken } = getRuntimeExecutionIdentity();
  // Background outcomes remain session-scoped across run cancellation/retry.
  // Exact run ownership is used only by AgentLoop when cascading cancellation.
  return {
    workspaceDir: roots.workspaceDir ?? process.cwd(),
    ...(sessionId ? { sessionId } : {}),
    ...(leaseToken ? { leaseToken } : {}),
  };
}

export { bgListTool } from "./manifest.js";

export { bgWaitTool } from "./manifest.js";

export { bgKillTool } from "./manifest.js";

export { bgReconcileTool } from "./manifest.js";

export async function runBgList(args: {
  include_finished?: boolean;
  limit?: number;
}): Promise<ToolResult> {
  const reg = getBackgroundTaskRegistry();
  const tasks = reg.listOwned(currentOwner(), {
    includeFinished: args.include_finished !== false,
    limit: typeof args.limit === "number" ? args.limit : 20,
  });
  if (!tasks.length) {
    return toolSuccess("(no background tasks)");
  }
  return toolSuccess(tasks.map(formatBgTaskLine).join("\n"));
}

export async function runBgWait(args: {
  task_id?: string;
  timeout_ms?: number;
}): Promise<ToolResult> {
  const taskId = String(args.task_id ?? "").trim();
  if (!taskId) {
    return toolError("BG_WAIT_MISSING_ID", "task_id is required");
  }
  const timeoutMs =
    typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
      ? Math.max(0, Math.floor(args.timeout_ms))
      : 120_000;
  try {
    const reg = getBackgroundTaskRegistry();
    const owned = reg.get(taskId);
    if (!owned || !isBackgroundTaskOwnedBy(owned, currentOwner())) {
      return toolError("BG_TASK_OWNER_MISMATCH", `task ${taskId} does not belong to the current workspace/run`);
    }
    const task = await reg.wait(taskId, timeoutMs);
    const out = [
      `task_id: ${task.taskId}`,
      `status: ${task.status}`,
      `exit_code: ${task.exitCode ?? "-"}`,
      `command: ${task.command}`,
      "--- output ---",
      task.output || "(empty)",
    ].join("\n");
    if (task.status === "completed") return { ...toolSuccess(out), meta: { backgroundTaskCompleted: task.taskId } };
    const knownTerminal = task.status === "failed" || task.status === "killed" || task.status === "timeout";
    return {
      ...toolError("BG_WAIT_NOT_OK", out),
      ...(knownTerminal ? { meta: { backgroundTaskCompleted: task.taskId } } : {}),
    };
  } catch (err) {
    return toolError("BG_WAIT_FAILED", err instanceof Error ? err.message : String(err));
  }
}

export async function runBgKill(args: { task_id?: string }): Promise<ToolResult> {
  const taskId = String(args.task_id ?? "").trim();
  if (!taskId) {
    return toolError("BG_KILL_MISSING_ID", "task_id is required");
  }
  try {
    const reg = getBackgroundTaskRegistry();
    const owned = reg.get(taskId);
    if (!owned || !isBackgroundTaskOwnedBy(owned, currentOwner())) {
      return toolError("BG_TASK_OWNER_MISMATCH", `task ${taskId} does not belong to the current workspace/run`);
    }
    const task = await reg.kill(taskId, "user");
    return {
      ...toolSuccess([`task_id: ${task.taskId}`, `status: ${task.status}`, `command: ${task.command}`].join("\n")),
      ...(task.status === "killed" || task.status === "timeout" || task.status === "completed" || task.status === "failed"
        ? { meta: { backgroundTaskCompleted: task.taskId } }
        : {}),
    };
  } catch (err) {
    return toolError("BG_KILL_FAILED", err instanceof Error ? err.message : String(err));
  }
}

export async function runBgReconcile(args: { task_id?: string; confirm_unknown_outcome?: boolean }): Promise<ToolResult> {
  const taskId = String(args.task_id ?? "").trim();
  if (!taskId) return toolError("BG_RECONCILE_MISSING_ID", "task_id is required");
  if (args.confirm_unknown_outcome !== true) {
    return toolError("BG_RECONCILE_CONFIRMATION_REQUIRED", "confirm_unknown_outcome=true requires explicit operator approval");
  }
  try {
    const task = getBackgroundTaskRegistry().beginUnknownOutcomeReconciliation(taskId, currentOwner());
    return {
      ...toolSuccess([
        `task_id: ${task.taskId}`,
        `status: ${task.status}`,
        "reconciliation approved; a durable mutation checkpoint and deterministic verification are still required",
      ].join("\n")),
      meta: { backgroundTaskReconciliationPending: task.taskId },
    };
  } catch (err) {
    return toolError("BG_RECONCILE_FAILED", err instanceof Error ? err.message : String(err));
  }
}
