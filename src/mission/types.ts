// ============================================================
// 轻灵 - Mission Types (v0.5+)
// 使命级任务模型：支持异步脱离、队列管理、细粒度生命周期状态机与结果判定追踪
// ============================================================

import { Message, ToolCall, ToolResult } from "../types.js";
import type { ExecutionStrategyTier, TaskCompletionStatus } from "../execution/types.js";
import { WorkflowCheckpoint } from "../workflow-types.js";

export type MissionStatus =
  | "queued"
  | "running"
  | "blocked"
  | "paused"
  | "exhausted"
  | "succeeded"
  | "failed"
  | "canceled";

/**
 * 阶段三.3：细粒度任务生命周期状态机
 * 覆盖 Pending、Planning、Running、Verifying、Replanning、WaitingApproval、
 * Completed、PartiallyCompleted、Failed、Cancelled。
 */
export type MissionLifecyclePhase =
  | "pending"
  | "planning"
  | "running"
  | "verifying"
  | "replanning"
  | "waiting_approval"
  | "completed"
  | "partially_completed"
  | "failed"
  | "canceled";

const phaseStatus: Record<MissionLifecyclePhase, MissionStatus> = {
  pending: "queued", planning: "running", running: "running", verifying: "running", replanning: "running",
  waiting_approval: "blocked", completed: "succeeded", partially_completed: "paused", failed: "failed", canceled: "canceled",
};
const statusPhase: Record<MissionStatus, MissionLifecyclePhase> = {
  queued: "pending", running: "running", blocked: "waiting_approval", paused: "partially_completed",
  exhausted: "partially_completed", succeeded: "completed", failed: "failed", canceled: "canceled",
};

export const lifecyclePhaseToMissionStatus = (phase: MissionLifecyclePhase) => phaseStatus[phase];
export function missionStatusToLifecyclePhase(status: MissionStatus, completionStatus?: TaskCompletionStatus): MissionLifecyclePhase {
  return completionStatus === "partially_completed" && status !== "canceled" ? "partially_completed" : statusPhase[status];
}

export const missionControls = {
  pause: { from: ["queued", "running", "blocked"], to: "paused" },
  resume: { from: ["paused", "blocked"], to: "queued" },
  cancel: { from: ["queued", "running", "blocked", "paused"], to: "canceled" },
} satisfies Record<string, { from: MissionStatus[]; to: MissionStatus }>;

export function isTerminalMissionStatus(status: MissionStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "exhausted" || status === "canceled";
}

export type MissionPriority = "low" | "normal" | "high" | "critical";

export interface MissionUnknownSideEffect {
  toolCallId: string;
  tool: string;
  recordedAt: number;
  reason?: string;
}

export interface Mission {
  id: string;
  name: string;
  description: string;
  status: MissionStatus;
  /** 细粒度生命周期阶段（与 status 保持前后端一致） */
  lifecyclePhase?: MissionLifecyclePhase;
  /** 独立结果判定状态 */
  completionStatus?: TaskCompletionStatus;
  /** 动态推理策略层级 */
  strategyTier?: ExecutionStrategyTier;
  /** 关联的结构化计划进度 */
  planProgress?: {
    planId?: string;
    completedSteps: number;
    totalSteps: number;
    replanCount: number;
  };

  /** 关联的会话与工作流信息 */
  sessionId: string;
  workflowRunId?: string;
  sourceMissionId?: string;
  /** Core 5.0: 任务依赖的父 Mission ID 列表（全部 succeeded 后才可调度） */
  dependsOn?: string[];
  /** Core 5.0: 调度优先级（默认 normal） */
  priority?: MissionPriority;
  /** Core 5.0: 任务级超时预算（毫秒） */
  timeoutMs?: number;
  /** Core 5.0: 存在未知结果的非幂等副作用，恢复前需人工/状态核实 */
  pendingSideEffectVerifications?: MissionUnknownSideEffect[];

  /** 执行上下文快照 */
  lastContext: Message[];

  /** 统计数据 */
  metrics: {
    startTime: number;
    endTime?: number;
    totalTurns: number;
    totalTokens: number;
    totalToolCalls: number;
  };

  /**
   * Pid of the process that moved this mission to running.
   * Legacy snapshots omit it and are treated as not alive on restart.
   */
  ownerPid?: number;

  /** 错误信息 */
  error?: {
    message: string;
    code: string;
    stack?: string;
  };

  createdAt: number;
  updatedAt: number;
}

export interface MissionEvent {
  missionId: string;
  type: "state_changed" | "control" | "log";
  timestamp: number;
  data: Record<string, unknown>;
}
