// ============================================================
// 轻灵 - Subtask 共享类型契约（agent-runtime 层）
// ============================================================

import type { AgentConfig, Message } from "../types.js";
import type { TaskCompletionStatus } from "../execution/types.js";
import type { SubAgentRole } from "../agents/roles.js";
import type { UsageLedgerSnapshot } from "../usage-ledger.js";

export interface SubtaskConfig {
  signal?: AbortSignal;
  task: string;
  parentContext?: string;
  maxIterations?: number;
  depth?: number;
  tools?: AgentConfig["tools"];
  timeoutMs?: number;
  /** explore | implement | review */
  role?: SubAgentRole | string;
}

export interface SubtaskResult {
  success: boolean;
  output: string;
  iterations: number;
  durationMs: number;
  role: SubAgentRole;
  filesTouched: string[];
  /** 已格式化的回传契约（父代理应优先使用） */
  contractText: string;
  usage: UsageLedgerSnapshot;
  usageIsIncomplete: boolean;
  backgroundTaskId?: string;
  completionStatus?: TaskCompletionStatus;
  failureReason?: SubtaskFailureReason;
}

export type SubtaskFailureReason =
  | "empty_output"
  | "incomplete"
  | "partially_completed"
  | "failed"
  | "canceled"
  | "exhausted"
  | "paused"
  | "run_error";

export type SubtaskMessagesSnapshot = Message[];
