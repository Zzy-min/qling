// ============================================================
// qlingd - 轻灵后台守护进程 (v0.5 M3)
// 负责后台任务执行、队列管理与状态持久化
// ============================================================

import * as http from "http";
import { fileURLToPath } from "url";
import { MissionManager } from "./mission/manager.js";
import { TaskRunner } from "./utils/task-graph.js";
import type { Mission, MissionPriority } from "./mission/types.js";
import { AgentLoop } from "./agent-loop.js";
import { loadQlingConfig, applyConfigToProcessEnv } from "./config.js";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import dotenv from "dotenv";
import { SessionScheduler } from "./session/session-scheduler.js";
import { SessionGoalController } from "./session/goal-controller.js";
import { SessionGoalManager } from "./session/session-goal-manager.js";
import { DurableSessionSupervisor } from "./agent/durable-session-supervisor.js";
import { formatDaemonVersion } from "./package-version.js";
import {
  buildA2AAgentCard,
  signAgentCardJws,
  type A2AAgentCard,
} from "./channels/a2a-agent-card.js";
import { KillSwitchController } from "./guard/kill-switch.js";
import { DurableEventLog } from "./session/durable-event-log.js";
import {
  TemporalDurableAdapter,
  type DurableExecutionBackend,
} from "./session/durable-temporal-adapter.js";
import { HeartbeatRunner } from "./session/heartbeat-runner.js";
import { ChannelRegistry } from "./channels/channel-store.js";
import {
  CardCallbackStore,
  verifyAndConsumeCardCallback,
  type SignedCardCallbackPayload,
} from "./channels/interactive-card.js";
import {
  GatewayChallengeStore,
  getOrCreateDaemonToken,
  hasUntrustedProxyHeaders,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isDaemonRequestAuthorized,
  isLoopbackHost,
  readJsonBody,
  resolveDaemonBinding,
  resolveDaemonBodyLimit,
} from "./daemon-security.js";

const HOME_DIR = os.homedir();
const DEFAULT_STATE_DIR = path.join(HOME_DIR, ".qling");
const VALID_MISSION_PRIORITIES = new Set<MissionPriority>(["low", "normal", "high", "critical"]);

function createDaemonValidationError(message: string): Error & { statusCode: number; code: string } {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = 400;
  err.code = "INVALID_MISSION_OPTIONS";
  return err;
}

