// ============================================================
// 轻灵 - Subtask 隔离执行器
// 在同进程内创建独立 AgentLoop 实例；Phase 3.2 支持角色与回传契约
// ============================================================

import type { AgentConfig } from "../types.js";
import { AgentLoop } from "../agent-loop.js";
import type { TaskCompletionStatus } from "../execution/types.js";
import {
  type SubAgentRole,
  buildRoleSystemPreamble,
  extractEvidenceHints,
  extractFilesTouchedFromMessages,
  filterToolsForRole,
  formatSubAgentReturnContract,
  normalizeSubAgentRole,
  isKnownSubAgentRole,
} from "../agents/roles.js";
import type { UsageLedgerSnapshot } from "../usage-ledger.js";
import { getBackgroundTaskRegistry } from "../runtime/background-tasks.js";
import { getRuntimeExecutionIdentity } from "../runtime-paths.js";
import { getSubagentParentScope } from "../runtime/subagent-scope.js";
import type { SubagentHookRunner } from "../runtime/subagent-scope.js";
import { sealSubagentTools } from "./subtask-parallel.js";

export interface SubtaskConfig {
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
  /**
   * 子代理自报的完成判定（来自 AgentLoop 的结果判定器）。
   * success 只有在判定为 completed 且确有产出时才为 true；
   * 这里保留原始判定，方便父代理区分"跑完了"和"跑完了但没做成"。
   */
  completionStatus?: TaskCompletionStatus;
  /** success=false 时的机器可读原因 */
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

interface TimeoutController {
  setTimeout(callback: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimeoutController: TimeoutController = {
  setTimeout: (callback, timeoutMs) => setTimeout(callback, timeoutMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export async function runWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timers: TimeoutController = defaultTimeoutController
): Promise<T> {
  let handle: unknown;
  const timeout = new Promise<never>((_, reject) => {
    handle = timers.setTimeout(
      () => reject(new Error(`Subtask timeout after ${timeoutMs}ms`)),
      timeoutMs
    );
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (handle !== undefined) timers.clearTimeout(handle);
  }
}

export class SubtaskRunner {
  private parentConfig: Partial<AgentConfig>;
  private hookRunner: SubagentHookRunner | null;

  constructor(
    parentConfig: Partial<AgentConfig>,
    options?: { hookRunner?: SubagentHookRunner | null }
  ) {
    this.parentConfig = parentConfig;
    this.hookRunner = options?.hookRunner ?? null;
  }

  async run(config: SubtaskConfig): Promise<SubtaskResult> {
    const start = Date.now();
    const maxIter = config.maxIterations ?? 10;
    const timeout = config.timeoutMs ?? 120_000;
    if (!isKnownSubAgentRole(config.role)) {
      throw new Error(`SUBTASK_INVALID_ROLE: unknown role '${String(config.role)}'`);
    }
    const role = normalizeSubAgentRole(config.role);

    const baseTools =
      config.tools ??
      this.parentConfig.tools?.filter((t) => t.name !== "subtask") ??
      [];
    const tools = filterToolsForRole(baseTools, role);
    const parentScope = getSubagentParentScope();
    const hookRunner = this.hookRunner ?? parentScope?.hookRunner ?? null;
    const taskPreview = String(config.task ?? "").slice(0, 200);

    const subtaskConfig: Partial<AgentConfig> = {
      ...this.parentConfig,
      tools,
      maxIterations: maxIter,
      subagent: {
        parentSessionId:
          parentScope?.sessionId ??
          this.parentConfig.subagent?.parentSessionId ??
          "parent",
        role,
        mcpRegistry: parentScope?.mcpRegistry ?? this.parentConfig.subagent?.mcpRegistry,
      },
    };

    const subAgent = new AgentLoop(subtaskConfig);
    await subAgent.waitForInit();
    subAgent.setTools(sealSubagentTools(subAgent.getTools(), role));
    if (hookRunner) {
      try {
        await hookRunner.subagentStart({ role, task: taskPreview });
      } catch {
        // 生命周期钩子失败不跳过子任务，也不放宽工具白名单。
      }
    }

    const preamble = buildRoleSystemPreamble(role);
    let prompt = `${preamble}\n\n[子任务]\n${config.task}`;
    if (config.parentContext) {
      prompt =
        `${preamble}\n\n[父任务上下文]\n${config.parentContext}\n\n[子任务]\n${config.task}`;
    }
    subAgent.addUserMessage(prompt);

    let rawOutput = "";
    let success = false;
    let completionStatus: TaskCompletionStatus | undefined;
    let failureReason: SubtaskFailureReason | undefined;
    let backgroundTaskId: string | undefined;
    let backgrounded = false;
    let usage: UsageLedgerSnapshot = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costIsPartial: true,
      usageIsIncomplete: true,
      incompleteReasons: ["subagent_not_started"],
    };
    // 用 runDetailed() 而不是 run()：run() 只返回文本，把结果判定丢掉了，
    // 于是"模型返回空响应"或"计划未完成"也会被当成 success=true。
    // 父代理拿到的 ok 计数因此会虚高，聚合报告看起来成功但没有任何产出。
    const operation = subAgent.runDetailed();
    try {
      const outcome = await runWithTimeout(operation, timeout);
      rawOutput = outcome.text;
      completionStatus = outcome.status === "succeeded" ? outcome.completionStatus : undefined;
      const verdict = classifySubtaskOutcome(outcome.status, outcome.text, completionStatus);
      success = verdict.success;
      failureReason = verdict.failureReason;
    } catch (err) {
      const message = (err as Error).message;
      if (message.startsWith("Subtask timeout after")) {
        const task = getBackgroundTaskRegistry().startPromise({
          label: `subagent:${role}:${config.task.slice(0, 80)}`,
          cwd: this.parentConfig.runtime?.workspaceDir ?? process.cwd(),
          promise: operation
            .then((outcome) => outcome.text)
            .finally(async () => {
              await subAgent.shutdown().catch(() => undefined);
            }),
          onCancel: () => subAgent.shutdown(),
          timeoutMs: Math.max(timeout, 10 * 60 * 1000),
          owner: {
            workspaceDir: this.parentConfig.runtime?.workspaceDir ?? process.cwd(),
            ...getRuntimeExecutionIdentity(),
          },
        });
        backgroundTaskId = task.taskId;
        backgrounded = true;
        rawOutput = `子代理前台等待 ${timeout}ms 后转入后台；task_id=${task.taskId}`;
        // 转入后台只说明"还没结果"，不等于成功；父代理不应把它计入 ok。
        success = false;
        failureReason = "paused";
      } else {
        rawOutput = message;
        success = false;
        failureReason = "run_error";
      }
    } finally {
      usage = subAgent.getUsageSnapshot();
      if (!backgrounded) {
        try {
          await subAgent.shutdown();
        } catch {
          // ignore shutdown errors
        }
      }
      if (hookRunner) {
        try {
          await hookRunner.subagentStop({
            role,
            task: taskPreview,
            success,
            durationMs: Date.now() - start,
          });
        } catch {
          // 同上：停止钩子失败不改变子任务结果。
        }
      }
    }

    const messages = subAgent.getMessagesSnapshot?.() ?? [];
    const filesTouched = extractFilesTouchedFromMessages(messages);
    const summary = buildSummary(rawOutput, success, role, filesTouched);
    const evidence = extractEvidenceHints(rawOutput);
    if (!success) {
      evidence.unshift(`失败: ${rawOutput.slice(0, 200)}`);
    }

    const durationMs = Date.now() - start;
    const actualIterations = subAgent.getSessionStats().turnCount;
    if (backgrounded) {
      usage = {
        ...usage,
        costTicks: undefined,
        costUsd: undefined,
        costIsPartial: true,
        usageIsIncomplete: true,
        incompleteReasons: [...new Set([...usage.incompleteReasons, "subagent_backgrounded"])],
      };
    }
    const contractText = formatSubAgentReturnContract({
      role,
      success,
      durationMs,
      iterations: actualIterations,
      summary,
      filesTouched,
      evidence,
      rawOutput,
      usage,
    });

    return {
      success,
      output: contractText,
      iterations: actualIterations,
      durationMs,
      role,
      filesTouched,
      contractText,
      usage,
      usageIsIncomplete: usage.usageIsIncomplete,
      backgroundTaskId,
      completionStatus,
      failureReason,
    };
  }
}

/**
 * 判定子代理是否真的做成了事。
 *
 * 旧实现只要 AgentLoop 没抛异常就记 success=true，于是两类假成功会漏出去：
 *   1. 模型返回空响应后主动暂停 —— 文本是"模型返回空响应…已暂停"，却算成功；
 *   2. 结果判定器给出 incomplete/partially_completed —— 计划步骤没跑完，也算成功。
 * 两者都会让父代理的 ok 计数虚高，聚合报告"全部成功"但实际零产出。
 *
 * 这里以 AgentLoop 的 completionStatus 为准，并用"是否有非空正文"兜底：
 * 空输出永远不算成功，因为子代理的全部价值就是带回内容。
 */
export function classifySubtaskOutcome(
  status: string,
  text: string,
  completionStatus?: TaskCompletionStatus
): { success: boolean; failureReason?: SubtaskFailureReason } {
  const body = String(text ?? "").trim();
  if (status !== "succeeded") {
    const reason: SubtaskFailureReason =
      status === "canceled"
        ? "canceled"
        : status === "exhausted"
          ? "exhausted"
          : status === "paused"
            ? "paused"
            : "failed";
    return { success: false, failureReason: reason };
  }
  if (!body) {
    return { success: false, failureReason: "empty_output" };
  }
  switch (completionStatus) {
    case "completed_verified":
    case "completed_unverified":
      return { success: true };
    case "partially_completed":
      return { success: false, failureReason: "partially_completed" };
    case "incomplete":
      return { success: false, failureReason: "incomplete" };
    case "failed":
      return { success: false, failureReason: "failed" };
    default:
      // 判定器没有给出结论时，有正文即视为成功（保持旧行为，避免误伤）。
      return { success: true };
  }
}

function buildSummary(
  raw: string,
  success: boolean,
  role: SubAgentRole,
  files: string[]
): string {
  const firstLine =
    raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("【")) ?? "";
  const fileHint = files.length > 0 ? ` 触及 ${files.length} 个文件` : "";
  if (!success) {
    return `角色 ${role} 未完成${fileHint}: ${firstLine.slice(0, 120) || "见 evidence"}`;
  }
  return (
    firstLine.slice(0, 200) ||
    `角色 ${role} 已完成${fileHint}`
  );
}
