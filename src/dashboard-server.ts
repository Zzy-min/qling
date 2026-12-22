import * as http from "node:http";
import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";

import type { AgentLoop } from "./agent-loop.js";
import { buildDashboardTasks } from "./dashboard/model.js";
import { DASHBOARD_HTML } from "./dashboard/page.js";
import type {
  DashboardArtifactItem,
  DashboardControlResult,
  DashboardSnapshot,
  DashboardSystemOverview,
  DashboardTask,
  DashboardTaskDetail,
  DashboardTaskKind,
  DashboardToolTraceItem,
} from "./dashboard/types.js";
import type { MetricsCollector } from "./metrics/collector.js";
import type { Mission } from "./mission/types.js";
import { buildLocalPermissionsReport } from "./permissions-report.js";
import {
  cancelLocalSessionTask,
  listLocalSessionTasks,
} from "./session-task-report.js";
import type { WorkflowRuntime } from "./workflow-runtime.js";
import { daemonAuthHeaders, isAllowedLoopbackOrigin } from "./daemon-security.js";
import { formatAgUiSseFrame } from "./execution/ag-ui-protocol.js";
import { KillSwitchController } from "./guard/kill-switch.js";
import { resolveSandboxDriverAsync } from "./guard/sandbox-driver.js";
import { buildA2AAgentCard } from "./channels/a2a-agent-card.js";
import { getRuntimeRootsFromEnv } from "./runtime-paths.js";

export interface DashboardOptions {
  port: number;
  collector: MetricsCollector;
  workflowRuntime: WorkflowRuntime;
  agentLoop: AgentLoop;
}

interface SnapshotCache {
  snapshot: DashboardSnapshot;
  payload: string;
  etag: string;
  expiresAt: number;
}

const SNAPSHOT_CACHE_MS = 750;
const DAEMON_PROBE_MS = 5_000;
const TASK_LIMIT = 50;
const TASK_SCAN_LIMIT = 5_000;
const ACTIVITY_LIMIT = 20;
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const DASHBOARD_WEB_URL = new URL("./dashboard-web/", import.meta.url);
const DASHBOARD_INDEX_URL = new URL("index.html", DASHBOARD_WEB_URL);
const ASSET_MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function dashboardAssetUrl(pathname: string): URL | null {
  const match = /^\/assets\/([a-zA-Z0-9._-]+)$/.exec(pathname);
  if (!match) return null;
  return new URL(`assets/${match[1]}`, DASHBOARD_WEB_URL);
}

function assetMime(pathname: string): string {
  const dot = pathname.lastIndexOf(".");
  return ASSET_MIME[dot >= 0 ? pathname.slice(dot) : ""] ?? "application/octet-stream";
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(value));
}

async function readBoundedJsonBody(
  req: http.IncomingMessage,
  maxBytes = 16 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function summaryFor(tasks: DashboardTask[]): DashboardSnapshot["summary"] {
  const summary: DashboardSnapshot["summary"] = {
    total: tasks.length,
    queued: 0,
    running: 0,
    blocked: 0,
    paused: 0,
    exhausted: 0,
    succeeded: 0,
    failed: 0,
    canceled: 0,
  };
  for (const task of tasks) summary[task.status]++;
  return summary;
}

function parseTaskRoute(pathname: string): {
  kind: DashboardTaskKind;
  id: string;
  action?: string;
} | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== "tasks" || parts.length < 4 || parts.length > 5) {
    return null;
  }
  const kind = parts[2] as DashboardTaskKind;
  if (!(["mission", "loop", "workflow"] as string[]).includes(kind)) return null;
  try {
    return {
      kind,
      id: decodeURIComponent(parts[3]),
      action: parts[4] ? decodeURIComponent(parts[4]) : undefined,
    };
  } catch {
    return null;
  }
}

