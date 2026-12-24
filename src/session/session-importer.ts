// ============================================================
// Phase E2 / Wave 10.1: 跨工具断点接力
// 正确区分用户消息、助手消息、工具调用与工具结果；记录损坏/跳过记录且不继承外部审批授权。
// ============================================================

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Message, RawToolCall } from "../types.js";
import { SessionRegistry, type SavedSessionSnapshot } from "./session-registry.js";
import { buildSessionSnapshot } from "./session-persistence.js";

export type ExternalSessionSource = "claude-code" | "codex";

export interface SessionImportReport {
  source: ExternalSessionSource;
  totalRecords: number;
  importedMessages: number;
  skippedRecords: number;
  corruptedRecords: number;
  unsupportedTypes: Record<string, number>;
  toolCalls: number;
  toolResults: number;
  warnings: string[];
  recoveryLevel: "conversation" | "partial" | "full";
  inheritedApprovals: false;
}

export interface DetailedSessionParseResult {
  messages: Message[];
  report: SessionImportReport;
}

export interface ImportedSessionResult {
  source: ExternalSessionSource;
  sessionId: string;
  name: string;
  importedMessages: number;
  targetModel: string;
  snapshotPath: string;
  resumeCommand: string;
  report: SessionImportReport;
}

const MAX_DETAILED_WARNINGS = 10;
const APPROVAL_HINT_RE = /approval|permission|grant|allow_always|auto_approve/i;

function createEmptyReport(source: ExternalSessionSource): SessionImportReport {
  return {
    source,
    totalRecords: 0,
    importedMessages: 0,
    skippedRecords: 0,
    corruptedRecords: 0,
    unsupportedTypes: {},
    toolCalls: 0,
    toolResults: 0,
    warnings: [],
    recoveryLevel: "conversation",
    inheritedApprovals: false,
  };
}

function recordUnsupported(report: SessionImportReport, typeName: string): void {
  const key = typeName.trim() || "unknown";
  report.unsupportedTypes[key] = (report.unsupportedTypes[key] ?? 0) + 1;
}

function pushWarning(
  report: SessionImportReport,
  message: string,
  state: { suppressed: number },
): void {
  if (report.warnings.length < MAX_DETAILED_WARNINGS) {
    report.warnings.push(message);
  } else {
    state.suppressed += 1;
  }
}

function finalizeReport(
  report: SessionImportReport,
  messages: Message[],
  state: { suppressed: number; sawApprovalHint: boolean },
): DetailedSessionParseResult {
  report.importedMessages = messages.length;
  if (state.sawApprovalHint) {
    report.warnings.push("External session approval/permission records were skipped and NOT inherited.");
  }
  if (state.suppressed > 0) {
    report.warnings.push(`...and ${state.suppressed} additional warnings omitted.`);
  }
  return { messages, report };
}

function stringifyToolContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) {
    const parts = raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.output === "string") return rec.output;
          return JSON.stringify(rec);
        }
        return "";
      })
      .filter(Boolean);
    return parts.join("\n");
  }
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw);
    } catch {
      return "[unserializable tool output]";
    }
  }
  return String(raw);
}

function stringifyToolArgs(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === null || raw === undefined) return "{}";
  try {
    return JSON.stringify(raw);
  } catch {
    return "{}";
  }
}

function parseRecordObject(rawText: string, index: number, report: SessionImportReport, state: { suppressed: number }): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    report.corruptedRecords += 1;
    report.skippedRecords += 1;
    pushWarning(report, `Record #${index + 1}: invalid JSON skipped.`, state);
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    report.corruptedRecords += 1;
    report.skippedRecords += 1;
    pushWarning(report, `Record #${index + 1}: non-object JSON record skipped.`, state);
    return null;
  }
  return parsed as Record<string, unknown>;
}

