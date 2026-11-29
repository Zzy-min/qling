// ============================================================
// Qling Desktop — Approval & Event Channel
// Bridges AgentLoop's ApprovalGate directly to the Desktop GUI without bypassing Guard.
// ============================================================

import { appendFile, mkdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import type { Channel } from "../channels/types.js";
import type { ApprovalRequest, ApprovalResponse } from "../types.js";
import type { DesktopApprovalItem } from "./protocol.js";

const HIGH_RISK_TOOLS = new Set([
  "bash",
  "delete",
  "remove",
  "computer_use",
  "browser_act",
]);

const MEDIUM_RISK_TOOLS = new Set([
  "write",
  "patch",
  "patch_anchored",
  "http_fetch",
  "web_fetch",
  "bg_kill",
  "bg_reconcile",
]);

export function summarizeToolArguments(
  toolName: string,
  args: Record<string, unknown> | undefined
): string {
  const safeArgs = args ?? {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(safeArgs)) {
    if (key.startsWith("__qling_")) continue;
    clean[key] = value;
  }
  switch (toolName) {
    case "bash": {
      const cmd = clean.cmd ?? clean.command ?? clean._ ?? "";
      return String(cmd).slice(0, 180);
    }
    case "read":
    case "write":
    case "patch":
    case "patch_anchored": {
      const target = clean.path ?? clean.file ?? "";
      return String(target).slice(0, 180);
    }
    case "grep":
    case "glob": {
      const pat = clean.pattern ?? clean.query ?? "";
      const dir = clean.path ?? "";
      return dir ? `${pat} (${dir})`.slice(0, 180) : String(pat).slice(0, 180);
    }
    default: {
      const entries = Object.entries(clean);
      if (entries.length === 0) return "(无参数)";
      const text = entries
        .map(([k, v]) => {
          const rendered = typeof v === "string" ? v : JSON.stringify(v);
          return `${k}=${String(rendered ?? "").slice(0, 64)}`;
        })
        .join(", ");
      return text.slice(0, 180);
    }
  }
}

export function classifyToolRisk(
  toolName: string,
  args: Record<string, unknown> | undefined,
  reason: string
): "high" | "medium" | "low" {
  const lowerTool = toolName.toLowerCase();
  const cmdText = String(args?.cmd ?? args?.command ?? "").toLowerCase();
  if (
    HIGH_RISK_TOOLS.has(lowerTool) ||
    /\b(rm\s+-rf|del\s+\/|format\b|git\s+push|git\s+reset\s+--hard|curl\b.*-d|Invoke-RestMethod|Remove-Item)\b/i.test(cmdText) ||
    /高风险|危险|delete|overwrite|external|command/i.test(reason)
  ) {
    return "high";
  }
  if (MEDIUM_RISK_TOOLS.has(lowerTool) || lowerTool.startsWith("mcp__")) {
    return "medium";
  }
  return "low";
}

export function sanitizeApprovalArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (key.startsWith("__qling_")) continue;
    if (typeof value === "string" && value.length > 2000) {
      out[key] = value.slice(0, 2000) + `… [已截断，共 ${value.length} 字符]`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class DesktopApprovalBroker {
  private readonly pending = new Map<
    string,
    {
      item: DesktopApprovalItem;
      resolve: (response: ApprovalResponse) => void;
    }
  >();
  private readonly auditEntries: DesktopApprovalItem[] = [];
  private readonly auditFile: string;

  constructor(
    stateDir: string,
    private readonly onRequested: (item: DesktopApprovalItem) => void,
    private readonly onResolved: (item: DesktopApprovalItem) => void
  ) {
    this.auditFile = path.join(stateDir, "desktop-approval-audit.jsonl");
  }

  async loadAuditHistory(limit = 100): Promise<DesktopApprovalItem[]> {
    try {
      const raw = await readFile(this.auditFile, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-limit);
      const parsed: DesktopApprovalItem[] = [];
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line) as DesktopApprovalItem);
        } catch {
          // ignore corrupted line
        }
      }
      return parsed.reverse();
    } catch {
      return [...this.auditEntries].reverse();
    }
  }

  listPending(sessionId?: string): DesktopApprovalItem[] {
    const all = Array.from(this.pending.values()).map((entry) => ({ ...entry.item }));
    return sessionId ? all.filter((item) => item.sessionId === sessionId) : all;
  }

  request(
    sessionId: string,
    runId: string | null,
    req: ApprovalRequest
  ): Promise<ApprovalResponse> {
    const cleanArgs = sanitizeApprovalArgs(req.arguments);
    const item: DesktopApprovalItem = {
      requestId: req.id,
      sessionId,
      runId,
      toolName: req.toolName,
      arguments: cleanArgs,
      argSummary: summarizeToolArguments(req.toolName, cleanArgs),
      reason: req.reason || "该工具执行前需要人工授权确认",
      riskLevel: classifyToolRisk(req.toolName, cleanArgs, req.reason || ""),
      timestamp: req.timestamp || Date.now(),
      status: "pending",
    };

    return new Promise<ApprovalResponse>((resolve) => {
      this.pending.set(req.id, { item, resolve });
      this.onRequested({ ...item });
    });
  }

  resolve(requestId: string, decision: "allow" | "deny"): DesktopApprovalItem | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    this.pending.delete(requestId);
    const resolvedAt = Date.now();
    const updated: DesktopApprovalItem = {
      ...entry.item,
      status: decision === "allow" ? "allowed" : "denied",
      resolvedAt,
    };
    this.auditEntries.push(updated);
    if (this.auditEntries.length > 200) {
      this.auditEntries.splice(0, this.auditEntries.length - 200);
    }
    void this.appendAudit(updated);
    this.onResolved(updated);
    entry.resolve({
      requestId,
      decision,
      timestamp: resolvedAt,
    });
    return updated;
  }

  denyAllForSession(sessionId: string): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.item.sessionId === sessionId) {
        this.resolve(id, "deny");
      }
    }
  }

  private async appendAudit(item: DesktopApprovalItem): Promise<void> {
    try {
      await mkdir(path.dirname(this.auditFile), { recursive: true });
      await appendFile(this.auditFile, JSON.stringify(item) + "\n", "utf8");
    } catch {
      // non-fatal audit write failure
    }
  }
}

export class DesktopChannel implements Channel {
  readonly name = "desktop-gui";

  constructor(
    private readonly getSessionId: () => string,
    private readonly getRunId: () => string | null,
    private readonly broker: DesktopApprovalBroker
  ) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async sendText(_text: string): Promise<void> {}
  async sendToolStart(_toolName: string, _args: Record<string, unknown>): Promise<void> {}
  async sendToolResult(_toolName: string, _output: string, _isError: boolean): Promise<void> {}
  async sendError(_text: string): Promise<void> {}
  onUserMessage(_handler: (msg: string) => Promise<void>): void {}

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    return this.broker.request(this.getSessionId(), this.getRunId(), request);
  }
}