export function parseMissionCreateOptions(data: Record<string, unknown>): {
  dependsOn?: string[];
  priority?: MissionPriority;
  timeoutMs?: number;
} {
  const options: {
    dependsOn?: string[];
    priority?: MissionPriority;
    timeoutMs?: number;
  } = {};

  if (data.dependsOn !== undefined) {
    if (
      !Array.isArray(data.dependsOn) ||
      !data.dependsOn.every((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      throw createDaemonValidationError("dependsOn must be an array of non-empty mission ID strings");
    }
    options.dependsOn = data.dependsOn.map((item) => item.trim());
  }

  if (data.priority !== undefined) {
    if (typeof data.priority !== "string" || !VALID_MISSION_PRIORITIES.has(data.priority as MissionPriority)) {
      throw createDaemonValidationError("priority must be one of: low, normal, high, critical");
    }
    options.priority = data.priority as MissionPriority;
  }

  if (data.timeoutMs !== undefined) {
    if (typeof data.timeoutMs !== "number" || !Number.isFinite(data.timeoutMs) || Math.floor(data.timeoutMs) < 1) {
      throw createDaemonValidationError("timeoutMs must be a positive finite number (>= 1)");
    }
    options.timeoutMs = Math.floor(data.timeoutMs);
  }

  return options;
}

export function buildDaemonAgentCardResponse(options: {
  host: string;
  port: number;
  authEnabled: boolean;
  hmacSecret?: string;
  ed25519PrivateKeyPem?: string;
}): { card: A2AAgentCard; signature?: string } {
  const displayHost = options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
  const card = buildA2AAgentCard({
    url: `http://${displayHost}:${options.port}`,
    authSchemes: options.authEnabled ? ["Bearer"] : ["None"],
  });
  if (options.ed25519PrivateKeyPem) {
    return {
      card,
      signature: signAgentCardJws(card, {
        alg: "EdDSA",
        privateKeyPem: options.ed25519PrivateKeyPem,
      }),
    };
  }
  if (options.hmacSecret) {
    return {
      card,
      signature: signAgentCardJws(card, {
        alg: "HS256",
        secret: options.hmacSecret,
      }),
    };
  }
  return { card };
}

export interface DaemonControlPlaneContext {
  manager: MissionManager;
  missionScheduler: DaemonMissionScheduler;
  activeMissionAgents: Map<string, AgentLoop>;
  killSwitch: KillSwitchController;
  durableLog: DurableExecutionBackend;
  channels?: ChannelRegistry;
  cardCallbackStore?: CardCallbackStore;
  cardCallbackSecret?: string;
}

export interface DaemonControlPlaneResult {
  status: number;
  body: unknown;
}

function extractA2ATaskText(params: Record<string, unknown>): string {
  const message = params.message as Record<string, unknown> | undefined;
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const texts = parts
    .map((part) => {
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
        return String((part as Record<string, unknown>).text ?? "");
      }
      return "";
    })
    .filter(Boolean);
  return texts.join("\n").trim();
}

export async function handleDaemonControlPlaneRoute(
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  readBody: () => Promise<Record<string, unknown>>,
  ctx: DaemonControlPlaneContext
): Promise<DaemonControlPlaneResult | null> {
  if (pathname === "/kill-switch" && method === "GET") {
    return { status: 200, body: ctx.killSwitch.getState() };
  }

  if (pathname === "/kill-switch/trigger" && method === "POST") {
    const data = await readBody();
    const state = await ctx.killSwitch.engage(
      typeof data.reason === "string" && data.reason.trim() ? data.reason.trim() : "daemon_api_trigger",
      typeof data.source === "string" && data.source.trim() ? data.source.trim() : "daemon"
    );
    for (const agent of ctx.activeMissionAgents.values()) {
      agent.cancelActiveRun();
    }
    return { status: 200, body: state };
  }

  if (pathname === "/kill-switch/reset" && method === "POST") {
    await readBody();
    return { status: 200, body: await ctx.killSwitch.reset() };
  }

  if (pathname === "/durable/runs" && method === "GET" && ctx.durableLog instanceof DurableEventLog) {
    const sessionId = searchParams.get("sessionId") || undefined;
    const status = searchParams.get("status") as
      | "running"
      | "suspended"
      | "succeeded"
      | "failed"
      | "canceled"
      | null;
    return {
      status: 200,
      body: ctx.durableLog.listRuns({
        ...(sessionId ? { sessionId } : {}),
        ...(status ? { status } : {}),
      }),
    };
  }

  if (pathname === "/channels/approval-callback" && method === "POST") {
    const data = await readBody();
    const channelName = String(data.channel ?? "").trim();
    const requestId = String(data.requestId ?? "").trim();
    const decision = data.decision === "allow" ? "allow" : "deny";
    const ch = ctx.channels?.get(channelName) as
      | { resolveApproval?: (id: string, resp: { requestId: string; decision: "allow" | "deny"; timestamp: number }) => boolean }
      | undefined;
    const resolved = ch?.resolveApproval
      ? ch.resolveApproval(requestId, { requestId, decision, timestamp: Date.now() })
      : false;
    return { status: resolved ? 200 : 404, body: { ok: resolved, channel: channelName, requestId } };
  }

  if (pathname === "/channels/card-callback" && method === "POST") {
    const data = (await readBody()) as unknown as SignedCardCallbackPayload & {
      secret?: string;
    };
    const secret =
      process.env.QLING_CARD_CALLBACK_SECRET?.trim() ||
      (typeof ctx.cardCallbackSecret === "string" ? ctx.cardCallbackSecret : "");
    if (!secret || !ctx.cardCallbackStore) {
      return { status: 503, body: { ok: false, error: "CARD_CALLBACK_NOT_CONFIGURED" } };
    }
    const valid = verifyAndConsumeCardCallback(data, secret, ctx.cardCallbackStore);
    if (!valid) {
      return { status: 403, body: { ok: false, error: "INVALID_OR_REPLAYED_CARD_CALLBACK" } };
    }
    if (data.action === "kill_switch") {
      const ksState = await ctx.killSwitch.engage(`card_callback:${data.platform}`, data.platform);
      for (const agent of ctx.activeMissionAgents.values()) {
        agent.cancelActiveRun();
      }
      await ctx.durableLog.appendEvent(data.requestId || "card", "im_card_kill_switch", {
        platform: data.platform,
        callbackId: data.callbackId,
      });
      return { status: 200, body: { ok: true, action: "kill_switch", killSwitch: ksState } };
    }
    const decision = data.action === "approve" ? "allow" : "deny";
    const ch = ctx.channels?.get(data.platform) as
      | { resolveApproval?: (id: string, resp: { requestId: string; decision: "allow" | "deny"; timestamp: number }) => boolean }
      | undefined;
    const resolved = ch?.resolveApproval
      ? ch.resolveApproval(data.requestId, {
          requestId: data.requestId,
          decision,
          timestamp: Date.now(),
        })
      : false;
    await ctx.durableLog.appendEvent(data.requestId || "card", "im_card_decision", {
      platform: data.platform,
      action: data.action,
      resolved,
    });
    return { status: 200, body: { ok: true, action: data.action, resolved } };
  }

  const durableMatch = /^\/durable\/runs\/([^/]+)\/(events|suspend|resume)$/.exec(pathname);
  if (durableMatch) {
    const runId = decodeURIComponent(durableMatch[1]);
    const action = durableMatch[2];
    if (action === "events" && method === "GET") {
      const run = await ctx.durableLog.getRun(runId);
      if (!run) {
        return { status: 404, body: { error: `Durable run not found: ${runId}` } };
      }
      const afterSeq = Number(searchParams.get("afterSeq") ?? 0);
      const resumed = await ctx.durableLog.resumeRun(runId, Number.isFinite(afterSeq) ? afterSeq : 0);
      return { status: 200, body: { run: resumed.run, events: resumed.events } };
    }
    if (action === "suspend" && method === "POST") {
      const data = await readBody();
      const checkpoint =
        data.checkpoint && typeof data.checkpoint === "object"
          ? (data.checkpoint as Record<string, unknown>)
          : data;
      return { status: 200, body: await ctx.durableLog.suspendRun(runId, checkpoint) };
    }
    if (action === "resume" && method === "POST") {
      const data = await readBody();
      const afterSeq = Number(data.afterSeq ?? searchParams.get("afterSeq") ?? 0);
      return {
        status: 200,
        body: await ctx.durableLog.resumeRun(runId, Number.isFinite(afterSeq) ? afterSeq : 0),
      };
    }
  }

  if (pathname === "/a2a/tasks/send" && method === "POST") {
    const rpc = await readBody();
    const rpcId = (rpc.id as string | number | null | undefined) ?? null;
    if (rpc.method !== "tasks/send") {
      return {
        status: 400,
        body: { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Method not found" } },
      };
    }
    if (ctx.killSwitch.isActive()) {
      return {
        status: 503,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32000, message: "KILL_SWITCH_ACTIVE" },
        },
      };
    }
    const params =
      rpc.params && typeof rpc.params === "object" ? (rpc.params as Record<string, unknown>) : {};
    const promptText = extractA2ATaskText(params);
    if (!promptText) {
      return {
        status: 400,
        body: {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32602, message: "A2A tasks/send requires message.parts text" },
        },
      };
    }
    const sessionId =
      typeof params.sessionId === "string" && params.sessionId.trim()
        ? params.sessionId.trim()
        : "a2a-default";
    const mission = await ctx.manager.createMission(
      promptText.slice(0, 60),
      promptText,
      sessionId
    );
    await ctx.durableLog.startRun(mission.id, sessionId, { source: "a2a" });
    await ctx.durableLog.appendEvent(mission.id, "a2a_task_submitted", { sessionId });
    ctx.missionScheduler.enqueue(mission.id, {
      name: mission.name,
      description: mission.description,
      sessionId,
    });
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          id: mission.id,
          sessionId,
          status: {
            state: "submitted",
            timestamp: new Date().toISOString(),
          },
        },
      },
    };
  }

  return null;
}

