// ============================================================
// Qling 9.0 Track A — Hierarchical 4-Level Task Dependency Graph (TaskDAG)
// Mission -> Milestone -> Subtask -> Action
// Supports safe parallelism, dependency failure propagation,
// progress-preserving adaptive replanning, and side-effect reconciliation.
// ============================================================

import { existsSync } from "node:fs";
import * as path from "node:path";
import { atomicWriteJson, readJsonWithBackup } from "../persistence/atomic-json.js";

export type TaskNodeLevel = "mission" | "milestone" | "subtask" | "action";
export type TaskNodeStatus = "pending" | "running" | "verified" | "failed" | "blocked" | "skipped";
export type TaskSideEffectKind = "none" | "workspace" | "process" | "network" | "external";
export type TaskSideEffectStatus = "none" | "committed" | "unknown";

export interface TaskDagNode {
  id: string;
  level: TaskNodeLevel;
  parentId?: string;
  objective: string;
  preconditions: string[];
  dependsOn: string[];
  inputs: string[];
  outputs: string[];
  status: TaskNodeStatus;
  verificationCriteria?: string;
  verificationEvidence?: string;
  retryCount: number;
  maxRetries: number;
  sideEffect: TaskSideEffectKind;
  idempotent: boolean;
  sideEffectStatus: TaskSideEffectStatus;
  /** Shared resource locks (e.g. file path) to prevent concurrent write conflicts. */
  resourceKeys: string[];
  artifactRefs: string[];
  failureReason?: string;
  updatedAt: number;
}

export interface TaskDagNodeInput {
  id: string;
  level: TaskNodeLevel;
  parentId?: string;
  objective: string;
  preconditions?: string[];
  dependsOn?: string[];
  inputs?: string[];
  outputs?: string[];
  verificationCriteria?: string;
  maxRetries?: number;
  sideEffect?: TaskSideEffectKind;
  idempotent?: boolean;
  resourceKeys?: string[];
}

export interface TaskDagReplanRecord {
  timestamp: number;
  reason: string;
  preservedVerifiedIds: string[];
  preservedUnknownSideEffectIds: string[];
  addedOrUpdatedIds: string[];
}

export interface TaskDagState {
  version: 1;
  dagId: string;
  missionId: string;
  nodes: TaskDagNode[];
  replanHistory: TaskDagReplanRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface RecoveryReconciliationReport {
  safeToResumeNodeIds: string[];
  requiresExternalReconciliationIds: string[];
  blockedByDependencyIds: string[];
  verifiedNodeIds: string[];
}

export class TaskDag {
  private readonly nodes = new Map<string, TaskDagNode>();
  private readonly replanHistory: TaskDagReplanRecord[] = [];
  public readonly dagId: string;
  public readonly missionId: string;
  public readonly createdAt: number;
  public updatedAt: number;

  constructor(missionId: string, dagId?: string, createdAt?: number) {
    this.missionId = missionId;
    this.dagId = dagId ?? `dag_${Date.now()}`;
    this.createdAt = createdAt ?? Date.now();
    this.updatedAt = this.createdAt;
  }

  static fromState(state: TaskDagState): TaskDag {
    const dag = new TaskDag(state.missionId, state.dagId, state.createdAt);
    dag.updatedAt = state.updatedAt;
    for (const node of state.nodes) {
      dag.nodes.set(node.id, {
        ...node,
        preconditions: [...node.preconditions],
        dependsOn: [...node.dependsOn],
        inputs: [...node.inputs],
        outputs: [...node.outputs],
        resourceKeys: [...node.resourceKeys],
        artifactRefs: [...node.artifactRefs],
      });
    }
    dag.replanHistory.push(...state.replanHistory.map((r) => ({ ...r })));
    return dag;
  }

  addNode(input: TaskDagNodeInput): TaskDagNode {
    if (!input.id.trim()) throw new Error("TaskDagNode id must be non-empty");
    if (this.nodes.has(input.id)) {
      throw new Error(`Duplicate TaskDagNode id: ${input.id}`);
    }
    for (const dep of input.dependsOn ?? []) {
      if (dep === input.id) throw new Error(`Self-dependency on node '${input.id}'`);
      if (!this.nodes.has(dep)) {
        throw new Error(`Unknown dependency '${dep}' referenced by node '${input.id}'`);
      }
    }
    const sideEffect = input.sideEffect ?? "none";
    const node: TaskDagNode = {
      id: input.id,
      level: input.level,
      parentId: input.parentId,
      objective: input.objective,
      preconditions: [...(input.preconditions ?? [])],
      dependsOn: [...(input.dependsOn ?? [])],
      inputs: [...(input.inputs ?? [])],
      outputs: [...(input.outputs ?? [])],
      status: "pending",
      verificationCriteria: input.verificationCriteria,
      retryCount: 0,
      maxRetries: Math.max(0, input.maxRetries ?? (sideEffect === "none" ? 2 : 0)),
      sideEffect,
      idempotent: input.idempotent ?? sideEffect === "none",
      sideEffectStatus: "none",
      resourceKeys: [...(input.resourceKeys ?? [])],
      artifactRefs: [],
      updatedAt: Date.now(),
    };
    this.nodes.set(node.id, node);
    this.updatedAt = Date.now();
    return { ...node };
  }

