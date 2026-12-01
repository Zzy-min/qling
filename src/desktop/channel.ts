// ============================================================
// Qling Desktop — Approval & Event Channel
// Bridges AgentLoop's ApprovalGate directly to the Desktop GUI without bypassing Guard.
// ============================================================

import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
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
      /** Expiry mirroring ApprovalGate's auto-deny, so a stale card never stays actionable. */
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly auditEntries: DesktopApprovalItem[] = [];
  private readonly auditFile: string;

  /** Kept in step with ApprovalGate's default so both sides expire together. */
  private readonly requestTimeoutMs: number;

  constructor(
    stateDir: string,
    private readonly onRequested: (item: DesktopApprovalItem) => void,
    private readonly onResolved: (item: DesktopApprovalItem) => void,
    requestTimeoutMs = 300_000
  ) {
    this.auditFile = path.join(stateDir, "desktop-approval-audit.jsonl");
    this.requestTimeoutMs = requestTimeoutMs;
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
      // ApprovalGate auto-denies after its own timeout and drops the request, leaving this promise
      // unresolved. Mirror that here so no stale, still-clickable card survives the deadline.
      const timer = setTimeout(() => {
        const entry = this.pending.get(req.id);
        if (!entry) return;
        this.pending.delete(req.id);
        const expiredAt = Date.now();
        const expired: DesktopApprovalItem = { ...entry.item, status: "denied", resolvedAt: expiredAt };
        this.recordAudit(expired);
        this.onResolved(expired);
        entry.resolve({ requestId: req.id, decision: "deny", timestamp: expiredAt });
      }, this.requestTimeoutMs);

      this.pending.set(req.id, { item, resolve, timer });
      this.onRequested({ ...item });
    });
  }

  /** Records an item in the in-memory audit ring and persists it. */
  private recordAudit(item: DesktopApprovalItem): void {
    this.auditEntries.push(item);
    if (this.auditEntries.length > 200) {
      this.auditEntries.splice(0, this.auditEntries.length - 200);
    }
    void this.appendAudit(item);
  }

  resolve(requestId: string, decision: "allow" | "deny"): DesktopApprovalItem | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const resolvedAt = Date.now();
    const updated: DesktopApprovalItem = {
      ...entry.item,
      status: decision === "allow" ? "allowed" : "denied",
      resolvedAt,
    };
    this.recordAudit(updated);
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
      // Arguments can carry tokens or keys; never persist them verbatim, and keep the file private
      // so other local accounts cannot read an approved command's secrets.
      const redacted: DesktopApprovalItem = {
        ...item,
        arguments: redactApprovalSecrets(item.arguments) as Record<string, unknown>,
        // argSummary is derived from the raw arguments, so it leaks the same secrets.
        argSummary:
          typeof item.argSummary === "string"
            ? (redactApprovalSecrets(item.argSummary) as string)
            : item.argSummary,
      };
      await appendFile(this.auditFile, JSON.stringify(redacted) + "\n", { encoding: "utf8", mode: 0o600 });
      // appendFile only applies `mode` when it creates the file; tighten a pre-existing one too.
      await chmod(this.auditFile, 0o600).catch(() => {});
    } catch {
      // non-fatal audit write failure
    }
  }
}

const SECRET_KEY_RE =
  /(api[-_]?key|secret|token|password|passwd|pwd|credential|authorization|bearer|cookie|session[-_]?id|private[-_]?key)/i;

/** Replaces secret-looking argument values so the audit trail never becomes a credential leak. */
function redactApprovalSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[REDACTED_DEPTH]";
  if (typeof value === "string") {
    // Catch bare credentials embedded in free-form values (CLI flags, headers, URLs).
    return /(?:sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}/.test(value)
      ? value.replace(/(?:sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}/g, "[REDACTED]")
      : value;
  }
  if (Array.isArray(value)) return value.map((v) => redactApprovalSecrets(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactApprovalSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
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
