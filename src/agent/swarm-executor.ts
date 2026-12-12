// ============================================================
// 轻灵 - v3.0 可运行 Swarm 波次执行器（agent-runtime 层）
// 基于 DAG 波次规划实现并发节点调度、Durable 幂等断点续跑、KillSwitch 急停挂起与 AG-UI 事件发射。
// ============================================================

import {
  planSwarmWaves,
  selectAgentForNode,
  type AgentCapabilityProfile,
  type SwarmNode,
  type SwarmRouteDecision,
} from "../agents/swarm-router.js";
import type { AgUiEvent } from "../execution/ag-ui-protocol.js";
import { TaskRunner } from "../utils/task-graph.js";
import { afterInterruption, canceled } from "../utils/task-lifecycle.js";
import { redactPromptDiagnostics } from "../harness/prompt-envelope.js";
import type { KillSwitchController } from "../guard/kill-switch.js";
import type { DurableEventLog } from "../session/durable-event-log.js";
import {
  discoverA2APeer,
  sendA2ATask,
  type A2AClientSecurityOptions,
} from "../channels/a2a-client.js";

export interface SwarmNodeResult {
  nodeId: string;
  agentId?: string;
  status: "succeeded" | "failed" | "skipped";
  output?: string;
  error?: string;
  durationMs: number;
}

export interface SwarmExecutionReport {
  runId: string;
  status: "succeeded" | "failed" | "aborted_kill_switch" | "canceled" | "blocked";
  wavesExecuted: number;
  results: Record<string, SwarmNodeResult>;
  skippedNodes: string[];
}

export interface SwarmExecutorOptions {
  signal?: AbortSignal;
  runId: string;
  sessionId?: string;
  failurePolicy?: "fail-fast" | "continue-independent";
  maxWaveConcurrency?: number;
  durableLog?: DurableEventLog;
  killSwitch?: KillSwitchController;
  onAgUiEvent?: (event: AgUiEvent) => void;
  executeNode: (input: {
    signal?: AbortSignal;
    node: SwarmNode;
    route: SwarmRouteDecision;
    dependencyOutputs: Record<string, string>;
  }) => Promise<string>;
}

export class SwarmWaveExecutor {
  constructor(private readonly options: SwarmExecutorOptions) {}

