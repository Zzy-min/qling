import { TaskGraph, TaskRunner } from "../utils/task-graph.js";
import { assertActive, canceled } from "../utils/task-lifecycle.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getRuntimeRootsFromEnv, resolveEffectiveWorkspace, resolveWorkspaceStatePath } from "../runtime-paths.js";
import type { ExecutionStrategyTier } from "../execution/types.js";
import { atomicWriteTextSync, enqueueFileOperation } from "../persistence/atomic-json.js";
import { checkpoint, withJournal } from "../persistence/task-journal.js";

export type TaskPlanStatus =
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

export type TaskPlanStepStatus =
  | "pending"
  | "in_progress"
  | "verifying"
  | "completed"
  | "failed"
  | "skipped"
  | "blocked";

export interface TaskPlanStepInput {
  id?: string;
  title: string;
  dependsOn?: string[];
  order?: number;
  requiredTools?: string[];
  expectedOutput?: string;
  acceptanceCriteria?: string;
  status?: TaskPlanStepStatus;
  recoveryStrategy?: string;
  /** Caller-reported notes only; not proof of runtime verification. */
  verificationEvidence?: string;
  failureReason?: string;
}

export interface TaskPlanStep {
  id: string;
  title: string;
  dependsOn: string[];
  order: number;
  requiredTools: string[];
  expectedOutput: string;
  acceptanceCriteria: string;
  status: TaskPlanStepStatus;
  recoveryStrategy: string;
  /** Legacy field name for caller-reported notes, never a trusted verification result. */
  verificationEvidence?: string;
  failureReason?: string;
  updatedAt: number;
}

export interface TaskReplanHistoryEntry {
  timestamp: number;
  reason: string;
  preservedStepIds: string[];
  updatedStepIds: string[];
}

export interface StructuredTaskPlan {
  planId: string;
  objective: string;
  /** Immutable SHA-256 hash of the initial objective (PlanGuard invariant). */
  baselineObjectiveHash: string;
  strategyTier: ExecutionStrategyTier;
  status: TaskPlanStatus;
  steps: TaskPlanStep[];
  replanCount: number;
  replanHistory: TaskReplanHistoryEntry[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskPlanSummary {
  planId: string;
  objective: string;
  status: TaskPlanStatus;
  strategyTier: ExecutionStrategyTier;
  totalSteps: number;
  completedSteps: number;
  /** No trusted per-step verifier is connected yet; caller strings cannot increment this. */
  verifiedSteps: number;
  verificationStatus: "unverified";
  pendingSteps: number;
  inProgressSteps: number;
  failedSteps: number;
  blockedSteps: number;
  readyStepIds: string[];
  unmetStepIds: string[];
  /** All steps are reported completed or explicitly skipped; does not mean verified. */
  isComplete: boolean;
  isPartiallyComplete: boolean;
  replanCount: number;
}

export function hashPlanObjective(objective: string): string {
  return createHash("sha256")
    .update(objective.trim().replace(/\s+/g, " "), "utf8")
    .digest("hex")
    .slice(0, 24);
}

export function validatePlanDependencies(
  steps: ReadonlyArray<Pick<TaskPlanStep, "id" | "dependsOn">>
): { ok: boolean; error?: string; topologicalOrder: string[] } {
  try {
    const topologicalOrder = new TaskGraph(steps).ordered().map(step => step.id);
    return { ok: true, topologicalOrder };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), topologicalOrder: [] };
  }
}

function normalizeSteps(inputs: (TaskPlanStepInput | string)[], now: number): TaskPlanStep[] {
  return inputs.map((input, idx) => {
    const item = typeof input === "string" ? { title: input } : input;
    const id = item.id?.trim() || `step-${idx + 1}`;
    return {
      id,
      title: item.title.trim() || `步骤 ${idx + 1}`,
      dependsOn: Array.isArray(item.dependsOn)
        ? [...new Set(item.dependsOn.map((d) => String(d).trim()).filter(Boolean))]
        : idx > 0 && item.dependsOn === undefined
          ? []
          : [],
      order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : idx + 1,
      requiredTools: Array.isArray(item.requiredTools)
        ? item.requiredTools.map((t) => String(t).trim()).filter(Boolean)
        : [],
      expectedOutput: item.expectedOutput?.trim() || "完成该子任务并产生可验证证据",
      acceptanceCriteria: item.acceptanceCriteria?.trim() || "工具调用成功且结果通过验证",
      status: item.status ?? "pending",
      recoveryStrategy: item.recoveryStrategy?.trim() || "分析失败原因、切换工具或调整参数后重试",
      ...(item.verificationEvidence ? { verificationEvidence: item.verificationEvidence } : {}),
      ...(item.failureReason ? { failureReason: item.failureReason } : {}),
      updatedAt: now,
    };
  });
}

