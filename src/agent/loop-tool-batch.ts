// ============================================================
// 主循环工具批次执行、效率守卫裁决、检查点结算与写后验证
// ============================================================

import type { RawToolCall } from "../types.js";
import type { FailureCategory } from "../execution/types.js";
import { executePreparedTools, fingerprintToolAction, prepareToolCalls } from "./tool-orchestrator.js";
import { runWriteToolVerification } from "../execution/verification-loop.js";
import type { EfficiencySignal, RunEfficiencyGuard } from "./run-efficiency.js";
import { analyzeStallAndStrategyShift, type DecisionLedger } from "./decision-engine.js";
import { upsertSyntheticMessage } from "./synthetic-messages.js";
import type { ToolExecutionEvidenceItem } from "../session/outcome-evidence.js";
import type { loadWorkspaceTaskPlan } from "../plan/task-plan.js";
type WorkspaceTaskPlan = NonNullable<Awaited<ReturnType<typeof loadWorkspaceTaskPlan>>>;
import { distillSuccessfulBashPractices, logTurnTelemetry } from "./loop-telemetry.js";
import { saveCheckpointSafely } from "./loop-checkpoint.js";
import type { InnerLoopHost, InnerLoopOutcome } from "./main-loop-types.js";

function resolveGuardCategory(signal: EfficiencySignal): FailureCategory | undefined {
  if (signal.code === "PROGRESS_PHASE" || signal.disposition === "advise") return undefined;
  if (
    signal.code === "SAME_FAILURE_LIMIT" ||
    signal.stallKind === "exact_repeat" ||
    signal.stallKind === "oscillation" ||
    signal.stallKind === "state_revisit"
  ) {
    return "repeated_action";
  }
  if (signal.stallKind === "error_streak") {
    return "tool_execution";
  }
  if (
    signal.code === "NO_PROGRESS_HALT" ||
    signal.stallKind === "zero_delta_mutation" ||
    signal.stallKind === "zero_novel_info"
  ) {
    return "no_progress";
  }
  return "no_progress";
}

export interface ToolBatchStepContext {
  host: InnerLoopHost;
  runId: string;
  attemptId: string;
  toolCalls: RawToolCall[];
  content: string;
  lastUserMsg: string;
  toolSignatureCounts: Map<string, number>;
  stateEpoch: number;
  recentAttemptedTools: string[];
  efficiency: RunEfficiencyGuard;
  decisionLedger: DecisionLedger;
  toolEvidenceItems: ToolExecutionEvidenceItem[];
  activeWorkspacePlan: WorkspaceTaskPlan | null;
  checkpointScheduler: { afterToolBatch(): void } | null;
}

export type ToolBatchStepResult =
  | { kind: "done"; stateEpoch: number }
  | { kind: "continue"; stateEpoch: number }
  | { kind: "return"; outcome: InnerLoopOutcome };

