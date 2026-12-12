// ============================================================
// Qling 9.0 Track A — Hierarchical 4-Level Task Dependency Graph (TaskDAG)
// Mission -> Milestone -> Subtask -> Action
// Supports safe parallelism, dependency failure propagation,
// progress-preserving adaptive replanning, and side-effect reconciliation.
// ============================================================

import { TaskGraph, TaskRunner } from "../utils/task-graph.js";
import { afterInterruption } from "../utils/task-lifecycle.js";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { atomicWriteJson, readJsonWithBackup } from "../persistence/atomic-json.js";
import { checkpoint, withJournal } from "../persistence/task-journal.js";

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
  blockedByDependency?: string;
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

function copyNode(node: TaskDagNode): TaskDagNode {
  return {
    ...node,
    preconditions: [...node.preconditions], dependsOn: [...node.dependsOn],
    inputs: [...node.inputs], outputs: [...node.outputs],
    resourceKeys: [...node.resourceKeys], artifactRefs: [...node.artifactRefs],
  };
}

export class TaskDag {
  private revision = 0;
  private propagationOrder?: TaskDagNode[];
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
    let ordered = true;
    for (const node of state.nodes) {
      if (!node.id?.trim()) throw Error("Step ID cannot be empty");
      if (dag.nodes.has(node.id)) throw Error(`Duplicate step ID: ${node.id}`);
      if (ordered && node.dependsOn.some(id => !dag.nodes.has(id))) ordered = false;
      dag.nodes.set(node.id, copyNode(node));
    }
    if (!ordered) {
      dag.propagationOrder = new TaskGraph([...dag.nodes.values()]).ordered();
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
    this.propagationOrder?.push(node);
    this.updatedAt = Date.now();
    return copyNode(node);
  }

  getNode(id: string): TaskDagNode | undefined {
    const n = this.nodes.get(id);
    return n ? copyNode(n) : undefined;
  }

  listNodes(): TaskDagNode[] {
    return Array.from(this.nodes.values(), copyNode);
  }

  /**
   * Returns runnable pending nodes whose dependencies are ALL verified,
   * respecting maxConcurrent and avoiding conflicting write resourceKeys.
   */
  getRunnableNodes(maxConcurrent = 4): TaskDagNode[] {
    return TaskRunner.ready(this.nodes, {
      maxConcurrent,
      pending: n => n.status === "pending" && (n.sideEffectStatus !== "unknown" || n.idempotent),
      verified: "verified",
      locks: n => n.sideEffect === "none" ? [] : n.resourceKeys,
    }).map(copyNode);
  }

  markRunning(id: string): TaskDagNode {
    const node = this.requireNode(id);
    if (node.status === "verified") {
      throw new Error(`Refusing to re-run already verified node '${id}'`);
    }
    if (node.sideEffectStatus === "unknown" && !node.idempotent) {
      throw new Error(`Refusing blind re-execution of node '${id}' with unknown non-idempotent side effect`);
    }
    const unmet = TaskRunner.unmet(node, this.nodes, "verified");
    if (unmet.length > 0) {
      throw new Error(`Cannot start node '${id}'; unmet dependencies: ${unmet.join(", ")}`);
    }
    const retrying = node.status === "failed" || node.status === "blocked";
    node.status = "running";
    delete node.blockedByDependency;
    if (retrying) this.propagateDependencyFailures();
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    return copyNode(node);
  }

  markVerified(id: string, evidence: string, artifactRefs: string[] = []): TaskDagNode {
    const node = this.requireNode(id);
    if (!evidence.trim()) {
      throw new Error(`markVerified('${id}') requires non-empty verification evidence`);
    }
    const recovering = node.status === "blocked" || node.status === "failed";
    node.status = "verified";
    delete node.blockedByDependency;
    delete node.failureReason;
    node.verificationEvidence = evidence;
    node.sideEffectStatus = node.sideEffect === "none" ? "none" : "committed";
    if (artifactRefs.length > 0) {
      node.artifactRefs = Array.from(new Set([...node.artifactRefs, ...artifactRefs]));
    }
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    if (recovering) this.propagateDependencyFailures();
    return copyNode(node);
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
    return { node: copyNode(node), propagatedBlockedIds };
  }

