// ============================================================
// 轻灵 - v3.0 多智能体分层 Swarm 路由器与 DAG 波次编排器（domain 层）
// 负责拓扑波次规划、自动写路径冲突拆分与基于能力/并发/成本层级的智能体路由。
// ============================================================

import path from "node:path";
import {
  SubagentCoordinator,
  type CoordinatedSubagentRole,
  type SubtaskSpec,
} from "./coordinator.js";

export type AgentCostTier = "fast" | "balanced" | "flagship";
export type SwarmAgentRole = CoordinatedSubagentRole | (string & {});

export interface AgentCapabilityProfile {
  id: string;
  role: SwarmAgentRole;
  capabilities: string[];
  maxConcurrency: number;
  activeTasks?: number;
  costTier: AgentCostTier;
  a2aEndpoint?: string;
}

export interface SwarmNode {
  id: string;
  objective: string;
  role: SwarmAgentRole;
  requiredCapabilities: string[];
  dependsOn?: string[];
  ownedPaths?: string[];
  preferCostTier?: AgentCostTier;
}

export interface SwarmRouteDecision {
  nodeId: string;
  agentId: string;
  score: number;
  reason: string;
}

export interface SwarmWavePlan {
  waves: SwarmNode[][];
  totalNodes: number;
}

function normalizePathPrefix(p: string): string {
  return path.normalize(p).replace(/^[.][\\/]/, "").replace(/\\/g, "/").toLowerCase();
}

function ownedPathsOverlap(left: string[], right: string[]): boolean {
  for (const l of left) {
    const a = normalizePathPrefix(l);
    for (const r of right) {
      const b = normalizePathPrefix(r);
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Splits a single topological wave so no two `implement` (write) nodes in the same
 * parallel sub-wave share overlapping `ownedPaths`.
 */
function splitConflictingWriteNodes(waveNodes: SwarmNode[]): SwarmNode[][] {
  const subWaves: SwarmNode[][] = [];
  for (const node of waveNodes) {
    let placed = false;
    for (const bucket of subWaves) {
      if (node.role !== "implement" || !node.ownedPaths || node.ownedPaths.length === 0) {
        bucket.push(node);
        placed = true;
        break;
      }
      const hasConflict = bucket.some(
        (existing) =>
          existing.role === "implement" &&
          existing.ownedPaths &&
          existing.ownedPaths.length > 0 &&
          ownedPathsOverlap(existing.ownedPaths, node.ownedPaths!)
      );
      if (!hasConflict) {
        bucket.push(node);
        placed = true;
        break;
      }
    }
    if (!placed) {
      subWaves.push([node]);
    }
  }
  return subWaves;
}

export function planSwarmWaves(nodes: SwarmNode[]): SwarmWavePlan {
  const nodeMap = new Map<string, SwarmNode>();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      throw new Error(`Duplicate swarm node id: ${node.id}`);
    }
    nodeMap.set(node.id, node);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!nodeMap.has(dep)) {
        throw new Error(`Swarm node '${node.id}' depends on missing node '${dep}'`);
      }
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      dependents.get(dep)!.push(node.id);
    }
  }

  let ready = nodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .map((n) => n.id)
    .sort();

  const waves: SwarmNode[][] = [];
  let visited = 0;

  while (ready.length > 0) {
    const waveNodes = ready.map((id) => nodeMap.get(id)!);
    visited += waveNodes.length;
    waves.push(...splitConflictingWriteNodes(waveNodes));

    const nextReady: string[] = [];
    for (const id of ready) {
      for (const depId of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(depId) ?? 0) - 1;
        inDegree.set(depId, nextDeg);
        if (nextDeg === 0) {
          nextReady.push(depId);
        }
      }
    }
    ready = nextReady.sort();
  }

  if (visited !== nodes.length) {
    throw new Error("Swarm dependency graph contains a cycle");
  }

  return { waves, totalNodes: nodes.length };
}

export function selectAgentForNode(
  node: SwarmNode,
  profiles: AgentCapabilityProfile[]
): SwarmRouteDecision | null {
  const required = new Set(node.requiredCapabilities.map((c) => c.toLowerCase()));
  let best: SwarmRouteDecision | null = null;

  for (const profile of profiles) {
    if (profile.role !== node.role) continue;
    const active = profile.activeTasks ?? 0;
    if (active >= profile.maxConcurrency) continue;

    const caps = new Set(profile.capabilities.map((c) => c.toLowerCase()));
    let matched = 0;
    for (const req of required) {
      if (caps.has(req)) matched++;
    }
    if (required.size > 0 && matched < required.size) continue;

    const capScore = required.size > 0 ? (matched / required.size) * 50 : 25;
    const headroomScore = ((profile.maxConcurrency - active) / profile.maxConcurrency) * 20;
    const tierScore =
      node.preferCostTier && profile.costTier === node.preferCostTier
        ? 30
        : profile.costTier === "balanced"
          ? 15
          : 5;
    const totalScore = Math.round((capScore + headroomScore + tierScore) * 100) / 100;

    if (
      !best ||
      totalScore > best.score ||
      (totalScore === best.score && profile.id.localeCompare(best.agentId) < 0)
    ) {
      best = {
        nodeId: node.id,
        agentId: profile.id,
        score: totalScore,
        reason: `role=${profile.role} caps=${matched}/${required.size} tier=${profile.costTier}`,
      };
    }
  }

  return best;
}

export class SwarmOrchestrator {
  constructor(private readonly coordinator = new SubagentCoordinator()) {}

  planAndAssign(
    nodes: SwarmNode[],
    profiles: AgentCapabilityProfile[]
  ): {
    plan: SwarmWavePlan;
    assignments: SwarmRouteDecision[];
    unassigned: string[];
  } {
    const plan = planSwarmWaves(nodes);
    const assignments: SwarmRouteDecision[] = [];
    const unassigned: string[] = [];

    for (const wave of plan.waves) {
      for (const node of wave) {
        const decision = selectAgentForNode(node, profiles);
        if (!decision) {
          unassigned.push(node.id);
          continue;
        }
        assignments.push(decision);
      }
    }

    return { plan, assignments, unassigned };
  }

  registerWave(
    wave: SwarmNode[],
    defaults?: { wallClockMs?: number; tokens?: number; toolCalls?: number }
  ): void {
    for (const node of wave) {
      const hasWriteScope = Boolean(node.ownedPaths && node.ownedPaths.length > 0);
      const coordRole: CoordinatedSubagentRole =
        node.role === "implement" || (node.role !== "explore" && node.role !== "review" && hasWriteScope)
          ? "implement"
          : node.role === "review"
            ? "review"
            : "explore";
      const spec: SubtaskSpec = {
        id: node.id,
        objective: node.objective,
        returnContract: "structured_summary",
        role: coordRole,
        readOnly: coordRole !== "implement",
        ownedPaths:
          coordRole === "implement"
            ? node.ownedPaths && node.ownedPaths.length > 0
              ? node.ownedPaths
              : [`__unscoped/${node.id}`]
            : [],
        workspaceMode: coordRole === "implement" ? "worktree" : "shared_readonly",
        budget: {
          wallClockMs: defaults?.wallClockMs ?? 120_000,
          tokens: defaults?.tokens ?? 32_000,
          toolCalls: defaults?.toolCalls ?? 25,
        },
        allowedCommunication: ["coordinator"],
        cancellation: "cascade",
        acceptance: ["verified"],
      };
      this.coordinator.register(spec);
    }
  }
}