function appendUserContentParts(
  content: unknown,
  messages: Message[],
  report: SessionImportReport,
  state: { suppressed: number; sawApprovalHint: boolean },
  recordIndex: number,
  fallbackToolCallId: string,
): boolean {
  if (typeof content === "string") {
    if (!content.trim()) return false;
    messages.push({ role: "user", content });
    return true;
  }
  if (Array.isArray(content)) {
    const userTextParts: string[] = [];
    let emitted = false;
    let toolIdx = 0;
    for (const part of content) {
      if (typeof part === "string") {
        if (part.trim()) userTextParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const partType = String(rec.type ?? "").toLowerCase();
      if (APPROVAL_HINT_RE.test(partType)) {
        state.sawApprovalHint = true;
        recordUnsupported(report, partType);
        continue;
      }
      // Check structured tool_result BEFORE reading any generic string/content field
      if (partType === "tool_result") {
        toolIdx += 1;
        const callId = String(rec.tool_use_id ?? rec.call_id ?? rec.id ?? `${fallbackToolCallId}-${toolIdx}`).trim()
          || `${fallbackToolCallId}-${toolIdx}`;
        const toolText = stringifyToolContent(rec.content ?? rec.output ?? rec.text);
        messages.push({ role: "tool", tool_call_id: callId, content: toolText });
        report.toolResults += 1;
        emitted = true;
        continue;
      }
      if (partType === "text" || partType === "input_text") {
        const text = typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
        if (text.trim()) userTextParts.push(text);
        continue;
      }
      if (partType) {
        recordUnsupported(report, partType);
        pushWarning(report, `Record #${recordIndex + 1}: unsupported user content block "${partType}" skipped.`, state);
      } else if (typeof rec.text === "string" && rec.text.trim()) {
        userTextParts.push(rec.text);
      } else {
        recordUnsupported(report, "unknown_user_block");
      }
    }
    if (userTextParts.length > 0) {
      messages.push({ role: "user", content: userTextParts.join("\n") });
      emitted = true;
    }
    return emitted;
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (String(rec.type ?? "").toLowerCase() === "tool_result") {
      const callId = String(rec.tool_use_id ?? rec.call_id ?? rec.id ?? fallbackToolCallId).trim() || fallbackToolCallId;
      messages.push({ role: "tool", tool_call_id: callId, content: stringifyToolContent(rec.content ?? rec.output ?? rec.text) });
      report.toolResults += 1;
      return true;
    }
    if (typeof rec.text === "string" && rec.text.trim()) {
      messages.push({ role: "user", content: rec.text });
      return true;
    }
  }
  return false;
}

function appendAssistantContentParts(
  content: unknown,
  explicitToolCalls: unknown,
  messages: Message[],
  report: SessionImportReport,
  state: { suppressed: number; sawApprovalHint: boolean },
  recordIndex: number,
  fallbackIdPrefix: string,
): boolean {
  const textParts: string[] = [];
  const toolCalls: RawToolCall[] = [];
  let tcIdx = 0;

  if (typeof content === "string") {
    if (content.trim()) textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        if (part.trim()) textParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const partType = String(rec.type ?? "").toLowerCase();
      if (APPROVAL_HINT_RE.test(partType)) {
        state.sawApprovalHint = true;
        recordUnsupported(report, partType);
        continue;
      }
      if (partType === "tool_use" || partType === "function_call") {
        tcIdx += 1;
        const id = String(rec.id ?? rec.call_id ?? `${fallbackIdPrefix}-call-${tcIdx}`).trim() || `${fallbackIdPrefix}-call-${tcIdx}`;
        const name = String(rec.name ?? "tool").trim() || "tool";
        const args = stringifyToolArgs(rec.input ?? rec.arguments ?? {});
        toolCalls.push({ id, type: "function", function: { name, arguments: args } });
        report.toolCalls += 1;
        continue;
      }
      if (partType === "text" || partType === "output_text") {
        const text = typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
        if (text.trim()) textParts.push(text);
        continue;
      }
      if (partType === "thinking" || partType === "redacted_thinking") {
        recordUnsupported(report, partType);
        continue;
      }
      if (partType) {
        recordUnsupported(report, partType);
        pushWarning(report, `Record #${recordIndex + 1}: unsupported assistant content block "${partType}" skipped.`, state);
      } else if (typeof rec.text === "string" && rec.text.trim()) {
        textParts.push(rec.text);
      }
    }
  } else if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text.trim()) textParts.push(rec.text);
  }

  if (Array.isArray(explicitToolCalls)) {
    for (const tc of explicitToolCalls) {
      if (!tc || typeof tc !== "object") continue;
      const rec = tc as Record<string, unknown>;
      const fn = (rec.function && typeof rec.function === "object" ? rec.function : rec) as Record<string, unknown>;
      const name = String(fn.name ?? rec.name ?? "tool").trim() || "tool";
      tcIdx += 1;
      const id = String(rec.id ?? rec.call_id ?? `${fallbackIdPrefix}-call-${tcIdx}`).trim() || `${fallbackIdPrefix}-call-${tcIdx}`;
      toolCalls.push({ id, type: "function", function: { name, arguments: stringifyToolArgs(fn.arguments ?? rec.input ?? {}) } });
      report.toolCalls += 1;
    }
  }

  if (textParts.length === 0 && toolCalls.length === 0) return false;
  messages.push({
    role: "assistant",
    content: textParts.join("\n"),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  });
  return true;
}