  getNode(id: string): TaskDagNode | undefined {
    const n = this.nodes.get(id);
    return n ? { ...n } : undefined;
  }

  listNodes(): TaskDagNode[] {
    return Array.from(this.nodes.values()).map((n) => ({ ...n }));
  }

  /**
   * Returns runnable pending nodes whose dependencies are ALL verified,
   * respecting maxConcurrent and avoiding conflicting write resourceKeys.
   */
  getRunnableNodes(maxConcurrent = 4): TaskDagNode[] {
    const cap = Number.isFinite(maxConcurrent) ? Math.max(1, Math.floor(maxConcurrent)) : 4;
    const runningNodes = Array.from(this.nodes.values()).filter((n) => n.status === "running");
    const slots = Math.max(0, cap - runningNodes.length);
    if (slots === 0) return [];

    const lockedResources = new Set<string>();
    for (const rn of runningNodes) {
      if (rn.sideEffect !== "none") {
        for (const rk of rn.resourceKeys) lockedResources.add(rk);
      }
    }

    const selected: TaskDagNode[] = [];
    for (const node of this.nodes.values()) {
      if (selected.length >= slots) break;
      if (node.status !== "pending") continue;
      if (node.sideEffectStatus === "unknown" && !node.idempotent) continue;

      const depsSatisfied = node.dependsOn.every((depId) => this.nodes.get(depId)?.status === "verified");
      if (!depsSatisfied) continue;

      // Resource conflict protection for mutating nodes
      if (node.sideEffect !== "none" && node.resourceKeys.some((rk) => lockedResources.has(rk))) {
        continue;
      }
      if (node.sideEffect !== "none") {
        for (const rk of node.resourceKeys) lockedResources.add(rk);
      }
      selected.push({ ...node });
    }
    return selected;
  }

  markRunning(id: string): TaskDagNode {
    const node = this.requireNode(id);
    if (node.status === "verified") {
      throw new Error(`Refusing to re-run already verified node '${id}'`);
    }
    if (node.sideEffectStatus === "unknown" && !node.idempotent) {
      throw new Error(`Refusing blind re-execution of node '${id}' with unknown non-idempotent side effect`);
    }
    const unmet = node.dependsOn.filter((depId) => this.nodes.get(depId)?.status !== "verified");
    if (unmet.length > 0) {
      throw new Error(`Cannot start node '${id}'; unmet dependencies: ${unmet.join(", ")}`);
    }
    node.status = "running";
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    return { ...node };
  }

  markVerified(id: string, evidence: string, artifactRefs: string[] = []): TaskDagNode {
    const node = this.requireNode(id);
    if (!evidence.trim()) {
      throw new Error(`markVerified('${id}') requires non-empty verification evidence`);
    }
    node.status = "verified";
    node.verificationEvidence = evidence;
    node.sideEffectStatus = node.sideEffect === "none" ? "none" : "committed";
    if (artifactRefs.length > 0) {
      node.artifactRefs = Array.from(new Set([...node.artifactRefs, ...artifactRefs]));
    }
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    return { ...node };
  }

  markFailed(
    id: string,
    reason: string,
    options: { sideEffectUnknown?: boolean } = {}
  ): { node: TaskDagNode; propagatedBlockedIds: string[] } {
    const node = this.requireNode(id);
    node.status = "failed";
    node.failureReason = reason;
    node.retryCount += 1;
    if (options.sideEffectUnknown && node.sideEffect !== "none" && !node.idempotent) {
      node.sideEffectStatus = "unknown";
    }
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    const propagatedBlockedIds = this.propagateDependencyFailures();
    return { node: { ...node }, propagatedBlockedIds };
  }

