import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { atomicWriteTextSync, enqueueFileOperation } from "../persistence/atomic-json.js";
import { TaskGraph, TaskRunner } from "../utils/task-graph.js";
import { getRuntimeRootsFromEnv, resolveEffectiveWorkspace, resolveWorkspaceStatePath } from "../runtime-paths.js";
import type { TodoCompletionState } from "../session/outcome-evidence.js";
import { ToolResult } from "../types.js";
import { toolError } from "./error-utils.js";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TodoPriority = "high" | "medium" | "low";

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  priority?: TodoPriority;
  dependsOn?: string[];
  acceptanceCriteria?: string;
  verificationEvidence?: string;
  createdAt: string;
  updatedAt?: string;
}

interface BatchTodoUpdate {
  id: string;
  title?: string;
  content?: string;
  status?: TodoStatus;
  priority?: TodoPriority;
  dependsOn?: string[];
  acceptanceCriteria?: string;
  verificationEvidence?: string;
}

export function resolveTodoFilePath(workspaceDir?: string | null): string {
  const base =
    workspaceDir && workspaceDir.trim()
      ? resolve(workspaceDir)
      : resolveEffectiveWorkspace(getRuntimeRootsFromEnv());
  return resolveWorkspaceStatePath(base, ".qling-todos.json");
}

export function loadTodos(workspaceDir?: string | null): TodoItem[] {
  try {
    const filePath = resolveTodoFilePath(workspaceDir);
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.map(item => ({ ...item, title: item.title ?? item.content ?? item.id }));
  } catch {
    return [];
  }
}

export function saveTodos(todos: TodoItem[], workspaceDir?: string | null): void {
  atomicWriteTextSync(resolveTodoFilePath(workspaceDir), JSON.stringify(todos, null, 2));
}

export function loadWorkspaceTodoState(workspaceDir?: string | null): TodoCompletionState | null {
  const todos = loadTodos(workspaceDir);
  if (todos.length === 0) return null;
  let completed = 0;
  let pending = 0;
  let inProgress = 0;
  const pendingTitles: string[] = [];
  for (const item of todos) {
    if (item.status === "completed" || item.status === "cancelled") {
      completed++;
    } else if (item.status === "in_progress") {
      inProgress++;
      pendingTitles.push(`${item.id}:${item.title}`);
    } else {
      pending++;
      pendingTitles.push(`${item.id}:${item.title}`);
    }
  }
  return {
    total: todos.length,
    completed,
    pending,
    inProgress,
    pendingTitles,
  };
}

export const getWorkspaceTodoSummary = loadWorkspaceTodoState;
export const getTodoCompletionSummary = loadWorkspaceTodoState;

export { todoTool } from "./manifest.js";

function formatTodoList(todos: TodoItem[]): string {
  if (todos.length === 0) return "📋 任务列表为空";
  const statusIcon: Record<TodoStatus, string> = {
    pending: "⬜",
    in_progress: "🔄",
    completed: "✅",
    cancelled: "🚫",
  };
  const lines = todos.map((t) => {
    const deps = t.dependsOn && t.dependsOn.length > 0 ? ` [依赖: ${t.dependsOn.join(", ")}]` : "";
    const criteria = t.acceptanceCriteria ? ` (验收: ${t.acceptanceCriteria})` : "";
    const evidence = t.verificationEvidence ? ` {证据: ${t.verificationEvidence}}` : "";
    return `${statusIcon[t.status] ?? "⬜"} [${t.id}] ${t.title} (${t.status})${deps}${criteria}${evidence}`;
  });
  return `📋 任务列表（共 ${todos.length} 项）：\n${lines.join("\n")}`;
}

function completedTodoCount(items: readonly TodoItem[]): number {
  let count = 0;
  for (const item of items) {
    if (item.status === "completed" || item.status === "cancelled") {
      count++;
    }
  }
  return count;
}

