import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as path from "path";

import { AgentLoop } from "../agent-loop.js";
import { applyConfigToProcessEnv, loadQlingConfig } from "../config.js";
import { buildToolRegistry } from "../tools/index.js";
import { SessionGoalController } from "../session/goal-controller.js";
import { SessionGoalManager } from "../session/session-goal-manager.js";
import { SessionScheduler } from "../session/session-scheduler.js";

export interface DurableSessionSupervisorOptions {
  stateDir: string;
  tickIntervalMs?: number;
  log?: (message: string) => void;
}

export class DurableSessionSupervisor {
  private readonly stateDir: string;
  private readonly tickIntervalMs: number;
  private readonly log: (message: string) => void;
  private readonly runningSessions = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(options: DurableSessionSupervisorOptions) {
    this.stateDir = options.stateDir;
    this.tickIntervalMs = options.tickIntervalMs ?? 1_000;
    this.log = options.log ?? (() => {});
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`[durable-session] tick error: ${message.slice(0, 500)}`);
      });
    }, this.tickIntervalMs);
    this.timer.unref?.();
    void this.tick().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`[durable-session] tick error: ${message.slice(0, 500)}`);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick) {
      await this.inFlightTick.catch(() => {});
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const sessionIds = await this.collectSessionIds();
        for (const sessionId of sessionIds) {
          if (this.stopped) break;
          if (this.runningSessions.has(sessionId)) {
            continue;
          }
          try {
            const handledGoal = await this.tryRunDurableGoal(sessionId);
            if (handledGoal) {
              continue;
            }
            if (this.stopped) break;
            await this.tryRunDurableLoopTasks(sessionId);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`[durable-session] session=${sessionId} failed: ${message.slice(0, 500)}`);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`[durable-session] tick failed: ${message.slice(0, 500)}`);
      } finally {
        this.ticking = false;
        if (this.inFlightTick === run) this.inFlightTick = null;
      }
    })();
    this.inFlightTick = run;
    await run;
  }

  private async collectSessionIds(): Promise<string[]> {
    const sessionIds = new Set<string>();
    for (const dirName of ["session-goals", "session-tasks"]) {
      const dirPath = path.join(this.stateDir, dirName);
      if (!existsSync(dirPath)) continue;
      const files = await fs.readdir(dirPath);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        sessionIds.add(path.basename(file, ".json"));
      }
    }
    return Array.from(sessionIds.values()).sort();
  }

  private async tryRunDurableGoal(sessionId: string): Promise<boolean> {
    const manager = new SessionGoalManager({ stateDir: this.stateDir, sessionId });
    await manager.init();
    const goal = await manager.getGoalStatus();
    if (!goal || goal.status !== "active" || goal.runner !== "daemon" || !goal.pending) {
      return false;
    }

    this.runningSessions.add(sessionId);
    try {
      await this.runDurableGoal(sessionId);
    } finally {
      this.runningSessions.delete(sessionId);
    }
    return true;
  }

  private async tryRunDurableLoopTasks(sessionId: string): Promise<boolean> {
    const scheduler = new SessionScheduler({
      stateDir: this.stateDir,
      sessionId,
      runner: "daemon",
      onDue: async (task) => {
        await this.executePromptTurn(sessionId, task.prompt);
      },
    });
    await scheduler.init();
    const tasks = await scheduler.listTasks();
    const now = Date.now();
    const hasDue = tasks.some((task) =>
      task.runner === "daemon" &&
      task.status !== "canceled" &&
      task.status !== "completed" &&
      task.status !== "failed" &&
      task.status !== "blocked" &&
      (task.pending || (task.nextRunAt <= now && (task.backoffUntil ?? 0) <= now))
    );
    if (!hasDue) {
      return false;
    }

    this.runningSessions.add(sessionId);
    try {
      await scheduler.runDueTasksOnce();
    } finally {
      this.runningSessions.delete(sessionId);
    }
    return true;
  }

  private async runDurableGoal(sessionId: string): Promise<void> {
    const manager = new SessionGoalManager({ stateDir: this.stateDir, sessionId });
    const controller = new SessionGoalController({
      manager,
      runner: "daemon",
    });
    await controller.init();

    let goal = await controller.getGoalStatus();
    if (!goal || goal.status !== "active" || goal.runner !== "daemon") {
      return;
    }

    let prompt =
      goal.evaluatedTurns > 0 && goal.lastReason
        ? controller.buildContinuationPrompt(goal.condition, goal.lastReason)
        : controller.buildInitialPrompt(goal.condition);

    while (goal && goal.status === "active") {
      const turn = await this.executePromptTurn(sessionId, prompt);
      let outcome;
      try {
        outcome = await controller.afterTurn({
          transcript: SessionGoalController.messagesToTranscript(turn.messages),
          stats: {
            turnCount: turn.stats.turnCount,
            tokens: turn.stats.tokens,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`[durable-session] session=${sessionId} goal evaluator failed: ${message.slice(0, 500)}`);
        return;
      }
      if (outcome.status === "continue" && outcome.continuePrompt) {
        prompt = outcome.continuePrompt;
        goal = await controller.getGoalStatus();
        continue;
      }
      if (outcome.status === "paused" || outcome.status === "blocked") {
        this.log(`[durable-session] session=${sessionId} goal ${outcome.status}: ${(outcome.reason ?? "").slice(0, 500)}`);
      } else if (outcome.status === "evaluator_error") {
        this.log(`[durable-session] session=${sessionId} goal evaluator failed: ${(outcome.reason ?? "").slice(0, 500)}`);
      }
      return;
    }
  }

  private async executePromptTurn(
    sessionId: string,
    prompt: string
  ): Promise<{
    messages: ReturnType<AgentLoop["getMessagesSnapshot"]>;
    stats: ReturnType<AgentLoop["getSessionStats"]>;
  }> {
    const agent = await this.createAgent();
    try {
      const restored = await agent.restoreSession(sessionId);
      if (!restored) {
        throw new Error(`session snapshot not found: ${sessionId}`);
      }
      agent.addUserMessage(prompt);
      await agent.run();
      await agent.checkpointSession();
      return {
        messages: agent.getMessagesSnapshot(),
        stats: agent.getSessionStats(),
      };
    } finally {
      await agent.shutdown();
    }
  }

  private async createAgent(): Promise<AgentLoop> {
    const { config, llmSources } = await loadQlingConfig({});
    applyConfigToProcessEnv(config);

    const staticEnabled: Record<string, boolean> = {};
    for (const [name, cfg] of Object.entries(config.tools)) {
      staticEnabled[name] = cfg.enabled;
    }
    const tools = buildToolRegistry({ staticEnabled });

    const agent = new AgentLoop({
      apiKey: config.llm.api_key,
      llmSources,
      provider: config.llm.provider,
      endpoint: config.llm.endpoint,
      model: config.llm.model,
      maxIterations: config.runtime.max_steps,
      iterationPolicy: config.runtime.iteration_policy,
      maxModelTurns: config.runtime.max_model_turns,
      tools,
      runtime: {
        workspaceDir: config.runtime.workspace_dir || process.cwd(),
        fileCacheDir: config.runtime.file_cache_dir,
        fileStateDir: this.stateDir,
        maxSteps: config.runtime.max_steps,
        parseRetries: config.runtime.parse_retries,
        toolRepeatLimit: config.runtime.tool_repeat_limit,
        timeoutMs: config.runtime.timeout_ms,
      },
    });
    await agent.waitForInit();
    return agent;
  }
}