const doneStatuses = ["completed", "skipped"] as const;

/** Validate the whole proposed state, including dependents of a reopened prerequisite. */
function assertPlanStepState(steps: ReadonlyArray<TaskPlanStep>): void {
  const validStatuses = new Set<TaskPlanStepStatus>([
    "pending", "in_progress", "verifying", "completed", "failed", "skipped", "blocked",
  ]);
  const byId = new Map(steps.map(step => [step.id, step]));
  for (const step of steps) {
    if (!validStatuses.has(step.status)) {
      throw new Error(`Invalid plan step status for "${step.id}": ${String(step.status)}`);
    }
    if (step.status !== "in_progress" && step.status !== "verifying" && step.status !== "completed") continue;
    const unmet = TaskRunner.unmet(step, byId, doneStatuses);
    if (unmet.length > 0) {
      throw new Error(
        `Cannot set plan step "${step.id}" to ${step.status}: dependencies must be completed or explicitly skipped first: ${unmet.join(", ")}`,
      );
    }
  }
}

function validateSteps(steps: TaskPlanStep[], replan = false) {
  const validation = validatePlanDependencies(steps);
  if (!validation.ok) throw new Error(`Invalid ${replan ? "replanned task" : "task plan"} dependencies: ${validation.error}`);
  assertPlanStepState(steps);
  return validation.topologicalOrder;
}

function orderSteps(steps: TaskPlanStep[], replan = false) {
  const byId = new Map(steps.map(step => [step.id, step]));
  return validateSteps(steps, replan).map((id, index) => {
    const step = byId.get(id)!;
    step.order = index + 1;
    return step;
  });
}

function cloneStep(step: TaskPlanStep) {
  return { ...step, dependsOn: [...step.dependsOn], requiredTools: [...step.requiredTools] };
}

function planProgress(steps: readonly TaskPlanStep[]) {
  const counts: Record<TaskPlanStepStatus, number> = {
    completed: 0, skipped: 0, failed: 0, blocked: 0, verifying: 0, in_progress: 0, pending: 0,
  };
  for (const step of steps) counts[step.status]++;
  return { ...counts, done: counts.completed + counts.skipped, total: steps.length };
}

function statusFromProgress(p: ReturnType<typeof planProgress>, current: TaskPlanStatus): TaskPlanStatus {
  if (current === "canceled" || current === "waiting_approval") return current;
  if (!p.total) return "planning";
  if (p.done === p.total) return "completed";
  if (p.verifying) return "verifying";
  if (!p.in_progress && !p.pending && (p.failed || p.blocked)) {
    return p.done ? "partially_completed" : p.failed ? "failed" : "waiting_approval";
  }
  return p.in_progress || p.done || p.failed ? "running" : "pending";
}

export function derivePlanStatus(
  steps: readonly TaskPlanStep[], currentStatus: TaskPlanStatus = "pending"
): TaskPlanStatus {
  return statusFromProgress(planProgress(steps), currentStatus);
}

