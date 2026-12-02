// ============================================================
// 轻灵 - Heartbeat 主动式心跳调度器（domain 层）
// Wake → Observe → Reason → Act 无状态巡检周期，支持 KillSwitch 短路与 idle 零消耗跳过。
// ============================================================

import type { KillSwitchController } from "../guard/kill-switch.js";

export type HeartbeatCycleStatus = "idle" | "no_action" | "acted" | "killed" | "error";

export interface HeartbeatCycleReport {
  status: HeartbeatCycleStatus;
  startedAt: string;
  durationMs: number;
  summary?: string;
  error?: string;
}

export interface HeartbeatRunnerOptions {
  intervalMs: number;
  killSwitch?: KillSwitchController;
  observe: () => Promise<{ hasWork: boolean; context?: unknown }>;
  reason: (context: unknown) => Promise<{ shouldAct: boolean; plan?: unknown }>;
  act: (plan: unknown) => Promise<{ ok: boolean; summary?: string }>;
  onCycleComplete?: (report: HeartbeatCycleReport) => void;
}

export class HeartbeatRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningCycle = false;

  constructor(private readonly options: HeartbeatRunnerOptions) {}

  start(): ReturnType<typeof setInterval> {
    if (this.timer) return this.timer;
    const ms = Math.max(50, Math.floor(this.options.intervalMs));
    this.timer = setInterval(() => {
      if (this.runningCycle) return;
      void this.runOnce();
    }, ms);
    this.timer.unref();
    return this.timer;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<HeartbeatCycleReport> {
    if (this.runningCycle) {
      return {
        status: "idle",
        startedAt: new Date().toISOString(),
        durationMs: 0,
        summary: "cycle_already_in_flight",
      };
    }

    this.runningCycle = true;
    const t0 = Date.now();
    const startedAt = new Date(t0).toISOString();

    try {
      if (this.options.killSwitch?.isActive()) {
        const report: HeartbeatCycleReport = {
          status: "killed",
          startedAt,
          durationMs: Date.now() - t0,
          summary: "skipped_due_to_kill_switch",
        };
        this.options.onCycleComplete?.(report);
        return report;
      }

      const obs = await this.options.observe();
      if (!obs.hasWork) {
        const report: HeartbeatCycleReport = {
          status: "idle",
          startedAt,
          durationMs: Date.now() - t0,
        };
        this.options.onCycleComplete?.(report);
        return report;
      }

      const decision = await this.options.reason(obs.context);
      if (!decision.shouldAct) {
        const report: HeartbeatCycleReport = {
          status: "no_action",
          startedAt,
          durationMs: Date.now() - t0,
        };
        this.options.onCycleComplete?.(report);
        return report;
      }

      const acted = await this.options.act(decision.plan);
      const report: HeartbeatCycleReport = {
        status: "acted",
        startedAt,
        durationMs: Date.now() - t0,
        summary: acted.summary,
      };
      this.options.onCycleComplete?.(report);
      return report;
    } catch (err) {
      const report: HeartbeatCycleReport = {
        status: "error",
        startedAt,
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
      this.options.onCycleComplete?.(report);
      return report;
    } finally {
      this.runningCycle = false;
    }
  }
}
