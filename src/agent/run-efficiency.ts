import { createHash } from "node:crypto";
import path from "node:path";
import { commandVerificationKind } from "../session/outcome-evidence.js";
import type { TaskExecutionDomain, ToolProgressActionKind } from "../types.js";

const NON_DETERMINISTIC_VERIFY_ERROR_CODES = new Set([
  "VERIFY_COMMAND_NOT_REGISTERED",
  "TOOL_TIMEOUT",
  "VERIFY_TIMEOUT",
  "TOOL_CANCELED",
  "VERIFY_UNKNOWN_OUTCOME",
]);

export type FileMutation = "created" | "updated";
export type CommandVerificationKind = "test" | "build" | "lint" | "typecheck" | "deliverable" | "general";

export { commandVerificationKind } from "../session/outcome-evidence.js";

export type StallKind =
  | "none"
  | "exact_repeat"
  | "error_streak"
  | "oscillation"
  | "state_revisit"
  | "zero_delta_mutation"
  | "zero_novel_info"
  | "long_exploration";

export interface StagnationMetrics {
  activeDomain: TaskExecutionDomain;
  noProgressActions: number;
  zeroDeltaMutationStreak: number;
  noNovelInfoStreak: number;
  pureInfoDeltaStreak: number;
  sameErrorStreak: number;
  exactRepeatStreak: number;
  oscillationCycles: number;
  stateBounceCount: number;
  stallKind: StallKind;
  pendingVisualConfirmation: boolean;
}

export interface ToolExecutionObservation {
  tool: string;
  failed: boolean;
  command?: string;
  exitCode?: number | null;
  output?: string;
  outputHash?: string;
  outputLength?: number;
  domain?: TaskExecutionDomain;
  actionKind?: ToolProgressActionKind;
  refreshPrimitive?: boolean;
  stateFingerprint?: string;
  stateChanged?: boolean;
  entityKey?: string;
  completedMilestones?: number;
  inputDispatchAttempted?: boolean;
  verificationResultVerdict?: "pass" | "fail" | "blocked";
  verificationKind?: CommandVerificationKind;
  verificationCwd?: string;
  /** The call was rejected by the efficiency policy before tool execution. */
  redirected?: boolean;
  /** Permission/approval refusal: never executed, so not an execution failure. */
  blocked?: boolean;
  actionFingerprint?: string;
  progressKind?: Exclude<ProgressSignal["kind"], "no_progress">;
  evidenceFingerprint?: string;
  rootCauseId?: string;
  mutationId?: string;
  verifierId?: string;
  verificationVerdict?: "pass" | "fail" | "blocked";
  workspaceFingerprint?: string;
  verificationBaseFingerprint?: string;
  failureFingerprint?: string;
  failureCode?: string;
  targetPath?: string;
  changedPaths?: string[];
  mutation?: FileMutation;
  backgroundTaskStarted?: string;
  backgroundTaskCompleted?: string;
  backgroundTaskReconciled?: string;
  backgroundTaskReconciliationFinalized?: string;
}

export interface EfficiencySignal {
  code:
    | "SAME_FAILURE_LIMIT"
    | "TOTAL_FAILURE_LIMIT"
    | "PROGRESS_PHASE"
    | "NO_PROGRESS_HALT"
    | "LOOP_BREAKER"
    | "EXPLORATION_ADVISORY";
  disposition: "advise" | "redirect" | "pause";
  reason: string;
  phase?: ProgressPhase;
  domain?: TaskExecutionDomain;
  stallKind?: StallKind;
  tool?: string;
  fingerprint?: string;
  directive: RecoveryDirective;
}

export type ProgressPhase = "explore" | "diagnose" | "mutate" | "verify" | "repair" | "finalize";

export type RecoveryReason =
  | "repeated_action"
  | "no_new_evidence"
  | "verification_failed"
  | "environment_blocked"
  | "tool_unavailable"
  | "request_timeout";

export type ToolCapabilityId = string;
export type RecoveryExitCondition =
  | "new_root_cause_evidence"
  | "new_mutation"
  | "verification_changed"
  | "environment_changed"
  | "user_intervention";

export interface RecoveryEpisode {
  id: string;
  phase: ProgressPhase;
  reason: RecoveryReason;
  rootCauseId?: string;
  mutationId?: string;
  verifierId?: string;
  startedAtSequence: number;
  lastProgressSequence: number;
  preferredCapabilities: ToolCapabilityId[];
  blockedActionFingerprints: string[];
  exitConditions: RecoveryExitCondition[];
}

export interface ProgressState {
  sequence: number;
  phase: ProgressPhase;
  activeDomain?: TaskExecutionDomain;
  activeRootCauseId?: string;
  activeMutationId?: string;
  activeMutationPaths?: string[];
  activeMutationWorkspaceFingerprint?: string;
  latestVerificationVerdict?: "pass" | "fail" | "blocked";
  unresolvedVerificationFamilies?: string[];
  pendingSideEffectIds?: string[];
  reconciledSideEffectIds?: string[];
  recoveryEpisode?: RecoveryEpisode;
}

export type ProgressEvent =
  | { type: "start_recovery"; reason: RecoveryReason; preferredCapabilities: ToolCapabilityId[]; rootCauseId?: string }
  | { type: "mutation_succeeded"; mutationId: string }
  | { type: "verification_finished"; verifierId: string; verdict: "pass" | "fail" | "blocked"; fingerprint: string }
  | { type: "root_cause_changed"; rootCauseId: string }
  | { type: "finalize_requested" };

export function createInitialProgressState(): ProgressState {
  return { sequence: 0, phase: "explore" };
}

function makeEpisode(
  state: ProgressState,
  input: Omit<RecoveryEpisode, "id" | "startedAtSequence" | "lastProgressSequence" | "blockedActionFingerprints">
): RecoveryEpisode {
  const sequence = state.sequence + 1;
  if (input.exitConditions.length === 0) throw new Error("RecoveryEpisode requires an exit condition");
  return {
    ...input,
    id: `recovery-${sequence}`,
    startedAtSequence: sequence,
    lastProgressSequence: sequence,
    blockedActionFingerprints: [],
  };
}

/** Pure transition function. Execution code may report events but must not mutate this state. */
export function reduceProgressState(state: ProgressState, event: ProgressEvent): ProgressState {
  const sequence = state.sequence + 1;
  switch (event.type) {
    case "start_recovery":
      return {
        ...state,
        sequence,
        phase: state.activeMutationId ? "repair" : "diagnose",
        activeRootCauseId: event.rootCauseId ?? state.activeRootCauseId,
        recoveryEpisode: makeEpisode(state, {
          phase: state.activeMutationId ? "repair" : "diagnose",
          reason: event.reason,
          rootCauseId: event.rootCauseId ?? state.activeRootCauseId,
          mutationId: state.activeMutationId,
          preferredCapabilities: event.preferredCapabilities,
          exitConditions: state.activeMutationId
            ? ["new_mutation", "verification_changed", "user_intervention"]
            : ["new_root_cause_evidence", "environment_changed", "user_intervention"],
        }),
      };
    case "mutation_succeeded":
      return {
        ...state,
        sequence,
        phase: "verify",
        activeMutationId: event.mutationId,
        latestVerificationVerdict: undefined,
        recoveryEpisode: makeEpisode(state, {
          phase: "verify",
          reason: "no_new_evidence",
          rootCauseId: state.activeRootCauseId,
          mutationId: event.mutationId,
          preferredCapabilities: ["read", "patch", "write", "verify", "bash"],
          exitConditions: ["verification_changed", "new_mutation", "user_intervention"],
        }),
      };
    case "verification_finished": {
      const passed = event.verdict === "pass";
      return {
        ...state,
        sequence,
        phase: passed ? "finalize" : "repair",
        latestVerificationVerdict: event.verdict,
        recoveryEpisode: passed ? undefined : makeEpisode(state, {
          phase: "repair",
          reason: "verification_failed",
          rootCauseId: state.activeRootCauseId,
          mutationId: state.activeMutationId,
          verifierId: event.verifierId,
          preferredCapabilities: ["read", "repo_query", "impact_analysis", "patch", "write", "verify", "bash"],
          exitConditions: ["new_mutation", "verification_changed", "user_intervention"],
        }),
      };
    }
    case "root_cause_changed":
      return {
        ...state,
        sequence,
        phase: state.activeMutationId ? "repair" : "diagnose",
        activeRootCauseId: event.rootCauseId,
        recoveryEpisode: state.activeMutationId
          ? makeEpisode(state, {
              phase: "repair",
              reason: "verification_failed",
              rootCauseId: event.rootCauseId,
              mutationId: state.activeMutationId,
              preferredCapabilities: ["read", "repo_query", "impact_analysis", "patch", "write", "verify", "bash"],
              exitConditions: ["new_mutation", "verification_changed", "user_intervention"],
            })
          : undefined,
      };
    case "finalize_requested":
      return state.latestVerificationVerdict === "fail"
        ? { ...state, sequence }
        : { ...state, sequence, phase: "finalize", recoveryEpisode: undefined };
  }
}

export interface ProgressSignal {
  phase: ProgressPhase;
  sourceTool?: string;
  kind:
    | "state_delta"
    | "info_delta"
    | "plan_delta"
    | "causal_repository_evidence"
    | "successful_mutation"
    | "verification_delta"
    | "environment_delta"
    | "no_progress";
  fingerprint: string;
  rootCauseId?: string;
  mutationId?: string;
  verifierId?: string;
  value: number;
}

