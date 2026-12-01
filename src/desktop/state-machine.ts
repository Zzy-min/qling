// ============================================================
// Qling GUI 4.0 — Explicit 9-State Agent Execution State Machine
// Single source of truth for legal transitions, user controls,
// and sanitized diagnostic export redaction.
// ============================================================

import type { DesktopTimelineStatus } from "./protocol.js";

export type CanonicalAgentState =
  | "Idle"
  | "Planning"
  | "Running"
  | "WaitingApproval"
  | "Paused"
  | "Recovering"
  | "Completed"
  | "Failed"
  | "Cancelled";

export const CANONICAL_AGENT_STATES: readonly CanonicalAgentState[] = [
  "Idle",
  "Planning",
  "Running",
  "WaitingApproval",
  "Paused",
  "Recovering",
  "Completed",
  "Failed",
  "Cancelled",
] as const;

export const LEGAL_STATE_TRANSITIONS: Readonly<Record<CanonicalAgentState, readonly CanonicalAgentState[]>> = {
  Idle: ["Planning", "Running"],
  Planning: ["Running", "WaitingApproval", "Paused", "Failed", "Cancelled"],
  Running: ["Planning", "WaitingApproval", "Paused", "Recovering", "Completed", "Failed", "Cancelled"],
  WaitingApproval: ["Running", "Paused", "Recovering", "Failed", "Cancelled"],
  Paused: ["Running", "Planning", "Recovering", "Cancelled"],
  Recovering: ["Planning", "Running", "WaitingApproval", "Paused", "Completed", "Failed", "Cancelled"],
  Completed: ["Idle", "Planning", "Running"],
  Failed: ["Idle", "Recovering", "Planning", "Running"],
  Cancelled: ["Idle", "Planning", "Running"],
};

export interface StateControlPermissions {
  canSend: boolean;
  canCancel: boolean;
  canPause: boolean;
  canResume: boolean;
  canApprove: boolean;
  canRetry: boolean;
}

export function mapDesktopStatusToCanonicalState(
  status: DesktopTimelineStatus | "idle" | undefined
): CanonicalAgentState {
  switch (status) {
    case "planning":
      return "Planning";
    case "running":
    case "queued":
      return "Running";
    case "awaiting_approval":
      return "WaitingApproval";
    case "paused":
      return "Paused";
    case "retrying":
      return "Recovering";
    case "succeeded":
      return "Completed";
    case "failed":
      return "Failed";
    case "canceled":
      return "Cancelled";
    case "idle":
    default:
      return "Idle";
  }
}

export function canTransitionState(from: CanonicalAgentState, to: CanonicalAgentState): boolean {
  if (from === to) return true;
  return LEGAL_STATE_TRANSITIONS[from].includes(to);
}

export function transitionAgentState(
  from: CanonicalAgentState,
  to: CanonicalAgentState,
  reason = ""
): { ok: true; state: CanonicalAgentState } | { ok: false; state: CanonicalAgentState; error: string } {
  if (canTransitionState(from, to)) {
    return { ok: true, state: to };
  }
  return {
    ok: false,
    state: from,
    error: `Illegal agent state transition: ${from} -> ${to}${reason ? ` (${reason})` : ""}`,
  };
}

export function getAllowedStateControls(state: CanonicalAgentState): StateControlPermissions {
  return {
    canSend: state === "Idle" || state === "Completed" || state === "Failed" || state === "Cancelled",
    canCancel:
      state === "Planning" ||
      state === "Running" ||
      state === "WaitingApproval" ||
      state === "Paused" ||
      state === "Recovering",
    canPause: state === "Planning" || state === "Running" || state === "Recovering",
    canResume: state === "Paused",
    canApprove: state === "WaitingApproval",
    canRetry: state === "Failed" || state === "Cancelled" || state === "Completed",
  };
}

const SECRET_VALUE_PATTERN = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{10,}|xai-[A-Za-z0-9_-]{8,})\b/g;
const SENSITIVE_KEY_PATTERN = /(api[_-]?key|secret|token|password|authorization|cookie|credential)/i;

/** Deeply redacts sensitive keys and secret-like token values for safe diagnostic export. */
export function sanitizeDiagnosticPayload<T>(input: T, depth = 0): T {
  if (depth > 8 || input === null || input === undefined) return input;
  if (typeof input === "string") {
    return input.replace(SECRET_VALUE_PATTERN, "[REDACTED]") as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeDiagnosticPayload(item, depth + 1)) as unknown as T;
  }
  if (typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeDiagnosticPayload(v, depth + 1);
      }
    }
    return out as T;
  }
  return input;
}