export async function executeToolBatchStep(ctx: ToolBatchStepContext): Promise<ToolBatchStepResult> {
  const {
    host,
    runId,
    attemptId,
    toolCalls,
    content,
    lastUserMsg,
    toolSignatureCounts,
    recentAttemptedTools,
    efficiency,
    decisionLedger,
    toolEvidenceItems,
    activeWorkspacePlan,
    checkpointScheduler,
  } = ctx;
  let { stateEpoch } = ctx;

  console.error("\n🔧 执行 " + toolCalls.length + " 个工具...\n");
  const preparedCalls = prepareToolCalls(toolCalls, {
    parseRetries: host.parseRetries,
    toolRepeatLimit: host.toolRepeatLimit,
    signatureCounts: toolSignatureCounts,
    stateEpoch,
    tools: host.tools,
  });
  const activeBeforeTools = efficiency.getProgressState().activeMutationId;
  if (activeBeforeTools) {
    for (const prepared of preparedCalls) {
      if (prepared.call.name !== "verify" || prepared.immediateResult) continue;
      const commandId = String(prepared.call.arguments.commandId ?? "");
      prepared.call.arguments = {
        ...prepared.call.arguments,
        verifierId: commandId,
        mutationId: activeBeforeTools,
        scope: efficiency.getActiveMutationPaths(),
      };
    }
  }
  for (const prepared of preparedCalls) {
    const actionFingerprint = fingerprintToolAction(prepared.call);
    if (!prepared.immediateResult && efficiency.isActionBlocked(actionFingerprint)) {
      prepared.immediateResult = {
        tool_call_id: prepared.call.id,
        output: `Error: [EFFICIENCY_ACTION_BLOCKED] ${prepared.call.name} 的相同参数已连续失败；必须修改参数或策略。`,
        is_error: true,
        error: {
          code: "EFFICIENCY_ACTION_BLOCKED",
          message: "action fingerprint is blocked after repeated failures",
          category: "guard",
        },
      };
    }
  }
  const loop = preparedCalls.find((prepared) => prepared.loopDetected);
  if (loop?.loopDetected) {
    host.executionEventBus.emit({
      runId,
      sessionId: host.sessionId,
      attemptId,
      toolCallId: loop.call.id,
      tool: loop.call.name,
      type: "loop_detected",
      status: "recovering",
      stage: "tool",
      category: "repeated_action",
      fingerprint: loop.loopDetected.signature,
      recoveryAction: "change_strategy",
    });
    host.emit("loop_detected", {
      tool: loop.call.name,
      count: loop.loopDetected.count,
      limit: loop.loopDetected.limit,
      signature: loop.loopDetected.signature,
    });
  }

  const { turnToolCalls, turnToolFailures, observations } = await executePreparedTools(
    {
      pipeline: host.pipeline,
      tools: host.tools,
      guardConfig: host.guardConfig,
      channel: host.channel,
      approvalGate: host.approvalGate,
      knowledgeAdapter: host.knowledgeAdapter,
      memoryStore: host.memoryStore,
      workspaceDir: host.workspaceDir,
      fileStateDir: host.fileStateDir,
      ownedPaths: host.ownedPaths,
      workflowRuntime: host.workflowRuntime,
      executionEventBus: host.executionEventBus,
      emit: host.emit,
      reflectiveThink: host.reflectiveThink,
      usageLedger: host.usageLedger,
      dispatchTool: host.dispatchTool,
      recordRuntimeTool: host.recordRuntimeTool,
    },
    {
      preparedCalls,
      messages: host.messages,
      runId,
      attemptId,
      sessionId: host.sessionId,
      sessionLeaseToken: host.sessionLeaseToken,
      signal: host.signal,
      sessionMode: host.pipeline.isPlanMode() ? "plan" : "agent",
    },
  );

  const totals = logTurnTelemetry(
    { turn: host.turnCount, toolCalls: turnToolCalls, toolFailures: turnToolFailures },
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

  if (observations.some((obs) => Boolean(obs.mutation) && !obs.failed)) {
    for (const sig of [...toolSignatureCounts.keys()]) {
      if (sig.startsWith("bash:") || sig.startsWith("verify:")) {
        toolSignatureCounts.delete(sig);
      }
    }
  }
  if (
    observations.some(
      (obs) =>
        !obs.failed &&
        !obs.redirected &&
        (obs.stateChanged === true || obs.actionKind === "mutate" || Boolean(obs.mutation)),
    )
  ) {
    stateEpoch++;
    for (const sig of [...toolSignatureCounts.keys()]) {
      if (sig.includes("@epoch:")) {
        toolSignatureCounts.delete(sig);
      }
    }
  }
  for (const obs of observations) {
    if (!obs.redirected) {
      recentAttemptedTools.push(obs.tool);
      if (recentAttemptedTools.length > 12) {
        recentAttemptedTools.splice(0, recentAttemptedTools.length - 12);
      }
    }
  }
  checkpointScheduler?.afterToolBatch();

  for (const obs of observations) {
    toolEvidenceItems.push({
      tool: obs.tool,
      failed: obs.failed,
      ...(obs.blocked ? { blocked: true } : {}),
      targetPath: obs.targetPath,
      ...(obs.changedPaths ? { changedPaths: obs.changedPaths } : {}),
      mutation: obs.mutation,
      isVerification:
        obs.tool === "verify" ||
        obs.progressKind === "verification_delta" ||
        obs.actionKind === "verify",
      verificationVerdict: obs.verificationResultVerdict ?? obs.verificationVerdict,
      ...(obs.domain ? { domain: obs.domain } : {}),
      ...(obs.actionKind ? { actionKind: obs.actionKind } : {}),
      ...(typeof obs.stateChanged === "boolean" ? { stateChanged: obs.stateChanged } : {}),
      ...(typeof obs.inputDispatchAttempted === "boolean"
        ? { inputDispatchAttempted: obs.inputDispatchAttempted }
        : {}),
      ...(obs.failureCode ? { failureCode: obs.failureCode } : {}),
      ...(obs.command !== undefined ? { command: obs.command } : {}),
      ...(obs.exitCode !== undefined ? { exitCode: obs.exitCode } : {}),
      ...(obs.output !== undefined ? { output: obs.output } : {}),
      verificationBaseFingerprint: obs.verificationBaseFingerprint,
      workspaceFingerprint: obs.workspaceFingerprint,
    });
  }

  const failureSignal = efficiency.recordTools(observations);
  const progressSignal = efficiency.recordObservationProgress(observations);
  const efficiencyStop = failureSignal ?? progressSignal;
  decisionLedger.recordTurnObservations({
    turn: host.turnCount,
    observations,
    verificationVerdict:
      efficiency.getProgressState().latestVerificationVerdict === "pass"
        ? "pass"
        : efficiency.getProgressState().latestVerificationVerdict === "fail"
          ? "fail"
          : "unverified",
    strategyShifted: Boolean(efficiencyStop && efficiencyStop.disposition !== "advise"),
  });

  if (efficiencyStop?.disposition === "pause") {
    const pauseCategory = resolveGuardCategory(efficiencyStop) ?? "no_progress";
    host.recoveryController.pauseActiveRun();
    host.executionEventBus.completeAttempt(runId, "recovering");
    host.executionEventBus.emit({
      runId,
      sessionId: host.sessionId,
      attemptId,
      tool: efficiencyStop.tool,
      type: "efficiency_guard",
      status: "recovering",
      stage: "tool",
      decisionStage: "update_replan",
      strategyTier: decisionLedger.getStrategyTier(),
      category: pauseCategory,
      fingerprint: efficiencyStop.fingerprint,
      recoveryAction: efficiencyStop.directive.action,
    });
    host.emit("efficiency_guard", efficiencyStop);
    return {
      kind: "return",
      outcome: {
        status: "paused",
        text: efficiencyStop.reason,
        completionStatus: "incomplete",
        strategyTier: decisionLedger.getStrategyTier(),
        decisionLedger: decisionLedger.getRecords(),
      },
    };
  }
  if (efficiencyStop?.disposition === "advise") {
    upsertSyntheticMessage(
      host.messages,
      "efficiency_recovery",
      `<efficiency_advisory>\n${efficiencyStop.reason}\n</efficiency_advisory>`,
      "efficiency-advisory-v1",
    );
    host.executionEventBus.emit({
      runId,
      sessionId: host.sessionId,
      attemptId,
      tool: efficiencyStop.tool,
      type: "efficiency_guard",
      status: "running",
      stage: "tool",
      decisionStage: "observe",
      strategyTier: decisionLedger.getStrategyTier(),
      fingerprint: efficiencyStop.fingerprint,
      recoveryAction: efficiencyStop.directive.action,
    });
    host.emit("efficiency_guard", efficiencyStop);
  }
  if (efficiencyStop?.disposition === "redirect") {
    const metrics = efficiency.getStagnationMetrics();
    const noProgressTurns = Math.max(
      metrics.noProgressActions,
      metrics.zeroDeltaMutationStreak,
      metrics.noNovelInfoStreak,
      metrics.exactRepeatStreak,
      metrics.stateBounceCount,
      metrics.oscillationCycles,
      metrics.sameErrorStreak,
      1,
    );
    const effectiveFailures = Math.max(turnToolFailures, metrics.sameErrorStreak);
    const effectiveDomain = efficiencyStop.domain ?? metrics.activeDomain;
    const effectiveStallKind = efficiencyStop.stallKind ?? metrics.stallKind;
    const stallAnalysis = analyzeStallAndStrategyShift({
      failedTool: efficiencyStop.tool,
      failureFingerprint: efficiencyStop.fingerprint,
      consecutiveFailures: effectiveFailures,
      noProgressTurns,
      hasActivePlan: Boolean(activeWorkspacePlan),
      domain: effectiveDomain,
      stallKind: effectiveStallKind,
      attemptedTools:
        recentAttemptedTools.length > 0
          ? recentAttemptedTools
          : preparedCalls.map((prepared) => prepared.call.name),
    });
    const stallGuidance = `\n${stallAnalysis.formattedGuidanceBlock}`;
    const recoveryInstruction = (() => {
      switch (efficiencyStop.directive.action) {
        case "correct_parameters":
          return efficiencyStop.directive.suggestedTools?.length
            ? `结构化编辑参数无效；不要创建或执行临时修复脚本。先用 ${efficiencyStop.directive.suggestedTools.join(" → ")} 直接修改交付文件；原工具仍可在修正参数后使用。${stallGuidance}`
            : `参数指纹 ${efficiencyStop.directive.blockedFingerprint} 已暂时禁止；先读取错误并修改参数，不得原样重试。${stallGuidance}`;
        case "replan_repository":
          return `停止随机浏览；用 repo_map/repo_query/impact_analysis 重新定位根因，并保留已有变更与验证证据。${efficiencyStop.directive.rootCauseId ? ` 查询当前根因时传入 root_cause_id=${efficiencyStop.directive.rootCauseId}。` : ""}${stallGuidance}`;
        case "narrow_recovery":
          return `当前仅使用窄恢复工具集：${efficiencyStop.directive.allowedTools.join(", ")}。先检查环境、工作树和最近修改。${stallGuidance}`;
        case "domain_advisory":
          return `${efficiencyStop.directive.suggestedTools?.length ? `建议关注工具：${efficiencyStop.directive.suggestedTools.join(", ")}。` : ""}${stallGuidance}`;
        case "domain_loop_breaker":
          return `当前领域 (${efficiencyStop.directive.domain}) 检测到停滞或循环 (${efficiencyStop.directive.stallKind})；不得原样重试刚才的路径。${efficiencyStop.directive.suggestedTools?.length ? `优先尝试：${efficiencyStop.directive.suggestedTools.join(", ")}。` : ""}${stallGuidance}`;
        case "verify_or_finish":
          return `修改 ${efficiencyStop.directive.mutationId} 已记录；若原始用户任务仍有未完成的步骤或待交付文件，请继续推进剩余步骤；若全部目标修改已完成，请对照原始任务检查边界分支并运行确定性验证（临时诊断辅助文件在结束前应清理），切勿在部分完成时提前结束。`;
        case "checkpoint":
          return `生成可恢复检查点：${efficiencyStop.directive.reason}`;
      }
    })();
    upsertSyntheticMessage(
      host.messages,
      "efficiency_recovery",
      `<efficiency_recovery>\n${efficiencyStop.reason}\n${recoveryInstruction}\n效率守卫只改变策略，不终止任务。\n</efficiency_recovery>`,
      "efficiency-recovery-v3",
    );
    const isNormalProgressPhase = efficiencyStop.code === "PROGRESS_PHASE";
    const guardCategory = resolveGuardCategory(efficiencyStop);
    host.executionEventBus.emit({
      runId,
      sessionId: host.sessionId,
      attemptId,
      tool: efficiencyStop.tool,
      type: "efficiency_guard",
      status: isNormalProgressPhase ? "running" : "recovering",
      stage: "tool",
      decisionStage: "update_replan",
      strategyTier: decisionLedger.getStrategyTier(),
      ...(guardCategory ? { category: guardCategory } : {}),
      fingerprint: efficiencyStop.fingerprint,
      recoveryAction: efficiencyStop.directive.action,
    });
    host.emit("efficiency_guard", efficiencyStop);
  }

  {
    const state = efficiency.getProgressState();
    const reconciledTaskIds = state.reconciledSideEffectIds ?? [];
    const completedTaskIds = observations
      .map((observation) => observation.backgroundTaskCompleted)
      .filter((taskId): taskId is string => Boolean(taskId));
    const checkpointSaved =
      host.checkpointStore && host.usageLedger
        ? await saveCheckpointSafely(host, {
            sequence: host.turnCount,
            phase: state.phase,
            progressState: state,
            ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}),
            usage: host.usageLedger.snapshot(),
            toolMetrics: {
              calls: host.toolCallTotal,
              failures: host.toolFailureTotal,
              policyRedirects: observations.filter((item) => item.redirected).length,
            },
          })
        : false;
    const failedReconciliations: string[] = [];
    const failedAccounting: string[] = [];
    const finalizedReconciliations: string[] = [];
    if (checkpointSaved && (reconciledTaskIds.length > 0 || completedTaskIds.length > 0)) {
      const owner = { workspaceDir: host.workspaceDir, sessionId: host.sessionId, leaseToken: host.sessionLeaseToken };
      const registry = (await import("../runtime/background-tasks.js")).getBackgroundTaskRegistry(host.fileStateDir);
      for (const taskId of completedTaskIds) {
        try {
          registry.markAccountingSettled(taskId, owner);
        } catch (error) {
          failedAccounting.push(taskId);
          host.emit("background_accounting_finalize_failed", taskId, error instanceof Error ? error.message : String(error));
        }
      }
      for (const taskId of reconciledTaskIds) {
        try {
          registry.completeUnknownOutcomeReconciliation(taskId, owner);
          finalizedReconciliations.push(taskId);
        } catch (error) {
          failedReconciliations.push(taskId);
          host.emit("background_reconciliation_finalize_failed", taskId, error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (finalizedReconciliations.length > 0) {
      efficiency.recordTools(
        finalizedReconciliations.map((taskId) => ({
          tool: "bg_reconcile",
          failed: false,
          actionFingerprint: `bg_reconcile:finalized:${taskId}`,
          backgroundTaskReconciliationFinalized: taskId,
        })),
      );
    }
    if (reconciledTaskIds.length > 0 && (!checkpointSaved || failedReconciliations.length > 0)) {
      const blockedIds = checkpointSaved ? failedReconciliations : reconciledTaskIds;
      efficiency.recordTools(
        blockedIds.map((taskId) => ({
          tool: "bg_reconcile",
          failed: false,
          actionFingerprint: `bg_reconcile:persist:${taskId}`,
          backgroundTaskStarted: taskId,
        })),
      );
    }
    if (completedTaskIds.length > 0 && (!checkpointSaved || failedAccounting.length > 0)) {
      const blockedIds = checkpointSaved ? failedAccounting : completedTaskIds;
      efficiency.recordTools(
        blockedIds.map((taskId) => ({
          tool: "bg_wait",
          failed: false,
          actionFingerprint: `background_accounting:persist:${taskId}`,
          backgroundTaskStarted: taskId,
        })),
      );
    }
  }

  const verifyOutcome = await runWriteToolVerification(preparedCalls, {
    verificationCommand: host.verificationCommand,
    projectProfile: host.projectProfile,
    workspaceDir: host.workspaceDir,
    observations,
    runCommand: host.runVerificationCommand,
    signal: host.signal,
    recoveryController: host.recoveryController,
    executionEventBus: host.executionEventBus,
    emit: host.emit,
    getRecoveryState: host.getRecoveryState,
    verifier: host.verifier,
    messages: host.messages,
    runId,
  });
  if (verifyOutcome.kind === "pause") {
    return { kind: "return", outcome: { status: "paused", text: verifyOutcome.text } };
  }
  if (verifyOutcome.kind === "audit") {
    upsertSyntheticMessage(
      host.messages,
      "verification_audit",
      `<verification_audit>\n${verifyOutcome.text}\n</verification_audit>`,
      "post-mutation-audit-v1",
    );
  }
  if (verifyOutcome.kind === "deliverable") {
    efficiency.acceptDocumentDeliverable();
    if (verifyOutcome.verifiedPaths && verifyOutcome.verifiedPaths.length > 0) {
      toolEvidenceItems.push({
        tool: "verify",
        command: `deliverable_artifact_check(${verifyOutcome.verifiedPaths.join(", ")})`,
        exitCode: 0,
        failed: false,
        isVerification: true,
        verificationKind: "deliverable",
        verificationVerdict: "pass",
      });
    }
  }
  if (verifyOutcome.kind === "recover") {
    if (verifyOutcome.strategy === "workspace_changed_during_verification") {
      const prior = host.messages.filter(
        (message) => message.role === "user" && message.content === verifyOutcome.userMessage,
      ).length;
      if (prior >= 1) {
        host.recoveryController.pauseActiveRun();
        host.executionEventBus.completeAttempt(runId, "recovering");
        return {
          kind: "return",
          outcome: {
            status: "paused",
            text: "验证已连续两次因工作区指纹变化作废，自动重试已停止。已写入的文件仍保留。请直接查看交付文件；不要在这个失败循环里继续执行。",
          },
        };
      }
    }
    efficiency.recordTools([{
      tool: "verify",
      failed: true,
      progressKind: "verification_delta",
      evidenceFingerprint: `verification:failed:${verifyOutcome.failureMessage}`,
      verificationVerdict: "fail",
      failureFingerprint: verifyOutcome.failureMessage,
    }]);
    for (const item of verifyOutcome.commandEvidence ?? []) {
      toolEvidenceItems.push({
        tool: "verify",
        command: item.command,
        exitCode: item.exitCode,
        output: item.output,
        failed: item.exitCode !== 0,
        verificationVerdict: item.exitCode === 0 ? "pass" : "fail",
      });
    }
    upsertSyntheticMessage(
      host.messages,
      "verification_audit",
      verifyOutcome.userMessage,
      "verification-failed-v1",
    );
    host.emit(
      "repair",
      verifyOutcome.failureMessage,
      verifyOutcome.strategy,
      verifyOutcome.strategyAttempts,
    );
    host.executionEventBus.completeAttempt(runId, "recovering");
    if (host.checkpointStore && host.usageLedger) {
      const state = efficiency.getProgressState();
      await saveCheckpointSafely(host, {
        sequence: host.turnCount,
        phase: state.phase,
        progressState: state,
        ...(state.recoveryEpisode ? { recoveryEpisode: state.recoveryEpisode } : {}),
        usage: host.usageLedger.snapshot(),
        toolMetrics: {
          calls: host.toolCallTotal,
          failures: host.toolFailureTotal,
          policyRedirects: observations.filter((item) => item.redirected).length,
        },
        latestVerification: { verdict: "fail", fingerprint: verifyOutcome.failureMessage },
      });
    }
    return { kind: "continue", stateEpoch };
  }
  if (verifyOutcome.kind === "pass") {
    for (const item of verifyOutcome.commandEvidence ?? []) {
      toolEvidenceItems.push({
        tool: "verify",
        command: item.command,
        exitCode: item.exitCode,
        output: item.output,
        failed: false,
        isVerification: true,
        verificationVerdict: "pass",
        verificationBaseFingerprint: verifyOutcome.verificationBaseFingerprint,
        workspaceFingerprint: verifyOutcome.workspaceFingerprint,
      });
    }
    const auditIndex = host.messages.findIndex(
      (message) => message.synthetic_reason === "verification_audit",
    );
    if (auditIndex >= 0) host.messages.splice(auditIndex, 1);
    const activeMutationId = efficiency.getProgressState().activeMutationId;
    const finishSignal = efficiency.recordObservationProgress([{
      tool: "verify",
      failed: false,
      progressKind: "verification_delta",
      evidenceFingerprint: `verification:passed:${verifyOutcome.summary}`,
      verificationVerdict: "pass",
      mutationId: activeMutationId,
      verifierId: "runtime:auto",
      verificationBaseFingerprint: verifyOutcome.verificationBaseFingerprint,
      workspaceFingerprint: verifyOutcome.workspaceFingerprint,
    }]);
    if (finishSignal?.directive.action === "verify_or_finish") {
      upsertSyntheticMessage(
        host.messages,
        "efficiency_recovery",
        `<efficiency_recovery>\n${finishSignal.reason}\n修改 ${finishSignal.directive.mutationId} 已通过验证；完成必要交付检查或结束任务。\n</efficiency_recovery>`,
        "efficiency-recovery-v3",
      );
    }
    if (host.checkpointStore && host.usageLedger) {
      const state = efficiency.getProgressState();
      await saveCheckpointSafely(host, {
        sequence: host.turnCount,
        phase: state.phase,
        progressState: state,
        usage: host.usageLedger.snapshot(),
        toolMetrics: {
          calls: host.toolCallTotal,
          failures: host.toolFailureTotal,
          policyRedirects: observations.filter((item) => item.redirected).length,
        },
        latestVerification: { verdict: "pass", fingerprint: verifyOutcome.summary },
      });
    }
  }

  await host.checkAutoDream();
  if (host.turnCount > 0) {
    distillSuccessfulBashPractices(preparedCalls, host.messages, host.memoryStore);
  }
  host.memoryStore.addConversationTurn("user", lastUserMsg);
  host.memoryStore.addConversationTurn("assistant", content);
  host.knowledgeAdapter.onAssistantMessage(content);
  await host.knowledgeAdapter.onTurnEnd(host.turnCount);
  host.executionEventBus.completeAttempt(runId, "succeeded");

  return { kind: "done", stateEpoch };
}