export type RecoveryDirective =
  | { action: "correct_parameters"; blockedFingerprint: string; suggestedTools?: string[] }
  | { action: "replan_repository"; rootCauseId?: string; preserveEvidence?: string[] }
  | { action: "narrow_recovery"; allowedTools: string[] }
  | { action: "verify_or_finish"; mutationId: string }
  | { action: "domain_advisory"; domain: TaskExecutionDomain; stallKind: StallKind; suggestedTools?: string[] }
  | { action: "domain_loop_breaker"; domain: TaskExecutionDomain; stallKind: StallKind; blockedFingerprint?: string; suggestedTools?: string[] }
  | { action: "checkpoint"; reason: string };

export interface RunEfficiencyOptions {
  sameFailureLimit?: number;
  totalFailureLimit?: number;
  maxCompactions?: number;
  compactionCooldownTurns?: number;
  noProgressReplanLimit?: number;
  noProgressNarrowLimit?: number;
  noProgressHaltLimit?: number;
  initialState?: ProgressState;
}

export function classifyToolProgressKind(
  tool: string,
  args: Record<string, unknown> = {}
): Exclude<ProgressSignal["kind"], "no_progress"> | undefined {
  if (["repo_map", "repo_query", "impact_analysis", "code_symbols", "lsp"].includes(tool)) {
    return "causal_repository_evidence";
  }
  if (tool === "verify") return "verification_delta";
  if (tool !== "bash") return undefined;

  const command = String(args.command ?? args.cmd ?? "").trim().toLowerCase();
  if (!command) return undefined;
  if (commandVerificationKind(command)) {
    return "verification_delta";
  }
  if (/(?:^|[;&|\s])(?:where|which)(?:\s|$)|(?:node|python|python3|npm|pnpm|yarn|cargo|go|java)\s+--?version(?:\s|$)/i.test(command)) {
    return "environment_delta";
  }
  return undefined;
}

