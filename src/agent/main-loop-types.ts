// ============================================================
// Agent 主循环宿主与结果共享契约（打破 main-loop <-> loop-* 环）
// ============================================================

import type { Message, ToolCall, ToolDefinition } from "../types.js";
import type { ToolPipeline } from "../pipeline/hooks.js";
import type { GuardConfig } from "../config.js";
import type { Channel } from "../channels/types.js";
import type { ApprovalGate } from "../guard/approval.js";
import type { KnowledgeAgentAdapter } from "../knowledge-agent.js";
import type { MemoryStore } from "../memory.js";
import type { WorkflowRuntime } from "../workflow-runtime.js";
import type { ContextCompactor } from "../context-compactor.js";
import type { VerificationAgent } from "../pipeline/verification.js";
import type { ExecutionEventBus } from "../execution/event-bus.js";
import type { RecoveryController } from "../execution/recovery-controller.js";
import type {
  DecisionRecord,
  ExecutionStrategyTier,
  RecoveryState,
  TaskCompletionStatus,
} from "../execution/types.js";
import type { ReflectionDecision, ToolOrchestratorDeps } from "./tool-orchestrator.js";
import type { LlmChatResponse } from "../providers/llm-types.js";
import type { UsageLedger } from "../usage-ledger.js";
import type { RunCheckpointStore } from "../runtime/run-checkpoint.js";
import type { ToolDispatcher } from "../tools/index.js";
import type { ProgressState, RunEfficiencyOptions } from "./run-efficiency.js";
import type { ProjectProfile } from "../runtime/project-profile.js";
import type { TokenCounters } from "./loop-telemetry.js";

export interface InnerLoopHost {
  messages: Message[];
  turnCount: number;
  sessionId: string;
  sessionLeaseToken?: string;
  maxIterations: number;
  iterationPolicy?: "fixed" | "continuous";
  maxModelTurns?: number;
  iterationBudget?: { modelTurns: number; checkpointedTurns?: number; initialToolCalls?: number };
  isCanceled?: () => boolean;
  signal?: AbortSignal;
  toolRepeatLimit: number;
  parseRetries: number;
  verificationCommand: string | null;
  counters: TokenCounters;
  compactionCount: number;
  toolCallTotal: number;
  toolFailureTotal: number;
  retryCountTotal: number;
  loggingFormat: "text" | "json";
  activeRunId?: string;

  compactor: ContextCompactor;
  pipeline: ToolPipeline;
  tools: ToolDefinition[];
  guardConfig: GuardConfig;
  channel: Channel | null;
  approvalGate: ApprovalGate;
  knowledgeAdapter: KnowledgeAgentAdapter;
  memoryStore: MemoryStore;
  workspaceDir: string;
  fileStateDir: string;
  ownedPaths?: string[];
  workflowRuntime: WorkflowRuntime;
  executionEventBus: ExecutionEventBus;
  recoveryController: RecoveryController;
  verifier: VerificationAgent;
  usageLedger?: UsageLedger;
  dispatchTool?: ToolDispatcher;
  recordRuntimeTool?: ToolOrchestratorDeps["recordRuntimeTool"];
  checkpointStore?: RunCheckpointStore;
  initialProgressState?: ProgressState;
  efficiencyOptions?: Partial<RunEfficiencyOptions>;
  deterministicVerificationAvailable?: boolean;
  requireWorkspaceMutation?: boolean;
  enforceResultEvaluation?: boolean;
  allowReasoningFallback?: boolean;
  projectProfile?: ProjectProfile;

  buildSystemPrompt: () => Promise<string>;
  chat: (systemPrompt: string, overrides?: Record<string, unknown>) => Promise<LlmChatResponse>;
  emit: (event: string, ...args: unknown[]) => void;
  runVerificationCommand: (cmd: string, runtime?: "native" | "wsl") => Promise<{ code: number; stdout: string; stderr: string }>;
  getRecoveryState: () => RecoveryState | null;
  reflectiveThink: (tc: ToolCall) => Promise<{ decision: ReflectionDecision; reason: string }>;
  checkAutoDream: () => Promise<void>;
  runStopHook?: (input: {
    lastAssistantText: string;
    stopHookActive: boolean;
  }) => Promise<{ blocked?: boolean; reason?: string }>;
  checkpointSession?: () => Promise<unknown>;
  checkpointStateDir?: string | null;
}

export type InnerLoopOutcome =
  | {
      status: "succeeded";
      text: string;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
      verificationEvidence?: string[];
    }
  | {
      status: "paused";
      text: string;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
      honestBlocked?: boolean;
      evidenceTier?: string;
    }
  | {
      status: "exhausted";
      text: string;
      iterations: number;
      completionStatus?: TaskCompletionStatus;
      strategyTier?: ExecutionStrategyTier;
      decisionLedger?: DecisionRecord[];
    };
