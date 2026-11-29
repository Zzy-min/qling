// ============================================================
// 轻灵 - Mission Manager (v0.5)
// 负责 Mission 的持久化、状态流转与队列管理
// ============================================================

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
  missionStatusToLifecyclePhase,
} from "./types.js";
import type { ExecutionStrategyTier, TaskCompletionStatus } from "../execution/types.js";
import { notifyMissionLog, notifyMissionProgress } from "./progress-notify.js";
import {
  atomicWriteJson,
  enqueueFileOperation,
  readJsonWithBackup,
} from "../persistence/atomic-json.js";

const TERMINAL_STATUSES = new Set<MissionStatus>(["succeeded", "exhausted", "failed", "canceled"]);
const PAUSABLE_STATUSES = new Set<MissionStatus>(["queued", "running", "blocked"]);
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
    await this.saveMission(mission);
    await this.appendEvent({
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

    if (TERMINAL_STATUSES.has(status)) mission.metrics.endTime = Date.now();
    else delete mission.metrics.endTime;

    await this.saveMission(mission);
    await this.appendEvent({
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
    const rawMax = options.maxConcurrent;
    const maxConcurrent =
      typeof rawMax === "number" && Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 4;
    const runningCount = [...this.missions.values()].filter((m) => m.status === "running").length;
    const availableSlots = Math.max(0, maxConcurrent - runningCount);
    if (availableSlots === 0) return [];

    const candidates = [...this.missions.values()].filter((mission) => {
      if (mission.status !== "queued") return false;
      if ((mission.pendingSideEffectVerifications?.length ?? 0) > 0) return false;
      if (mission.dependsOn && mission.dependsOn.length > 0) {
        return mission.dependsOn.every((depId) => this.missions.get(depId)?.status === "succeeded");
      }
      return true;
    });

    candidates.sort((a, b) => {
      const pa = PRIORITY_WEIGHT[a.priority ?? "normal"];
      const pb = PRIORITY_WEIGHT[b.priority ?? "normal"];
      if (pa !== pb) return pb - pa;
      return a.createdAt - b.createdAt;
    });

    return candidates.slice(0, availableSlots);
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
    await this.saveMission(mission);
    await this.appendEvent({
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
    await this.saveMission(mission);
    await this.appendEvent({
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
      if ((mission.pendingSideEffectVerifications?.length ?? 0) > 0) {
        await this.updateStatus(mission.id, "blocked", undefined, {
          reason: "pending_side_effect_verification",
          lifecyclePhase: "waiting_approval",
        });
      } else {
        await this.updateStatus(mission.id, "paused", undefined, { reason: "interrupted_on_restart" });
      }
    }
  }

  async getMissionLogs(id: string): Promise<MissionEvent[]> {
    this.getMissionOrThrow(id);
    const filePath = this.getEventPath(id);
    if (!existsSync(filePath)) return [];

    const raw = await fs.readFile(filePath, "utf-8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as MissionEvent);
  }

  async appendLog(id: string, message: string, meta: Record<string, unknown> = {}): Promise<void> {
    const mission = this.getMissionOrThrow(id);
    mission.updatedAt = Date.now();
    await this.saveMission(mission);
    await this.appendEvent({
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

  async pauseMission(id: string, reason?: string): Promise<Mission> {
    return this.applyControlTransition(id, "pause", "paused", PAUSABLE_STATUSES, reason);
  }

  async resumeMission(id: string, reason?: string): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if ((mission.pendingSideEffectVerifications?.length ?? 0) > 0) {
      throw this.createMissionError(
        "MISSION_SIDE_EFFECT_UNVERIFIED",
        `mission ${id} has ${mission.pendingSideEffectVerifications!.length} unverified side effect(s); call acknowledgeSideEffectVerification before resume`,
        409
      );
    }
    return this.applyControlTransition(id, "resume", "queued", new Set(["paused", "blocked"]), reason);
  }

  async cancelMission(id: string, reason?: string): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (TERMINAL_STATUSES.has(mission.status)) {
      throw this.createMissionError(
        "MISSION_INVALID_TRANSITION",
        `mission ${id} is already terminal (${mission.status})`,
        409
      );
    }
    return this.applyControlTransition(
      id,
      "cancel",
      "canceled",
      new Set(["queued", "running", "blocked", "paused"]),
      reason
    );
  }

  async retryMission(id: string): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (!TERMINAL_STATUSES.has(mission.status)) {
      throw this.createMissionError(
        "MISSION_INVALID_TRANSITION",
        `mission ${id} must be terminal before retry`,
        409
      );
    }

    await this.appendEvent({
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

  private async saveMission(mission: Mission): Promise<void> {
    const filePath = this.getMissionPath(mission.id);
    const snapshot = JSON.parse(JSON.stringify(mission)) as Mission;
    await atomicWriteJson(filePath, snapshot, { backup: true });
  }

  private async loadMissions(): Promise<void> {
    const files = await fs.readdir(this.stateDir);
    for (const file of files) {
      if (file.endsWith(".json")) {
        try {
          const filePath = path.join(this.stateDir, file);
          const read = await readJsonWithBackup<Mission>(filePath);
          if (!read) throw new Error("primary and backup snapshots are unreadable");
          if (read.source === "backup") {
            console.warn(`[MissionManager] recovered ${file} from local backup`);
          }
          const mission = read.value;
          this.missions.set(mission.id, mission);
        } catch (err) {
          console.error(`[MissionManager] Failed to load mission ${file}: ${(err as Error).message}`);
        }
      }
    }
  }

  private getMissionPath(id: string): string {
    return path.join(this.stateDir, `${id}.json`);
  }

  private getEventPath(id: string): string {
    return path.join(this.stateDir, `${id}.events.jsonl`);
  }

  private async appendEvent(event: MissionEvent): Promise<void> {
    const filePath = this.getEventPath(event.missionId);
    const line = JSON.stringify(event) + "\n";
    await enqueueFileOperation(filePath, () => fs.appendFile(filePath, line, "utf-8"));
  }

  private async applyControlTransition(
    id: string,
    action: "pause" | "resume" | "cancel",
    nextStatus: MissionStatus,
    allowedFrom: Set<MissionStatus>,
    reason?: string
  ): Promise<Mission> {
    const mission = this.getMissionOrThrow(id);
    if (!allowedFrom.has(mission.status)) {
      throw this.createMissionError(
        "MISSION_INVALID_TRANSITION",
        `mission ${id} cannot ${action} from ${mission.status}; allowed from ${Array.from(allowedFrom).join(", ")}`,
        409
      );
    }

    await this.appendEvent({
      missionId: id,
      type: "control",
      timestamp: Date.now(),
      data: {
        action,
        from: mission.status,
        reason: reason ?? null,
      },
    });

    return this.updateStatus(id, nextStatus, undefined, {
      action,
      reason: reason ?? null,
    });
  }

  private createMissionError(code: string, message: string, statusCode: number): Error & { code: string; statusCode: number } {
    const error = new Error(message) as Error & { code: string; statusCode: number };
    error.code = code;
    error.statusCode = statusCode;
    return error;
  }
}