  propagateDependencyFailures(): string[] {
    const newlyBlocked: string[] = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of this.nodes.values()) {
        if (node.status !== "pending") continue;
        const failedOrBlockedDep = node.dependsOn.find((depId) => {
          const st = this.nodes.get(depId)?.status;
          return st === "failed" || st === "blocked";
        });
        if (failedOrBlockedDep) {
          node.status = "blocked";
          node.failureReason = `blocked by upstream dependency '${failedOrBlockedDep}'`;
          node.updatedAt = Date.now();
          newlyBlocked.push(node.id);
          changed = true;
        }
      }
    }
    if (newlyBlocked.length > 0) this.updatedAt = Date.now();
    return newlyBlocked;
  }

  /**
   * Adaptive replanning: preserves ALL verified nodes and unknown-side-effect records,
   * updating/adding only pending/failed/blocked nodes.
   */
  replanPreservingVerified(reason: string, replacements: TaskDagNodeInput[]): TaskDagReplanRecord {
    const preservedVerifiedIds: string[] = [];
    const preservedUnknownSideEffectIds: string[] = [];
    const addedOrUpdatedIds: string[] = [];

    for (const node of this.nodes.values()) {
      if (node.status === "verified") preservedVerifiedIds.push(node.id);
      if (node.sideEffectStatus === "unknown") preservedUnknownSideEffectIds.push(node.id);
    }

    for (const spec of replacements) {
      const existing = this.nodes.get(spec.id);
      if (existing) {
        if (existing.status === "verified") continue; // NEVER overwrite verified work
        if (existing.sideEffectStatus === "unknown" && !existing.idempotent) continue; // NEVER erase unknown side effect
        existing.objective = spec.objective;
        existing.preconditions = [...(spec.preconditions ?? existing.preconditions)];
        existing.dependsOn = [...(spec.dependsOn ?? existing.dependsOn)];
        existing.inputs = [...(spec.inputs ?? existing.inputs)];
        existing.outputs = [...(spec.outputs ?? existing.outputs)];
        existing.verificationCriteria = spec.verificationCriteria ?? existing.verificationCriteria;
        existing.status = "pending";
        existing.failureReason = undefined;
        existing.updatedAt = Date.now();
        addedOrUpdatedIds.push(existing.id);
      } else {
        this.addNode(spec);
        addedOrUpdatedIds.push(spec.id);
      }
    }

    const record: TaskDagReplanRecord = {
      timestamp: Date.now(),
      reason,
      preservedVerifiedIds,
      preservedUnknownSideEffectIds,
      addedOrUpdatedIds,
    };
    this.replanHistory.push(record);
    this.updatedAt = record.timestamp;
    return record;
  }

  /**
   * Recovery reconciliation after crash/interruption:
   * - Running non-idempotent mutating nodes transition to unknown side-effect & require external check.
   * - Running read-only/idempotent nodes reset to pending for safe resume.
   */
  reconcileAfterInterruption(): RecoveryReconciliationReport {
    const safeToResumeNodeIds: string[] = [];
    const requiresExternalReconciliationIds: string[] = [];
    const blockedByDependencyIds: string[] = [];
    const verifiedNodeIds: string[] = [];

    for (const node of this.nodes.values()) {
      if (node.status === "verified") {
        verifiedNodeIds.push(node.id);
      } else if (node.status === "running") {
        if (node.sideEffect !== "none" && !node.idempotent) {
          node.status = "blocked";
          node.sideEffectStatus = "unknown";
          node.failureReason = "interrupted_with_unknown_side_effect";
          node.updatedAt = Date.now();
          requiresExternalReconciliationIds.push(node.id);
        } else {
          node.status = "pending";
          node.updatedAt = Date.now();
          safeToResumeNodeIds.push(node.id);
        }
      } else if (node.sideEffectStatus === "unknown" && !node.idempotent) {
        requiresExternalReconciliationIds.push(node.id);
      } else if (node.status === "pending") {
        safeToResumeNodeIds.push(node.id);
      } else if (node.status === "blocked") {
        blockedByDependencyIds.push(node.id);
      }
    }

    const extraBlocked = this.propagateDependencyFailures();
    for (const id of extraBlocked) {
      if (!blockedByDependencyIds.includes(id)) blockedByDependencyIds.push(id);
    }

    return {
      safeToResumeNodeIds,
      requiresExternalReconciliationIds,
      blockedByDependencyIds,
      verifiedNodeIds,
    };
  }

  acknowledgeReconciledNode(id: string, alreadyCommitted: boolean, evidence: string): TaskDagNode {
    const node = this.requireNode(id);
    if (alreadyCommitted) {
      return this.markVerified(id, evidence);
    }
    node.sideEffectStatus = "none";
    node.status = "pending";
    node.failureReason = undefined;
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    return { ...node };
  }

  toState(): TaskDagState {
    return {
      version: 1,
      dagId: this.dagId,
      missionId: this.missionId,
      nodes: this.listNodes(),
      replanHistory: this.replanHistory.map((r) => ({ ...r })),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  async save(stateDir: string): Promise<string> {
    const filePath = path.join(stateDir, "dags", `${this.missionId}.dag.json`);
    await atomicWriteJson(filePath, this.toState());
    return filePath;
  }

  static async load(stateDir: string, missionId: string): Promise<TaskDag | null> {
    const filePath = path.join(stateDir, "dags", `${missionId}.dag.json`);
    if (!existsSync(filePath)) return null;
    const state = (await readJsonWithBackup<TaskDagState>(filePath))?.value;
    if (!state || state.version !== 1 || !Array.isArray(state.nodes)) return null;
    return TaskDag.fromState(state);
  }

  private requireNode(id: string): TaskDagNode {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`TaskDagNode not found: ${id}`);
    return node;
  }
}
