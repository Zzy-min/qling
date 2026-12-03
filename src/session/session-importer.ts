// ============================================================
// Phase E2: 跨工具断点接力（导入 Claude Code / Codex 会话历史并切换高性价比模型续跑）
// ============================================================

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Message } from "../types.js";
import { SessionRegistry, type SavedSessionSnapshot } from "./session-registry.js";
import { buildSessionSnapshot } from "./session-persistence.js";

export type ExternalSessionSource = "claude-code" | "codex";

export interface ImportedSessionResult {
  source: ExternalSessionSource;
  sessionId: string;
  name: string;
  importedMessages: number;
  targetModel: string;
  snapshotPath: string;
  resumeCommand: string;
}

function extractTextContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
          if (rec.type === "tool_use") return `[tool_use:${String(rec.name ?? "tool")}]`;
          if (rec.type === "tool_result") return `[tool_result:${String(rec.tool_use_id ?? "")}]`;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).text === "string") {
    return String((raw as Record<string, unknown>).text);
  }
  return "";
}

export function parseClaudeCodeTranscript(rawText: string): Message[] {
  const messages: Message[] = [];
  for (const line of String(rawText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const nested = (obj.message && typeof obj.message === "object" ? obj.message : obj) as Record<
      string,
      unknown
    >;
    const roleRaw = String(nested.role ?? obj.type ?? "").toLowerCase();
    if (roleRaw !== "user" && roleRaw !== "assistant") continue;
    const content = extractTextContent(nested.content ?? obj.content);
    if (!content.trim()) continue;
    messages.push({ role: roleRaw, content });
  }
  return messages;
}

export function parseCodexSession(rawText: string): Message[] {
  const messages: Message[] = [];
  const trimmedAll = String(rawText ?? "").trim();
  if (!trimmedAll) return messages;

  const processItem = (obj: Record<string, unknown>) => {
    const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : obj) as Record<
      string,
      unknown
    >;
    const roleRaw = String(payload.role ?? obj.role ?? "").toLowerCase();
    if (roleRaw === "user" || roleRaw === "assistant") {
      const content = extractTextContent(payload.content ?? obj.content ?? payload.text);
      if (content.trim()) messages.push({ role: roleRaw, content });
    }
  };

  if (trimmedAll.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmedAll) as unknown[];
      for (const item of arr) {
        if (item && typeof item === "object") processItem(item as Record<string, unknown>);
      }
      return messages;
    } catch {
      // fall through to JSONL
    }
  }

  for (const line of trimmedAll.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      processItem(obj);
    } catch {
      // skip invalid line
    }
  }
  return messages;
}

export async function importExternalSession(options: {
  source: ExternalSessionSource;
  filePath: string;
  stateDir: string;
  workspaceDir?: string;
  targetModel?: string;
  name?: string;
}): Promise<ImportedSessionResult> {
  const raw = await fs.readFile(path.resolve(options.filePath), "utf8");
  const parsed =
    options.source === "claude-code" ? parseClaudeCodeTranscript(raw) : parseCodexSession(raw);
  if (parsed.length === 0) {
    throw new Error(`No importable user/assistant messages found in ${options.filePath}`);
  }

  const targetModel = options.targetModel?.trim() || "deepseek-v4.1-flash";
  const sessionId = `imported-${options.source}-${Date.now().toString(36)}`;
  const saveName = options.name?.trim() || sessionId;
  const userTurns = parsed.filter((m) => m.role === "user").length;
  const handoffNotice: Message = {
    role: "user",
    content: `[SESSION_HANDOFF source=${options.source} targetModel=${targetModel}] 已从 ${options.source} 导入 ${parsed.length} 条历史消息；请接续未完成任务。`,
  };

  const registry = new SessionRegistry({ stateDir: options.stateDir });
  const base = buildSessionSnapshot(saveName, {
    sessionId,
    sessionCreatedAt: new Date().toISOString(),
    messages: [...parsed, handoffNotice],
    turnCount: Math.max(1, userTurns),
    sessionTokens: 0,
    compactionCount: 0,
    workspaceDir: options.workspaceDir ?? process.cwd(),
    activeRun: null,
    recoveryState: null,
  });
  const snapshotPath = await registry.save(base as Omit<SavedSessionSnapshot, "version">);

  return {
    source: options.source,
    sessionId,
    name: saveName,
    importedMessages: parsed.length,
    targetModel,
    snapshotPath,
    resumeCommand: `qling --resume ${saveName} --model ${targetModel}`,
  };
}
