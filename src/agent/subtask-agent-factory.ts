// ============================================================
// 轻灵 - Subtask AgentLoop 延迟注入工厂（打破 subtask <-> agent-loop 环）
// ============================================================

import type { AgentConfig, Message, ToolDefinition } from "../types.js";
import type { TaskCompletionStatus } from "../execution/types.js";
import type { UsageLedgerSnapshot } from "../usage-ledger.js";

export interface SubtaskAgentRunOutcome {
  status: string;
  text: string;
  completionStatus?: TaskCompletionStatus;
}

export interface SubtaskAgentLoopLike {
  cancelActiveRun?(): boolean;
  waitForInit(): Promise<void>;
  getTools(): ToolDefinition[];
  setTools(tools: ToolDefinition[]): void;
  addUserMessage(content: string): void;
  runDetailed(): Promise<SubtaskAgentRunOutcome>;
  shutdown(): Promise<void>;
  getUsageSnapshot(): UsageLedgerSnapshot;
  getMessagesSnapshot?(): Message[];
  getSessionStats(): { turnCount: number };
}

export type SubtaskAgentFactory = (config: Partial<AgentConfig>) => SubtaskAgentLoopLike;

let registeredFactory: SubtaskAgentFactory | null = null;

export function registerSubtaskAgentFactory(factory: SubtaskAgentFactory): void {
  registeredFactory = factory;
}

export function createSubtaskAgentLoop(config: Partial<AgentConfig>): SubtaskAgentLoopLike {
  if (!registeredFactory) {
    throw new Error("SubtaskAgentFactory has not been registered; import agent-loop before running subtasks");
  }
  return registeredFactory(config);
}