export function createStructuredTaskPlan(input: {
  planId?: string;
  objective: string;
  strategyTier?: ExecutionStrategyTier;
  steps: (TaskPlanStepInput | string)[];
  status?: TaskPlanStatus;
  now?: number;
}): StructuredTaskPlan {
  const now = input.now ?? Date.now();
  const objective = input.objective.trim();
  if (!objective) {
    throw new Error("Task plan objective cannot be empty");
  }
  const steps = orderSteps(normalizeSteps(input.steps, now));

  const status = input.status ?? derivePlanStatus(steps, "pending");
  return {
    planId: input.planId?.trim() || `plan_${randomUUID().slice(0, 12)}`,
    objective,
    baselineObjectiveHash: hashPlanObjective(objective),
    strategyTier: input.strategyTier ?? "full_plan",
    status,
    steps,
    replanCount: 0,
    replanHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function getReadyPlanSteps(plan: StructuredTaskPlan): TaskPlanStep[] {
  if (canceled(plan.status) || plan.status === "waiting_approval") return [];
  return TaskRunner.ready(new Map(plan.steps.map(step => [step.id, step])), {
    pending: step => step.status === "pending" || step.status === "in_progress",
    maxConcurrent: plan.steps.length,
    verified: doneStatuses,
  });
}

export function updatePlanStepStatus(
  plan: StructuredTaskPlan,
  stepId: string,
  update: {
    status: TaskPlanStepStatus;
    verificationEvidence?: string;
    failureReason?: string;
    expectedOutput?: string;
    acceptanceCriteria?: string;
    now?: number;
  }
): StructuredTaskPlan {
  const now = update.now ?? Date.now();
  assertActive(plan.status);
  const target = plan.steps.find((s) => s.id === stepId);
  if (!target) {
    throw new Error(`Plan step "${stepId}" not found in plan "${plan.planId}"`);
  }
  const nextSteps = plan.steps.map(cloneStep);
  const next = nextSteps[plan.steps.indexOf(target)];
  next.status = update.status;
  for (const key of ["verificationEvidence", "failureReason", "expectedOutput", "acceptanceCriteria"] as const) {
    if (update[key] !== undefined) next[key] = update[key];
  }
  validateSteps(nextSteps);
  if (plan.status !== "waiting_approval" && next.status === target.status &&
      next.verificationEvidence === target.verificationEvidence && next.failureReason === target.failureReason &&
      next.expectedOutput === target.expectedOutput && next.acceptanceCriteria === target.acceptanceCriteria) return plan;
  next.updatedAt = now;

  const nextStatus = derivePlanStatus(nextSteps, plan.status === "waiting_approval" ? "running" : plan.status);
  return derivePlan(plan, { steps: nextSteps, status: nextStatus, updatedAt: now });
}

/**
 * Dynamic replanning with PlanGuard protection:
 * 1. Verifies the baseline objective hash was not silently mutated.
 * 2. Preserves all steps that are already completed, avoiding duplicate work.
 * 3. Replaces or updates remaining/failed steps and validates the new dependency DAG.
 */
export function replanStructuredTaskPlan(
  plan: StructuredTaskPlan,
  options: {
    reason: string;
    newSteps: (TaskPlanStepInput | string)[];
    objective?: string;
    allowObjectiveOverride?: boolean;
    now?: number;
  }
): StructuredTaskPlan {
  const now = options.now ?? Date.now();
  assertActive(plan.status);
  if (
    options.objective &&
    hashPlanObjective(options.objective) !== plan.baselineObjectiveHash &&
    !options.allowObjectiveOverride
  ) {
    throw new Error(
      "PlanGuard violation: dynamic replanning cannot alter the baseline task objective without explicit override"
    );
  }

  const oldPlanIds = new Set(plan.steps.map((s) => s.id));
  const preservedSteps = plan.steps.filter(step => step.status === "completed").map(cloneStep);
  const preservedIds = new Set(preservedSteps.map((s) => s.id));

  const candidateIncoming = normalizeSteps(options.newSteps, now).filter(
    (step) => !preservedIds.has(step.id)
  );

  const proposed = [...preservedSteps, ...candidateIncoming];
  const validIds = new Set(proposed.map(s => s.id));
  const oldStatusById = new Map(plan.steps.map((step) => [step.id, step.status]));
  for (const step of proposed) {
    // Pending replacements may drop old removed dependencies. Active/completed steps must
    // never become valid merely because an unresolved prerequisite was silently removed.
    step.dependsOn = step.dependsOn.filter((depId) => {
      if (validIds.has(depId) || !oldPlanIds.has(depId)) return true;
      if (oldStatusById.get(depId) === "skipped") return false; // Explicitly waived prerequisite.
      return step.status === "in_progress" || step.status === "verifying" || step.status === "completed";
    });
  }

  const combinedSteps = orderSteps(proposed, true);

  const nextStatus = derivePlanStatus(combinedSteps, "running");
  return derivePlan(plan, {
    objective: options.allowObjectiveOverride && options.objective ? options.objective.trim() : plan.objective,
    steps: combinedSteps,
    status: nextStatus,
    replanCount: plan.replanCount + 1,
    replanHistory: [
      ...plan.replanHistory,
      {
        timestamp: now,
        reason: options.reason.trim() || "runtime replan",
        preservedStepIds: [...preservedIds],
        updatedStepIds: candidateIncoming.map((s) => s.id),
      },
    ],
    updatedAt: now,
  });
}

export const replanTaskPlan = replanStructuredTaskPlan;

export function summarizeTaskPlan(plan: StructuredTaskPlan): TaskPlanSummary {
  const progress = planProgress(plan.steps);
  const { done: completedSteps, total: totalSteps } = progress;
  const unmetStepIds = plan.steps.filter(s => s.status !== "completed" && s.status !== "skipped").map(s => s.id);
  const isComplete = totalSteps > 0 && completedSteps === totalSteps;
  const isPartiallyComplete = completedSteps > 0 && completedSteps < totalSteps;
  const readyStepIds = getReadyPlanSteps(plan).map((s) => s.id);

  return {
    planId: plan.planId,
    objective: plan.objective,
    status: statusFromProgress(progress, plan.status),
    strategyTier: plan.strategyTier,
    totalSteps,
    completedSteps,
    // Bookkeeping is never deterministic verification evidence.
    verifiedSteps: 0,
    verificationStatus: "unverified",
    pendingSteps: progress.pending,
    inProgressSteps: progress.in_progress + progress.verifying,
    failedSteps: progress.failed,
    blockedSteps: progress.blocked,
    readyStepIds,
    unmetStepIds,
    isComplete,
    isPartiallyComplete,
    replanCount: plan.replanCount,
  };
}

export function formatTaskPlanMarkdown(plan: StructuredTaskPlan): string {
  const summary = summarizeTaskPlan(plan);
  const lines: string[] = [
    `# 任务计划 (${plan.planId})`,
    "",
    `- **目标**: ${plan.objective}`,
    `- **策略层级**: ${plan.strategyTier}`,
    `- **计划状态**: ${summary.status} (${summary.completedSteps}/${summary.totalSteps} 报告完成或跳过, 重规划 ${plan.replanCount} 次)`,
    "- **运行时步骤验证**: 未验证 (unverified；当前未关联可信的步骤验证器，完成状态和备注仅为报告)",
    `- **可执行下一步**: ${summary.readyStepIds.length > 0 ? summary.readyStepIds.join(", ") : "(无待执行步骤)"}`,
    "",
    "## 子任务列表",
  ];

  for (const step of plan.steps) {
    const deps = step.dependsOn.length > 0 ? ` [依赖: ${step.dependsOn.join(", ")}]` : "";
    const tools = step.requiredTools.length > 0 ? ` [工具: ${step.requiredTools.join(", ")}]` : "";
    lines.push(
      `${step.order}. [${step.status}] **${step.id}**: ${step.title}${deps}${tools}`,
      `   - 预期产出: ${step.expectedOutput}`,
      `   - 验收标准: ${step.acceptanceCriteria}`,
      `   - 恢复策略: ${step.recoveryStrategy}`
    );
    if (step.verificationEvidence) {
      lines.push(`   - 完成报告/备注（未验证）: ${step.verificationEvidence}`);
    }
    if (step.failureReason) {
      lines.push(`   - 失败原因: ${step.failureReason}`);
    }
  }

  if (plan.replanHistory.length > 0) {
    lines.push("", "## 动态重规划记录");
    for (const entry of plan.replanHistory.slice(-5)) {
      lines.push(
        `- 原因: ${entry.reason} (保留报告完成步骤: ${entry.preservedStepIds.join(", ") || "无"}; 更新步骤: ${entry.updatedStepIds.join(", ") || "无"})`
      );
    }
  }

  return lines.join("\n") + "\n";
}

export function resolveWorkspacePlansDir(workspaceDir?: string | null): string {
  return resolvePlanStatePath(workspaceDir);
}

function resolvePlanStatePath(workspaceDir?: string | null, ...parts: string[]): string {
  const base = workspaceDir?.trim() ? path.resolve(workspaceDir) : resolveEffectiveWorkspace(getRuntimeRootsFromEnv());
  return resolveWorkspaceStatePath(base, ".qling", "plans", ...parts);
}


const revisions = new WeakMap<StructuredTaskPlan, number>();
const PLAN_CACHE_MAX = 64;
const planReadCache = new Map<string, { stamp: string; plan: StructuredTaskPlan | null }>();

function planFilesStamp(database: string, jsonPath: string, backupPath: string): string {
  const paths = [database, `${database}-wal`, `${database}-journal`, jsonPath, backupPath];
  const parts: string[] = [];
  for (const p of paths) {
    const st = statSync(p, { throwIfNoEntry: false });
    parts.push(st ? `${st.mtimeMs}:${st.size}` : "-");
  }
  return parts.join("|");
}

function derivePlan(plan: StructuredTaskPlan, change: Partial<StructuredTaskPlan>) {
  const next = { ...plan, ...change };
  revisions.set(next, revisions.get(plan) ?? 0);
  return next;
}

function planDatabase(workspaceDir?: string | null) {
  for (const suffix of ["-shm", "-wal", "-journal"]) resolvePlanStatePath(workspaceDir, "tasks.sqlite" + suffix);
  return resolvePlanStatePath(workspaceDir, "tasks.sqlite");
}

export function saveWorkspaceTaskPlan(
  workspaceDir: string | null | undefined,
  plan: StructuredTaskPlan
): { jsonPath: string; markdownPath: string; baselinePath: string } {
  const jsonPath = resolvePlanStatePath(workspaceDir, "active-plan.json");
  const markdownPath = resolvePlanStatePath(workspaceDir, "plan.md");
  const baselinePath = resolvePlanStatePath(workspaceDir, "plan.baseline.md");
  const markdown = formatTaskPlanMarkdown(plan);
  const backup = resolvePlanStatePath(workspaceDir, "active-plan.json.bak");
  const revision = withJournal(planDatabase(workspaceDir), journal => {
    const current = journal.getRun("plan:active");
    return journal.saveSnapshot("plan:active", plan, revisions.get(plan) ?? current?.lastSeq ?? 0);
  });
  revisions.set(plan, revision);
  if (existsSync(jsonPath)) {
    const previous = readFileSync(jsonPath, "utf8");
    if (parseSnapshot(previous)) atomicWriteTextSync(backup, previous);
  }
  atomicWriteTextSync(jsonPath, JSON.stringify(plan, null, 2));
  atomicWriteTextSync(markdownPath, markdown);
  if (!existsSync(baselinePath)) atomicWriteTextSync(baselinePath, markdown);
  const dbKey = path.resolve(planDatabase(workspaceDir));
  planReadCache.delete(dbKey);
  return { jsonPath, markdownPath, baselinePath };
}

export async function withWorkspacePlanLock<T>(
  workspaceDir: string | null | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const jsonPath = resolvePlanStatePath(workspaceDir, "active-plan.json");
  return enqueueFileOperation(jsonPath, fn);
}

function parseSnapshot(text: string): StructuredTaskPlan | null {
  try {
    const raw = JSON.parse(text) as StructuredTaskPlan;
    if (!raw || typeof raw.objective !== "string" || !Array.isArray(raw.steps)) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function loadWorkspaceTaskPlan(workspaceDir?: string | null): StructuredTaskPlan | null {
  const database = planDatabase(workspaceDir);
  const dbKey = path.resolve(database);
  const jsonPath = resolvePlanStatePath(workspaceDir, "active-plan.json");
  const backupPath = resolvePlanStatePath(workspaceDir, "active-plan.json.bak");
  const stamp = planFilesStamp(database, jsonPath, backupPath);
  const cached = planReadCache.get(dbKey);
  if (cached && cached.stamp === stamp) {
    return cached.plan;
  }

  let loaded: StructuredTaskPlan | null = null;
  if (existsSync(database)) {
    const row = withJournal(database, journal => journal.getRun("plan:active"));
    if (row) {
      const plan = checkpoint<StructuredTaskPlan>(row);
      revisions.set(plan, row.lastSeq);
      loaded = plan;
    }
  }
  if (!loaded) {
    try {
      const primary = parseSnapshot(readFileSync(jsonPath, "utf8"));
      if (primary) {
        loaded = primary;
      } else {
        const backup = parseSnapshot(readFileSync(backupPath, "utf8"));
        loaded = backup && !canceled(backup.status) ? { ...backup, status: "waiting_approval" } : backup;
      }
    } catch {
      loaded = null;
    }
  }
  if (planReadCache.size >= PLAN_CACHE_MAX) {
    const firstKey = planReadCache.keys().next().value;
    if (firstKey !== undefined) planReadCache.delete(firstKey);
  }
  planReadCache.set(dbKey, { stamp, plan: loaded });
  return loaded;
}

const CHINESE_STOP_WORDS = new Set([
  "这个", "那个", "一下", "进行", "可以", "以及", "通过", "需要", "如何", "怎么",
  "什么", "请帮", "帮我", "查看", "显示", "返回", "我们", "你们", "他们", "并且",
  "或者", "虽然", "但是", "因为", "所以", "如果", "为了", "关于", "根据", "针对",
  "对于", "开始", "完成", "实现", "处理", "相关", "代码", "项目", "任务", "问题"
]);

export function isPlanRelevantToPrompt(
  plan: StructuredTaskPlan | null | undefined,
  userPrompt: string,
  options?: {
    sessionId?: string;
    nowMs?: number;
    maxContinueAgeMs?: number;
  }
): boolean {
  if (!plan || !plan.objective) return false;
  const planSessionId = (plan as { sessionId?: string }).sessionId;
  if (options?.sessionId && planSessionId && planSessionId !== options.sessionId) {
    return false;
  }
  const prompt = userPrompt.trim().toLowerCase();
  const objective = plan.objective.trim().toLowerCase();
  if (!prompt || !objective) return false;
  if (prompt.includes(objective) || objective.includes(prompt)) return true;
  if (
    !(options?.sessionId && !planSessionId) &&
    /(?:继续|接着|按照计划|执行计划|推进|下一步|实施计划|完成计划|continue|proceed|next\s+step|implement\s+plan)/i.test(
      prompt
    )
  ) {
    const nowMs = options?.nowMs ?? Date.now();
    const maxContinueAgeMs = options?.maxContinueAgeMs ?? 6 * 60 * 60 * 1000;
    const planUpdatedMs =
      typeof plan.updatedAt === "number" && Number.isFinite(plan.updatedAt)
        ? plan.updatedAt
        : typeof plan.createdAt === "number" && Number.isFinite(plan.createdAt)
          ? plan.createdAt
          : 0;
    if (planUpdatedMs > 0 && nowMs - planUpdatedMs <= maxContinueAgeMs) {
      return true;
    }
  }

  const extractTokens = (text: string): Set<string> => {
    const tokens = new Set<string>();
    const latinWords = text.match(/[A-Za-z0-9_]{2,}/g) ?? [];
    for (const w of latinWords) {
      tokens.add(w.toLowerCase());
    }
    const chineseText = text.replace(/[^\u4e00-\u9fa5]+/g, " ").trim();
    for (const chunk of chineseText.split(/\s+/)) {
      if (chunk.length >= 2) {
        for (let i = 0; i < chunk.length - 1; i++) {
          const gram = chunk.slice(i, i + 2);
          if (!CHINESE_STOP_WORDS.has(gram)) {
            tokens.add(gram);
          }
        }
      }
    }
    return tokens;
  };

  const promptTokens = extractTokens(prompt);
  const objTokens = extractTokens(objective);
  let overlapCount = 0;
  for (const token of objTokens) {
    if (promptTokens.has(token)) {
      overlapCount++;
    }
  }
  return overlapCount >= 1;
}

