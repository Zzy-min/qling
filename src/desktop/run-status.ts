import type { DesktopTimelineStatus } from "./protocol.js";
import {
  mapDesktopStatusToCanonicalState,
  transitionAgentState,
  type CanonicalAgentState,
} from "./state-machine.js";

export type DesktopRunStatus = DesktopTimelineStatus | "idle";

export interface RunStatusTransition {
  accepted: boolean;
  /** Canonical state the session is in after the attempt (unchanged when refused). */
  canonical: CanonicalAgentState;
  error?: string;
}

/**
 * The single gate every `ManagedSession.runStatus` write goes through.
 *
 * `runStatus` used to be assigned directly in a dozen places, so any code path could jump
 * `WaitingApproval -> Completed` and the UI would happily render it. Routing the writes through the
 * canonical transition table keeps `LEGAL_STATE_TRANSITIONS` authoritative: an illegal jump is
 * refused (and reported) instead of silently corrupting the session's state.
 */
export function resolveRunStatusTransition(
  current: DesktopRunStatus,
  next: DesktopRunStatus
): RunStatusTransition {
  const from = mapDesktopStatusToCanonicalState(current);
  const to = mapDesktopStatusToCanonicalState(next);
  const result = transitionAgentState(from, to);
  return result.ok
    ? { accepted: true, canonical: result.state }
    : { accepted: false, canonical: from, error: result.error };
}