export function parseClaudeCodeTranscriptDetailed(rawText: string): DetailedSessionParseResult {
  const messages: Message[] = [];
  const report = createEmptyReport("claude-code");
  const state = { suppressed: 0, sawApprovalHint: false };

  const lines = String(rawText ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    report.totalRecords += 1;

    const obj = parseRecordObject(trimmed, i, report, state);
    if (!obj) continue;

    const topType = String(obj.type ?? "").toLowerCase();
    if (APPROVAL_HINT_RE.test(topType) || obj.permissionMode || obj.approvals) {
      state.sawApprovalHint = true;
    }

    const nested = (obj.message && typeof obj.message === "object" ? obj.message : obj) as Record<string, unknown>;
    const roleRaw = String(nested.role ?? topType).toLowerCase();

    if (roleRaw === "tool") {
      const callId = String(nested.tool_call_id ?? obj.tool_call_id ?? nested.tool_use_id ?? `claude-tool-${i + 1}`);
      messages.push({ role: "tool", tool_call_id: callId, content: stringifyToolContent(nested.content ?? obj.content) });
      report.toolResults += 1;
      continue;
    }

    if (roleRaw === "user") {
      const ok = appendUserContentParts(nested.content ?? obj.content, messages, report, state, i, `claude-tool-${i + 1}`);
      if (!ok) {
        report.skippedRecords += 1;
        recordUnsupported(report, topType || "empty_user");
      }
      continue;
    }

    if (roleRaw === "assistant") {
      const ok = appendAssistantContentParts(
        nested.content ?? obj.content,
        nested.tool_calls ?? obj.tool_calls,
        messages,
        report,
        state,
        i,
        `claude-${i + 1}`,
      );
      if (!ok) {
        report.skippedRecords += 1;
        recordUnsupported(report, topType || "empty_assistant");
      }
      continue;
    }

    report.skippedRecords += 1;
    recordUnsupported(report, roleRaw || topType || "unknown");
  }

  return finalizeReport(report, messages, state);
}

export function parseClaudeCodeTranscript(rawText: string): Message[] {
  return parseClaudeCodeTranscriptDetailed(rawText).messages;
}

