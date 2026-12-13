// ============================================================
// 轻灵 - Workflow Runtime (v0.3)
// 负责状态机执行、Checkpoint 落盘、崩溃恢复
// ============================================================

import * as fs from "fs/promises";
import * as path from "path";
import { atomicWriteJson, enqueueFileOperation } from "./persistence/atomic-json.js";
import { WorkflowDefinition, WorkflowCheckpoint } from "./workflow-types.js";
import { Message, ToolCall, ToolResult } from "./types.js";

export class WorkflowRuntime {
  private checkpointDir: string;
  private currentCheckpoint: WorkflowCheckpoint | null = null;

  constructor(checkpointDir: string) {
    this.checkpointDir = checkpointDir;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.checkpointDir, { recursive: true });
  }

  /**
   * 开启一个新任务流
   */
  async start(workflow: WorkflowDefinition, sessionId: string, initialContext: Message[]): Promise<WorkflowCheckpoint> {
    const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const initial: WorkflowCheckpoint = {
      runId,
      workflowId: workflow.id,
      workflowDefinition: workflow,
      sessionId,
      status: "running",
      currentState: workflow.initialState,
      history: [],
      contextSnapshot: initialContext,
      pendingToolCalls: [],
      completedToolResults: [],
      updatedAt: Date.now(),
    };

    const snapshot = structuredClone(initial);
    return structuredClone(await this.publish(() => snapshot));
  }

  /**
   * 从 Checkpoint 恢复
   */
  async resume(runId: string): Promise<WorkflowCheckpoint> {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
      throw new Error(`Invalid workflow runId: ${runId}`);
    }
    return structuredClone(await this.publish(async () => {
      const raw = await fs.readFile(this.getCheckpointPath(runId), "utf8").catch(error => {
        if (error.code === "ENOENT") throw new Error(`Checkpoint not found for runId: ${runId}`);
        throw error;
      });
      const cp = JSON.parse(raw) as WorkflowCheckpoint;
      if (cp.runId !== runId) throw new Error("Checkpoint runId mismatch");
      if (!cp.workflowDefinition || cp.workflowDefinition.id !== cp.workflowId) {
        throw new Error(`Checkpoint ${runId} cannot be resumed: workflow definition is missing or inconsistent`);
      }
      const settled = new Set(cp.completedToolResults.map(result => result.tool_call_id));
      cp.pendingToolCalls = cp.pendingToolCalls.filter(call => !settled.has(call.id));
      if (cp.status !== "awaiting_approval") cp.status = "running";
      return cp;
    }));
  }

  /**
   * 状态迁移
   */
  async transitionTo(nextStateId: string, action?: string): Promise<void> {
    return this.change(cp => ({
      currentState: nextStateId,
      status: cp.workflowDefinition?.states[nextStateId]?.type === "end" ? "completed" : "running",
      history: [...cp.history, { timestamp: Date.now(), fromState: cp.currentState, toState: nextStateId, action }],
    }));
  }

  updateContext(messages: Message[]): Promise<void> {
    if (!this.currentCheckpoint) return Promise.resolve();
    const contextSnapshot = structuredClone(messages);
    return this.change(() => ({ contextSnapshot }));
  }

  setPendingTools(toolCalls: ToolCall[]): Promise<void> {
    if (!this.currentCheckpoint) return Promise.resolve();
    const pendingToolCalls = structuredClone(toolCalls);
    return this.change(() => ({ pendingToolCalls }));
  }

  addToolResult(result: ToolResult): Promise<void> {
    if (!this.currentCheckpoint) return Promise.resolve();
    const settled = structuredClone(result);
    return this.change(cp => ({
      pendingToolCalls: cp.pendingToolCalls.filter(call => call.id !== settled.tool_call_id),
      completedToolResults: [...cp.completedToolResults, settled],
      status: cp.status === "awaiting_approval" ? "running" : cp.status,
    }));
  }

  awaitApproval(): Promise<void> {
    return this.change(() => ({ status: "awaiting_approval" }));
  }

  fail(message: string, stack?: string): Promise<void> {
    return this.change(cp => ({ status: "failed", error: { message, stack, stateId: cp.currentState } }));
  }

  getCheckpoint(): WorkflowCheckpoint | null {
    return structuredClone(this.currentCheckpoint);
  }

  private async change(update: (cp: WorkflowCheckpoint) => Partial<WorkflowCheckpoint>): Promise<void> {
    if (!this.currentCheckpoint) return;
    await this.publish(() => {
      const cp = this.currentCheckpoint!;
      return { ...cp, ...update(cp) };
    });
  }

  // Serialize transitions on the directory, and atomic publication on the file.
  // A failed write must not be visible to the next transition or Dashboard.
  private publish(build: () => WorkflowCheckpoint | Promise<WorkflowCheckpoint>): Promise<WorkflowCheckpoint> {
    return enqueueFileOperation(this.checkpointDir, async () => {
      const cp = await build();
      cp.updatedAt = Date.now();
      await atomicWriteJson(this.getCheckpointPath(cp.runId), cp);
      this.currentCheckpoint = cp;
      return cp;
    });
  }


  private getCheckpointPath(runId: string): string {
    return path.join(this.checkpointDir, `${runId}.checkpoint.json`);
  }
}