export interface DaemonMissionSchedulerOptions {
  manager: MissionManager;
  maxConcurrent?: number;
  executeMission: (mission: Mission, payload: Record<string, unknown>) => Promise<void>;
}

/**
 * Core 5.0: Bounded, dependency-aware, priority-ordered mission runtime scheduler.
 * Dispatches through MissionManager.getRunnableMissions() on submit, resume, retry,
 * and automatic follow-up on mission completion.
 */
export class DaemonMissionScheduler {
  private readonly manager: MissionManager;
  private readonly maxConcurrent: number;
  private readonly executeMission: (mission: Mission, payload: Record<string, unknown>) => Promise<void>;
  private readonly pendingPayloads = new Map<string, Record<string, unknown>>();
  private readonly activePromises = new Map<string, Promise<void>>();

  constructor(options: DaemonMissionSchedulerOptions) {
    this.manager = options.manager;
    const raw = options.maxConcurrent;
    this.maxConcurrent =
      typeof raw === "number" && Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 4;
    this.executeMission = options.executeMission;
  }

  enqueue(missionId: string, payload: Record<string, unknown> = {}): Mission[] {
    this.pendingPayloads.set(missionId, payload);
    return this.schedule();
  }

  dropPendingPayload(missionId: string): void {
    this.pendingPayloads.delete(missionId);
  }