function todoStateFingerprint(items: readonly TodoItem[]): string {
  const canonical = items
    .map((t) => `${t.id}:${t.status}:${t.title}:${t.priority ?? ""}`)
    .join("\n");
  return `todo:${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

export async function runTodo(args: {
  action?: string;
  title?: string;
  content?: string;
  id?: string;
  status?: TodoStatus;
  priority?: TodoPriority;
  dependsOn?: string[];
  acceptanceCriteria?: string;
  verificationEvidence?: string;
  merge?: boolean;
  todos?: BatchTodoUpdate[];
  workspaceDir?: string;
  __qling_workspace_dir?: string;
}): Promise<ToolResult> {
  const workspaceDir = args.workspaceDir ?? args.__qling_workspace_dir;
  return enqueueFileOperation(resolveTodoFilePath(workspaceDir), () => {
    const todos = loadTodos(workspaceDir);
    const beforeFp = todoStateFingerprint(todos);
    const nowIso = new Date().toISOString();

    function commit(next: TodoItem[], output: string): ToolResult {
      const byId = new Map(next.map(item => [item.id, item]));
      const invalid = (reason: string) => toolError("TODO_DEPENDENCY_UNMET", reason, { category: "validation" });
      for (const item of next) {
        if (item.status !== "completed") continue;
        const unmet = TaskRunner.unmet(item, byId, ["completed", "cancelled"]);
        if (unmet.length) {
          return invalid(`Cannot mark todo #${item.id} as completed before dependencies are completed: ${unmet.join(", ")}`);
        }
      }
      try {
        new TaskGraph(next).visit(() => {});
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error));
      }
      saveTodos(next, workspaceDir);
      const stateFingerprint = todoStateFingerprint(next);
      return {
        tool_call_id: "", output,
        meta: { progress: {
          actionKind: "plan", stateFingerprint, stateChanged: beforeFp !== stateFingerprint,
          completedMilestones: completedTodoCount(next), entityKey: "todo:state",
        } },
      };
    }

    // Support Grok Build style batch `todos` array even when `action` is omitted or `"batch"`
    if (Array.isArray(args.todos)) {
      const seenIds = new Set<string>();
      for (const item of args.todos) {
        if (!item.id || !String(item.id).trim()) {
          return toolError("TODO_MISSING_ID", "Missing todo item id in batch update.", {
            category: "validation",
          });
        }
        const normId = String(item.id).trim();
        if (seenIds.has(normId)) {
          return toolError("TODO_DUPLICATE_ID", `Duplicate todo ID in batch update: ${normId}`, {
            category: "validation",
          });
        }
        seenIds.add(normId);
      }

      // Map updates preserve the position of existing rows and append new IDs in input order.
      const rows = new Map((args.merge === false ? [] : todos).map(item => [item.id, item]));
      for (const u of args.todos) {
        const id = String(u.id).trim();
        const existing = rows.get(id);
        rows.set(id, {
          ...existing,
          id,
          title: (u.title ?? u.content ?? "").trim() || existing?.title || id,
          status: u.status ?? existing?.status ?? "pending",
          priority: u.priority ?? (existing ? existing.priority : "medium"),
          ...(u.dependsOn ? { dependsOn: u.dependsOn } : {}),
          ...(u.acceptanceCriteria ? { acceptanceCriteria: u.acceptanceCriteria } : {}),
          ...(u.verificationEvidence ? { verificationEvidence: u.verificationEvidence } : {}),
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        });
      }
      const nextTodos = [...rows.values()];

      return commit(nextTodos, formatTodoList(nextTodos));
    }

    switch (args.action) {
      case "add": {
        const title = (args.title ?? args.content ?? "").trim();
        if (!title) {
          return toolError(
            "TODO_MISSING_TITLE",
            "Missing 'title' for todo add action. Provide a non-empty task title.",
            { category: "validation" }
          );
        }
        const nextNum =
          todos.reduce((max, t) => {
            const n = Number(t.id);
            return Number.isFinite(n) && n > max ? n : max;
          }, 0) + 1;
        const resolvedId = args.id?.trim() || String(nextNum);
        if (todos.some((t) => t.id === resolvedId)) {
          return toolError("TODO_DUPLICATE_ID", `Duplicate todo ID: ${resolvedId}`, {
            category: "validation",
          });
        }
        const newItem: TodoItem = {
          id: resolvedId,
          title,
          status: args.status ?? "pending",
          priority: args.priority ?? "medium",
          ...(args.dependsOn ? { dependsOn: args.dependsOn } : {}),
          ...(args.acceptanceCriteria ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        todos.push(newItem);
        return commit(todos, `✅ 已添加任务 #${newItem.id}: ${newItem.title}`);
      }

      case "list": {
        return {
          tool_call_id: "",
          output: formatTodoList(todos),
          meta: {
            progress: {
              actionKind: "observe",
              stateFingerprint: beforeFp,
              stateChanged: false,
              completedMilestones: completedTodoCount(todos),
              entityKey: "todo:list",
            },
          },
        };
      }

      case "done":
      case "cancel":
      case "update": {
        const status = args.action === "done" ? "completed" : args.action === "cancel" ? "cancelled" : args.status;
        if (!args.id || !status) {
          return toolError(
            "TODO_MISSING_UPDATE_FIELDS",
            "Missing 'id' or 'status' for todo update action.",
            { category: "validation" }
          );
        }
        const item = todos.find((t) => t.id === args.id);
        if (!item) {
          return toolError(
            "TODO_NOT_FOUND",
            `Todo #${args.id} was not found. Run todo with action='list' first.`,
            { category: "validation" }
          );
        }
        item.status = status;
        if (args.title) item.title = args.title.trim();
        if (args.priority) item.priority = args.priority;
        if (args.verificationEvidence) item.verificationEvidence = args.verificationEvidence;
        if (args.acceptanceCriteria) item.acceptanceCriteria = args.acceptanceCriteria;
        item.updatedAt = nowIso;
        return commit(todos, `✅ 任务 #${item.id} 状态已更新为: ${item.status}`);
      }

      case "remove": {
        if (!args.id) {
          return toolError("TODO_MISSING_ID", "Missing 'id' for todo remove action.", {
            category: "validation",
          });
        }
        const idx = todos.findIndex((t) => t.id === args.id);
        if (idx === -1) {
          return toolError(
            "TODO_NOT_FOUND",
            `Todo #${args.id} was not found. Run todo with action='list' first.`,
            { category: "validation" }
          );
        }
        const removed = todos.splice(idx, 1)[0]!;
        return commit(todos, `🗑️ 已删除任务 #${removed.id}: ${removed.title}`);
      }

      case "clear":
        return commit([], "🗑️ 已清空所有任务");

      default:
        return toolError("TODO_UNKNOWN_ACTION", `Unknown todo action '${String(args.action)}'.`, {
          category: "validation",
        });
    }
  });
}