export function normalizeEvidenceOutput(value: string): string {
  return value
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/gi, "<timestamp>")
    .replace(/\bduration_ms\s*:\s*\d+(?:\.\d+)?\b/gi, "duration_ms: <duration>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|secs?|s)\b/gi, "<duration>")
    .replace(/[a-z]:[\\/](?:users[\\/][^\\/\s]+[\\/])?appdata[\\/]local[\\/]temp[\\/][^\s]*/gi, "<temp-path>")
    .replace(/\/tmp\/[^\s]*/g, "<temp-path>")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function isSingleNarrowBashCommand(args: Record<string, unknown>): boolean {
  const rawCommand = String(args.command ?? args.cmd ?? "").trim();
  const command = rawCommand.replace(
    /\s+(?:2>&1\s*)?\|\s*(?:tail|head)\s+(?:-n\s+|-)?\d+\s*$/i,
    ""
  );
  if (!command || /[\r\n;&|<>`]|\$\(/.test(command)) return false;
  if (/(?:^|\s)(?:--fix(?:-dry-run)?|--write|--output(?:-file)?(?:=|\s)|--junitxml(?:=|\s)|-o(?:\s|$))/i.test(command)) {
    return false;
  }
  if (/^tsc(?:\s|$)/i.test(command) && !/(?:^|\s)--noemit(?:\s|$)/i.test(command)) {
    return false;
  }
  return /^(?:(?:python|python3)\s+-m\s+)?(?:pytest|py\.test)(?:\s|$)|^(?:npm|pnpm)\s+(?:run\s+)?test(?:\s|$)|^yarn\s+test(?:\s|$)|^(?:cargo|go)\s+test(?:\s|$)|^mvnw?\s+test(?:\s|$)|^gradlew?\s+test(?:\s|$)|^(?:tsc|eslint|ruff|mypy)(?:\s|$)|^git\s+(?:diff|status|grep|show|log)(?:\s|$)|^(?:rg|grep|findstr|select-string|get-content|where|which)(?:\s|$)|^(?:node|python|python3|npm|pnpm|yarn|cargo|go|java)\s+--?version(?:\s|$)/i.test(command);
}

function normalizeText(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\r?\n/g, " ")
    .replace(/[a-z]:[\\/](?:[^<>:"|?*\r\n]+[\\/])*[^<>:"|?*\r\n]*/gi, "<path>")
    .replace(/(?:\/[^/\s:]+){2,}/g, "<path>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
}

export function normalizeFailureFingerprint(input: {
  tool: string;
  code?: string;
  category?: string;
  message?: string;
}): string {
  return [
    normalizeText(input.tool) || "unknown",
    normalizeText(input.category) || "runtime",
    normalizeText(input.code) || "tool_error",
    normalizeText(input.message) || "unknown_failure",
  ].join(":");
}

interface DomainThresholds {
  d1RepeatAdvise: number;
  d1RepeatBreak: number;
  d1RepeatHalt: number;
  d2ErrorAdvise: number;
  d2ErrorBreak: number;
  d2ErrorHalt: number;
  d3OscillationBreak: number;
  d3OscillationHalt: number;
  d4ZeroDeltaAdvise: number;
  d4ZeroDeltaBreak: number;
  d4ZeroDeltaHalt: number;
  d5NoNovelAdvise: number;
  d5NoNovelBreak: number;
  d5NoNovelHalt: number;
  longExplorationHint: number;
}

interface RecentStepEntry {
  tool: string;
  actionKey: string;
  outcomeKey: string;
  failed: boolean;
  stateDelta: boolean;
}

const DOMAIN_BASE_THRESHOLDS: Record<TaskExecutionDomain, DomainThresholds> = {
  coding: {
    d1RepeatAdvise: 2,
    d1RepeatBreak: 3,
    d1RepeatHalt: 6,
    d2ErrorAdvise: 2,
    d2ErrorBreak: 3,
    d2ErrorHalt: 5,
    d3OscillationBreak: 3,
    d3OscillationHalt: 5,
    d4ZeroDeltaAdvise: 2,
    d4ZeroDeltaBreak: 4,
    d4ZeroDeltaHalt: 6,
    d5NoNovelAdvise: 4,
    d5NoNovelBreak: 8,
    d5NoNovelHalt: 12,
    longExplorationHint: 10,
  },
  computer_use: {
    d1RepeatAdvise: 2,
    d1RepeatBreak: 3,
    d1RepeatHalt: 6,
    d2ErrorAdvise: 2,
    d2ErrorBreak: 3,
    d2ErrorHalt: 5,
    d3OscillationBreak: 3,
    d3OscillationHalt: 5,
    d4ZeroDeltaAdvise: 3,
    d4ZeroDeltaBreak: 5,
    d4ZeroDeltaHalt: 8,
    d5NoNovelAdvise: 5,
    d5NoNovelBreak: 9,
    d5NoNovelHalt: 14,
    longExplorationHint: 20,
  },
  research: {
    d1RepeatAdvise: 2,
    d1RepeatBreak: 3,
    d1RepeatHalt: 6,
    d2ErrorAdvise: 2,
    d2ErrorBreak: 3,
    d2ErrorHalt: 5,
    d3OscillationBreak: 3,
    d3OscillationHalt: 5,
    d4ZeroDeltaAdvise: 3,
    d4ZeroDeltaBreak: 5,
    d4ZeroDeltaHalt: 8,
    d5NoNovelAdvise: 4,
    d5NoNovelBreak: 8,
    d5NoNovelHalt: 12,
    longExplorationHint: 16,
  },
  document: {
    d1RepeatAdvise: 2,
    d1RepeatBreak: 3,
    d1RepeatHalt: 6,
    d2ErrorAdvise: 2,
    d2ErrorBreak: 3,
    d2ErrorHalt: 5,
    d3OscillationBreak: 3,
    d3OscillationHalt: 5,
    d4ZeroDeltaAdvise: 2,
    d4ZeroDeltaBreak: 4,
    d4ZeroDeltaHalt: 6,
    d5NoNovelAdvise: 4,
    d5NoNovelBreak: 8,
    d5NoNovelHalt: 12,
    longExplorationHint: 12,
  },
  general: {
    d1RepeatAdvise: 2,
    d1RepeatBreak: 3,
    d1RepeatHalt: 6,
    d2ErrorAdvise: 2,
    d2ErrorBreak: 3,
    d2ErrorHalt: 5,
    d3OscillationBreak: 3,
    d3OscillationHalt: 5,
    d4ZeroDeltaAdvise: 3,
    d4ZeroDeltaBreak: 5,
    d4ZeroDeltaHalt: 7,
    d5NoNovelAdvise: 4,
    d5NoNovelBreak: 8,
    d5NoNovelHalt: 12,
    longExplorationHint: 14,
  },
};

const RESEARCH_TOOLS = new Set([
  "browser_act",
  "web_search",
  "web_fetch",
  "deepseek_search",
  "deepseek_fetch",
  "url_fetch",
]);

const CODING_TOOLS = new Set([
  "patch",
  "patch_anchored",
  "repo_map",
  "repo_query",
  "impact_analysis",
  "code_symbols",
  "lsp",
  "verify",
]);

const DOCUMENT_EXT_RE = /\.(?:md|markdown|docx|pdf|pptx|ppt|txt|html|htm)$/i;

function inferObservationDomain(observation: ToolExecutionObservation): TaskExecutionDomain | undefined {
  if (observation.domain) return observation.domain;
  if (observation.tool === "computer_use" || observation.tool === "vision_analyze") {
    return "computer_use";
  }
  if (RESEARCH_TOOLS.has(observation.tool)) {
    return "research";
  }
  if (CODING_TOOLS.has(observation.tool)) {
    return "coding";
  }
  if (observation.tool === "write") {
    const target = observation.targetPath ?? observation.changedPaths?.[0] ?? "";
    if (target && (DOCUMENT_EXT_RE.test(target) || /(?:^|[\\/])artifacts[\\/]/i.test(target))) {
      return "document";
    }
    return "coding";
  }
  if (observation.tool === "bash" && commandVerificationKind(observation.command)) {
    return "coding";
  }
  return undefined;
}

function suggestedToolsForDomain(domain: TaskExecutionDomain, activeMutationId: string | null): string[] {
  switch (domain) {
    case "computer_use":
      return ["computer_use", "vision_analyze"];
    case "research":
      return ["web_search", "url_fetch", "browser_act"];
    case "document":
      return ["write", "read", "bash"];
    case "coding":
      return activeMutationId
        ? ["repo_query", "impact_analysis", "read", "patch", "write", "bash"]
        : ["repo_map", "repo_query", "impact_analysis", "read", "search", "bash"];
    case "general":
      return activeMutationId
        ? ["read", "patch", "write", "bash"]
        : ["read", "search", "bash", "planner"];
  }
}

export class RunEfficiencyGuard {
  private readonly sameFailureLimit: number;
  private readonly totalFailureLimit: number;
  private readonly maxCompactions: number;
  private readonly compactionCooldownTurns: number;
  private readonly noProgressReplanLimit: number;
  private readonly noProgressNarrowLimit: number;
  private readonly noProgressHaltLimit: number;
  private readonly hasCustomReplanLimit: boolean;
  private readonly hasCustomNarrowLimit: boolean;
  private readonly hasCustomHaltLimit: boolean;
  private lastFailureKey: string | null = null;
  private consecutiveFailureCount = 0;
  private lastErrorFamily: string | null = null;
  private sameErrorStreak = 0;
  private readonly sideEffects = new Map<string, "created" | "updated" | "created_then_updated">();
  private readonly mutationPaths = new Map<string, string[]>();
  private totalFailures = 0;
  private consecutiveEditFailures = 0;
  private compactions = 0;
  private lastCompactionTurn: number | null = null;
  private noProgressActions = 0;
  private readonly evidenceFingerprints = new Set<string>();
  private readonly blockedActionFingerprints = new Set<string>();
  private readonly seenNovelActionFingerprints = new Set<string>();
  private readonly seenNovelOutputHashes = new Set<string>();
  private readonly seenStateFingerprints = new Set<string>();
  private readonly stateHistory: string[] = [];
  private readonly recentSteps: RecentStepEntry[] = [];
  private stateBounceCount = 0;
  private zeroDeltaMutationStreak = 0;
  private unconfirmedMutationCount = 0;
  private pendingVisualConfirmation = false;
  private noNovelInfoStreak = 0;
  private pureInfoDeltaStreak = 0;
  private exactRepeatStreak = 0;
  private identicalOutputStreak = 0;
  private lastObservedOutputHash: string | null = null;
  private oscillationCycles = 0;
  private maxCompletedMilestones = 0;
  private lastStallKind: StallKind = "none";
  private recoveryAllowedTools: Set<string> | null = null;
  private computerUseActive = false;
  private activeDomain: TaskExecutionDomain = "general";
  private progressState: ProgressState = createInitialProgressState();
  private phase: ProgressPhase = "explore";
  private activeRootCauseId: string | null = null;
  private activeMutationId: string | null = null;
  private activeMutationWorkspaceFingerprint: string | null = null;
  private readonly pendingSideEffectIds = new Set<string>();
  private readonly reconciledSideEffectIds = new Set<string>();
  private readonly unresolvedVerificationFamilies = new Set<string>();

  constructor(options: RunEfficiencyOptions = {}) {
    this.sameFailureLimit = Math.max(1, options.sameFailureLimit ?? 2);
    this.totalFailureLimit = Math.max(1, options.totalFailureLimit ?? 8);
    this.maxCompactions = Math.max(0, options.maxCompactions ?? 2);
    this.compactionCooldownTurns = Math.max(0, options.compactionCooldownTurns ?? 4);
    this.hasCustomReplanLimit = options.noProgressReplanLimit !== undefined;
    this.hasCustomNarrowLimit = options.noProgressNarrowLimit !== undefined;
    this.hasCustomHaltLimit = options.noProgressHaltLimit !== undefined;
    this.noProgressReplanLimit = Math.max(1, options.noProgressReplanLimit ?? 4);
    this.noProgressNarrowLimit = Math.max(this.noProgressReplanLimit + 1, options.noProgressNarrowLimit ?? 8);
    this.noProgressHaltLimit = Math.max(this.noProgressNarrowLimit + 1, options.noProgressHaltLimit ?? 12);
    if (options.initialState) {
      this.progressState = structuredClone(options.initialState);
      this.phase = options.initialState.phase;
      this.activeDomain = options.initialState.activeDomain ?? "general";
      if (this.activeDomain === "computer_use") this.computerUseActive = true;
      this.activeRootCauseId = options.initialState.activeRootCauseId ?? null;
      this.activeMutationId = options.initialState.activeMutationId ?? null;
      this.activeMutationWorkspaceFingerprint = options.initialState.activeMutationWorkspaceFingerprint ?? null;
      if (this.activeMutationId) {
        this.mutationPaths.set(this.activeMutationId, [...(options.initialState.activeMutationPaths ?? [])]);
      }
      for (const taskId of options.initialState.pendingSideEffectIds ?? []) this.pendingSideEffectIds.add(taskId);
      for (const taskId of options.initialState.reconciledSideEffectIds ?? []) this.reconciledSideEffectIds.add(taskId);
      for (const family of options.initialState.unresolvedVerificationFamilies ?? []) this.unresolvedVerificationFamilies.add(family);
      if (options.initialState.latestVerificationVerdict === "fail" && this.unresolvedVerificationFamilies.size === 0) {
        this.unresolvedVerificationFamilies.add("<unknown-legacy-verification-family>");
      }
    }
  }

  private resolveDomainThresholds(): DomainThresholds {
    const base = DOMAIN_BASE_THRESHOLDS[this.activeDomain] ?? DOMAIN_BASE_THRESHOLDS.general;
    const d5NoNovelAdvise = this.hasCustomReplanLimit ? this.noProgressReplanLimit : base.d5NoNovelAdvise;
    const d5NoNovelBreak = this.hasCustomNarrowLimit
      ? this.noProgressNarrowLimit
      : Math.max(d5NoNovelAdvise + 1, base.d5NoNovelBreak);
    const d5NoNovelHalt = this.hasCustomHaltLimit
      ? this.noProgressHaltLimit
      : Math.max(d5NoNovelBreak + 1, base.d5NoNovelHalt);
    const liftHalt = this.hasCustomHaltLimit && this.noProgressHaltLimit > 12;
    return {
      ...base,
      d1RepeatHalt: liftHalt ? Math.max(base.d1RepeatHalt, this.noProgressHaltLimit) : base.d1RepeatHalt,
      d2ErrorHalt: liftHalt ? Math.max(base.d2ErrorHalt, this.noProgressHaltLimit) : base.d2ErrorHalt,
      d3OscillationHalt: liftHalt ? Math.max(base.d3OscillationHalt, this.noProgressHaltLimit) : base.d3OscillationHalt,
      d4ZeroDeltaHalt: liftHalt ? Math.max(base.d4ZeroDeltaHalt, this.noProgressHaltLimit) : base.d4ZeroDeltaHalt,
      d5NoNovelAdvise,
      d5NoNovelBreak,
      d5NoNovelHalt,
    };
  }

  private updateDomainFromObservation(observation: ToolExecutionObservation): void {
    if (observation.tool === "computer_use" || observation.domain === "computer_use") {
      this.computerUseActive = true;
    }
    const inferred = inferObservationDomain(observation);
    if (!inferred || inferred === "general") return;
    // Keep computer_use sticky when mixing diagnostic bash/vision calls in a desktop task.
    if (this.computerUseActive && inferred === "coding" && !observation.mutation && observation.progressKind !== "verification_delta") {
      return;
    }
    this.activeDomain = inferred;
  }

  private resetStuckStreaks(): void {
    this.zeroDeltaMutationStreak = 0;
    this.unconfirmedMutationCount = 0;
    this.pendingVisualConfirmation = false;
    this.noNovelInfoStreak = 0;
    this.pureInfoDeltaStreak = 0;
    this.sameErrorStreak = 0;
    this.lastErrorFamily = null;
    this.exactRepeatStreak = 0;
    this.identicalOutputStreak = 0;
    this.lastObservedOutputHash = null;
    this.oscillationCycles = 0;
    this.lastStallKind = "none";
  }

  private releaseDomainRecovery(): void {
    if (this.activeMutationId) return;
    if (this.phase === "diagnose" || this.phase === "repair" || this.recoveryAllowedTools !== null || this.activeRootCauseId !== null) {
      this.phase = "explore";
      this.recoveryAllowedTools = null;
      this.activeRootCauseId = null;
      this.progressState = {
        ...this.progressState,
        sequence: this.progressState.sequence + 1,
        phase: "explore",
        activeDomain: this.activeDomain,
        activeRootCauseId: undefined,
        recoveryEpisode: undefined,
      };
    }
  }

  private pushRecentStep(entry: RecentStepEntry): void {
    this.recentSteps.push(entry);
    if (this.recentSteps.length > 20) {
      this.recentSteps.splice(0, this.recentSteps.length - 20);
    }
  }

  private countEpochActionOutcomeRepeats(actionKey: string, outcomeKey: string): number {
    let count = 0;
    for (let idx = this.recentSteps.length - 1; idx >= 0; idx--) {
      const step = this.recentSteps[idx]!;
      if (step.stateDelta) break;
      if (step.actionKey === actionKey && step.outcomeKey === outcomeKey) {
        count++;
      }
    }
    return count;
  }

  private detectActionOscillationCycles(): number {
    const steps = this.recentSteps;
    if (steps.length < 4) return 0;
    const b = steps[steps.length - 1]!;
    const a = steps[steps.length - 2]!;
    if (a.stateDelta || b.stateDelta || a.actionKey === b.actionKey) return 0;
    let cycles = 0;
    for (let idx = steps.length - 2; idx >= 0; idx -= 2) {
      const sA = steps[idx]!;
      const sB = steps[idx + 1]!;
      if (
        sA.stateDelta ||
        sB.stateDelta ||
        sA.actionKey !== a.actionKey ||
        sA.outcomeKey !== a.outcomeKey ||
        sB.actionKey !== b.actionKey ||
        sB.outcomeKey !== b.outcomeKey
      ) {
        break;
      }
      cycles++;
    }
    return cycles;
  }

  private buildHaltSignal(
    stallKind: StallKind,
    reason: string,
    tool: string | undefined,
    fingerprint: string
  ): EfficiencySignal {
    this.lastStallKind = stallKind;
    return {
      code: "NO_PROGRESS_HALT",
      disposition: "pause",
      reason,
      phase: this.phase,
      domain: this.activeDomain,
      stallKind,
      tool,
      fingerprint,
      directive: {
        action: "checkpoint",
        reason: stallKind === "zero_novel_info" ? "no_progress_halt" : stallKind,
      },
    };
  }

  private buildDomainAdvisory(
    stallKind: StallKind,
    reason: string,
    tool: string | undefined,
    fingerprint: string
  ): EfficiencySignal {
    this.lastStallKind = stallKind;
    return {
      code: "EXPLORATION_ADVISORY",
      disposition: "advise",
      reason,
      phase: this.phase,
      domain: this.activeDomain,
      stallKind,
      tool,
      fingerprint,
      directive: {
        action: "domain_advisory",
        domain: this.activeDomain,
        stallKind,
        suggestedTools: suggestedToolsForDomain(this.activeDomain, this.activeMutationId),
      },
    };
  }

  private buildDomainLoopBreaker(
    stallKind: StallKind,
    reason: string,
    tool: string | undefined,
    fingerprint: string
  ): EfficiencySignal {
    this.lastStallKind = stallKind;
    const suggestedTools = suggestedToolsForDomain(this.activeDomain, this.activeMutationId);
    this.recoveryAllowedTools = new Set(suggestedTools);
    this.phase = this.activeMutationId ? "repair" : "diagnose";
    this.progressState = reduceProgressState(this.progressState, {
      type: "start_recovery",
      reason: stallKind === "exact_repeat" || stallKind === "oscillation" || stallKind === "state_revisit"
        ? "repeated_action"
        : "no_new_evidence",
      preferredCapabilities: suggestedTools,
      rootCauseId: this.activeRootCauseId ?? undefined,
    });
    return {
      code: "LOOP_BREAKER",
      disposition: "redirect",
      reason,
      phase: this.phase,
      domain: this.activeDomain,
      stallKind,
      tool,
      fingerprint,
      directive: {
        action: "domain_loop_breaker",
        domain: this.activeDomain,
        stallKind,
        blockedFingerprint: fingerprint,
        suggestedTools,
      },
    };
  }

  recordTools(observations: readonly ToolExecutionObservation[]): EfficiencySignal | null {
    let pendingSignal: EfficiencySignal | null = null;
    for (const observation of observations) {
      // A policy redirect is feedback to the model, not another execution
      // failure. Feeding it back into the guard would recursively escalate the
      // very recovery scope that produced it.
      if (observation.redirected) continue;
      this.updateDomainFromObservation(observation);
      if (observation.backgroundTaskStarted) this.pendingSideEffectIds.add(observation.backgroundTaskStarted);
      if (observation.backgroundTaskCompleted) this.pendingSideEffectIds.delete(observation.backgroundTaskCompleted);
      if (observation.backgroundTaskReconciled) {
        this.pendingSideEffectIds.delete(observation.backgroundTaskReconciled);
        this.reconciledSideEffectIds.add(observation.backgroundTaskReconciled);
      }
      if (observation.backgroundTaskReconciliationFinalized) this.reconciledSideEffectIds.delete(observation.backgroundTaskReconciliationFinalized);
      if (observation.mutation) {
        const targets = observation.changedPaths?.length
          ? observation.changedPaths
          : observation.targetPath ? [observation.targetPath] : [];
        for (const rawTarget of targets) {
          const target = path.normalize(rawTarget);
          const previous = this.sideEffects.get(target);
          const next =
            previous === "created" && observation.mutation === "updated"
              ? "created_then_updated"
              : previous ?? observation.mutation;
          this.sideEffects.set(target, next);
        }
        const observedMutationId = observation.mutationId
          ?? observation.actionFingerprint
          ?? `${observation.tool}:mutation`;
        const startsNewDeliverable = !this.activeMutationId
          || this.progressState.latestVerificationVerdict === "pass";
        const mutationId = startsNewDeliverable ? observedMutationId : this.activeMutationId!;
        const accumulatedTargets = startsNewDeliverable
          ? [...targets]
          : [...new Set([...(this.mutationPaths.get(mutationId) ?? []), ...targets])];
        this.activeMutationId = mutationId;
        this.activeMutationWorkspaceFingerprint = observation.workspaceFingerprint ?? null;
        this.mutationPaths.set(mutationId, accumulatedTargets);
        this.phase = "verify";
        this.progressState = {
          ...reduceProgressState(this.progressState, { type: "mutation_succeeded", mutationId }),
          activeMutationPaths: accumulatedTargets,
          activeMutationWorkspaceFingerprint: observation.workspaceFingerprint ?? undefined,
        };
        this.recoveryAllowedTools = new Set(["read", "patch", "write", "verify", "bash"]);
        this.resetStuckStreaks();
        this.recordProgress({ phase: "mutate", kind: "successful_mutation", fingerprint: mutationId, mutationId, value: 1 });
        pendingSignal ??= {
          code: "PROGRESS_PHASE",
          disposition: "redirect",
          phase: "verify",
          reason: "已产生有效工作区修改；先验证该修改，再继续探索或结束任务。",
          tool: observation.tool,
          fingerprint: mutationId,
          directive: { action: "verify_or_finish", mutationId },
        };
      }

      if (!observation.failed) {
        if (["patch", "patch_anchored", "write"].includes(observation.tool)) {
          this.consecutiveEditFailures = 0;
        }
        this.lastFailureKey = null;
        this.consecutiveFailureCount = 0;
        this.lastErrorFamily = null;
        this.sameErrorStreak = 0;
        continue;
      }
      this.totalFailures++;
      const isRecoverableEditFailure = ["patch", "patch_anchored", "write"].includes(observation.tool)
        && /^(?:TOOL_INVALID_ARGUMENTS|TOOL_SPEC_VIOLATION|PATCH_INVALID_CHUNKS|PATCH_INVALID_CHUNK|PATCH_SEARCH_NOT_FOUND|PATCH_SEARCH_AMBIGUOUS|ANCHORED_INVALID_INPUT|ANCHORED_STALE_OR_AMBIGUOUS)$/i.test(observation.failureCode ?? "");
      const shouldSuggestAnchoredEditImmediately = observation.tool === "patch"
        && isRecoverableEditFailure;
      this.consecutiveEditFailures = isRecoverableEditFailure ? this.consecutiveEditFailures + 1 : 0;
      const fingerprint =
        observation.failureFingerprint ??
        normalizeFailureFingerprint({ tool: observation.tool, message: "unknown failure" });
      const failureKey = `${observation.actionFingerprint ?? observation.tool}:${fingerprint}`;
      const errorFamily = `${observation.tool}:${fingerprint}`;
      if (errorFamily === this.lastErrorFamily) {
        this.sameErrorStreak++;
      } else {
        this.lastErrorFamily = errorFamily;
        this.sameErrorStreak = 1;
      }
      this.activeRootCauseId = observation.rootCauseId ?? observation.failureFingerprint ?? failureKey;
      if (this.progressState.activeRootCauseId !== this.activeRootCauseId) {
        this.progressState = reduceProgressState(this.progressState, {
          type: "root_cause_changed",
          rootCauseId: this.activeRootCauseId,
        });
      }

      const isNonDeterministicVerifyError = Boolean(
        observation.failureCode &&
          NON_DETERMINISTIC_VERIFY_ERROR_CODES.has(observation.failureCode.toUpperCase())
      );
      if (observation.progressKind === "verification_delta" && !isNonDeterministicVerifyError) {
        this.unresolvedVerificationFamilies.add(observation.verificationKind ?? commandVerificationKind(observation.command) ?? observation.verifierId ?? observation.tool);
        this.phase = "repair";
        this.progressState = reduceProgressState(this.progressState, {
          type: "verification_finished",
          verifierId: observation.verifierId ?? "verify",
          verdict: "fail",
          fingerprint,
        });
        const allowedTools = ["repo_query", "impact_analysis", "read", "patch", "write", "bash"];
        this.recoveryAllowedTools = new Set(allowedTools);
        if (observation.evidenceFingerprint) {
          this.evidenceFingerprints.add(observation.evidenceFingerprint);
        }
        pendingSignal ??= {
          code: "PROGRESS_PHASE",
          disposition: "redirect",
          phase: "repair",
          reason: "确定性验证失败；回到最近修改点，优先定位并修正当前失败。",
          tool: observation.tool,
          fingerprint,
          directive: { action: "narrow_recovery", allowedTools },
        };
      }
      if (failureKey === this.lastFailureKey) {
        this.consecutiveFailureCount++;
      } else {
        this.lastFailureKey = failureKey;
        this.consecutiveFailureCount = 1;
      }

      if (this.consecutiveFailureCount >= this.sameFailureLimit) {
        const count = this.consecutiveFailureCount;
        this.consecutiveFailureCount = 0;
        this.lastFailureKey = null;
        this.blockedActionFingerprints.add(observation.actionFingerprint ?? failureKey);
        pendingSignal ??= {
          code: "SAME_FAILURE_LIMIT",
          disposition: "redirect",
          reason: `相同动作连续失败 ${count} 次；禁止原样重试，请更换参数、工具或策略。`,
          tool: observation.tool,
          fingerprint,
          directive: { action: "correct_parameters", blockedFingerprint: failureKey },
        };
      } else if (shouldSuggestAnchoredEditImmediately || this.consecutiveEditFailures >= 2) {
        this.consecutiveEditFailures = 0;
        pendingSignal ??= {
          code: "SAME_FAILURE_LIMIT",
          disposition: "redirect",
          reason: "结构化编辑失败；建议先用 read_anchored 获取稳定行锚点，再用 patch_anchored 直接修改目标源码。不要创建或执行临时修复脚本代替实际交付。",
          tool: observation.tool,
          fingerprint,
          directive: {
            action: "correct_parameters",
            blockedFingerprint: failureKey,
            suggestedTools: ["read_anchored", "patch_anchored"],
          },
        };
      } else if (this.totalFailures >= this.totalFailureLimit) {
        this.totalFailures = 0;
        pendingSignal ??= {
          code: "TOTAL_FAILURE_LIMIT",
          disposition: "redirect",
          reason: `近期工具失败累计达到 ${this.totalFailureLimit} 次；请收敛探索范围、汇总证据并切换恢复策略。`,
          tool: observation.tool,
          fingerprint,
          directive: {
            action: "replan_repository",
            preserveEvidence: [...this.evidenceFingerprints].slice(-20),
          },
        };
      }
    }
    return pendingSignal;
  }

  recordProgress(signal: ProgressSignal): EfficiencySignal | null {
    if (signal.kind !== "no_progress" && signal.value > 0) {
      if (this.evidenceFingerprints.has(signal.fingerprint)) {
        return this.recordProgress({
          phase: this.phase,
          kind: "no_progress",
          fingerprint: signal.fingerprint,
          value: 0,
        });
      }
      this.evidenceFingerprints.add(signal.fingerprint);

      if (signal.kind === "successful_mutation" || signal.kind === "state_delta" || signal.kind === "plan_delta") {
        this.noProgressActions = 0;
        this.resetStuckStreaks();
        this.blockedActionFingerprints.clear();
        if (signal.kind !== "successful_mutation" && !this.activeMutationId) {
          this.releaseDomainRecovery();
        }
        return null;
      }

      if (signal.kind === "info_delta") {
        this.noNovelInfoStreak = 0;
        this.noProgressActions = 0;
        return null;
      }

      const inRecovery = this.phase === "repair" || this.phase === "diagnose" || this.recoveryAllowedTools !== null;
      const matchesRootCause = Boolean(
        signal.kind === "causal_repository_evidence"
        && signal.rootCauseId
        && this.activeRootCauseId
        && signal.rootCauseId === this.activeRootCauseId
      );
      const resolvesExplorationRecovery = Boolean(
        signal.kind === "causal_repository_evidence"
        && ["repo_map", "repo_query", "impact_analysis", "code_symbols", "lsp"].includes(signal.sourceTool ?? "")
        && !this.activeRootCauseId
        && !this.activeMutationId
      );
      const canRelease = !inRecovery || matchesRootCause || resolvesExplorationRecovery;
      if (canRelease) {
        this.noProgressActions = 0;
        this.blockedActionFingerprints.clear();
        if (matchesRootCause || resolvesExplorationRecovery) {
          this.phase = "explore";
          this.recoveryAllowedTools = null;
          this.progressState = {
            ...this.progressState,
            sequence: this.progressState.sequence + 1,
            phase: "explore",
            activeRootCauseId: matchesRootCause ? undefined : this.progressState.activeRootCauseId,
            recoveryEpisode: undefined,
          };
          if (matchesRootCause) this.activeRootCauseId = null;
        }
      }
      return null;
    }
    this.noProgressActions++;

    if (this.noProgressActions >= this.noProgressHaltLimit) {
      return {
        code: "NO_PROGRESS_HALT",
        disposition: "pause",
        reason: `连续 ${this.noProgressActions} 个动作没有产生新证据，触发效率守卫硬熔断；任务自动暂停以避免无限循环与无谓消耗。使用 /recover 或补充上下文以继续。`,
        fingerprint: signal.fingerprint,
        phase: this.phase,
        directive: {
          action: "checkpoint",
          reason: "no_progress_halt",
        },
      };
    }

    if (this.noProgressActions >= this.noProgressNarrowLimit) {
      if (this.noProgressActions === this.noProgressNarrowLimit || this.noProgressActions % 2 === 0) {
        const baseTools = this.activeMutationId
          ? ["repo_query", "impact_analysis", "read", "patch", "write", "bash"]
          : ["repo_map", "repo_query", "impact_analysis", "read", "search", "bash"];
        const allowedTools = this.computerUseActive
          ? Array.from(new Set([...baseTools, "computer_use", "vision_analyze"]))
          : baseTools;
        this.recoveryAllowedTools = new Set(allowedTools);
        this.phase = this.activeMutationId ? "repair" : "diagnose";
        this.progressState = reduceProgressState(this.progressState, {
          type: "start_recovery",
          reason: "no_new_evidence",
          preferredCapabilities: allowedTools,
          rootCauseId: this.activeRootCauseId ?? undefined,
        });
        const remainingToHalt = this.noProgressHaltLimit - this.noProgressActions;
        const haltNotice = remainingToHalt > 0 ? `（将在 ${remainingToHalt} 步后触发硬熔断暂停）` : "";
        return {
          code: "TOTAL_FAILURE_LIMIT",
          disposition: "redirect",
          reason: this.activeMutationId
            ? `连续 ${this.noProgressActions} 个动作没有产生新证据${haltNotice}；保留最近修改，只允许定位、修正并验证该修改。`
            : `连续 ${this.noProgressActions} 个动作没有产生新证据${haltNotice}；保留现有成果并切换到环境、仓库索引和验证恢复工具。`,
          fingerprint: signal.fingerprint,
          phase: this.phase,
          directive: {
            action: "narrow_recovery",
            allowedTools,
          },
        };
      }
    }

    if (this.noProgressActions === this.noProgressReplanLimit) {
      return {
        code: "TOTAL_FAILURE_LIMIT",
        disposition: "redirect",
        reason: `连续 ${this.noProgressActions} 个动作没有产生新证据；停止随机浏览，基于仓库索引、错误根因和验证差异重新规划。`,
        fingerprint: signal.fingerprint,
        phase: this.phase,
        directive: {
          action: "replan_repository",
          rootCauseId: this.activeRootCauseId ?? undefined,
          preserveEvidence: [...this.evidenceFingerprints].slice(-20),
        },
      };
    }
    return null;
  }

  recordObservationProgress(
    observations: readonly ToolExecutionObservation[]
  ): EfficiencySignal | null {
    const actionable = observations.filter((item) => !item.redirected);
    if (actionable.length === 0) return null;
    for (const item of actionable) {
      this.updateDomainFromObservation(item);
    }
    if (actionable.some((item) => !item.failed && item.mutation)) return null;
    const passes = actionable.filter(item => !item.failed
      && item.progressKind === "verification_delta"
      && item.verificationVerdict === "pass"
      && item.evidenceFingerprint
      && Boolean(item.workspaceFingerprint)
      && Boolean(item.verificationBaseFingerprint)
      && item.workspaceFingerprint === item.verificationBaseFingerprint
      && (item.tool === "verify" || (item.tool === "bash" && commandVerificationKind(item.command) && item.exitCode === 0)));
    for (const item of passes) {
      if (this.activeMutationId && item.verificationBaseFingerprint !== this.activeMutationWorkspaceFingerprint) continue;
      this.unresolvedVerificationFamilies.delete(item.verificationKind ?? commandVerificationKind(item.command) ?? item.verifierId ?? item.tool);
    }
    if (passes.length > 0 && this.unresolvedVerificationFamilies.has("<unknown-legacy-verification-family>")) {
      return {
        code: "PROGRESS_PHASE", disposition: "redirect", phase: "repair",
        reason: "本次检查命令成功退出。恢复快照缺少失败检查类型；请人工核对历史未解决的检查项后开始新 run，当前快照不能自动判定全部恢复。",
        directive: { action: "narrow_recovery", allowedTools: ["read", "verify", "bash"] },
      };
    }
    if (
      passes.length > 0 &&
      this.activeMutationId &&
      this.unresolvedVerificationFamilies.size > 0 &&
      passes.some(
        (item) =>
          (item.tool === "bash" || item.mutationId === this.activeMutationId) &&
          item.verificationBaseFingerprint === this.activeMutationWorkspaceFingerprint
      )
    ) {
      const remaining = [...this.unresolvedVerificationFamilies].sort();
      return {
        code: "PROGRESS_PHASE",
        disposition: "redirect",
        phase: "repair",
        reason: `本次验证通过，但仍有未解决的失败验证族: ${remaining.join(", ")}；请重跑并修复这些失败检查，不能用其他命令的通过掩盖。`,
        tool: passes[passes.length - 1]!.tool,
        directive: { action: "narrow_recovery", allowedTools: ["read", "patch", "write", "verify", "bash"] },
      };
    }
    const verification = passes.find(
      (item) => !item.failed
        && this.unresolvedVerificationFamilies.size === 0
        && item.progressKind === "verification_delta"
        && item.evidenceFingerprint
        && item.verificationVerdict === "pass"
        && (item.tool === "bash" || item.mutationId === this.activeMutationId)
        && Boolean(item.workspaceFingerprint)
        && Boolean(this.activeMutationWorkspaceFingerprint)
        && item.verificationBaseFingerprint === this.activeMutationWorkspaceFingerprint
    );
    if (verification?.evidenceFingerprint && this.activeMutationId) {
      this.evidenceFingerprints.add(verification.evidenceFingerprint);
      this.noProgressActions = 0;
      this.resetStuckStreaks();
      this.phase = "finalize";
      this.progressState = reduceProgressState(this.progressState, {
        type: "verification_finished",
        verifierId: verification.verifierId ?? "verify",
        verdict: "pass",
        fingerprint: verification.evidenceFingerprint,
      });
      this.recoveryAllowedTools = new Set(["read", "bash"]);
      return {
        code: "PROGRESS_PHASE",
        disposition: "redirect",
        phase: "finalize",
        reason: "最近修改已通过确定性验证；仅完成必要交付检查或结束任务。",
        tool: verification.tool,
        fingerprint: verification.evidenceFingerprint,
        directive: { action: "verify_or_finish", mutationId: this.activeMutationId },
      };
    }
    const staleVerification = passes.find((item) => !item.failed
      && item.progressKind === "verification_delta"
      && item.verificationVerdict === "pass"
      && (item.tool === "bash" || item.mutationId === this.activeMutationId)
      && Boolean(item.verificationBaseFingerprint)
      && Boolean(this.activeMutationWorkspaceFingerprint)
      && item.verificationBaseFingerprint !== this.activeMutationWorkspaceFingerprint);
    if (staleVerification?.workspaceFingerprint && this.activeMutationId) {
      this.phase = "repair";
      // A delayed shell observation must never roll the active workspace back to an old fingerprint.
      // A `verify` observation is the freshest workspace reading, so it becomes the new base for the
      // next verification attempt. Known mutation paths are preserved so non-project deliverable
      // scope classification (RJ-04) is not lost.
      const rebased = staleVerification.tool === "verify";
      if (rebased) {
        this.activeMutationWorkspaceFingerprint = staleVerification.workspaceFingerprint;
      }
      this.progressState = {
        ...this.progressState,
        sequence: this.progressState.sequence + 1,
        phase: "repair",
        ...(rebased ? {
          activeMutationWorkspaceFingerprint: staleVerification.workspaceFingerprint,
        } : {}),
        latestVerificationVerdict: "blocked",
      };
      return {
        code: "PROGRESS_PHASE",
        disposition: "redirect",
        phase: "repair",
        reason: "验证开始前工作区已发生额外变化；该 pass 已作废，必须重新建立修改范围并验证。",
        tool: staleVerification.tool,
        directive: { action: "verify_or_finish", mutationId: this.activeMutationId },
      };
    }
    if (!this.activeMutationId && passes.length > 0 && this.unresolvedVerificationFamilies.size === 0) {
      const passed = passes[passes.length - 1]!;
      this.phase = "finalize";
      this.noProgressActions = 0;
      this.resetStuckStreaks();
      this.recoveryAllowedTools = null;
      this.progressState = reduceProgressState(this.progressState, {
        type: "verification_finished", verifierId: passed.verifierId ?? passed.tool,
        verdict: "pass", fingerprint: passed.evidenceFingerprint!,
      });
      return null;
    }
    const explicitEvidence = actionable.filter(
      (item) => !item.failed && item.progressKind && item.evidenceFingerprint
    );
    for (const evidence of explicitEvidence) {
      if (evidence.progressKind && evidence.evidenceFingerprint && !this.evidenceFingerprints.has(evidence.evidenceFingerprint)) {
        this.noNovelInfoStreak = 0;
        this.exactRepeatStreak = 0;
        this.oscillationCycles = 0;
        return this.recordProgress({
          phase: this.phase,
          sourceTool: evidence.tool,
          kind: evidence.progressKind,
          fingerprint: evidence.evidenceFingerprint,
          rootCauseId: evidence.rootCauseId
            ?? undefined,
          mutationId: evidence.mutationId,
          verifierId: evidence.verifierId,
          value: 1,
        });
      }
    }
    if (explicitEvidence.length > 0) {
      return this.recordProgress({
        phase: this.phase,
        kind: "no_progress",
        fingerprint: explicitEvidence.map((item) => item.evidenceFingerprint).join("|"),
        value: 0,
      });
    }

    const thresholds = this.resolveDomainThresholds();
    const lastObs = actionable[actionable.length - 1]!;
    const lastTool = lastObs.tool;
    const batchFingerprint = actionable
      .map((item) => item.actionFingerprint ?? item.failureFingerprint ?? item.tool)
      .join("|");

    // Axis 3 (+): Macro Plan / Milestone advancement
    const planAdvance = actionable.find(
      (item) =>
        !item.failed &&
        item.actionKind === "plan" &&
        (item.stateChanged === true ||
          (typeof item.completedMilestones === "number" && item.completedMilestones > this.maxCompletedMilestones))
    );
    if (planAdvance) {
      if (typeof planAdvance.completedMilestones === "number") {
        this.maxCompletedMilestones = Math.max(this.maxCompletedMilestones, planAdvance.completedMilestones);
      }
      if (planAdvance.stateFingerprint) {
        this.seenStateFingerprints.add(planAdvance.stateFingerprint);
      }
      this.noProgressActions = 0;
      this.resetStuckStreaks();
      this.blockedActionFingerprints.clear();
      this.releaseDomainRecovery();
      this.pushRecentStep({
        tool: planAdvance.tool,
        actionKey: planAdvance.actionFingerprint ?? planAdvance.tool,
        outcomeKey: planAdvance.stateFingerprint ?? planAdvance.outputHash ?? "plan",
        failed: false,
        stateDelta: true,
      });
      return null;
    }

    // Axis 1 (+): Objective External State Delta (and D3 state-bounce detection S_t == S_{t-2})
    const isLegacyConfirmedComputerUse = (item: ToolExecutionObservation): boolean =>
      item.tool === "computer_use" &&
      !item.failed &&
      item.stateChanged === undefined &&
      typeof item.output === "string" &&
      /"screen_changed"\s*:\s*true|"verdict"\s*:\s*"confirmed"/.test(item.output);

    const stateDeltaItem = actionable.find(
      (item) =>
        !item.failed &&
        (item.stateChanged === true ||
          (item.actionKind === "verify" && item.verificationResultVerdict === "pass") ||
          isLegacyConfirmedComputerUse(item) ||
          (Boolean(item.stateFingerprint) &&
            item.stateChanged !== false &&
            !this.seenStateFingerprints.has(item.stateFingerprint!)))
    );

    if (stateDeltaItem) {
      const stateFp = stateDeltaItem.stateFingerprint;
      if (stateFp) {
        const prev1 = this.stateHistory[this.stateHistory.length - 1];
        const prev2 = this.stateHistory[this.stateHistory.length - 2];
        if (prev1 !== undefined && stateFp !== prev1 && stateFp === prev2) {
          this.stateBounceCount++;
        } else if (!this.stateHistory.slice(-4).includes(stateFp)) {
          this.stateBounceCount = 0;
        }
        if (stateFp !== prev1) {
          this.stateHistory.push(stateFp);
          if (this.stateHistory.length > 12) {
            this.stateHistory.splice(0, this.stateHistory.length - 12);
          }
        }
        this.seenStateFingerprints.add(stateFp);
      } else {
        this.stateBounceCount = 0;
      }

      if (this.stateBounceCount >= thresholds.d3OscillationHalt) {
        return this.buildHaltSignal(
          "state_revisit",
          `检测到外部状态连续 ${this.stateBounceCount} 次在相同状态间来回震荡（S_t == S_{t-2}），触发效率守卫硬熔断；任务自动暂停以避免无效切换循环。使用 /recover 或补充上下文以继续。`,
          stateDeltaItem.tool,
          stateFp ?? batchFingerprint
        );
      }
      if (this.stateBounceCount >= thresholds.d3OscillationBreak) {
        return this.buildDomainLoopBreaker(
          "state_revisit",
          `检测到外部状态已连续 ${this.stateBounceCount} 次在两个旧状态之间反复切换；停止来回切换，先核对目标状态并改用新策略。`,
          stateDeltaItem.tool,
          stateFp ?? batchFingerprint
        );
      }

      this.noProgressActions = 0;
      this.resetStuckStreaks();
      this.blockedActionFingerprints.clear();
      this.releaseDomainRecovery();
      this.pushRecentStep({
        tool: stateDeltaItem.tool,
        actionKey: stateDeltaItem.actionFingerprint ?? stateDeltaItem.tool,
        outcomeKey: stateFp ?? stateDeltaItem.outputHash ?? "state_delta",
        failed: false,
        stateDelta: true,
      });
      return null;
    }

    // Resolve output hash & length across ALL tools (not only bash/verify).
    const resolvedItems = actionable.map((item) => {
      const normalized =
        item.outputHash === undefined && typeof item.output === "string"
          ? normalizeEvidenceOutput(item.output)
          : undefined;
      const outLen = item.outputLength ?? (normalized !== undefined ? normalized.length : 0);
      const outHash =
        item.outputHash ??
        (normalized !== undefined && normalized.length >= 16
          ? createHash("sha256").update(normalized).digest("hex")
          : undefined);
      const entityKey = item.entityKey ?? item.actionFingerprint;
      return { item, outLen, outHash, entityKey };
    });

    const primaryResolved = resolvedItems[resolvedItems.length - 1]!;
    const primaryActionKey = primaryResolved.item.actionFingerprint ?? primaryResolved.item.tool;
    const isPendingUnverifiableMutation = actionable.some(
      (item) =>
        !item.failed &&
        item.tool === "computer_use" &&
        item.actionKind === "mutate" &&
        item.stateChanged === undefined
    );
    const primaryOutcomeKey = primaryResolved.item.failed
      ? primaryResolved.item.failureFingerprint ?? "error"
      : isPendingUnverifiableMutation
        ? "pending_confirm"
        : primaryResolved.item.stateFingerprint ?? primaryResolved.outHash ?? "no_output";

    this.pushRecentStep({
      tool: primaryResolved.item.tool,
      actionKey: primaryActionKey,
      outcomeKey: primaryOutcomeKey,
      failed: primaryResolved.item.failed,
      stateDelta: false,
    });
    this.exactRepeatStreak = this.countEpochActionOutcomeRepeats(primaryActionKey, primaryOutcomeKey);
    this.oscillationCycles = this.detectActionOscillationCycles();

    // Check D3 action oscillation (A -> B -> A -> B with identical outcomes and zero state delta).
    if (this.oscillationCycles >= thresholds.d3OscillationHalt) {
      return this.buildHaltSignal(
        "oscillation",
        `检测到动作序列连续 ${this.oscillationCycles} 轮往复震荡且无新状态产生，触发效率守卫硬熔断；任务自动暂停以避免无限循环。使用 /recover 或补充上下文以继续。`,
        lastTool,
        batchFingerprint
      );
    }
    if (this.oscillationCycles >= thresholds.d3OscillationBreak) {
      return this.buildDomainLoopBreaker(
        "oscillation",
        `检测到动作序列已连续 ${this.oscillationCycles} 轮往复震荡且外部状态未变化；停止重复交替操作并切换交互策略。`,
        lastTool,
        batchFingerprint
      );
    }

    // Pending visual confirmation for unverifiable computer_use inputs (click/drag/type/key/scroll).
    if (isPendingUnverifiableMutation) {
      if (this.exactRepeatStreak >= thresholds.d1RepeatHalt) {
        return this.buildHaltSignal(
          "exact_repeat",
          `相同桌面输入动作已连续重复 ${this.exactRepeatStreak} 次且未产生确认的状态变化，触发效率守卫硬熔断；任务自动暂停。`,
          lastTool,
          batchFingerprint
        );
      }
      if (this.exactRepeatStreak >= thresholds.d1RepeatBreak) {
        return this.buildDomainLoopBreaker(
          "exact_repeat",
          `相同桌面输入动作已重复 ${this.exactRepeatStreak} 次且未见效果；停止原样重试，改用其他坐标、UIA 元素或快捷键。`,
          lastTool,
          batchFingerprint
        );
      }
      this.pendingVisualConfirmation = true;
      this.unconfirmedMutationCount++;
      if (this.unconfirmedMutationCount >= thresholds.d4ZeroDeltaHalt) {
        return this.buildHaltSignal(
          "zero_delta_mutation",
          `连续 ${this.unconfirmedMutationCount} 次桌面输入均未获得画面或 UI 变化确认，触发效率守卫硬熔断；任务自动暂停。`,
          lastTool,
          batchFingerprint
        );
      }
      if (this.unconfirmedMutationCount === thresholds.d4ZeroDeltaBreak) {
        return this.buildDomainLoopBreaker(
          "zero_delta_mutation",
          `连续 ${this.unconfirmedMutationCount} 次桌面输入未确认生效；请先调用 capture 检查实际窗口画面、焦点与坐标缩放。`,
          lastTool,
          batchFingerprint
        );
      }
      return null;
    }

    // D4: Paired capture/observe confirming zero state change after an unverifiable mutation,
    // OR an explicit zero-delta mutating action (e.g., browser_act click with stateChanged === false).
    const pairedCaptureNoChange =
      this.pendingVisualConfirmation &&
      actionable.some((item) => !item.failed && item.actionKind === "observe" && item.stateChanged === false);
    const directZeroDeltaMutation = actionable.some(
      (item) => !item.failed && item.actionKind === "mutate" && item.stateChanged === false
    );
    if (pairedCaptureNoChange || directZeroDeltaMutation) {
      if (pairedCaptureNoChange) {
        this.pendingVisualConfirmation = false;
        this.unconfirmedMutationCount = 0;
      }
      this.zeroDeltaMutationStreak++;
      if (this.zeroDeltaMutationStreak >= thresholds.d4ZeroDeltaHalt) {
        return this.buildHaltSignal(
          "zero_delta_mutation",
          `连续 ${this.zeroDeltaMutationStreak} 次变更操作后目标状态均未发生变化，触发效率守卫硬熔断；任务自动暂停以避免无效重试。使用 /recover 或补充上下文以继续。`,
          lastTool,
          batchFingerprint
        );
      }
      if (this.zeroDeltaMutationStreak >= thresholds.d4ZeroDeltaBreak) {
        return this.buildDomainLoopBreaker(
          "zero_delta_mutation",
          this.activeDomain === "computer_use"
            ? `连续 ${this.zeroDeltaMutationStreak} 次桌面操作后窗口画面与 UI 结构均未变化；请停止重复尝试当前方式，改用快捷键、UIA 元素索引或核对窗口 DPI/坐标映射。`
            : `连续 ${this.zeroDeltaMutationStreak} 次操作后目标状态未变化；停止原样重试并切换执行路径。`,
          lastTool,
          batchFingerprint
        );
      }
      if (this.zeroDeltaMutationStreak === thresholds.d4ZeroDeltaAdvise) {
        return this.buildDomainAdvisory(
          "zero_delta_mutation",
          this.activeDomain === "computer_use"
            ? `提示：最近 ${this.zeroDeltaMutationStreak} 次桌面操作后画面与 UI 结构均未变化；建议核对窗口焦点、坐标缩放/DPI 或改用 UIA 元素索引/快捷键。`
            : `提示：最近 ${this.zeroDeltaMutationStreak} 次操作后外部状态未变化，建议核对目标选择器或参数。`,
          lastTool,
          batchFingerprint
        );
      }
      return null;
    }

    // Axis 2 (+): Novel Non-Mutating Information / Grounding Gain
    let hasInfoDelta = false;
    for (const entry of resolvedItems) {
      const { item, outLen, outHash, entityKey } = entry;
      if (item.failed) continue;
      if (outHash && outLen >= 16) {
        if (outHash === this.lastObservedOutputHash) {
          this.identicalOutputStreak++;
        } else {
          this.lastObservedOutputHash = outHash;
          this.identicalOutputStreak = 1;
        }
      }
      const hasSubstantiveOutput = Boolean(outHash) && outLen >= 16;
      const isNewOutput = hasSubstantiveOutput && !this.seenNovelOutputHashes.has(outHash!);
      const isNewEntity = Boolean(entityKey) && !this.seenNovelActionFingerprints.has(entityKey!);
      if (entityKey) this.seenNovelActionFingerprints.add(entityKey);
      if (hasSubstantiveOutput) this.seenNovelOutputHashes.add(outHash!);
      if (item.stateChanged !== false && isNewOutput && (isNewEntity || !item.refreshPrimitive)) {
        hasInfoDelta = true;
      }
    }

    if (hasInfoDelta) {
      this.noNovelInfoStreak = 0;
      this.noProgressActions = 0;
      this.pureInfoDeltaStreak++;
      if (
        this.pureInfoDeltaStreak === thresholds.longExplorationHint ||
        (this.pureInfoDeltaStreak > thresholds.longExplorationHint &&
          (this.pureInfoDeltaStreak - thresholds.longExplorationHint) % 6 === 0)
      ) {
        return this.buildDomainAdvisory(
          "long_exploration",
          this.activeDomain === "computer_use"
            ? `已连续执行 ${this.pureInfoDeltaStreak} 步视觉/诊断探索并持续获得新信息；如已定位目标，请直接执行下一步桌面操作或说明阻塞。`
            : this.activeDomain === "research"
              ? `已连续执行 ${this.pureInfoDeltaStreak} 步信息检索并持续获得新信息；如证据已充分，请汇总结论并交付。`
              : `已连续执行 ${this.pureInfoDeltaStreak} 步只读诊断探索且仍在产出新信息；请尽快汇总已获取证据并推进目标交付，避免过长探索链路。`,
          lastTool,
          batchFingerprint
        );
      }
      return null;
    }

    // Axis 4 (-): Stuck Invariants (D1 exact/output repeat, D2 error streak, D5 zero-novelty spin)
    this.noNovelInfoStreak++;
    const hasFailedItem = actionable.some((item) => item.failed);
    const nonCodingDomain =
      this.activeDomain === "computer_use" ||
      this.activeDomain === "research" ||
      this.activeDomain === "document";

    // D1: Exact action+outcome repeat OR consecutive identical output repeat
    const repeatCount = Math.max(this.exactRepeatStreak, this.identicalOutputStreak);
    if (repeatCount >= thresholds.d1RepeatHalt) {
      return this.buildHaltSignal(
        "exact_repeat",
        `连续 ${repeatCount} 次执行产出完全相同的无新增信息结果，触发效率守卫硬熔断；任务自动暂停以避免无限循环。使用 /recover 或补充上下文以继续。`,
        lastTool,
        batchFingerprint
      );
    }

    // D2: Same error signature streak (even with slightly varied arguments)
    if (hasFailedItem && this.sameErrorStreak >= thresholds.d2ErrorHalt) {
      return this.buildHaltSignal(
        "error_streak",
        `工具 ${lastTool} 连续 ${this.sameErrorStreak} 次遭遇同类失败，触发效率守卫硬熔断；任务自动暂停以避免无限重试。使用 /recover 或补充上下文以继续。`,
        lastTool,
        batchFingerprint
      );
    }
    if (hasFailedItem && this.sameErrorStreak >= thresholds.d2ErrorBreak) {
      return this.buildDomainLoopBreaker(
        "error_streak",
        `工具 ${lastTool} 已连续 ${this.sameErrorStreak} 次遭遇同类失败；禁止继续以相近参数重试，请切换策略或核对前置条件。`,
        lastTool,
        batchFingerprint
      );
    }
    if (hasFailedItem && this.sameErrorStreak === thresholds.d2ErrorAdvise && nonCodingDomain) {
      return this.buildDomainAdvisory(
        "error_streak",
        `提示：工具 ${lastTool} 已连续 ${this.sameErrorStreak} 次出现同类报错；请先核对报错原因与参数约束再继续。`,
        lastTool,
        batchFingerprint
      );
    }

    if (nonCodingDomain) {
      this.noProgressActions++;
      if (this.noProgressActions >= thresholds.d5NoNovelHalt) {
        return this.buildHaltSignal(
          "zero_novel_info",
          `连续 ${this.noProgressActions} 个动作没有产生新状态或新信息，触发效率守卫硬熔断；任务自动暂停以避免无限循环。使用 /recover 或补充上下文以继续。`,
          lastTool,
          batchFingerprint
        );
      }
      if (repeatCount >= thresholds.d1RepeatBreak) {
        return this.buildDomainLoopBreaker(
          "exact_repeat",
          `检测到相同动作与结果已重复 ${repeatCount} 次；停止重复调用并切换路径。`,
          lastTool,
          batchFingerprint
        );
      }
      if (
        this.noProgressActions === thresholds.d5NoNovelBreak ||
        (this.noProgressActions > thresholds.d5NoNovelBreak && this.noProgressActions % 2 === 0)
      ) {
        return this.buildDomainLoopBreaker(
          "zero_novel_info",
          this.activeDomain === "computer_use"
            ? `连续 ${this.noProgressActions} 个桌面动作未产生新的画面或 UI 变化；请更换交互方式（UIA 元素索引 / 快捷键 / 核对窗口坐标）或如实说明阻塞。`
            : this.activeDomain === "research"
              ? `连续 ${this.noProgressActions} 个检索动作未获取新增信息；请更换关键词/信源，或直接基于已有证据总结。`
              : `连续 ${this.noProgressActions} 个动作未推进产物交付；请收敛并直接生成或校验目标产物。`,
          lastTool,
          batchFingerprint
        );
      }
      if (this.noProgressActions === thresholds.d5NoNovelAdvise) {
        return this.buildDomainAdvisory(
          "zero_novel_info",
          this.activeDomain === "computer_use"
            ? `提示：最近 ${this.noProgressActions} 步桌面操作未观测到新状态变化；建议调整操作方式或核对窗口状态。`
            : this.activeDomain === "research"
              ? `提示：最近 ${this.noProgressActions} 步检索未获取新信息；建议调整检索词或开始整理结论。`
              : `提示：最近 ${this.noProgressActions} 步未产生新进展；建议收敛到核心交付步骤。`,
          lastTool,
          batchFingerprint
        );
      }
      return null;
    }

    // Coding & General domains: preserve explicit recordProgress escalation contract (4 / 8 / 10 / 12)
    const signal = this.recordProgress({
      phase: this.phase,
      sourceTool: lastTool,
      kind: "no_progress",
      fingerprint: batchFingerprint,
      value: 0,
    });
    if (!signal) return null;
    this.lastStallKind = signal.code === "NO_PROGRESS_HALT" ? "zero_novel_info" : "zero_novel_info";
    return {
      ...signal,
      domain: this.activeDomain,
      stallKind: this.lastStallKind,
      ...(lastTool && !signal.tool ? { tool: lastTool } : {}),
    };
  }

  isActionBlocked(actionFingerprint: string): boolean {
    void actionFingerprint;
    return false;
  }

  isToolAllowed(tool: string, args: Record<string, unknown> = {}): boolean {
    void tool;
    void args;
    return true;
  }

  getRecoveryEpisode(): RecoveryEpisode | undefined {
    return this.progressState.recoveryEpisode;
  }

  /** 交付物是文档时，不要求家目录里的项目测试通过。 */
  acceptDocumentDeliverable(): void {
    if (!this.activeMutationId) return;
    this.unresolvedVerificationFamilies.clear();
    this.phase = "finalize";
    this.recoveryAllowedTools = new Set(["read", "bash"]);
    this.progressState = reduceProgressState(this.progressState, {
      type: "verification_finished",
      verifierId: "runtime:document",
      verdict: "pass",
      fingerprint: `document:${this.activeMutationId}`,
    });
  }

  getProgressState(): Readonly<ProgressState> {
    return {
      ...this.progressState,
      phase: this.phase,
      activeDomain: this.activeDomain,
      activeRootCauseId: this.activeRootCauseId ?? undefined,
      activeMutationId: this.activeMutationId ?? this.progressState.activeMutationId,
      activeMutationPaths: this.activeMutationId
        ? [...(this.mutationPaths.get(this.activeMutationId) ?? [])]
        : [...(this.progressState.activeMutationPaths ?? [])],
      activeMutationWorkspaceFingerprint: this.activeMutationWorkspaceFingerprint ?? this.progressState.activeMutationWorkspaceFingerprint,
      pendingSideEffectIds: [...this.pendingSideEffectIds].sort(),
      reconciledSideEffectIds: [...this.reconciledSideEffectIds].sort(),
      unresolvedVerificationFamilies: [...this.unresolvedVerificationFamilies].sort(),
    };
  }

  getActiveDomain(): TaskExecutionDomain {
    return this.activeDomain;
  }

  getStagnationMetrics(): StagnationMetrics {
    return {
      activeDomain: this.activeDomain,
      noProgressActions: this.noProgressActions,
      zeroDeltaMutationStreak: this.zeroDeltaMutationStreak,
      noNovelInfoStreak: this.noNovelInfoStreak,
      pureInfoDeltaStreak: this.pureInfoDeltaStreak,
      sameErrorStreak: this.sameErrorStreak,
      exactRepeatStreak: this.exactRepeatStreak,
      oscillationCycles: this.oscillationCycles,
      stateBounceCount: this.stateBounceCount,
      stallKind: this.lastStallKind,
      pendingVisualConfirmation: this.pendingVisualConfirmation,
    };
  }

  getPhase(): ProgressPhase {
    return this.phase;
  }

  getActiveMutationPaths(): string[] {
    return this.activeMutationId ? [...(this.mutationPaths.get(this.activeMutationId) ?? [])] : [];
  }

  canCompact(turn: number): boolean {
    if (this.compactions >= this.maxCompactions) return false;
    if (this.lastCompactionTurn === null) return true;
    return turn - this.lastCompactionTurn >= this.compactionCooldownTurns;
  }

  recordCompaction(turn: number): void {
    this.compactions++;
    this.lastCompactionTurn = turn;
  }

  formatSideEffectLedger(): string {
    if (this.sideEffects.size === 0) return "";
    const labels = {
      created: "创建",
      updated: "更新",
      created_then_updated: "创建后更新",
    } as const;
    const lines = [...this.sideEffects.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([target, mutation]) => `- ${target}：${labels[mutation]}`);
    return [
      "<run_side_effects>",
      "运行时已观测到以下成功文件变更；最终答复必须逐项披露，不得因上下文压缩而遗漏：",
      ...lines,
      "</run_side_effects>",
    ].join("\n");
  }
}