  schedule(): Mission[] {
    const occupied = new Set(this.activePromises.keys());
    for (const mission of this.manager.listMissions()) {
      if (mission.status === "running") occupied.add(mission.id);
    }
    const slots = this.maxConcurrent - occupied.size;
    if (slots <= 0) return [];
    const runnable = this.manager.getRunnableMissions({ maxConcurrent: this.maxConcurrent })
      .filter(m => !occupied.has(m.id)).slice(0, slots);

    // The daemon returns the admitted jobs synchronously, then refills each freed slot.
    void TaskRunner.bounded(runnable, {
      limit: slots, stop: () => false, reserve: () => true, unavailable: () => {},
      execute: mission => {
        const { id, name, description, sessionId } = mission;
        const payload = this.pendingPayloads.get(id) ?? { name, description, sessionId };
        this.pendingPayloads.delete(id);
        const task = Promise.resolve().then(() => {
          if (this.manager.getMission(id)?.status === "queued") return this.executeMission(mission, payload);
        }).catch(error => {
          console.error(`[qlingd] scheduler runner error for ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => {
          this.activePromises.delete(id);
          this.schedule();
        });
        this.activePromises.set(id, task);
        return task;
      },
    }).catch(error => console.error("[qlingd] dispatch failed", error));
    return runnable;
  }

  getInFlightIds(): string[] {
    return [...this.activePromises.keys()];
  }

  async waitForIdle(): Promise<void> {
    while (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises.values()]);
    }
  }
}

function loadEnv() {
  // 1. 项目配置
  let dir = process.cwd();
  while (true) {
    const envPath = path.join(dir, ".env");
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 2. 全局配置
  const globalEnv = path.join(HOME_DIR, ".qling", ".env");
  if (fs.existsSync(globalEnv)) {
    dotenv.config({ path: globalEnv });
  }
}

async function main() {
  loadEnv();

  // Load config before choosing state storage so daemon and local clients share one token path.
  try {
    const { config } = await loadQlingConfig({});
    applyConfigToProcessEnv(config);
  } catch (err) {
    console.error(`[qlingd] Warning: Failed to load config: ${(err as Error).message}`);
  }

  const stateDir = process.env.QLING_FILE_STATE_DIR || DEFAULT_STATE_DIR;
  const manager = new MissionManager(stateDir);
  await manager.init();
  const startedAt = Date.now();
  const supervisor = new DurableSessionSupervisor({
    stateDir,
    log: (message) => console.log(`[qlingd] ${message}`),
  });

  const PORT = Number(process.env.QLING_DAEMON_PORT) || 9998;
  const { host: HOST, authEnabled } = resolveDaemonBinding();
  const bodyLimit = resolveDaemonBodyLimit();
  const bearerToken = authEnabled ? await getOrCreateDaemonToken(stateDir) : "";
  const activeMissionAgents = new Map<string, AgentLoop>();
  const killSwitch = new KillSwitchController({ stateDir });
  const durableDbPath = path.join(stateDir, "durable-events.sqlite");
  const durableLog: DurableExecutionBackend = process.env.QLING_TEMPORAL_BRIDGE_URL
    ? new TemporalDurableAdapter({
        dbPath: durableDbPath,
        temporalBridgeUrl: process.env.QLING_TEMPORAL_BRIDGE_URL,
      })
    : new DurableEventLog(durableDbPath);
  const channels = new ChannelRegistry();
  const heartbeatIntervalMs = Number(process.env.QLING_HEARTBEAT_INTERVAL_MS);
  const heartbeatRunner =
    Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
      ? new HeartbeatRunner({
          intervalMs: heartbeatIntervalMs,
          killSwitch,
          observe: async () => {
            const items = manager.listMissions().filter((m) => m.status === "queued");
            return { hasWork: items.length > 0, context: { queued: items.length } };
          },
          reason: async () => ({ shouldAct: true }),
          act: async () => {
            const dispatched = missionScheduler.schedule();
            return { ok: true, summary: `scheduled=${dispatched.length}` };
          },
        })
      : null;
  heartbeatRunner?.start();
  const rawMaxConcurrent = Number(process.env.QLING_DAEMON_MAX_CONCURRENT_MISSIONS);
  const missionScheduler = new DaemonMissionScheduler({
    manager,
    maxConcurrent:
      Number.isFinite(rawMaxConcurrent) && rawMaxConcurrent > 0 ? Math.floor(rawMaxConcurrent) : 4,
    executeMission: (mission, payload) =>
      executeMissionInBackground(mission.id, manager, stateDir, payload, activeMissionAgents),
  });
  if (!authEnabled) {
    console.error("[qlingd] SECURITY WARNING: daemon authentication is disabled for loopback compatibility");
  }
  supervisor.start();
  const challengeStore = new GatewayChallengeStore();
  const cardCallbackStore = new CardCallbackStore();
  const SESSION_HANDLE_CACHE_MAX = 64;
  const schedulerCache = new Map<string, SessionScheduler>();
  const goalManagerCache = new Map<string, SessionGoalManager>();
  const getCachedScheduler = async (sessionId: string): Promise<SessionScheduler> => {
    const existing = schedulerCache.get(sessionId);
    if (existing) {
      schedulerCache.delete(sessionId);
      schedulerCache.set(sessionId, existing);
      return existing;
    }
    const scheduler = new SessionScheduler({
      stateDir,
      sessionId,
      runner: "daemon",
      onDue: async () => {},
    });
    await scheduler.init();
    if (schedulerCache.size >= SESSION_HANDLE_CACHE_MAX) {
      const oldest = schedulerCache.keys().next().value;
      if (oldest !== undefined) schedulerCache.delete(oldest);
    }
    schedulerCache.set(sessionId, scheduler);
    return scheduler;
  };
  const getCachedGoalManager = (sessionId: string): SessionGoalManager => {
    const existing = goalManagerCache.get(sessionId);
    if (existing) {
      goalManagerCache.delete(sessionId);
      goalManagerCache.set(sessionId, existing);
      return existing;
    }
    const manager = new SessionGoalManager({ stateDir, sessionId });
    if (goalManagerCache.size >= SESSION_HANDLE_CACHE_MAX) {
      const oldest = goalManagerCache.keys().next().value;
      if (oldest !== undefined) goalManagerCache.delete(oldest);
    }
    goalManagerCache.set(sessionId, manager);
    return manager;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);

    res.setHeader("Content-Type", "application/json");

    try {
      // Health stays anonymous and deliberately excludes paths, credentials, and configuration.
      if (url.pathname === "/health" && req.method === "GET") {
        res.end(JSON.stringify({
          status: "ok",
          version: formatDaemonVersion(),
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          missions: manager.listMissions().length,
          durableSupervisor: "running",
        }));
        return;
      }

      // A2A v1.0.0 Agent Card discovery stays anonymous and never exposes paths or secrets.
      if (url.pathname === "/.well-known/agent-card.json" && req.method === "GET") {
        const agentCardResp = buildDaemonAgentCardResponse({
          host: HOST,
          port: PORT,
          authEnabled,
          hmacSecret: process.env.QLING_A2A_HMAC_SECRET,
          ed25519PrivateKeyPem: process.env.QLING_A2A_ED25519_PRIVATE_KEY,
        });
        if (agentCardResp.signature) {
          res.setHeader("X-A2A-Signature", agentCardResp.signature);
        }
        res.end(JSON.stringify(agentCardResp.card));
        return;
      }

      if (isLoopbackHost(HOST)) {
        const rawHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
        if (rawHost !== undefined && !isAllowedLoopbackHostHeader(rawHost)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "Forbidden host header", code: "DAEMON_FORBIDDEN_HOST" }));
          return;
        }
        if (process.env.QLING_DAEMON_TRUST_PROXY !== "1" && hasUntrustedProxyHeaders(req.headers)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "Untrusted proxy header", code: "DAEMON_FORBIDDEN_PROXY_HEADER" }));
          return;
        }
      }

      if (!isAllowedLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden origin", code: "DAEMON_FORBIDDEN_ORIGIN" }));
        return;
      }

      if (url.pathname === "/auth/challenge" && req.method === "POST") {
        // 仅下发未签名 { nonce, expiresAt }；客户端必须使用 bearerToken 自行签名
        res.end(JSON.stringify(challengeStore.issue()));
        return;
      }

      const challengeHeader = req.headers["x-qling-challenge-response"];
      const challengeOk =
        Boolean(bearerToken) &&
        typeof challengeHeader === "string" &&
        (() => {
          try {
            return challengeStore.consumeAndVerify(JSON.parse(challengeHeader), bearerToken);
          } catch {
            return false;
          }
        })();

      if (authEnabled && !isDaemonRequestAuthorized(req, bearerToken) && !challengeOk) {
        res.writeHead(401, { "WWW-Authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "Unauthorized", code: "DAEMON_UNAUTHORIZED" }));
        return;
      }

      const controlResult = await handleDaemonControlPlaneRoute(
        req.method || "GET",
        url.pathname,
        url.searchParams,
        () => readJsonBody(req, bodyLimit),
        {
          manager,
          missionScheduler,
          activeMissionAgents,
          killSwitch,
          durableLog,
          channels,
          cardCallbackStore,
          cardCallbackSecret: process.env.QLING_CARD_CALLBACK_SECRET?.trim() || bearerToken,
        }
      );
      if (controlResult) {
        res.writeHead(controlResult.status);
        res.end(JSON.stringify(controlResult.body));
        return;
      }

      // 1. 获取所有使命
      if (url.pathname === "/missions" && req.method === "GET") {
        const list = manager.listMissions();
        res.end(JSON.stringify(list));
        return;
      }

      // 2. 提交新使命
      if (url.pathname === "/missions" && req.method === "POST") {
        const data = await readJsonBody(req, bodyLimit);
        const createOptions = parseMissionCreateOptions(data);
        const mission = await manager.createMission(
          data.name,
          data.description,
          data.sessionId,
          createOptions
        );
        await manager.appendLog(mission.id, "使命已提交到后台队列", {
          source: "daemon",
          ...(createOptions.priority ? { priority: createOptions.priority } : {}),
          ...(createOptions.dependsOn ? { dependsOn: createOptions.dependsOn } : {}),
          ...(createOptions.timeoutMs ? { timeoutMs: createOptions.timeoutMs } : {}),
        });

        // 异步通过有界依赖/优先级调度器触发执行（不绕过 getRunnableMissions）
        missionScheduler.enqueue(mission.id, data);

        res.end(JSON.stringify({ ok: true, missionId: mission.id }));
        return;
      }

      const missionRoute = matchMissionRoute(url.pathname);
      if (missionRoute) {
        const { id, action } = missionRoute;

        if (!action && req.method === "GET") {
          const mission = manager.getMissionOrThrow(id);
          res.end(JSON.stringify(mission));
          return;
        }

        if (action === "logs" && req.method === "GET") {
          const logs = await manager.getMissionLogs(id);
          res.end(JSON.stringify(logs));
          return;
        }

        if (req.method === "POST") {
          await readJsonBody(req, bodyLimit);
          if (action === "pause") {
            let mission = await manager.pauseMission(id, "daemon_api");
            const activeAgent = activeMissionAgents.get(id);
            if (activeAgent?.pauseActiveRun()) {
              await activeAgent.checkpointSession();
              const stats = activeAgent.getSessionStats();
              await manager.updateExecutionSnapshot(id, {
                sessionId: activeAgent.getSessionId(),
                workflowRunId: activeAgent.getActiveRun()?.runId,
                lastContext: activeAgent.getMessagesSnapshot(),
                metrics: { totalTurns: stats.turnCount, totalTokens: stats.tokens },
              });
              mission = manager.getMissionOrThrow(id);
            }
            res.end(JSON.stringify({ ok: true, mission }));
            return;
          }
          if (action === "resume") {
            const mission = await manager.resumeMission(id, "daemon_api");
            missionScheduler.enqueue(mission.id, {
              name: mission.name,
              description: mission.description,
              sessionId: mission.sessionId,
              resume: true,
            });
            res.end(JSON.stringify({ ok: true, mission }));
            return;
          }
          if (action === "cancel") {
            const mission = await manager.cancelMission(id, "daemon_api");
            missionScheduler.dropPendingPayload(id);
            activeMissionAgents.get(id)?.cancelActiveRun();
            missionScheduler.schedule();
            res.end(JSON.stringify({ ok: true, mission }));
            return;
          }
          if (action === "retry") {
            const retried = await manager.retryMission(id);
            await manager.appendLog(retried.id, "使命由 retry 重新排队", {
              source: "daemon",
              sourceMissionId: id,
            });
            missionScheduler.enqueue(retried.id, {
              name: retried.name,
              description: retried.description,
              sessionId: retried.sessionId,
            });
            res.end(JSON.stringify({ ok: true, missionId: retried.id }));
            return;
          }
        }
      }

      const sessionRoute = matchSessionRoute(url.pathname);
      if (sessionRoute) {
        const { sessionId, resource, itemId, action } = sessionRoute;

        if (resource === "loop-tasks") {
          const scheduler = await getCachedScheduler(sessionId);

          if (!itemId && req.method === "GET") {
            res.end(JSON.stringify(await scheduler.listTasks()));
            return;
          }

          if (!itemId && req.method === "POST") {
            const data = await readJsonBody(req, bodyLimit);
            const task = await scheduler.createLoopTask({
              prompt: data.prompt,
              intervalMs: Number(data.intervalMs),
              mode: data.mode === "fixed" ? "fixed" : "default",
              runner: "daemon",
            });
            res.end(JSON.stringify(task));
            return;
          }

          if (itemId && action === "cancel" && req.method === "POST") {
            await readJsonBody(req, bodyLimit);
            const task = await scheduler.cancelTask(itemId);
            res.end(JSON.stringify(task));
            return;
          }
        }

        if (resource === "goal") {
          const goalManager = getCachedGoalManager(sessionId);
          const controller = new SessionGoalController({
            manager: goalManager,
            runner: "daemon",
          });
          await controller.init();

          if (!action && req.method === "GET") {
            res.end(JSON.stringify(await controller.getGoalStatus()));
            return;
          }

          if (!action && req.method === "POST") {
            const data = await readJsonBody(req, bodyLimit);
            const goal = await controller.setGoal(
              data.condition,
              {
                turnCount: Number(data.stats?.turnCount ?? 0),
                tokens: Number(data.stats?.tokens ?? 0),
              },
              {
                runner: "daemon",
                pending: true,
              }
            );
            res.end(JSON.stringify(goal));
            return;
          }

          if (action === "clear" && req.method === "POST") {
            await readJsonBody(req, bodyLimit);
            const goal = await controller.clearGoal("daemon_api_clear");
            res.end(JSON.stringify(goal));
            return;
          }
        }
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not Found" }));

    } catch (err) {
      const error = err as Error & { statusCode?: number; code?: string };
      res.writeHead(error.statusCode ?? 500);
      res.end(JSON.stringify({ error: error.message, code: error.code ?? "DAEMON_ERROR" }));
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`[qlingd] 守护进程已启动，监听地址: ${HOST}:${PORT}`);
  });

  const shutdown = () => {
    heartbeatRunner?.stop();
    try {
      durableLog.close();
    } catch {
      // ignore sqlite close error on shutdown
    }
    void supervisor.stop().finally(() => server.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 2_000).unref();
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

let cachedToolRegistryBuilder: typeof import("./tools/index.js").buildToolRegistry | null = null;
let cachedDaemonConfig: {
  at: number;
  value: Awaited<ReturnType<typeof loadQlingConfig>>;
} | null = null;

/** 后台执行使命逻辑 */
async function executeMissionInBackground(
  id: string,
  manager: MissionManager,
  stateDir: string,
  data: any,
  activeMissionAgents: Map<string, AgentLoop>
) {
  const mission = manager.getMission(id);
  if (!mission) return;
  let agent: AgentLoop | null = null;
  let missionTimedOut = false;

  try {
    if (mission.status === "paused" || mission.status === "canceled") {
      await manager.appendLog(id, `使命未启动，当前状态为 ${mission.status}`, { source: "daemon" });
      return;
    }

    await manager.updateStatus(id, "running");
    await manager.appendLog(id, "使命开始执行", { source: "daemon" });

    // 短 TTL (2s) 缓存配置与工具注册表构造函数，避免连续使命重复解析
    const now = Date.now();
    if (!cachedDaemonConfig || now - cachedDaemonConfig.at > 2000) {
      cachedDaemonConfig = { at: now, value: await loadQlingConfig({}) };
    }
    const { config: loadedConfig, llmSources } = cachedDaemonConfig.value;
    if (!cachedToolRegistryBuilder) {
      ({ buildToolRegistry: cachedToolRegistryBuilder } = await import("./tools/index.js"));
    }

    const staticEnabled: Record<string, boolean> = {};
    for (const [name, cfg] of Object.entries(loadedConfig.tools)) {
      staticEnabled[name] = cfg.enabled;
    }
    const tools = cachedToolRegistryBuilder({ staticEnabled });

    const agentConfig: any = {
      apiKey: loadedConfig.llm.api_key,
      llmSources,
      provider: loadedConfig.llm.provider,
      endpoint: loadedConfig.llm.endpoint,
      model: loadedConfig.llm.model,
      maxIterations: loadedConfig.runtime.max_steps,
      iterationPolicy: loadedConfig.runtime.iteration_policy,
      maxModelTurns: loadedConfig.runtime.max_model_turns,
      tools,
      runtime: {
        workspaceDir: loadedConfig.runtime.workspace_dir || process.cwd(),
        fileCacheDir: loadedConfig.runtime.file_cache_dir,
        fileStateDir: stateDir,
      },
    };

    agent = new AgentLoop(agentConfig);
    await agent.waitForInit();
    activeMissionAgents.set(id, agent);

    // v0.5 M3: 状态恢复 (High-fidelity Resume)
    if (data.resume) {
       const restored = await agent.restoreSession(mission.sessionId);
       if (!restored) throw new Error(`paused session snapshot not found: ${mission.sessionId}`);
       if (agent.getRecoveryState()?.status === "paused") {
         agent.applyRecoveryAction("retry");
       }
    } else if (data.checkpoint) {
      console.log(`[qlingd] 正在为使命 ${id} 恢复状态机快照...`);
       await manager.appendLog(id, "正在恢复状态机快照", { source: "daemon" });
       agent.syncWorkflowState(data.checkpoint);
       if (data.stats) {
          (agent as any).sessionTokens = data.stats.sessionTokens || 0;
       }
    } else {
       agent.addUserMessage(mission.description);
    }

    let runSettled = false;
    let missionTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelRetryTimer: ReturnType<typeof setInterval> | undefined;
    if (typeof mission.timeoutMs === "number" && Number.isFinite(mission.timeoutMs) && mission.timeoutMs > 0) {
      missionTimer = setTimeout(() => {
        missionTimedOut = true;
        if (!agent?.cancelActiveRun() && !runSettled) {
          cancelRetryTimer = setInterval(() => {
            if (runSettled || agent?.cancelActiveRun()) {
              if (cancelRetryTimer !== undefined) {
                clearInterval(cancelRetryTimer);
                cancelRetryTimer = undefined;
              }
            }
          }, 20);
          cancelRetryTimer.unref?.();
        }
      }, mission.timeoutMs);
      // The mission watchdog must never be the reason the daemon cannot exit.
      missionTimer.unref?.();
    }

    let outcome;
    try {
      outcome = await agent.runDetailed();
    } finally {
      runSettled = true;
      if (missionTimer !== undefined) clearTimeout(missionTimer);
      if (cancelRetryTimer !== undefined) clearInterval(cancelRetryTimer);
    }
    const stats = agent.getSessionStats();
    if (outcome.status === "paused") await agent.checkpointSession();
    await manager.updateExecutionSnapshot(id, {
      sessionId: agent.getSessionId(),
      workflowRunId: outcome.runId,
      lastContext: agent.getMessagesSnapshot(),
      metrics: {
        totalTurns: stats.turnCount,
        totalTokens: stats.tokens,
      },
    });

    const controlledStatus = manager.getMission(id)?.status;
    if (controlledStatus === "paused" || controlledStatus === "canceled") {
      await manager.appendLog(id, `使命保持外部控制状态: ${controlledStatus}`, { source: "daemon" });
      return;
    }

    if (missionTimedOut) {
      await manager.appendLog(id, `使命执行超时 (${mission.timeoutMs}ms)`, { source: "daemon", runId: outcome.runId });
      await manager.updateStatus(id, "failed", {
        message: `mission timed out after ${mission.timeoutMs}ms`,
        code: "MISSION_TIMEOUT",
      });
    } else if (outcome.status === "succeeded") {
      await manager.appendLog(id, "使命执行成功", { source: "daemon", resultPreview: outcome.text.slice(0, 120) });
      await manager.updateStatus(id, "succeeded");
      console.log(`[qlingd] 使命 ${id} 执行成功。`);
    } else if (outcome.status === "paused") {
      await manager.appendLog(id, "使命已暂停，等待恢复", { source: "daemon", runId: outcome.runId });
      await manager.updateStatus(id, "paused", undefined, { runId: outcome.runId });
    } else if (outcome.status === "exhausted") {
      await manager.appendLog(id, "使命达到迭代上限但未完成", { source: "daemon", runId: outcome.runId });
      await manager.updateStatus(id, "exhausted", {
        message: outcome.text,
        code: "RUN_EXHAUSTED",
      });
    } else if (outcome.status === "canceled") {
      await manager.updateStatus(id, "canceled", {
        message: outcome.text,
        code: "RUN_CANCELED",
      });
    } else {
      await manager.updateStatus(id, "failed", {
        message: outcome.text,
        code: "RUN_FAILED",
      });
    }

  } catch (err) {
    if (missionTimedOut) {
      await manager.appendLog(id, `使命执行超时 (${mission.timeoutMs}ms)`, { source: "daemon" });
      await manager.updateStatus(id, "failed", {
        message: `mission timed out after ${mission.timeoutMs}ms`,
        code: "MISSION_TIMEOUT",
      });
    } else {
      await manager.updateStatus(id, "failed", {
        message: (err as Error).message,
        code: "DAEMON_EXEC_FAILED"
      });
      await manager.appendLog(id, `使命执行失败: ${(err as Error).message}`, { source: "daemon" });
      console.error(`[qlingd] 使命 ${id} 执行失败: ${(err as Error).message}`);
    }
  } finally {
    if (agent && activeMissionAgents.get(id) === agent) activeMissionAgents.delete(id);
    if (agent) await agent.shutdown().catch(() => undefined);
  }
}

function matchMissionRoute(pathname: string): { id: string; action: string | null } | null {
  const match = pathname.match(/^\/missions\/([^/]+)(?:\/([^/]+))?$/);
  if (!match) return null;
  return {
    id: decodeURIComponent(match[1]),
    action: match[2] ? decodeURIComponent(match[2]) : null,
  };
}

function matchSessionRoute(
  pathname: string
): { sessionId: string; resource: "loop-tasks" | "goal"; itemId: string | null; action: string | null } | null {
  const match = pathname.match(/^\/sessions\/([^/]+)\/(loop-tasks|goal)(?:\/([^/]+))?(?:\/([^/]+))?$/);
  if (!match) return null;
  const resource = match[2] as "loop-tasks" | "goal";
  let itemId = match[3] ? decodeURIComponent(match[3]) : null;
  let action = match[4] ? decodeURIComponent(match[4]) : null;
  if (resource === "goal" && itemId && !action) {
    action = itemId;
    itemId = null;
  }
  return {
    sessionId: decodeURIComponent(match[1]),
    resource,
    itemId,
    action,
  };
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  const resolveCanonical = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  const selfPath = resolveCanonical(fileURLToPath(import.meta.url));
  const entryPath = resolveCanonical(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectEntry()) {
  main().catch((error) => {
    console.error(`[qlingd] fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