export function parseCodexSessionDetailed(rawText: string): DetailedSessionParseResult {
  const messages: Message[] = [];
  const report = createEmptyReport("codex");
  const state = { suppressed: 0, sawApprovalHint: false };
  const trimmedAll = String(rawText ?? "").trim();
  if (!trimmedAll) return finalizeReport(report, messages, state);

  const processItem = (obj: Record<string, unknown>, index: number) => {
    const topType = String(obj.type ?? "").toLowerCase();
    const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : obj) as Record<string, unknown>;
    const payloadType = String(payload.type ?? topType).toLowerCase();

    if (APPROVAL_HINT_RE.test(topType) || APPROVAL_HINT_RE.test(payloadType) || payload.approval_policy || obj.approval_policy) {
      state.sawApprovalHint = true;
    }

    if (payloadType === "function_call" || payloadType === "tool_use") {
      const id = String(payload.call_id ?? payload.id ?? obj.call_id ?? `codex-call-${index + 1}`);
      const name = String(payload.name ?? obj.name ?? "tool").trim() || "tool";
      const args = stringifyToolArgs(payload.arguments ?? payload.input ?? obj.arguments ?? {});
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
      });
      report.toolCalls += 1;
      return;
    }

    if (payloadType === "function_call_output" || payloadType === "tool_result") {
      const id = String(payload.call_id ?? payload.tool_use_id ?? payload.id ?? `codex-tool-${index + 1}`);
      const out = stringifyToolContent(payload.output ?? payload.content ?? obj.output ?? obj.content);
      messages.push({ role: "tool", tool_call_id: id, content: out });
      report.toolResults += 1;
      return;
    }

    const roleRaw = String(payload.role ?? obj.role ?? "").toLowerCase();
    if (roleRaw === "tool") {
      const id = String(payload.tool_call_id ?? payload.call_id ?? `codex-tool-${index + 1}`);
      messages.push({ role: "tool", tool_call_id: id, content: stringifyToolContent(payload.content ?? payload.output ?? obj.content) });
      report.toolResults += 1;
      return;
    }

    if (roleRaw === "user") {
      const ok = appendUserContentParts(
        payload.content ?? obj.content ?? payload.text,
        messages,
        report,
        state,
        index,
        `codex-tool-${index + 1}`,
      );
      if (!ok) {
        report.skippedRecords += 1;
        recordUnsupported(report, payloadType || "empty_user");
      }
      return;
    }

    if (roleRaw === "assistant") {
      const ok = appendAssistantContentParts(
        payload.content ?? obj.content ?? payload.text,
        payload.tool_calls ?? obj.tool_calls,
        messages,
        report,
        state,
        index,
        `codex-${index + 1}`,
      );
      if (!ok) {
        report.skippedRecords += 1;
        recordUnsupported(report, payloadType || "empty_assistant");
      }
      return;
    }

    report.skippedRecords += 1;
    recordUnsupported(report, payloadType || roleRaw || topType || "unknown");
  };

  if (trimmedAll.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmedAll) as unknown;
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i++) {
          report.totalRecords += 1;
          const item = arr[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            report.corruptedRecords += 1;
            report.skippedRecords += 1;
            pushWarning(report, `Record #${i + 1}: non-object array item skipped.`, state);
            continue;
          }
          processItem(item as Record<string, unknown>, i);
        }
        return finalizeReport(report, messages, state);
      }
    } catch {
      // fall through to JSONL
    }
  }

  const lines = trimmedAll.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    report.totalRecords += 1;
    const obj = parseRecordObject(t, i, report, state);
    if (!obj) continue;
    processItem(obj, i);
  }
  return finalizeReport(report, messages, state);
}

export function parseCodexSession(rawText: string): Message[] {
  return parseCodexSessionDetailed(rawText).messages;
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
  const detailed =
    options.source === "claude-code" ? parseClaudeCodeTranscriptDetailed(raw) : parseCodexSessionDetailed(raw);
  const parsed = detailed.messages;
  const report = detailed.report;
  report.recoveryLevel = "conversation";
  report.inheritedApprovals = false;

  if (parsed.length === 0) {
    throw new Error(`No importable messages found in ${options.filePath} (skipped=${report.skippedRecords}, corrupted=${report.corruptedRecords})`);
  }

  const targetModel = options.targetModel?.trim() || "deepseek-v4.1-flash";
  const sessionId = `imported-${options.source}-${Date.now().toString(36)}`;
  const saveName = options.name?.trim() || sessionId;
  const userTurns = parsed.filter((m) => m.role === "user").length;
  const skippedPart =
    report.skippedRecords > 0
      ? `另有 ${report.skippedRecords} 条记录无法解析或不受支持（损坏 ${report.corruptedRecords} 条）。`
      : "";
  const handoffNotice: Message = {
    role: "user",
    content:
      `[SESSION_HANDOFF source=${options.source} targetModel=${targetModel} recoveryLevel=${report.recoveryLevel}] ` +
      `已从 ${options.source} 导入 ${parsed.length} 条消息（${report.toolCalls} 次工具调用、${report.toolResults} 条工具结果）。` +
      skippedPart +
      `仅恢复对话历史，原任务执行状态与审批授权未继承。`,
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
    report,
  };
}