export class DashboardServer {
  private server!: http.Server;
  private readonly options: DashboardOptions;
  private snapshotCache: SnapshotCache | null = null;
  private snapshotInFlight: Promise<SnapshotCache> | null = null;
  private daemonHealthy = false;
  private daemonTimer: ReturnType<typeof setInterval> | null = null;
  private indexSource: string | null = null;
  private readonly assetSource = new Map<string, Buffer>();
  public listening = false;

  constructor(options: DashboardOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.listening) return;
    this.server = http.createServer((req, res) => void this.handleRequest(req, res));
    const preferred = Number(this.options.port) || 9999;
    const maxAttempts = 12;
    let lastErr: Error | null = null;
    for (let i = 0; i < maxAttempts; i++) {
      const port = preferred + i;
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            reject(err);
          };
          this.server.once("error", onError);
          this.server.listen(port, "127.0.0.1", () => {
            this.server.off("error", onError);
            this.options.port = port;
            this.listening = true;
            if (i > 0) {
              console.error(
                `🚀 Dashboard 运行在: http://127.0.0.1:${port}（${preferred} 占用，已自动换端口）`
              );
            } else {
              console.error(`🚀 Dashboard 运行在: http://127.0.0.1:${port}`);
            }
            resolve();
          });
        });
        lastErr = null;
        break;
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (err?.code !== "EADDRINUSE") throw lastErr;
        // 端口占用：关掉半开 server 再试下一个
        try {
          this.server.close();
        } catch {
          // ignore
        }
        this.server = http.createServer((req, res) => void this.handleRequest(req, res));
      }
    }
    if (!this.listening) {
      throw lastErr ?? new Error(`EADDRINUSE: 端口 ${preferred}–${preferred + maxAttempts - 1} 均被占用`);
    }
    void this.probeDaemon();
    this.daemonTimer = setInterval(() => void this.probeDaemon(), DAEMON_PROBE_MS);
    this.daemonTimer.unref?.();
  }

  stop(): void {
    if (this.daemonTimer) clearInterval(this.daemonTimer);
    this.daemonTimer = null;
    this.server?.close();
    this.listening = false;
  }

  private setSecurityHeaders(res: http.ServerResponse): void {
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
  }

  private sameOriginAllowed(req: http.IncomingMessage): boolean {
    return isAllowedLoopbackOrigin(req.headers.origin, this.options.port);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.setSecurityHeaders(res);
    if (!this.sameOriginAllowed(req)) {
      sendJson(res, 403, { error: "cross-origin dashboard request denied" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${this.options.port}`);
    try {
      if (url.pathname === "/" && req.method === "GET") {
        this.indexSource ??= await readFile(DASHBOARD_INDEX_URL, "utf-8").catch(() => DASHBOARD_HTML);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.end(this.indexSource);
        return;
      }
      const assetUrl = req.method === "GET" ? dashboardAssetUrl(url.pathname) : null;
      if (assetUrl) {
        let body = this.assetSource.get(url.pathname);
        if (!body) {
          body = await readFile(assetUrl);
          this.assetSource.set(url.pathname, body);
        }
        res.writeHead(200, {
          "Content-Type": assetMime(url.pathname),
          "Cache-Control": url.pathname.includes("-") ? "public, max-age=31536000, immutable" : "public, max-age=3600",
        });
        res.end(body);
        return;
      }
      if (url.pathname === "/api/dashboard/snapshot" && req.method === "GET") {
        await this.serveSnapshot(req, res);
        return;
      }

      const taskRoute = parseTaskRoute(url.pathname);
      if (taskRoute && req.method === "GET" && !taskRoute.action) {
        sendJson(res, 200, await this.buildTaskDetail(taskRoute.kind, taskRoute.id));
        return;
      }
      if (taskRoute && req.method === "POST" && taskRoute.action) {
        const result = await this.controlTask(taskRoute.kind, taskRoute.id, taskRoute.action);
        sendJson(res, result.status, result.body);
        return;
      }

      if (url.pathname === "/api/metrics" && req.method === "GET") {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 100));
        const recent = await this.options.collector.queryRecent({ limit });
        sendJson(res, 200, recent.events);
        return;
      }
      if (url.pathname === "/api/status" && req.method === "GET") {
        sendJson(res, 200, {
          checkpoint: this.options.workflowRuntime.getCheckpoint(),
          is_running: (this.options.agentLoop as any).turnCount > 0,
          session_id: this.getSessionId(),
        });
        return;
      }
      if (url.pathname === "/api/missions" && req.method === "GET") {
        const manager = this.options.agentLoop.getMissionManager();
        await manager.refresh();
        sendJson(res, 200, manager.listMissions());
        return;
      }
      if (url.pathname === "/api/sessions" && req.method === "GET") {
        sendJson(res, 200, { sessions: [{ id: this.getSessionId(), status: "active" }] });
        return;
      }
      if (url.pathname === "/api/permissions" && req.method === "GET") {
        sendJson(res, 200, this.permissionsReport());
        return;
      }
      if (url.pathname === "/api/governance" && req.method === "GET") {
        sendJson(res, 200, await this.buildGovernanceSnapshot());
        return;
      }
      if (url.pathname === "/api/governance/kill-switch" && req.method === "POST") {
        const body = await readBoundedJsonBody(req);
        const roots = getRuntimeRootsFromEnv();
        const controller = new KillSwitchController({ stateDir: roots.fileStateDir });
        if (body.action === "engage") {
          const reason =
            typeof body.reason === "string" && body.reason.trim()
              ? body.reason.trim()
              : "dashboard_operator";
          await controller.engage(reason, "dashboard");
        } else if (body.action === "reset") {
          await controller.reset();
        } else {
          sendJson(res, 400, { error: "action must be 'engage' or 'reset'" });
          return;
        }
        sendJson(res, 200, await this.buildGovernanceSnapshot());
        return;
      }
      if (url.pathname === "/api/ag-ui/stream" && req.method === "GET") {
        await this.handleAgUiStream(req, res, url.searchParams.get("once") === "1");
        return;
      }
      if (url.pathname === "/api/doctor" && req.method === "GET") {
        sendJson(res, 200, {
          status: "ok",
          node: process.version,
          dashboard: true,
          daemonHealthy: this.daemonHealthy,
          note: "使用 /doctor 命令获取完整本地诊断",
        });
        return;
      }
      if (url.pathname === "/api/system/overview" && req.method === "GET") {
        sendJson(res, 200, this.buildSystemOverview());
        return;
      }
      if (url.pathname === "/api/workspace/artifacts" && req.method === "GET") {
        sendJson(res, 200, { artifacts: await this.listWorkspaceArtifacts() });
        return;
      }
      if (url.pathname.startsWith("/api/sessions/") && url.pathname.endsWith("/trace") && req.method === "GET") {
        const parts = url.pathname.split("/").filter(Boolean);
        const sessionId = parts.length === 4 ? decodeURIComponent(parts[2]) : this.getSessionId();
        sendJson(res, 200, { sessionId, items: await this.buildSessionTrace(sessionId) });
        return;
      }
      if (url.pathname === "/api/control/pause" && req.method === "POST") {
        this.options.agentLoop.emit("control_signal", "pause");
        sendJson(res, 200, { ok: true, action: "pause", status: "pausing" });
        return;
      }
      if (url.pathname === "/api/control/resume" && req.method === "POST") {
        this.options.agentLoop.emit("control_signal", "resume");
        sendJson(res, 200, { ok: true, action: "resume", status: "resuming" });
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `dashboard route not found: ${url.pathname}` });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = Number((err as { statusCode?: number }).statusCode) || 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async buildGovernanceSnapshot(): Promise<Record<string, unknown>> {
    const roots = getRuntimeRootsFromEnv();
    const killSwitch = new KillSwitchController({ stateDir: roots.fileStateDir }).getState();
    const sandbox = await resolveSandboxDriverAsync();
    const card = buildA2AAgentCard();
    return {
      killSwitch,
      sandbox: {
        requestedKind: sandbox.requestedKind,
        activeKind: sandbox.driver.kind,
        fallbackApplied: sandbox.fallbackApplied,
        capabilities: sandbox.driver.capabilities(),
      },
      a2a: {
        protocolVersion: card.protocolVersion,
        skillsCount: card.skills.length,
        discoveryPath: "/.well-known/agent-card.json",
      },
    };
  }

  private async handleAgUiStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    once: boolean
  ): Promise<void> {
    const governance = await this.buildGovernanceSnapshot();
    if (res.destroyed) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const snapshotEvent = {
      type: "STATE_SNAPSHOT" as const,
      snapshot: {
        sessionId: this.getSessionId(),
        daemonHealthy: this.daemonHealthy,
        governance,
      },
      timestamp: Date.now(),
    };
    res.write(formatAgUiSseFrame(snapshotEvent));
    if (once) {
      res.end();
      return;
    }
    const ping = setInterval(() => {
      if (!res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    ping.unref();
    req.on("close", () => {
      clearInterval(ping);
    });
  }

  private async serveSnapshot(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const cache = await this.getSnapshot();
    if (req.headers["if-none-match"] === cache.etag) {
      res.writeHead(304, { ETag: cache.etag, "Cache-Control": "no-cache" });
      res.end();
      return;
    }
    res.writeHead(200, {
      ...JSON_HEADERS,
      ETag: cache.etag,
      "Cache-Control": "no-cache",
    });
    res.end(cache.payload);
  }

  private async getSnapshot(): Promise<SnapshotCache> {
    const now = Date.now();
    if (this.snapshotCache && this.snapshotCache.expiresAt > now) return this.snapshotCache;
    if (this.snapshotInFlight) return this.snapshotInFlight;

    const task = this.buildSnapshot(now);
    this.snapshotInFlight = task;
    try {
      return await task;
    } finally {
      if (this.snapshotInFlight === task) this.snapshotInFlight = null;
    }
  }

  private async buildSnapshot(now: number): Promise<SnapshotCache> {
    const manager = this.options.agentLoop.getMissionManager();
    const currentId = this.getSessionId();
    const [, loopsReport, recent, listedResult] = await Promise.all([
      manager.refresh(),
      listLocalSessionTasks(this.getStateDir(), {
        count: TASK_SCAN_LIMIT,
        maxCount: TASK_SCAN_LIMIT,
      }),
      this.options.collector.queryRecent({
        limit: ACTIVITY_LIMIT,
        maxScanBytes: 1024 * 1024,
      }),
      Promise.resolve()
        .then(() => this.options.agentLoop.listSessionsDetailed())
        .then((listed) => ({ ok: true as const, listed }))
        .catch(() => ({ ok: false as const, listed: [] as Array<never> })),
    ]);

    const allTasks = buildDashboardTasks({
      missions: manager.listMissions(),
      loops: loopsReport.tasks,
      workflow: this.options.workflowRuntime.getCheckpoint(),
      daemonHealthy: this.daemonHealthy,
      now,
    });
    const tasks = allTasks.slice(0, TASK_LIMIT);

    const sessions: DashboardSnapshot["sessions"] = listedResult.ok
      ? listedResult.listed.slice(0, 12).map((s) => ({
          sessionId: s.sessionId,
          name: s.title || s.name || s.sessionId,
          updatedAt: s.updatedAt,
          turnCount: s.turnCount,
          messageCount: s.messageCount,
          sessionTokens: s.sessionTokens,
          active: s.sessionId === currentId,
          // G4.3 双向深链：Web → TUI
          resumeCommand: `qling --resume ${s.sessionId}`,
        }))
      : [
          {
            sessionId: currentId,
            name: currentId,
            updatedAt: new Date(now).toISOString(),
            turnCount: Number((this.options.agentLoop as unknown as { turnCount?: number }).turnCount ?? 0),
            messageCount: 0,
            sessionTokens: 0,
            active: true,
            resumeCommand: `qling --resume ${currentId}`,
          },
        ];

    const currentTokens =
      sessions.find((s) => s.active)?.sessionTokens ??
      sessions[0]?.sessionTokens ??
      0;

    const actorSnapshot = (this.options.agentLoop as any).getRuntimeSnapshot?.() ?? null;
    const actorReady = actorSnapshot
      ? ["idle", "completed", "paused"].includes(actorSnapshot.state)
      : true;
    const stable = {
      runtime: {
        ready: actorReady,
        sessionId: currentId,
        daemonHealthy: this.daemonHealthy,
        daemonSource: this.daemonHealthy ? "daemon" as const : "local" as const,
        permissionMode: this.getPermissionMode(),
        ...(actorSnapshot ? { actorState: actorSnapshot.state } : {}),
      },
      summary: summaryFor(allTasks),
      tasks,
      sessions,
      agentLive: {
        sessionId: currentId,
        turnCount: Number((this.options.agentLoop as unknown as { turnCount?: number }).turnCount ?? 0),
        ready: actorReady,
        ...(actorSnapshot ? {
          actorState: actorSnapshot.state,
          activeRunId: actorSnapshot.activeRun?.runId,
          queuedPrompts: actorSnapshot.promptQueue.length,
          runtimeBudget: actorSnapshot.budget,
        } : {}),
      },
      budget: {
        sessionTokens: currentTokens,
        contextLimit: null as number | null,
      },
      activity: recent.events,
      boundary: {
        localOnly: true as const,
        activityTruncated: recent.truncated,
        activityScannedBytes: recent.scannedBytes,
      },
    };
    const stableJson = JSON.stringify(stable);
    const revision = createHash("sha256").update(stableJson).digest("hex").slice(0, 16);
    const snapshot: DashboardSnapshot = { generatedAt: now, revision, ...stable };
    const payload = `{"generatedAt":${now},"revision":${JSON.stringify(revision)},${stableJson.slice(1)}`;
    this.snapshotCache = {
      snapshot,
      payload,
      etag: `"${revision}"`,
      expiresAt: now + SNAPSHOT_CACHE_MS,
    };
    return this.snapshotCache;
  }

  private async buildTaskDetail(kind: DashboardTaskKind, id: string): Promise<DashboardTaskDetail> {
    if (kind === "mission") {
      const manager = this.options.agentLoop.getMissionManager();
      await manager.refresh();
      const mission = manager.getMissionOrThrow(id);
      const task = buildDashboardTasks({ missions: [mission], loops: [], workflow: null, daemonHealthy: this.daemonHealthy })[0];
      return { task, detail: mission as unknown as Record<string, unknown>, events: await manager.getMissionLogs(id) as unknown as Array<Record<string, unknown>> };
    }
    if (kind === "loop") {
      const report = await listLocalSessionTasks(this.getStateDir(), {
        count: TASK_SCAN_LIMIT,
        maxCount: TASK_SCAN_LIMIT,
      });
      const loop = report.tasks.find((task) => task.id === id);
      if (!loop) throw Object.assign(new Error(`session task not found: ${id}`), { statusCode: 404 });
      const task = buildDashboardTasks({ missions: [], loops: [loop], workflow: null, daemonHealthy: this.daemonHealthy })[0];
      const trace = task.sessionId ? await this.options.agentLoop.getRecentRunTrace(task.sessionId) : [];
      return { task, detail: loop as unknown as Record<string, unknown>, events: trace as unknown as Array<Record<string, unknown>> };
    }
    const workflow = this.options.workflowRuntime.getCheckpoint();
    if (!workflow || workflow.runId !== id) {
      throw Object.assign(new Error(`workflow not found: ${id}`), { statusCode: 404 });
    }
    const task = buildDashboardTasks({ missions: [], loops: [], workflow, daemonHealthy: this.daemonHealthy })[0];
    const trace = await this.options.agentLoop.getRecentRunTrace(this.getSessionId());
    return {
      task,
      detail: workflow as unknown as Record<string, unknown>,
      events: [...workflow.history, ...trace] as unknown as Array<Record<string, unknown>>,
    };
  }

  private async controlTask(kind: DashboardTaskKind, id: string, action: string): Promise<{ status: number; body: DashboardControlResult }> {
    if (kind === "workflow") {
      return { status: 405, body: { ok: false, source: "local", message: "Workflow 在 Dashboard 中仅供查看" } };
    }
    if (kind === "loop") {
      if (action !== "cancel") return { status: 405, body: { ok: false, source: "local", message: "Loop task 仅支持 cancel" } };
      const loop = await cancelLocalSessionTask(this.getStateDir(), id);
      this.invalidateSnapshot();
      const task = buildDashboardTasks({ missions: [], loops: [loop], workflow: null, daemonHealthy: this.daemonHealthy })[0];
      return { status: 200, body: { ok: true, source: "local", task, message: `已取消循环任务 ${id}` } };
    }

    if (!(["pause", "resume", "cancel", "retry"] as string[]).includes(action)) {
      return { status: 405, body: { ok: false, source: "local", message: `Mission 不支持操作 ${action}` } };
    }
    if (action === "retry" && !this.daemonHealthy) {
      return { status: 503, body: { ok: false, source: "local", message: "重试需要运行中的 qling daemon；请先执行 qling daemon start" } };
    }

    if (this.daemonHealthy) {
      const remote = await this.controlMissionViaDaemon(id, action);
      if (remote) return remote;
      if (action === "retry") {
        return { status: 503, body: { ok: false, source: "local", message: "Daemon 已离线，未创建无法执行的重试任务" } };
      }
    }

    const manager = this.options.agentLoop.getMissionManager();
    await manager.refresh();
    let mission: Mission;
    if (action === "pause") mission = await manager.pauseMission(id, "dashboard_local");
    else if (action === "resume") mission = await manager.resumeMission(id, "dashboard_local");
    else mission = await manager.cancelMission(id, "dashboard_local");
    this.invalidateSnapshot();
    const task = buildDashboardTasks({ missions: [mission], loops: [], workflow: null, daemonHealthy: false })[0];
    return { status: 200, body: { ok: true, source: "local", task, message: `已在本地状态中${this.actionLabel(action)} ${mission.name}` } };
  }

  private async controlMissionViaDaemon(id: string, action: string): Promise<{ status: number; body: DashboardControlResult } | null> {
    try {
      const response = await fetch(`${this.daemonUrl()}/missions/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
        headers: daemonAuthHeaders(this.getStateDir()),
        signal: AbortSignal.timeout(1_200),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        return { status: response.status, body: { ok: false, source: "daemon", message: body.error ?? `Daemon 操作失败 (${response.status})` } };
      }
      const body = await response.json() as { mission?: Mission; missionId?: string };
      const manager = this.options.agentLoop.getMissionManager();
      await manager.refresh();
      const mission = body.mission ?? manager.getMission(body.missionId ?? id);
      const task = mission ? buildDashboardTasks({ missions: [mission], loops: [], workflow: null, daemonHealthy: true })[0] : undefined;
      this.invalidateSnapshot();
      return { status: 200, body: { ok: true, source: "daemon", task, message: `Daemon 已${this.actionLabel(action)}任务` } };
    } catch {
      this.daemonHealthy = false;
      this.invalidateSnapshot();
      return null;
    }
  }

  private async probeDaemon(): Promise<void> {
    try {
      const response = await fetch(`${this.daemonUrl()}/health`, { signal: AbortSignal.timeout(350) });
      const healthy = response.ok;
      if (healthy !== this.daemonHealthy) {
        this.daemonHealthy = healthy;
        this.invalidateSnapshot();
      }
    } catch {
      if (this.daemonHealthy) {
        this.daemonHealthy = false;
        this.invalidateSnapshot();
      }
    }
  }

  private permissionsReport(): ReturnType<typeof buildLocalPermissionsReport> {
    const config = (this.options.agentLoop as any).config || {};
    return buildLocalPermissionsReport({
      defaultMode: config.guard?.permissions?.default || this.getPermissionMode(),
      rules: config.guard?.permissions?.rules || [],
      env: process.env,
    });
  }

  private buildSystemOverview(): DashboardSystemOverview {
    const perms = this.permissionsReport();
    const stats = (this.options.agentLoop as any).getSessionStats?.() ?? null;
    const memRss = Math.round(process.memoryUsage().rss / (1024 * 1024));
    return {
      status: "ok",
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.floor(process.uptime()),
      memoryRssMb: memRss,
      daemonHealthy: this.daemonHealthy,
      permissionMode: this.getPermissionMode(),
      sessionId: stats?.sessionId ?? this.getSessionId(),
      turnCount: Number(stats?.turnCount ?? (this.options.agentLoop as any).turnCount ?? 0),
      sessionTokens: Number(stats?.tokens ?? 0),
      contextLimit: null,
      permissions: {
        defaultMode: perms.defaultMode,
        rules: perms.rules,
      },
    };
  }

  private async readPreviewPrefix(filePath: string): Promise<string | undefined> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(filePath, "r");
      const buf = Buffer.allocUnsafe(2400);
      const { bytesRead } = await fh.read(buf, 0, 2400, 0);
      if (bytesRead <= 0) return undefined;
      return buf.toString("utf8", 0, bytesRead).slice(0, 600);
    } catch {
      return undefined;
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }

  private async listWorkspaceArtifacts(): Promise<DashboardArtifactItem[]> {
    const workspaceDir = (this.options.agentLoop as any).getWorkspaceDir?.() ?? process.cwd();
    const docsRoots: Array<{ dir: string; category: DashboardArtifactItem["category"] }> = [
      { dir: path.join(workspaceDir, "docs", "superpowers", "specs"), category: "spec" },
      { dir: path.join(workspaceDir, "docs", "superpowers", "reviews"), category: "report" },
      { dir: path.join(workspaceDir, "docs", "agent-study", "reports"), category: "report" },
      { dir: path.join(this.getStateDir(), "artifacts", "sha256"), category: "artifact" },
    ];

    const rootEntries = await Promise.all(
      docsRoots.map(async (root) => ({
        root,
        entries: await readdir(root.dir, { withFileTypes: true }).catch(() => []),
      })),
    );

    const candidates: Array<{
      name: string;
      full: string;
      ext: string;
      category: DashboardArtifactItem["category"];
    }> = [];
    for (const { root, entries } of rootEntries) {
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.startsWith(".env") || /secret|token|key/i.test(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (![".md", ".txt", ".json", ".png"].includes(ext)) continue;
        candidates.push({
          name: entry.name,
          full: path.join(root.dir, entry.name),
          ext,
          category: root.category,
        });
      }
    }

    // Bounded concurrent stat pool (16 workers)
    const stated: Array<{
      name: string;
      full: string;
      ext: string;
      category: DashboardArtifactItem["category"];
      size: number;
      mtimeMs: number;
    }> = [];
    let cursor = 0;
    const workerCount = Math.min(16, candidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < candidates.length) {
          const item = candidates[cursor++];
          const st = await stat(item.full).catch(() => null);
          if (!st) continue;
          stated.push({ ...item, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
        }
      }),
    );

    // Sort & slice top 20 BEFORE reading any file contents
    const top20 = stated.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 20);
    return Promise.all(
      top20.map(async (item) => {
        const preview =
          item.ext !== ".png" && item.size <= 128 * 1024
            ? await this.readPreviewPrefix(item.full)
            : undefined;
        const rel = path.relative(workspaceDir, item.full);
        return {
          name: item.name,
          relativePath:
            rel && !rel.startsWith("..")
              ? rel.replace(/\\/g, "/")
              : `state/artifacts/sha256/${item.name}`,
          category: item.category,
          bytes: item.size,
          updatedAt: item.mtimeMs,
          ...(preview ? { preview } : {}),
        };
      }),
    );
  }

  private async buildSessionTrace(sessionId: string): Promise<DashboardToolTraceItem[]> {
    const trace = await this.options.agentLoop.getRecentRunTrace?.(sessionId).catch(() => []) ?? [];
    if (trace.length > 0) {
      return trace.slice(-40).map((ev, index) => {
        const type = String(ev.type || "event");
        const role: DashboardToolTraceItem["role"] =
          /plan/i.test(type) || /plan/i.test(String(ev.stage ?? "")) || /plan/i.test(String(ev.decisionStage ?? ""))
            ? "plan"
            : /tool/i.test(type) || ev.tool
              ? /fail|error/i.test(type) || ev.status === "failed"
                ? "error"
                : ev.durationMs !== undefined
                  ? "tool_result"
                  : "tool_call"
              : /verdict|complete/i.test(type) || ev.completionStatus
                ? "verdict"
                : /error|fail/i.test(type)
                  ? "error"
                  : "event";
        const status: DashboardToolTraceItem["status"] =
          ev.status === "failed" || /fail|error/i.test(type)
            ? "failed"
            : ev.policyRedirect || /deny|block/i.test(type)
              ? "blocked"
              : ev.status === "running" || /start|running/i.test(type)
                ? "running"
                : ev.durationMs !== undefined || /finish|succeed|complete/i.test(type)
                  ? "succeeded"
                  : undefined;
        const summaryParts = [
          ev.stage ? `阶段=${ev.stage}` : "",
          ev.tool ? `工具=${ev.tool}` : "",
          ev.toolTarget ? `目标=${ev.toolTarget}` : "",
          ev.recoveryAction ? `恢复=${ev.recoveryAction}` : "",
          ev.completionStatus ? `判定=${ev.completionStatus}` : "",
        ].filter(Boolean);
        return {
          id: ev.eventId || `${ev.timestamp}:${index}`,
          timestamp: Number(ev.timestamp) || Date.now(),
          role,
          title: ev.tool ? `${type} (${ev.tool})` : type,
          ...(ev.tool ? { toolName: ev.tool } : {}),
          ...(status ? { status } : {}),
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          summary: summaryParts.join(" · ") || type,
          detail: JSON.stringify(ev),
        };
      });
    }

    const recent = await this.options.collector.queryRecent({ limit: 25 }).catch(() => ({ events: [] }));
    return recent.events.map((ev, index) => ({
      id: `${ev.ts}:${index}`,
      timestamp: ev.ts,
      role: /error|fail/i.test(ev.type) ? "error" : /tool/i.test(ev.type) ? "tool_result" : "event",
      title: ev.type,
      summary: Object.entries(ev.data).slice(0, 3).map(([k, v]) => `${k}=${String(v).slice(0, 60)}`).join(" · ") || ev.type,
      detail: JSON.stringify(ev.data),
    }));
  }

  private getStateDir(): string {
    return this.options.agentLoop.getRuntimeRootDir();
  }

  private getSessionId(): string {
    return this.options.agentLoop.getSessionId();
  }

  private getPermissionMode(): string {
    return this.options.agentLoop.getPermissionMode?.() ?? "ask";
  }

  private daemonUrl(): string {
    const port = Number(process.env.QLING_DAEMON_PORT) || 9998;
    return `http://127.0.0.1:${port}`;
  }

  private actionLabel(action: string): string {
    return ({ pause: "暂停", resume: "恢复", cancel: "取消", retry: "重试" } as Record<string, string>)[action] ?? action;
  }

  private invalidateSnapshot(): void {
    this.snapshotCache = null;
  }
}