  propagateDependencyFailures(): string[] {
    const newlyBlocked: string[] = [];
    for (const node of this.propagationOrder ?? this.nodes.values()) {
      // Older v1 snapshots only recorded the generated reason. Never unblock
      // independent policy holds or writes that still require reconciliation.
      const inherited = node.status === "blocked" && node.sideEffectStatus !== "unknown" &&
        (node.blockedByDependency !== undefined || node.failureReason?.startsWith("blocked by upstream dependency '"));
      if (node.status !== "pending" && !inherited) continue;
      const cause = node.dependsOn.find(id => {
        const status = this.nodes.get(id)?.status;
        return status === "failed" || status === "blocked";
      });
      if (!cause && !inherited) continue;
      if (cause && inherited && cause === node.blockedByDependency) continue;
      node.status = cause ? "blocked" : "pending";
      node.blockedByDependency = cause;
      node.failureReason = cause ? `blocked by upstream dependency '${cause}'` : undefined;
      this.updatedAt = node.updatedAt = Date.now();
      if (cause && !inherited) newlyBlocked.push(node.id);
    }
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

    // Check the complete edit before mutating any node. New nodes still require
    // their dependencies to exist when added, just as in addNode().
    const proposed = new Map<string, Pick<TaskDagNode, "id" | "dependsOn">>(this.nodes);
    for (const spec of replacements) {
      const current = this.nodes.get(spec.id);
      if (current?.status === "verified" || (current?.sideEffectStatus === "unknown" && !current.idempotent)) continue;
      const previous = proposed.get(spec.id);
      const dependsOn = spec.dependsOn ?? previous?.dependsOn ?? [];
      if (!previous && dependsOn.some(id => !proposed.has(id))) {
        throw Error(`Unknown dependency for new node '${spec.id}'`);
      }
      proposed.set(spec.id, { id: spec.id, dependsOn });
    }
    const order = new TaskGraph([...proposed.values()]).ordered().map(node => node.id);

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
        delete existing.blockedByDependency;
        existing.failureReason = undefined;
        existing.updatedAt = Date.now();
        addedOrUpdatedIds.push(existing.id);
      } else {
        this.addNode(spec);
        addedOrUpdatedIds.push(spec.id);
      }
    }

    this.propagationOrder = order.map(id => this.requireNode(id));
    this.propagateDependencyFailures();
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
    // Settle interrupted work and propagate failures before classifying any node.
    for (const node of this.nodes.values()) {
      if (node.status !== "running") continue;
      node.status = afterInterruption(node.sideEffect !== "none" && !node.idempotent, "pending");
      if (node.status === "blocked") {
        node.sideEffectStatus = "unknown";
        node.failureReason = "interrupted_with_unknown_side_effect";
      }
      this.updatedAt = node.updatedAt = Date.now();
    }
    this.propagateDependencyFailures();
    const report: RecoveryReconciliationReport = {
      safeToResumeNodeIds: [], requiresExternalReconciliationIds: [],
      blockedByDependencyIds: [], verifiedNodeIds: [],
    };
    for (const node of this.nodes.values()) {
      if (node.status === "verified") report.verifiedNodeIds.push(node.id);
      else if (node.sideEffectStatus === "unknown" && !node.idempotent) {
        report.requiresExternalReconciliationIds.push(node.id);
      } else if (node.status === "pending") report.safeToResumeNodeIds.push(node.id);
      else if (node.status === "blocked") report.blockedByDependencyIds.push(node.id);
    }
    return report;
  }

  acknowledgeReconciledNode(id: string, alreadyCommitted: boolean, evidence: string): TaskDagNode {
    const node = this.requireNode(id);
    if (alreadyCommitted) {
      return this.markVerified(id, evidence);
    }
    node.sideEffectStatus = "none";
    node.status = "pending";
    delete node.blockedByDependency;
    node.failureReason = undefined;
    node.updatedAt = Date.now();
    this.updatedAt = node.updatedAt;
    this.propagateDependencyFailures();
    return copyNode(node);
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
    if (!/^[\w.-]+$/.test(this.missionId)) throw Error("Invalid DAG mission identifier");
    const filePath = path.join(stateDir, "dags", `${this.missionId}.dag.json`);
    const state = this.toState();
    this.revision = withJournal(path.join(stateDir, "tasks.sqlite"), journal =>
      journal.saveSnapshot("dag:" + this.missionId, state, this.revision));
    await atomicWriteJson(filePath, state, { backup: true });
    return filePath;
  }

  static async load(stateDir: string, missionId: string): Promise<TaskDag | null> {
    if (!/^[\w.-]+$/.test(missionId)) return null;
    const database = path.join(stateDir, "tasks.sqlite");
    const row = existsSync(database) && withJournal(database, journal => journal.getRun("dag:" + missionId));
    if (row) {
      const saved = checkpoint<TaskDagState>(row);
      if (saved.missionId !== missionId || saved.version !== 1) throw Error("Invalid DAG checkpoint");
      const dag = TaskDag.fromState(saved);
      dag.revision = row.lastSeq;
      return dag;
    }
    const filePath = path.join(stateDir, "dags", `${missionId}.dag.json`);
    if (!existsSync(filePath)) return null;
    const snapshot = await readJsonWithBackup<TaskDagState>(filePath);
    const state = snapshot?.value;
    if (!state || state.missionId !== missionId || state.version !== 1 || !Array.isArray(state.nodes)) return null;
    const dag = TaskDag.fromState(state);
    if (snapshot?.source === "backup") {
      // The lost primary may have started a write after this snapshot.
      for (const node of dag.nodes.values()) {
        if (node.status === "pending" && node.sideEffect !== "none" && !node.idempotent) node.status = "running";
      }
      dag.reconcileAfterInterruption();
    }
    return dag;
  }

  private requireNode(id: string): TaskDagNode {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`TaskDagNode not found: ${id}`);
    return node;
  }
}