  async execute(
    nodes: SwarmNode[],
    profiles: AgentCapabilityProfile[]
  ): Promise<SwarmExecutionReport> {
    const plan = planSwarmWaves(nodes);
    const sessionId = this.options.sessionId ?? "swarm-default";
    const failurePolicy = this.options.failurePolicy ?? "fail-fast";
    const concurrency = Math.max(1, Math.floor(this.options.maxWaveConcurrency ?? 4));
    const results: Record<string, SwarmNodeResult> = {};
    const skippedNodes: string[] = [];

    // Clone profiles so activeTasks bookkeeping never mutates caller objects.
    const workingProfiles: AgentCapabilityProfile[] = profiles.map((p) => ({
      ...p,
      capabilities: [...p.capabilities],
      activeTasks: p.activeTasks ?? 0,
    }));

    const { durableLog, runId, signal } = this.options;
    const uncertain = new Set<string>();
    if (durableLog) {
      const run = durableLog.startRun(runId, sessionId, { totalNodes: plan.totalNodes });
      if (run.sessionId !== sessionId) throw new Error("Swarm session mismatch");
      const resumed = durableLog.resumeRun(runId, 0);
      for (const evt of resumed.events) {
        const nodeId = String(evt.payload.nodeId ?? "");
        if (evt.eventType === "node_started" && evt.payload.mutating) uncertain.add(nodeId);
        if (evt.eventType === "node_verified_absent") uncertain.delete(nodeId);
        if (evt.eventType === "node_completed") {
          uncertain.delete(nodeId);
          if (nodeId) {
            results[nodeId] = {
              nodeId,
              agentId: typeof evt.payload.agentId === "string" ? evt.payload.agentId : undefined,
              status: "succeeded",
              output: typeof evt.payload.output === "string" ? evt.payload.output : "",
              durationMs: Number(evt.payload.durationMs ?? 0),
            };
          }
        }
      }
      if (canceled(run.status)) return { runId, status: "canceled", wavesExecuted: 0, results, skippedNodes };
      if (afterInterruption(uncertain.size > 0, "pending") === "blocked") {
        durableLog.suspendRun(runId, { reason: "unknown_outcome", nodes: [...uncertain] });
        return { runId, status: "blocked", wavesExecuted: 0, results, skippedNodes };
      }
    }

    this.emit({
      type: "RUN_STARTED",
      threadId: sessionId,
      runId: this.options.runId,
      timestamp: Date.now(),
    });

    let wavesExecuted = 0;
    let hasFailure = false;

    const stopped = () => signal?.aborted || this.options.killSwitch?.isActive();
    if (stopped()) return this.interrupt(wavesExecuted, results, skippedNodes);
    for (const wave of plan.waves) {

      wavesExecuted++;
      const runnable: SwarmNode[] = [];

      for (const node of wave) {
        if (results[node.id]?.status === "succeeded") {
          continue;
        }
        const depBlocked = (node.dependsOn ?? []).some((depId) => {
          const depStatus = results[depId]?.status;
          return depStatus === "failed" || depStatus === "skipped";
        });
        if (depBlocked) {
          results[node.id] = {
            nodeId: node.id,
            status: "skipped",
            error: "Skipped due to failed/skipped upstream dependency",
            durationMs: 0,
          };
          skippedNodes.push(node.id);
          continue;
        }

        runnable.push(node);
      }

      await TaskRunner.bounded(runnable, {
        limit: concurrency,
        stop: () => Boolean(stopped()) || (hasFailure && failurePolicy === "fail-fast"),
        reserve: node => {
          const route = selectAgentForNode(node, workingProfiles);
          if (!route) return null;
          const profile = workingProfiles.find(p => p.id === route.agentId)!;
          profile.activeTasks = (profile.activeTasks ?? 0) + 1;
          return { route, profile };
        },
        unavailable: node => {
          hasFailure = true;
          results[node.id] = {
            nodeId: node.id, status: "failed", durationMs: 0,
            error: `No eligible agent found for role=${node.role}`,
          };
        },
        execute: async (node, { route, profile }) => {
          const startedAt = Date.now();
          this.emit({
            type: "TOOL_CALL_START",
            toolCallId: `${this.options.runId}:${node.id}`,
            toolCallName: `swarm:${route.agentId}`,
            timestamp: startedAt,
          });
          const dependencyOutputs: Record<string, string> = {};
          for (const depId of node.dependsOn ?? []) {
            const depRes = results[depId];
            if (depRes?.output !== undefined) {
              dependencyOutputs[depId] = depRes.output;
            }
          }
          try {
            signal?.throwIfAborted();
            durableLog?.appendEvent(runId, "node_started", {
              nodeId: node.id, mutating: node.role !== "explore" && node.role !== "review" || Boolean(node.ownedPaths?.length),
            });
            const output = await this.options.executeNode({
              signal,
              node,
              route,
              dependencyOutputs,
            });
            const durationMs = Math.max(0, Date.now() - startedAt);
            results[node.id] = {
              nodeId: node.id,
              agentId: route.agentId,
              status: "succeeded",
              output,
              durationMs,
            };
            this.options.durableLog?.appendEvent(
              this.options.runId,
              "node_completed",
              { nodeId: node.id, agentId: route.agentId, output: redactPromptDiagnostics(output), durationMs },
              { idempotencyKey: `${node.id}:completed` }
            );
            this.emit({
              type: "TOOL_CALL_RESULT",
              toolCallId: `${this.options.runId}:${node.id}`,
              content: output.slice(0, 1000),
              role: "tool",
              timestamp: Date.now(),
            });
          } catch (err) {
            hasFailure = true;
            const durationMs = Math.max(0, Date.now() - startedAt);
            const errorMessage = err instanceof Error ? err.message : String(err);
            results[node.id] = {
              nodeId: node.id,
              agentId: route.agentId,
              status: "failed",
              error: errorMessage,
              durationMs,
            };
            this.options.durableLog?.appendEvent(
              this.options.runId,
              "node_failed",
              { nodeId: node.id, agentId: route.agentId, error: redactPromptDiagnostics(errorMessage), durationMs }
            );
          } finally {
            if (profile) {
              profile.activeTasks = Math.max(0, (profile.activeTasks ?? 1) - 1);
            }
          }
        },
      });

      if (stopped()) return this.interrupt(wavesExecuted, results, skippedNodes);

      if (hasFailure && failurePolicy === "fail-fast") {
        break;
      }
    }

    // Mark any unvisited nodes as skipped when fail-fast halted early
    for (const node of nodes) {
      if (!results[node.id]) {
        results[node.id] = {
          nodeId: node.id,
          status: "skipped",
          error: "Skipped after fail-fast halt",
          durationMs: 0,
        };
        skippedNodes.push(node.id);
      }
    }

    const finalStatus = hasFailure ? "failed" : "succeeded";
    this.options.durableLog?.completeRun(this.options.runId, finalStatus, {
      wavesExecuted,
      completedNodes: Object.keys(results).filter((k) => results[k].status === "succeeded"),
    });
    if (finalStatus === "succeeded") {
      this.emit({
        type: "RUN_FINISHED",
        threadId: sessionId,
        runId: this.options.runId,
        timestamp: Date.now(),
        result: { wavesExecuted },
      });
    } else {
      this.emit({
        type: "RUN_ERROR",
        message: "Swarm execution completed with node failures",
        code: "SWARM_NODE_FAILED",
        timestamp: Date.now(),
      });
    }

    return {
      runId: this.options.runId,
      status: finalStatus,
      wavesExecuted,
      results,
      skippedNodes,
    };
  }

