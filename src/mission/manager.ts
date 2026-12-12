// ============================================================
// 轻灵 - Mission Manager (v0.5)
// 负责 Mission 的持久化、状态流转与队列管理
// ============================================================

import { TaskRunner } from "../utils/task-graph.js";
import { afterInterruption, canceled } from "../utils/task-lifecycle.js";
import * as fs from "fs/promises";
import * as path from "path";
import { existsSync } from "fs";
import {
  Mission,
  MissionPriority,
  MissionStatus,
  MissionEvent,
  MissionLifecyclePhase,
  MissionUnknownSideEffect,
  lifecyclePhaseToMissionStatus,
  missionControls,
  isTerminalMissionStatus,
  missionStatusToLifecyclePhase,
} from "./types.js";
import type { ExecutionStrategyTier, TaskCompletionStatus } from "../execution/types.js";
import { notifyMissionLog, notifyMissionProgress } from "./progress-notify.js";
import {
  atomicWriteJson,
  readJsonWithBackup,
} from "../persistence/atomic-json.js";
import { checkpoint, withJournal, type DurableRunRecord } from "../persistence/task-journal.js";

const PRIORITY_WEIGHT: Record<MissionPriority, number> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

/** Existence probe only. Callers must pass signal 0; this wrapper never chooses another signal. */
export type MissionProcessProbe = (pid: number, signal: 0) => boolean;

function defaultMissionProcessProbe(pid: number, signal: 0): boolean {
  return process.kill(pid, signal);
}

