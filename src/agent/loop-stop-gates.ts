// ============================================================
// 主循环终态门禁：空响应、未验证变更、后台任务、StopHook 与 ResultEvaluator
// ============================================================

import { requiresProjectVerificationForPaths } from "../execution/verification-loop.js";
import { assertSessionLeaseToken } from "../runtime/session-lease.js";
import { buildFactLedger, unresolvedVerifications } from "../context-compactor.js";
import {
  classifyTaskDomain,
  evaluateTaskResultAsync,
  hasHonestPartialOrBlockedReport,
  type ToolExecutionEvidenceItem,
} from "../session/outcome-evidence.js";
import type { loadWorkspaceTaskPlan } from "../plan/task-plan.js";
type WorkspaceTaskPlan = NonNullable<Awaited<ReturnType<typeof loadWorkspaceTaskPlan>>>;
import { loadWorkspaceTodoState } from "../tools/todo.js";
import type { DecisionLedger } from "./decision-engine.js";
import type { RunEfficiencyGuard } from "./run-efficiency.js";
import { upsertSyntheticMessage } from "./synthetic-messages.js";
import { logTurnTelemetry } from "./loop-telemetry.js";
import { resolveStopHookGate } from "./loop-checkpoint.js";
import type { InnerLoopHost, InnerLoopOutcome } from "./main-loop-types.js";

export interface StopGateContext {
  host: InnerLoopHost;
  runId: string;
  attemptId: string;
  iterationIndex: number;
  continuous: boolean;
  initialTaskPrompt: string;
  lastUserMsg: string;
  content: string;
  emptyAssistantTurn: boolean;
  efficiency: RunEfficiencyGuard;
  decisionLedger: DecisionLedger;
  toolEvidenceItems: ToolExecutionEvidenceItem[];
  activeWorkspacePlan: WorkspaceTaskPlan | null;
  isPlanRelevant: boolean;
  stopContinuations: number;
  selfCheckNudgesUsed: number;
  maxSelfCheckNudges: number;
  verificationGateNudgesUsed: number;
  lastVerificationGateMutationId: string | null;
  maxVerificationGateNudges: number;
}

export type StopGateStepResult =
  | {
      kind: "continue";
      stopContinuations: number;
      selfCheckNudgesUsed: number;
      verificationGateNudgesUsed: number;
      lastVerificationGateMutationId: string | null;
    }
  | {
      kind: "return";
      outcome: InnerLoopOutcome;
    };

