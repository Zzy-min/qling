import * as path from "node:path";

import { MemoryStore } from "../memory.js";
import type {
  DesktopMemoryEntrySummary,
  DesktopMemoryListResult,
  DesktopMemoryScope,
} from "./protocol.js";

/** Long entries are rejected rather than silently truncated: a memory edit must be intentional. */
const MAX_MEMORY_CONTENT_CHARS = 4000;
const DEFAULT_IMPORTANCE = 0.8;

async function openStore(stateDir: string, workspaceDir: string): Promise<MemoryStore> {
  // Same layout and scope split the agent runtime uses (`<stateDir>/memory/{workspace/<hash>,global}`),
  // so entries edited here are the ones the next run actually reads.
  const store = new MemoryStore(path.join(stateDir, "memory"), { workspaceDir });
  await store.init();
  return store;
}

function normalizeContent(content: unknown): string {
  const text = String(content ?? "").trim();
  if (!text) throw new Error("记忆内容不能为空");
  if (text.length > MAX_MEMORY_CONTENT_CHARS) {
    throw new Error(`记忆内容超过 ${MAX_MEMORY_CONTENT_CHARS} 字符上限`);
  }
  return text;
}

function normalizeScope(scope: unknown): DesktopMemoryScope {
  return scope === "global" ? "global" : "workspace";
}

function toView(entry: {
  id: string;
  content: string;
  source: string;
  importance: number;
  createdAt: number;
}, scope: DesktopMemoryScope): DesktopMemoryEntrySummary {
  return {
    id: entry.id,
    content: entry.content,
    source: entry.source,
    importance: entry.importance,
    createdAt: entry.createdAt,
    scope,
  };
}

export async function listDesktopMemoryEntries(
  stateDir: string,
  workspaceDir: string,
  limit = 200
): Promise<DesktopMemoryListResult> {
  const store = await openStore(stateDir, workspaceDir);
  const entries: DesktopMemoryEntrySummary[] = [
    ...store.exportPersisted().map((entry) => toView(entry, "workspace")),
    ...store.exportGlobalPersisted().map((entry) => toView(entry, "global")),
  ];
  entries.sort((a, b) => b.createdAt - a.createdAt);
  return {
    workspaceMemoryDir: store.getWorkspaceMemoryDir(),
    globalMemoryDir: store.getGlobalMemoryDir(),
    entries: entries.slice(0, Math.max(1, Math.min(500, limit))),
  };
}

export async function addDesktopMemoryEntry(
  stateDir: string,
  workspaceDir: string,
  input: { content: unknown; scope?: unknown; importance?: unknown }
): Promise<DesktopMemoryEntrySummary> {
  const content = normalizeContent(input.content);
  const scope = normalizeScope(input.scope);
  const importance =
    typeof input.importance === "number" && Number.isFinite(input.importance)
      ? Math.min(1, Math.max(0, input.importance))
      : DEFAULT_IMPORTANCE;
  const store = await openStore(stateDir, workspaceDir);
  store.add(content, "desktop", importance, scope);
  await store.saveToDisk();
  const entries = scope === "global" ? store.exportGlobalPersisted() : store.exportPersisted();
  const created = entries.find((entry) => entry.content === content);
  if (!created) throw new Error("记忆写入后未能读回，请检查本地记忆目录权限");
  return toView(created, scope);
}

export async function updateDesktopMemoryEntry(
  stateDir: string,
  workspaceDir: string,
  input: { id: unknown; content: unknown }
): Promise<DesktopMemoryEntrySummary> {
  const id = String(input.id ?? "").trim();
  if (!id) throw new Error("缺少记忆 ID");
  const content = normalizeContent(input.content);
  const store = await openStore(stateDir, workspaceDir);
  // The UI does not always know the scope, so try both and report the one that changed.
  for (const scope of ["workspace", "global"] as const) {
    if (!store.update(id, { content }, scope)) continue;
    await store.saveToDisk();
    const entries = scope === "global" ? store.exportGlobalPersisted() : store.exportPersisted();
    const updated = entries.find((entry) => entry.id === id);
    if (!updated) throw new Error(`记忆 ${id} 已更新但未能读回`);
    return toView(updated, scope);
  }
  throw new Error(`未找到记忆 ID: ${id}`);
}

export async function deleteDesktopMemoryEntry(
  stateDir: string,
  workspaceDir: string,
  input: { id: unknown }
): Promise<{ id: string; scope: DesktopMemoryScope }> {
  const id = String(input.id ?? "").trim();
  if (!id) throw new Error("缺少记忆 ID");
  const store = await openStore(stateDir, workspaceDir);
  for (const scope of ["workspace", "global"] as const) {
    if (!store.remove(id, scope)) continue;
    await store.saveToDisk();
    return { id, scope };
  }
  throw new Error(`未找到记忆 ID: ${id}`);
}
