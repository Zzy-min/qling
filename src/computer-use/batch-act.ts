// ============================================================
// 轻灵 - HCU 64 步批量动作执行器与 AX Diff 计算（agent-runtime 层）
// 单次最多执行 64 步桌面动作，支持 KillSwitch 急停、布局租约校验及前后帧紧凑 AX Diff。
// ============================================================

import type { KillSwitchController } from "../guard/kill-switch.js";
import {
  computeAxTreeDiff,
  formatCompactAxDiff,
  projectCompactAxTree,
  type AxElementSummary,
} from "./ax-projection.js";

export const MAX_BATCH_ACT_STEPS = 64;

export interface BatchActStep {
  action: string;
  args?: Record<string, unknown>;
  expectedLeaseHash?: string;
}

export interface BatchActStepOutcome {
  stepIndex: number;
  action: string;
  ok: boolean;
  output?: unknown;
  error?: string;
}

export interface BatchActResult {
  ok: boolean;
  executedSteps: number;
  abortedByKillSwitch: boolean;
  outcomes: BatchActStepOutcome[];
  compactAx: string;
  axDiffText: string;
}

export async function executeBatchAct(
  steps: BatchActStep[],
  options: {
    stopOnError?: boolean;
    killSwitch?: KillSwitchController;
    getCurrentLeaseHash?: () => string | undefined;
    captureAxElements?: () => Promise<AxElementSummary[]>;
    executeStep: (step: BatchActStep, stepIndex: number) => Promise<unknown>;
  }
): Promise<BatchActResult> {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("batch_act requires at least 1 step");
  }
  if (steps.length > MAX_BATCH_ACT_STEPS) {
    throw new Error(
      `batch_act supports at most ${MAX_BATCH_ACT_STEPS} steps (got ${steps.length})`
    );
  }

  const stopOnError = options.stopOnError !== false;
  const preAx = options.captureAxElements ? await options.captureAxElements() : [];
  const outcomes: BatchActStepOutcome[] = [];
  let abortedByKillSwitch = false;
  let allOk = true;

  for (let i = 0; i < steps.length; i++) {
    if (options.killSwitch?.isActive()) {
      abortedByKillSwitch = true;
      allOk = false;
      outcomes.push({
        stepIndex: i,
        action: steps[i].action,
        ok: false,
        error: "KILL_SWITCH_ACTIVE",
      });
      break;
    }

    const step = steps[i];
    if (step.expectedLeaseHash && options.getCurrentLeaseHash) {
      const actualLease = options.getCurrentLeaseHash();
      if (actualLease && actualLease !== step.expectedLeaseHash) {
        allOk = false;
        outcomes.push({
          stepIndex: i,
          action: step.action,
          ok: false,
          error: `LAYOUT_LEASE_MISMATCH: expected=${step.expectedLeaseHash}, actual=${actualLease}`,
        });
        if (stopOnError) break;
        continue;
      }
    }

    try {
      const output = await options.executeStep(step, i);
      outcomes.push({
        stepIndex: i,
        action: step.action,
        ok: true,
        output,
      });
    } catch (err) {
      allOk = false;
      outcomes.push({
        stepIndex: i,
        action: step.action,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      if (stopOnError) break;
    }
  }

  const postAx = options.captureAxElements ? await options.captureAxElements() : preAx;
  const compactAx = projectCompactAxTree(postAx);
  const diff = computeAxTreeDiff(preAx, postAx);
  const axDiffText = formatCompactAxDiff(diff);

  return {
    ok: allOk,
    executedSteps: outcomes.filter((o) => o.error !== "KILL_SWITCH_ACTIVE").length,
    abortedByKillSwitch,
    outcomes,
    compactAx,
    axDiffText,
  };
}