export async function handleAssistantStopGates(ctx: StopGateContext): Promise<StopGateStepResult> {
  const {
    host,
    runId,
    attemptId,
    iterationIndex,
    continuous,
    initialTaskPrompt,
    lastUserMsg,
    content,
    emptyAssistantTurn,
    efficiency,
    decisionLedger,
    toolEvidenceItems,
    activeWorkspacePlan,
    isPlanRelevant,
  } = ctx;

  let {
    stopContinuations,
    selfCheckNudgesUsed,
    verificationGateNudgesUsed,
    lastVerificationGateMutationId,
  } = ctx;

  const progressState = efficiency.getProgressState();
  if ((progressState.pendingSideEffectIds?.length ?? 0) > 0) {
    upsertSyntheticMessage(
      host.messages,
      "efficiency_recovery",
      `<efficiency_recovery>后台任务 ${progressState.pendingSideEffectIds!.join(", ")} 尚未确认完成。运行中的任务请调用 bg_wait/bg_kill；恢复后为 unknown_outcome 的任务必须由用户明确批准 bg_reconcile，随后检查副作用并完成确定性验证。</efficiency_recovery>`,
      "background-side-effect-required-v3",
    );
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "continue",
      stopContinuations,
      selfCheckNudgesUsed,
      verificationGateNudgesUsed,
      lastVerificationGateMutationId,
    };
  }

  const deliverableMutationPaths = (progressState.activeMutationPaths ?? [])
    .filter((mutationPath) => mutationPath && !mutationPath.startsWith("<"));
  if (host.requireWorkspaceMutation && (!progressState.activeMutationId || deliverableMutationPaths.length === 0)) {
    upsertSyntheticMessage(
      host.messages,
      "efficiency_recovery",
      "<efficiency_recovery>当前编码任务尚未产生工作区交付变更。诊断脚本和 state artifact 不属于成果；必须直接修改目标源码或配置文件，再运行确定性验证。优先使用 read_anchored → patch_anchored，不能以分析总结代替补丁。</efficiency_recovery>",
      "workspace-mutation-required-v1",
    );
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "continue",
      stopContinuations,
      selfCheckNudgesUsed,
      verificationGateNudgesUsed,
      lastVerificationGateMutationId,
    };
  }

  const gateTaskDomain = classifyTaskDomain(
    initialTaskPrompt || lastUserMsg,
    toolEvidenceItems.map((item) => item.tool),
    progressState.activeMutationPaths ?? [],
  );
  const needsProjectVerification = Boolean(
    progressState.activeMutationId &&
      progressState.latestVerificationVerdict !== "pass" &&
      requiresProjectVerificationForPaths({
        verificationCommand: host.verificationCommand,
        projectProfile: host.projectProfile,
        requireWorkspaceMutation: host.requireWorkspaceMutation,
        changedPaths: progressState.activeMutationPaths ?? [],
        taskDomain: gateTaskDomain,
      }),
  );
  if (needsProjectVerification) {
    if (!(host.deterministicVerificationAvailable ?? Boolean(host.verificationCommand))) {
      const text = `验证环境未就绪：修改 ${progressState.activeMutationId} 尚无可用的确定性验证器。请配置 /verify、补充项目测试命令或明确调整交付契约后恢复。`;
      host.recoveryController.pauseActiveRun();
      host.executionEventBus.completeAttempt(runId, "recovering");
      return { kind: "return", outcome: { status: "paused", text } };
    }
    if (lastVerificationGateMutationId !== progressState.activeMutationId) {
      lastVerificationGateMutationId = progressState.activeMutationId ?? null;
      verificationGateNudgesUsed = 0;
    }
    if (verificationGateNudgesUsed >= ctx.maxVerificationGateNudges) {
      const text = [
        `任务已暂停：修改 ${progressState.activeMutationId} 连续 ${verificationGateNudgesUsed + 1} 次尝试收尾但仍未通过项目级确定性验证，已停止自动重试以避免无限循环。`,
        content?.trim() ? `\n\n${content.trim()}` : "",
      ].join("");
      host.recoveryController.pauseActiveRun();
      host.executionEventBus.completeAttempt(runId, "recovering");
      return {
        kind: "return",
        outcome: {
          status: "paused",
          text,
          completionStatus: "incomplete",
          strategyTier: decisionLedger.getStrategyTier(),
          decisionLedger: decisionLedger.getRecords(),
        },
      };
    }
    verificationGateNudgesUsed++;
    const registeredCommandIds = (host.projectProfile?.testCommands ?? [])
      .map((item) => item.id)
      .filter(Boolean);
    const commandHint = registeredCommandIds.length > 0
      ? `（已注册 commandId: ${registeredCommandIds.join(", ")}）`
      : "";
    const unresolvedFamilies = progressState.unresolvedVerificationFamilies ?? [];
    const unresolvedHint = unresolvedFamilies.length > 0
      ? ` 当前仍有未解决的失败验证族: ${unresolvedFamilies.join(", ")}。`
      : "";
    upsertSyntheticMessage(
      host.messages,
      "efficiency_recovery",
      `<efficiency_recovery>修改 ${progressState.activeMutationId} 尚无通过的确定性验证。${unresolvedHint}请调用 verify${commandHint}，或修正当前验证失败；不能直接宣告完成。</efficiency_recovery>`,
      "verification-required-v3",
    );
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "continue",
      stopContinuations,
      selfCheckNudgesUsed,
      verificationGateNudgesUsed,
      lastVerificationGateMutationId,
    };
  }

  const durableBackgroundTasks = (await import("../runtime/background-tasks.js"))
    .getBackgroundTaskRegistry(host.fileStateDir)
    .listUnsettledOwned({
      workspaceDir: host.workspaceDir,
      sessionId: host.sessionId,
      leaseToken: host.sessionLeaseToken,
    });
  if (durableBackgroundTasks.length > 0) {
    const taskIds = durableBackgroundTasks.map((task) => task.taskId);
    host.recoveryController.pauseActiveRun();
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "return",
      outcome: {
        status: "paused",
        text: `后台副作用尚未完成耐久结算：${taskIds.join(", ")}。请先等待、终止或确认 unknown_outcome 后再恢复。`,
      },
    };
  }

  if (host.sessionLeaseToken) {
    assertSessionLeaseToken(host.fileStateDir, host.sessionId, host.sessionLeaseToken);
  }
  const stopGate = await resolveStopHookGate(host, content, stopContinuations);
  if (stopGate.action === "continue") {
    stopContinuations = stopGate.continuations;
    host.messages.push({ role: "user", content: stopGate.reason });
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "continue",
      stopContinuations,
      selfCheckNudgesUsed,
      verificationGateNudgesUsed,
      lastVerificationGateMutationId,
    };
  }

  let finalText = content ?? "";
  if (stopGate.action === "force") {
    console.error(stopGate.notice);
    finalText = finalText ? `${finalText}\n\n${stopGate.notice}` : stopGate.notice;
  }
  if (emptyAssistantTurn) {
    host.recoveryController.pauseActiveRun();
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "return",
      outcome: {
        status: "paused",
        text:
          "模型返回空响应：本轮既没有文本，也没有工具调用。已暂停以避免连续空转；" +
          "检查模型/网络后可使用 /recover retry 继续。",
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      },
    };
  }

  const todoState = host.workspaceDir ? loadWorkspaceTodoState(host.workspaceDir) : null;
  const resultEvaluation = await evaluateTaskResultAsync({
    userPrompt: initialTaskPrompt || lastUserMsg,
    finalText,
    workspaceDir: host.workspaceDir,
    toolExecutions: toolEvidenceItems,
    activeMutationId: progressState.activeMutationId,
    latestVerificationVerdict: progressState.latestVerificationVerdict,
    activePlan: isPlanRelevant ? activeWorkspacePlan : null,
    todoState,
    enforce: host.enforceResultEvaluation !== false,
    remediationRounds: selfCheckNudgesUsed,
    ...(() => {
      const unresolved = unresolvedVerifications(buildFactLedger(host.messages));
      return unresolved.length > 0 ? { unresolvedVerifications: unresolved } : {};
    })(),
  });
  const hasFalsePositiveClaim = resultEvaluation.claimAuditFindings.some(
    (d) =>
      d.kind === "unbacked_file_mutation_claim" ||
      d.kind === "missing_target_file_on_disk" ||
      d.kind === "empty_target_file_on_disk" ||
      d.kind === "invalid_file_format_on_disk" ||
      d.kind === "file_validation_unavailable" ||
      d.kind === "unbacked_verification_claim",
  );
  const hasPrematureStop = resultEvaluation.prematureStop !== null;
  const hasUnfinishedActivePlan = Boolean(
    isPlanRelevant &&
      activeWorkspacePlan &&
      activeWorkspacePlan.steps.some((s) => s.status !== "completed" && s.status !== "skipped") &&
      !hasHonestPartialOrBlockedReport(finalText),
  );
  const hasUnfinishedTodos = Boolean(
    todoState &&
      todoState.pending + todoState.inProgress > 0 &&
      !hasHonestPartialOrBlockedReport(finalText),
  );
  if (
    (hasFalsePositiveClaim ||
      hasPrematureStop ||
      hasUnfinishedActivePlan ||
      hasUnfinishedTodos ||
      (!resultEvaluation.allowFinish &&
        resultEvaluation.completionStatus !== "failed" &&
        !hasHonestPartialOrBlockedReport(finalText))) &&
    resultEvaluation.remediationPrompt &&
    selfCheckNudgesUsed < ctx.maxSelfCheckNudges &&
    (continuous || iterationIndex < host.maxIterations - 1)
  ) {
    selfCheckNudgesUsed++;
    decisionLedger.recordDecision({
      turn: host.turnCount,
      stage: "verify",
      selectedAction: "ResultEvaluator 终态自检拦截",
      rationaleSummary: resultEvaluation.summary,
      expectedOutcome: "补齐缺失证据或完成剩余计划步骤",
      actualOutcome: `拦截状态=${resultEvaluation.completionStatus}`,
      verificationStatus: "fail",
      nextStep: "verify",
    });
    upsertSyntheticMessage(
      host.messages,
      "verification_audit",
      resultEvaluation.remediationPrompt,
      "pre-final-self-check-v1",
    );
    host.executionEventBus.emit({
      runId,
      sessionId: host.sessionId,
      attemptId,
      type: "result_evaluation_nudge",
      status: "recovering",
      stage: "verify",
      decisionStage: "verify",
      strategyTier: decisionLedger.getStrategyTier(),
      completionStatus: resultEvaluation.completionStatus,
      recoveryAction: "self_check_nudge",
    });
    host.emit("result_evaluation_nudge", resultEvaluation);
    host.executionEventBus.completeAttempt(runId, "recovering");
    return {
      kind: "continue",
      stopContinuations,
      selfCheckNudgesUsed,
      verificationGateNudgesUsed,
      lastVerificationGateMutationId,
    };
  }

  const effectiveCompletionStatus = resultEvaluation.completionStatus;
  const finished = resultEvaluation.allowFinish;
  if (!finished) {
    const honestDetail = !hasFalsePositiveClaim && hasHonestPartialOrBlockedReport(finalText) ? `\n\n${finalText}` : "";
    finalText = resultEvaluation.honestBlocked
      ? `任务受阻 (${effectiveCompletionStatus})，已暂停。\n${resultEvaluation.summary}` +
        `${honestDetail}\n\n如需继续，请先处理上述阻塞条件（提供凭据 / 安装依赖 / 授予权限等），然后重新发起。`
      : `任务未完成 (${effectiveCompletionStatus})，已暂停。\n${resultEvaluation.summary}${honestDetail}`;
    const lastMessage = host.messages[host.messages.length - 1];
    if (lastMessage?.role === "assistant") lastMessage.content = finalText;
    host.recoveryController.pauseActiveRun();
  }
  decisionLedger.recordDecision({
    turn: host.turnCount,
    stage: "finish",
    selectedAction: "输出最终响应并完成结果判定",
    rationaleSummary: resultEvaluation.summary,
    expectedOutcome: "交付经过验证或如实标注状态的最终结果",
    actualOutcome: `completionStatus=${effectiveCompletionStatus}`,
    verificationStatus:
      effectiveCompletionStatus === "completed_verified"
        ? "pass"
        : effectiveCompletionStatus === "partially_completed"
          ? "partial"
          : effectiveCompletionStatus === "failed" || effectiveCompletionStatus === "incomplete"
            ? "fail"
            : "unverified",
    nextStep: finished ? "finish" : "pause",
  });
  host.knowledgeAdapter.onAssistantMessage(finalText);
  await host.checkAutoDream();
  await host.knowledgeAdapter.onTurnEnd(host.turnCount);
  const totals = logTurnTelemetry(
    { turn: host.turnCount, toolCalls: 0, toolFailures: 0 },
    {
      toolCallTotal: host.toolCallTotal,
      toolFailureTotal: host.toolFailureTotal,
      compactionCount: host.compactionCount,
      retryCountTotal: host.retryCountTotal,
      format: host.loggingFormat,
    },
  );
  host.toolCallTotal = totals.toolCallTotal;
  host.toolFailureTotal = totals.toolFailureTotal;
  host.executionEventBus.emit({
    runId,
    sessionId: host.sessionId,
    attemptId,
    type: "result_evaluated",
    status: finished ? "succeeded" : "recovering",
    stage: "finish",
    decisionStage: "finish",
    strategyTier: decisionLedger.getStrategyTier(),
    completionStatus: effectiveCompletionStatus,
    ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
    ...(resultEvaluation.honestBlocked ? { honestBlocked: true } : {}),
  });
  host.executionEventBus.completeAttempt(runId, finished ? "succeeded" : "recovering");

  if (resultEvaluation.honestBlocked) {
    return {
      kind: "return",
      outcome: {
        status: "paused",
        text: finalText,
        completionStatus: effectiveCompletionStatus,
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
        ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
        honestBlocked: true,
      },
    };
  }
  if (!finished) {
    return {
      kind: "return",
      outcome: {
        status: "paused",
        text: finalText,
        completionStatus: effectiveCompletionStatus,
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
        ...(resultEvaluation.evidenceTier ? { evidenceTier: resultEvaluation.evidenceTier } : {}),
      },
    };
  }
  return {
    kind: "return",
    outcome: {
      status: "succeeded",
      text: finalText,
      completionStatus: effectiveCompletionStatus,
      strategyTier: decisionLedger.getStrategyTier(),
      decisionLedger: decisionLedger.getRecords(),
      verificationEvidence: resultEvaluation.evidence,
    },
  };
}