export function isMissionOwnerAlive(
  pid: number | undefined,
  probe: MissionProcessProbe = defaultMissionProcessProbe,
): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    return probe(pid as number, 0) !== false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class MissionManager {
  private stateDir: string;
  private readonly versions = new WeakMap<Mission, number>();
  private get database() { return path.join(this.stateDir, "..", "tasks.sqlite"); }
  private missions: Map<string, Mission> = new Map();
  private readonly processProbe: MissionProcessProbe;

  constructor(stateDir: string, options: { processProbe?: MissionProcessProbe } = {}) {
    this.stateDir = path.join(stateDir, "missions");
    this.processProbe = options.processProbe ?? defaultMissionProcessProbe;
  }

  async init(): Promise<void> {
    if (!existsSync(this.stateDir)) {
      await fs.mkdir(this.stateDir, { recursive: true });
    }
    await this.loadMissions();
    await this.reconcileInterruptedMissions();
  }

  async createMission(
    name: string,
    description: string,
    sessionId: string,
    options: {
      sourceMissionId?: string;
      strategyTier?: ExecutionStrategyTier;
      dependsOn?: string[];
      priority?: MissionPriority;
      timeoutMs?: number;
    } = {}
  ): Promise<Mission> {
    const dependsOn = options.dependsOn
      ? [...new Set(options.dependsOn.map((d) => d.trim()).filter(Boolean))]
      : undefined;
    if (dependsOn && dependsOn.length > 0) {
      for (const depId of dependsOn) {
        if (!this.missions.has(depId)) {
          throw this.createMissionError(
            "MISSION_DEPENDENCY_NOT_FOUND",
            `dependency mission not found: ${depId}`,
            400
          );
        }
      }
    }
    const mission: Mission = {
      id: `msn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name,
      description,
      status: "queued",
      lifecyclePhase: "pending",
      ...(options.strategyTier ? { strategyTier: options.strategyTier } : {}),
      ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
      ...(options.priority ? { priority: options.priority } : {}),
      ...(typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
      sessionId,
      sourceMissionId: options.sourceMissionId,
      lastContext: [],
      metrics: {
        startTime: Date.now(),
        totalTurns: 0,
        totalTokens: 0,
        totalToolCalls: 0,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.missions.set(mission.id, mission);
    await this.saveMission(mission, {
      missionId: mission.id,
      type: "state_changed",
      timestamp: Date.now(),
      data: {
        from: null,
        to: "queued",
        lifecyclePhase: "pending",
        reason: "mission_created",
        sourceMissionId: options.sourceMissionId ?? null,
      },
    });
    return mission;
  }

  async updateStatus(
    id: string,
    status: MissionStatus,
    error?: Mission["error"],
    meta: Record<string, unknown> = {}
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    const previousStatus = mission.status;
    if (canceled(previousStatus)) {
      if (status === previousStatus) return mission;
      throw this.createMissionError("MISSION_INVALID_TRANSITION", "Cannot reopen a canceled mission", 409);
    }
    if ((status === "running" || status === "queued") && mission.pendingSideEffectVerifications?.length) {
      throw this.createMissionError("MISSION_SIDE_EFFECT_UNVERIFIED", "Verify pending side effects before dispatch", 409);
    }
    const previousPhase = mission.lifecyclePhase ?? missionStatusToLifecyclePhase(previousStatus, mission.completionStatus);

    mission.status = status;
    if (typeof meta.completionStatus === "string") {
      mission.completionStatus = meta.completionStatus as TaskCompletionStatus;
    }
    if (typeof meta.lifecyclePhase === "string") {
      mission.lifecyclePhase = meta.lifecyclePhase as MissionLifecyclePhase;
    } else {
      mission.lifecyclePhase = missionStatusToLifecyclePhase(status, mission.completionStatus);
    }
    if (status === "running") mission.ownerPid = process.pid;
    if (error) mission.error = error;
    else if (status !== "failed") delete mission.error;
    mission.updatedAt = Date.now();

    if (isTerminalMissionStatus(status)) mission.metrics.endTime = Date.now();
    else delete mission.metrics.endTime;

    await this.saveMission(mission, {
      missionId: mission.id,
      type: "state_changed",
      timestamp: Date.now(),
      data: {
        from: previousStatus,
        to: status,
        fromPhase: previousPhase,
        toPhase: mission.lifecyclePhase,
        error: error ? { ...error } : null,
        ...meta,
      },
    });
    // Phase 3.5: 可选 Telegram/Slack 进度推送（失败不阻断使命）
    void notifyMissionProgress(mission, previousStatus, status).catch(() => undefined);
    return mission;
  }

  async transitionLifecyclePhase(
    id: string,
    phase: MissionLifecyclePhase,
    options: {
      reason?: string;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      planProgress?: Mission["planProgress"];
      error?: Mission["error"];
    } = {}
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (options.strategyTier) mission.strategyTier = options.strategyTier;
    if (options.planProgress) mission.planProgress = { ...options.planProgress };
    if (options.completionStatus) mission.completionStatus = options.completionStatus;
    const mappedStatus = lifecyclePhaseToMissionStatus(phase);
    return this.updateStatus(id, mappedStatus, options.error, {
      lifecyclePhase: phase,
      ...(options.completionStatus ? { completionStatus: options.completionStatus } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
    });
  }

  getMission(id: string): Mission | undefined {
    return this.missions.get(id);
  }

  getMissionOrThrow(id: string): Mission {
    const mission = this.missions.get(id);
    if (!mission) {
      throw this.createMissionError("MISSION_NOT_FOUND", `mission not found: ${id}`, 404);
    }
    return mission;
  }

  listMissions(): Mission[] {
    return Array.from(this.missions.values())
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Core 5.0: Dependency-aware, priority-ordered, concurrency-bounded scheduler.
   * Returns queued missions whose dependencies have all succeeded and that have
   * no unresolved unknown side effects, capped by available concurrency slots.
   */
  getRunnableMissions(options: { maxConcurrent?: number } = {}): Mission[] {
    return TaskRunner.ready(this.missions, {
      maxConcurrent: options.maxConcurrent,
      pending: m => m.status === "queued" && !m.pendingSideEffectVerifications?.length,
      verified: "succeeded",
      compare: (a, b) => PRIORITY_WEIGHT[b.priority ?? "normal"] - PRIORITY_WEIGHT[a.priority ?? "normal"]
        || a.createdAt - b.createdAt,
    });
  }

  /**
   * Core 5.0: Record an unverified non-idempotent side effect so crash/timeout
   * recovery forces verification instead of blind replay.
   */
  async recordUnknownSideEffect(
    id: string,
    entry: Omit<MissionUnknownSideEffect, "recordedAt"> & { recordedAt?: number }
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    const list = mission.pendingSideEffectVerifications ?? [];
    if (!list.some((item) => item.toolCallId === entry.toolCallId)) {
      list.push({
        toolCallId: entry.toolCallId,
        tool: entry.tool,
        recordedAt: entry.recordedAt ?? Date.now(),
        ...(entry.reason ? { reason: entry.reason } : {}),
      });
    }
    mission.pendingSideEffectVerifications = list;
    mission.updatedAt = Date.now();
    await this.saveMission(mission, {
      missionId: id,
      type: "log",
      timestamp: Date.now(),
      data: {
        message: `unknown side effect recorded for tool ${entry.tool} (${entry.toolCallId})`,
        toolCallId: entry.toolCallId,
        tool: entry.tool,
      },
    });
    return mission;
  }

  /**
   * Core 5.0: Clear verified side effects once operator/state check confirms
   * whether the external operation took effect.
   */
  async acknowledgeSideEffectVerification(
    id: string,
    toolCallIds?: string[]
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    const current = mission.pendingSideEffectVerifications ?? [];
    if (toolCallIds && toolCallIds.length > 0) {
      const removeSet = new Set(toolCallIds);
      mission.pendingSideEffectVerifications = current.filter((item) => !removeSet.has(item.toolCallId));
    } else {
      mission.pendingSideEffectVerifications = [];
    }
    if (mission.pendingSideEffectVerifications.length === 0) {
      delete mission.pendingSideEffectVerifications;
    }
    mission.updatedAt = Date.now();
    await this.saveMission(mission, {
      missionId: id,
      type: "control",
      timestamp: Date.now(),
      data: {
        action: "acknowledge_side_effect_verification",
        clearedToolCallIds: toolCallIds ?? "all",
      },
    });
    return mission;
  }

  async updateExecutionSnapshot(
    id: string,
    snapshot: {
      sessionId?: string;
      workflowRunId?: string;
      lastContext?: Mission["lastContext"];
      metrics?: Partial<Mission["metrics"]>;
      lifecyclePhase?: MissionLifecyclePhase;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      planProgress?: Mission["planProgress"];
    }
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (snapshot.sessionId) mission.sessionId = snapshot.sessionId;
    if (snapshot.workflowRunId) mission.workflowRunId = snapshot.workflowRunId;
    if (snapshot.lastContext) mission.lastContext = snapshot.lastContext.map((message) => ({ ...message }));
    if (snapshot.metrics) mission.metrics = { ...mission.metrics, ...snapshot.metrics };
    if (snapshot.lifecyclePhase) mission.lifecyclePhase = snapshot.lifecyclePhase;
    if (snapshot.completionStatus) mission.completionStatus = snapshot.completionStatus;
    if (snapshot.strategyTier) mission.strategyTier = snapshot.strategyTier;
    if (snapshot.planProgress) mission.planProgress = { ...snapshot.planProgress };
    mission.updatedAt = Date.now();
    await this.saveMission(mission);
    return mission;
  }

  async refresh(): Promise<void> {
    this.missions.clear();
    await this.loadMissions();
    await this.reconcileInterruptedMissions();
  }

  /**
   * Startup reconciliation moves running missions with no live owner
   * (including legacy snapshots that omit ownerPid) to paused. Paused is the
   * existing status resumeMission already accepts, so an explicit resume can
   * queue them again. This never starts or continues a mission by itself.
   */
  private async reconcileInterruptedMissions(): Promise<void> {
    const orphaned = [...this.missions.values()].filter(
      (mission) => mission.status === "running" && !isMissionOwnerAlive(mission.ownerPid, this.processProbe),
    );
    for (const mission of orphaned) {
      if (this.missions.get(mission.id)?.status !== "running") continue;
      const status = afterInterruption(Boolean(mission.pendingSideEffectVerifications?.length), "paused");
      await this.updateStatus(mission.id, status, undefined,
        status === "blocked" ? { reason: "pending_side_effect_verification", lifecyclePhase: "waiting_approval" }
          : { reason: "interrupted_on_restart" });
    }
  }

  async getMissionLogs(id: string): Promise<MissionEvent[]> {
    this.getMissionOrThrow(id);
    return withJournal(this.database, journal => journal.events("mission:" + id)
      .flatMap(event => event.payload.events as MissionEvent[]));
  }

  async appendLog(id: string, message: string, meta: Record<string, unknown> = {}): Promise<void> {
    const mission = this.getMissionOrThrow(id);
    mission.updatedAt = Date.now();
    await this.saveMission(mission, {
      missionId: id,
      type: "log",
      timestamp: Date.now(),
      data: {
        message,
        ...meta,
      },
    });
    // 里程碑日志可选推送（QLING_MISSION_NOTIFY_LOGS，默认 milestone）
    void notifyMissionLog(mission, message).catch(() => undefined);
  }

  pauseMission(id: string, reason?: string) { return this.applyControlTransition(id, "pause", reason); }
  resumeMission(id: string, reason?: string) { return this.applyControlTransition(id, "resume", reason); }
  cancelMission(id: string, reason?: string) { return this.applyControlTransition(id, "cancel", reason); }

  async retryMission(id: string): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (!isTerminalMissionStatus(mission.status)) {
      throw this.createMissionError(
        "MISSION_INVALID_TRANSITION",
        `mission ${id} must be terminal before retry`,
        409
      );
    }

    await this.saveMission(mission, {
      missionId: id,
      type: "control",
      timestamp: Date.now(),
      data: {
        action: "retry",
        from: mission.status,
      },
    });

    return this.createMission(mission.name, mission.description, mission.sessionId, {
      sourceMissionId: mission.id,
      ...(mission.strategyTier ? { strategyTier: mission.strategyTier } : {}),
      ...(mission.dependsOn && mission.dependsOn.length > 0 ? { dependsOn: mission.dependsOn } : {}),
      ...(mission.priority ? { priority: mission.priority } : {}),
      ...(typeof mission.timeoutMs === "number" && mission.timeoutMs > 0 ? { timeoutMs: mission.timeoutMs } : {}),
    });
  }

  private restore(row: DurableRunRecord) {
    const mission = checkpoint<Mission>(row);
    if (row.runId !== "mission:" + mission.id || !/^[\w.-]+$/.test(mission.id)) throw Error("Invalid mission identity");
    this.versions.set(mission, row.lastSeq);
    this.missions.set(mission.id, mission);
  }

  private async saveMission(mission: Mission, event?: MissionEvent): Promise<void> {
    const key = "mission:" + mission.id;
    const events = event ? [event] : [];
    if (event?.type === "state_changed" && event.data.action) {
      const { action, reason, from } = event.data;
      events.unshift({ ...event, type: "control", data: { action, reason, from } });
    }
    withJournal(this.database, journal => {
      try {
        this.versions.set(mission, journal.saveSnapshot(key, mission, this.versions.get(mission) ?? 0, events));
      } catch (error) {
        const stored = journal.getRun(key);
        if (stored) this.restore(stored);
        else this.missions.delete(mission.id);
        throw error;
      }
    });
    await atomicWriteJson(path.join(this.stateDir, mission.id + ".json"), mission, { backup: true });
  }

  private async loadMissions(): Promise<void> {
    const files = await fs.readdir(this.stateDir);
    if (existsSync(this.database)) {
      withJournal(this.database, journal => journal.listRuns({ sessionId: "mission" }).forEach(row => this.restore(row)));
    }
    for (const file of files) {
      if (!/^[\w.-]+\.json$/.test(file) || this.missions.has(file.slice(0, -5))) continue;
      const read = await readJsonWithBackup<Mission>(path.join(this.stateDir, file));
      if (!read || file !== read.value.id + ".json") {
        console.error(`[MissionManager] invalid legacy snapshot: ${file}`);
        continue;
      }
      const mission = read.value;
      const log = path.join(this.stateDir, mission.id + ".events.jsonl");
      const lines = existsSync(log) ? await fs.readFile(log, "utf8") : "";
      const events = lines.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as MissionEvent);
      if (events.some(e => e.missionId !== mission.id)) throw Error("Mismatched mission event");
      if (events.some(e => e.type === "control" && e.data.action === "cancel")) {
        mission.status = "canceled";
        mission.lifecyclePhase = "canceled";
      }
      withJournal(this.database, journal => {
        const key = "mission:" + mission.id;
        if (!journal.getRun(key)) journal.saveSnapshot(key, mission, 0, events);
        this.restore(journal.getRun(key)!);
      });
    }
  }

  private async applyControlTransition(id: string, action: keyof typeof missionControls, reason?: string): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    const { from, to } = missionControls[action];
    if (action === "resume" && mission.pendingSideEffectVerifications?.length) {
      throw this.createMissionError("MISSION_SIDE_EFFECT_UNVERIFIED",
        `mission ${id} has ${mission.pendingSideEffectVerifications.length} unverified side effect(s); call acknowledgeSideEffectVerification before resume`, 409);
    }
    if (!from.some(status => mission.status === status)) {
      throw this.createMissionError("MISSION_INVALID_TRANSITION",
        `mission ${id} cannot ${action} from ${mission.status}; allowed from ${from.join(", ")}`, 409);
    }
    const meta = { action, reason: reason ?? null };
    return this.updateStatus(id, to, undefined, meta);
  }

  private createMissionError(code: string, message: string, statusCode: number): Error & { code: string; statusCode: number } {
    const error = new Error(message) as Error & { code: string; statusCode: number };
    error.code = code;
    error.statusCode = statusCode;
    return error;
  }
}
