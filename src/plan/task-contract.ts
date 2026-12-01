// ============================================================
// Qling 9.0 Track A — Immutable Task Contract, Goal Integrity,
// 5-Tier Context Assembly, Rehydration & Long-Horizon Drift Detection
// ============================================================

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { atomicWriteJson, readJsonWithBackup } from "../persistence/atomic-json.js";

export interface TaskBudget {
  maxWallClockMs?: number;
  maxTokens?: number;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxCostUsd?: number;
  maxRepairAttempts?: number;
  maxConcurrency?: number;
}

export interface TaskDeliverableSpec {
  id: string;
  description: string;
  targetPath?: string;
  required: boolean;
  verified?: boolean;
  artifactRef?: string;
}

export interface TaskContract {
  version: 1;
  contractId: string;
  missionId: string;
  /** Immutable original user goal — never overwritten by compaction or replanning. */
  originalGoal: string;
  /** SHA-256 fingerprint of normalized originalGoal. */
  goalHash: string;
  userConstraints: string[];
  requiredInputs: string[];
  deliverables: TaskDeliverableSpec[];
  acceptanceCriteria: string[];
  protectedRegions: string[];
  riskBoundaries: string[];
  budget: TaskBudget;
  unresolvedQuestions: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateTaskContractInput {
  missionId: string;
  originalGoal: string;
  userConstraints?: string[];
  requiredInputs?: string[];
  deliverables?: TaskDeliverableSpec[];
  acceptanceCriteria?: string[];
  protectedRegions?: string[];
  riskBoundaries?: string[];
  budget?: TaskBudget;
  unresolvedQuestions?: string[];
}

export function hashGoal(goal: string): string {
  const normalized = String(goal ?? "").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

function dedupeStrings(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items ?? []) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createTaskContract(input: CreateTaskContractInput): TaskContract {
  const originalGoal = String(input.originalGoal ?? "").trim();
  if (!originalGoal) {
    throw new Error("TaskContract requires a non-empty originalGoal");
  }
  const now = Date.now();
  return {
    version: 1,
    contractId: `ctr_${now}_${randomUUID().slice(0, 8)}`,
    missionId: input.missionId,
    originalGoal,
    goalHash: hashGoal(originalGoal),
    userConstraints: dedupeStrings(input.userConstraints),
    requiredInputs: dedupeStrings(input.requiredInputs),
    deliverables: (input.deliverables ?? []).map((d) => ({ ...d })),
    acceptanceCriteria: dedupeStrings(input.acceptanceCriteria),
    protectedRegions: dedupeStrings(input.protectedRegions),
    riskBoundaries: dedupeStrings(input.riskBoundaries),
    budget: { ...(input.budget ?? {}) },
    unresolvedQuestions: dedupeStrings(input.unresolvedQuestions),
    createdAt: now,
    updatedAt: now,
  };
}

export async function saveTaskContract(stateDir: string, contract: TaskContract): Promise<string> {
  const filePath = path.join(stateDir, "contracts", `${contract.missionId}.contract.json`);
  await atomicWriteJson(filePath, contract);
  return filePath;
}

export async function loadTaskContract(stateDir: string, missionId: string): Promise<TaskContract | null> {
  const filePath = path.join(stateDir, "contracts", `${missionId}.contract.json`);
  if (!existsSync(filePath)) return null;
  const loaded = (await readJsonWithBackup<TaskContract>(filePath))?.value;
  if (!loaded || loaded.version !== 1 || typeof loaded.originalGoal !== "string") return null;
  return loaded;
}

export type GoalIntegrityCheckpoint =
  | "post_decompose"
  | "post_milestone"
  | "post_replan"
  | "post_compaction"
  | "post_recovery"
  | "pre_delivery";

export interface GoalIntegritySnapshot {
  checkpoint: GoalIntegrityCheckpoint;
  activeGoalText: string;
  retainedConstraints: string[];
  verifiedDeliverableIds?: string[];
  satisfiedCriteria?: string[];
  completedNodeIds?: string[];
  attemptedReexecuteNodeIds?: string[];
  skippedRequiredNodeIds?: string[];
}

export interface GoalIntegrityIssue {
  code:
    | "GOAL_DRIFT"
    | "CONSTRAINT_DROPPED"
    | "UNVERIFIED_DELIVERABLE"
    | "UNSATISFIED_ACCEPTANCE_CRITERIA"
    | "DUPLICATE_COMPLETED_WORK"
    | "REQUIRED_NODE_SKIPPED";
  severity: "error" | "warning";
  message: string;
}

export interface GoalIntegrityReport {
  ok: boolean;
  checkpoint: GoalIntegrityCheckpoint;
  goalAligned: boolean;
  constraintRetentionRate: number;
  issues: GoalIntegrityIssue[];
}

/**
 * Deterministic goal-integrity & long-horizon drift checker.
 * Never relies on LLM self-attestation alone.
 */
export function checkGoalIntegrity(
  contract: TaskContract,
  snapshot: GoalIntegritySnapshot
): GoalIntegrityReport {
  const issues: GoalIntegrityIssue[] = [];

  // 1. Goal hash / containment check
  const activeHash = hashGoal(snapshot.activeGoalText);
  const goalAligned =
    activeHash === contract.goalHash ||
    snapshot.activeGoalText.replace(/\s+/g, " ").includes(contract.originalGoal.replace(/\s+/g, " "));
  if (!goalAligned) {
    issues.push({
      code: "GOAL_DRIFT",
      severity: "error",
      message: `Active goal drifted from immutable contract goalHash (${contract.goalHash.slice(0, 12)})`,
    });
  }

  // 2. Constraint retention check
  const retainedLower = snapshot.retainedConstraints.map((c) => c.toLowerCase());
  let retainedCount = 0;
  for (const constraint of contract.userConstraints) {
    const needle = constraint.toLowerCase();
    const present = retainedLower.some((c) => c === needle || c.includes(needle));
    if (present) {
      retainedCount++;
    } else {
      issues.push({
        code: "CONSTRAINT_DROPPED",
        severity: "error",
        message: `User constraint missing at checkpoint '${snapshot.checkpoint}': ${constraint}`,
      });
    }
  }
  const constraintRetentionRate =
    contract.userConstraints.length === 0
      ? 1
      : Number((retainedCount / contract.userConstraints.length).toFixed(4));

  // 3. Duplicate execution of already-completed nodes
  const completedSet = new Set(snapshot.completedNodeIds ?? []);
  for (const nodeId of snapshot.attemptedReexecuteNodeIds ?? []) {
    if (completedSet.has(nodeId)) {
      issues.push({
        code: "DUPLICATE_COMPLETED_WORK",
        severity: "error",
        message: `Attempted to re-execute already completed node '${nodeId}'`,
      });
    }
  }

  // 4. Required node improperly skipped
  for (const nodeId of snapshot.skippedRequiredNodeIds ?? []) {
    issues.push({
      code: "REQUIRED_NODE_SKIPPED",
      severity: "error",
      message: `Required node '${nodeId}' was skipped without completion`,
    });
  }

  // 5. Pre-delivery strict gate: all required deliverables & acceptance criteria must be verified
  if (snapshot.checkpoint === "pre_delivery") {
    const verifiedSet = new Set(snapshot.verifiedDeliverableIds ?? []);
    for (const deliverable of contract.deliverables) {
      if (deliverable.required && !verifiedSet.has(deliverable.id) && !deliverable.verified) {
        issues.push({
          code: "UNVERIFIED_DELIVERABLE",
          severity: "error",
          message: `Required deliverable '${deliverable.id}' (${deliverable.description}) is not verified`,
        });
      }
    }
    const satisfiedSet = new Set((snapshot.satisfiedCriteria ?? []).map((c) => c.toLowerCase()));
    for (const criterion of contract.acceptanceCriteria) {
      if (!satisfiedSet.has(criterion.toLowerCase())) {
        issues.push({
          code: "UNSATISFIED_ACCEPTANCE_CRITERIA",
          severity: "error",
          message: `Acceptance criterion not verified before delivery: ${criterion}`,
        });
      }
    }
  }

  return {
    ok: issues.filter((i) => i.severity === "error").length === 0,
    checkpoint: snapshot.checkpoint,
    goalAligned,
    constraintRetentionRate,
    issues,
  };
}

// ============================================================
// 5-Tier Long-Horizon Context Assembly & On-Demand Rehydration
// ============================================================

export interface TieredContextInput {
  /** Tier 0: Immutable Task Contract (never truncated). */
  contract: TaskContract;
  /** Tier 1: Active Working Context (current step, active files, recent tool outputs). */
  activeWorking: {
    currentStep?: string;
    activeFiles?: string[];
    recentToolResults?: string[];
  };
  /** Tier 2: Mission State (completed milestones, known failures, pending items). */
  missionState: {
    completedWork: string[];
    pendingWork: string[];
    knownFailures: string[];
    nextAction?: string;
  };
  /** Tier 3: Retrievable History snippets (on-demand rehydrated). */
  retrievedHistory?: Array<{ id: string; source: string; text: string }>;
  /** Tier 4: External Artifact references (content-addressed refs). */
  artifactRefs?: Array<{ ref: string; description: string }>;
  /** Character budget for Tiers 1-4 (Tier 0 is always preserved in full). */
  maxBodyChars?: number;
}

export interface AssembledTieredContext {
  tier0ContractBlock: string;
  fullPromptBlock: string;
  totalChars: number;
  truncatedTiers: string[];
  rehydratedCount: number;
}

export function assembleTieredContext(input: TieredContextInput): AssembledTieredContext {
  const c = input.contract;
  const tier0Lines = [
    "【Tier 0 · Immutable Task Contract】",
    `Goal (${c.goalHash.slice(0, 12)}): ${c.originalGoal}`,
    ...(c.userConstraints.length > 0
      ? ["Constraints:", ...c.userConstraints.map((item) => `- ${item}`)]
      : []),
    ...(c.protectedRegions.length > 0
      ? [`Protected Regions: ${c.protectedRegions.join(", ")}`]
      : []),
    ...(c.riskBoundaries.length > 0
      ? [`Risk Boundaries: ${c.riskBoundaries.join("; ")}`]
      : []),
    ...(c.deliverables.length > 0
      ? ["Deliverables:", ...c.deliverables.map((d) => `- [${d.verified ? "verified" : "pending"}] ${d.id}: ${d.description}`)]
      : []),
  ];
  const tier0ContractBlock = tier0Lines.join("\n");

  const tier1Block = [
    "【Tier 1 · Active Working Context】",
    ...(input.activeWorking.currentStep ? [`Current Step: ${input.activeWorking.currentStep}`] : []),
    ...(input.activeWorking.activeFiles?.length ? [`Active Files: ${input.activeWorking.activeFiles.join(", ")}`] : []),
    ...(input.activeWorking.recentToolResults?.length
      ? ["Recent Tool Results:", ...input.activeWorking.recentToolResults]
      : []),
  ].join("\n");

  const tier2Block = [
    "【Tier 2 · Mission State】",
    `Completed (${input.missionState.completedWork.length}): ${input.missionState.completedWork.join("; ") || "(none)"}`,
    `Pending (${input.missionState.pendingWork.length}): ${input.missionState.pendingWork.join("; ") || "(none)"}`,
    ...(input.missionState.knownFailures.length > 0
      ? [`Known Failures: ${input.missionState.knownFailures.join("; ")}`]
      : []),
    ...(input.missionState.nextAction ? [`Next Action: ${input.missionState.nextAction}`] : []),
  ].join("\n");

  const tier3Items = input.retrievedHistory ?? [];
  const tier3Block =
    tier3Items.length > 0
      ? [
          "【Tier 3 · Rehydrated History】",
          ...tier3Items.map((h) => `[${h.id} | ${h.source}] ${h.text}`),
        ].join("\n")
      : "";

  const tier4Items = input.artifactRefs ?? [];
  const tier4Block =
    tier4Items.length > 0
      ? [
          "【Tier 4 · External Artifacts】",
          ...tier4Items.map((a) => `- ${a.ref} (${a.description})`),
        ].join("\n")
      : "";

  const maxBodyChars = Math.max(500, input.maxBodyChars ?? 16_000);
  const truncatedTiers: string[] = [];
  const bodyParts: string[] = [];
  let used = 0;

  for (const [label, block] of [
    ["tier1", tier1Block],
    ["tier2", tier2Block],
    ["tier3", tier3Block],
    ["tier4", tier4Block],
  ] as const) {
    if (!block) continue;
    if (used + block.length <= maxBodyChars) {
      bodyParts.push(block);
      used += block.length;
    } else {
      const remaining = Math.max(0, maxBodyChars - used);
      if (remaining > 80) {
        bodyParts.push(`${block.slice(0, remaining - 24)}\n…[${label} truncated]`);
      }
      truncatedTiers.push(label);
      used = maxBodyChars;
    }
  }

  // Tier 0 is ALWAYS included intact and never subject to body truncation
  const fullPromptBlock = [tier0ContractBlock, ...bodyParts].join("\n\n");
  return {
    tier0ContractBlock,
    fullPromptBlock,
    totalChars: fullPromptBlock.length,
    truncatedTiers,
    rehydratedCount: tier3Items.length,
  };
}