  private interrupt(
    wavesExecuted: number,
    results: Record<string, SwarmNodeResult>,
    skippedNodes: string[]
  ): SwarmExecutionReport {
    if (this.options.signal?.aborted) {
      const { runId, durableLog } = this.options;
      durableLog?.completeRun(runId, "canceled", { wavesExecuted });
      this.emit({ type: "RUN_ERROR", message: "Swarm canceled", code: "RUN_CANCELED", timestamp: Date.now() });
      return { runId, status: "canceled", wavesExecuted, results, skippedNodes };
    }
    this.options.durableLog?.suspendRun(this.options.runId, {
      reason: "KILL_SWITCH_ACTIVE",
      wavesExecuted,
      completedNodes: Object.keys(results).filter((k) => results[k].status === "succeeded"),
    });
    this.emit({
      type: "RUN_ERROR",
      message: "Swarm aborted due to active KillSwitch",
      code: "KILL_SWITCH_ACTIVE",
      timestamp: Date.now(),
    });
    return {
      runId: this.options.runId,
      status: "aborted_kill_switch",
      wavesExecuted,
      results,
      skippedNodes,
    };
  }

  private emit(event: AgUiEvent): void {
    this.options.onAgUiEvent?.(event);
  }
}

export function createFederatedNodeExecutor(options: {
  profiles: AgentCapabilityProfile[];
  localExecute: SwarmExecutorOptions["executeNode"];
  a2aOptions?: A2AClientSecurityOptions;
  verifyPeerOnDispatch?: boolean;
}): SwarmExecutorOptions["executeNode"] {
  const byId = new Map(options.profiles.map((p) => [p.id, p]));
  return async ({ node, route, dependencyOutputs, signal }) => {
    const profile = byId.get(route.agentId);
    if (!profile?.a2aEndpoint) {
      return options.localExecute({ node, route, dependencyOutputs, signal });
    }
    if (options.verifyPeerOnDispatch !== false) {
      await discoverA2APeer(profile.a2aEndpoint, { ...options.a2aOptions, signal });
    }
    const depsNote = Object.keys(dependencyOutputs).length
      ? `\nDependencies:\n${JSON.stringify(dependencyOutputs)}`
      : "";
    const taskRes = await sendA2ATask(
      profile.a2aEndpoint,
      {
        text: `[${node.id}] ${node.objective}${depsNote}`,
        sessionId: `swarm-${node.id}`,
      },
      { ...options.a2aOptions, signal }
    );
    return JSON.stringify({
      federatedPeer: profile.a2aEndpoint,
      remoteTaskId: taskRes.id,
      state: taskRes.status.state,
    });
  };
}
