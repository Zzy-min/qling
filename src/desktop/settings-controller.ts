// ============================================================
// Qling Desktop — Settings, Subsystem & ComputerUse RPC Controller
// Extracted from session-supervisor.ts (adapters layer)
// ============================================================

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import axios from "axios";

import type { LlmSessionPatch } from "../agent-loop.js";
import type { QlingConfig } from "../config.js";
import { buildDoctorReport } from "../doctor.js";
import { listMcpPresets } from "../mcp/presets.js";
import {
  addCustomMcpToStore,
  addMcpPresetToStore,
  loadMcpStore,
  removeMcpFromStore,
  saveMcpStore,
} from "../mcp/store.js";
import {
  buildLocalMemoryReport,
  searchLocalMemoryEntries,
} from "../memory-report.js";
import {
  addDesktopMemoryEntry,
  deleteDesktopMemoryEntry,
  listDesktopMemoryEntries,
  updateDesktopMemoryEntry,
} from "./memory-service.js";
import { getPackageVersion } from "../package-version.js";
import { enqueueFileOperation } from "../persistence/atomic-json.js";
import {
  buildLocalPermissionsReport,
  explainLocalPermissionDecision,
} from "../permissions-report.js";
import { deactivateActiveConnection } from "../auth/service.js";
import { isManagedProvider, managedRequestHeaders } from "../providers/managed-auth.js";
import { isHttpEndpoint, normalizeLlmEndpoint } from "../providers/resolve-llm.js";
import { listSkills } from "../skills/registry.js";
import { getSkillDirs } from "../tools/skill.js";
import { DesktopComputerUseService } from "./computer-use-service.js";
import { persistModelRolesEnvFile, persistProviderEnvFile } from "./env-settings.js";
import { probeMcpServer } from "./mcp-probe.js";
import type {
  DesktopAgentMode,
  DesktopMcpServerItem,
  DesktopPermissionMode,
  DesktopSettingsSnapshot,
  DesktopSkillItem,
} from "./protocol.js";

export interface DesktopControlAgentPort {
  getEndpoint(): string;
  getProvider(): string;
  getApiKey(): string;
  getToolCount(): number;
  getPermissionMode(): DesktopPermissionMode;
  validateLlmSessionPatch(patch: LlmSessionPatch): void;
  applyLlmSession(patch: LlmSessionPatch): { provider: string; endpoint: string; model: string };
  getSessionStats(): {
    sessionId: string;
    turnCount: number;
    tokens: number;
  };
}

export interface DesktopControlRpcContext {
  stateDir: string;
  workspaceDir: string;
  envFile: string;
  loadedConfig: QlingConfig | null;
  computerUseService: DesktopComputerUseService;
  pendingApprovalsCount: () => number;
  activeSessionsCount: () => number;
  getAgents: () => DesktopControlAgentPort[];
  ensureInitialSessionAgent: () => Promise<DesktopControlAgentPort>;
  buildSettingsSnapshot: (agent: DesktopControlAgentPort) => DesktopSettingsSnapshot;
  broadcastSessionList: () => Promise<void>;
}

export async function loadPreferredAgentMode(preferencesPath: string): Promise<DesktopAgentMode | null> {
  try {
    const raw = await readFile(preferencesPath, "utf8");
    const parsed = JSON.parse(raw) as { agentMode?: unknown };
    if (
      parsed?.agentMode === "agent" ||
      parsed?.agentMode === "plan" ||
      parsed?.agentMode === "auto" ||
      parsed?.agentMode === "turbo"
    ) {
      return parsed.agentMode;
    }
    return null;
  } catch {
    return null;
  }
}

export async function savePreferredAgentMode(
  stateDir: string,
  preferencesPath: string,
  mode: DesktopAgentMode
): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const tmpPath = `${preferencesPath}.${randomUUID()}.tmp`;
  const body = JSON.stringify({ agentMode: mode, updatedAt: Date.now() }, null, 2);
  try {
    await writeFile(tmpPath, body, "utf8");
    await rename(tmpPath, preferencesPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function dispatchDesktopControlRpc(
  ctx: DesktopControlRpcContext,
  method: string,
  params: Record<string, unknown>
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "settings.get": {
      const agent = await ctx.ensureInitialSessionAgent();
      return { handled: true, result: ctx.buildSettingsSnapshot(agent) };
    }

    case "settings.saveProvider": {
      const provider = String(params.provider ?? "").trim();
      const model = String(params.model ?? "").trim();
      const endpoint = String(params.endpoint ?? "").trim();
      const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : undefined;
      if (!provider || !model || !endpoint) {
        throw new Error("Provider、Model 和 Endpoint 不能为空");
      }
      const agent = await ctx.ensureInitialSessionAgent();
      const patch = { provider, endpoint, model, ...(apiKey ? { apiKey } : {}) };
      await enqueueFileOperation(ctx.envFile, async () => {
        const agents = ctx.getAgents();
        for (const a of agents) a.validateLlmSessionPatch(patch);
        await persistProviderEnvFile(ctx.envFile, patch);
        if (!isManagedProvider(provider)) {
          await deactivateActiveConnection(ctx.stateDir);
        }
        if (ctx.loadedConfig) {
          const prevProvider = ctx.loadedConfig.llm.provider;
          ctx.loadedConfig.llm.provider = provider;
          ctx.loadedConfig.llm.endpoint = endpoint;
          ctx.loadedConfig.llm.model = model;
          ctx.loadedConfig.llm.api_key = apiKey
            ? apiKey
            : prevProvider && prevProvider !== provider
              ? ""
              : ctx.loadedConfig.llm.api_key;
        }
        for (const a of agents) a.applyLlmSession(patch);
      });
      await ctx.broadcastSessionList();
      return { handled: true, result: ctx.buildSettingsSnapshot(agent) };
    }

    case "settings.setModelRoles": {
      const roles = {
        planner: typeof params.planner === "string" ? params.planner.trim() || undefined : undefined,
        fast: typeof params.fast === "string" ? params.fast.trim() || undefined : undefined,
        fallback: typeof params.fallback === "string" ? params.fallback.trim() || undefined : undefined,
      };
      const agent = await ctx.ensureInitialSessionAgent();
      await enqueueFileOperation(ctx.envFile, async () => {
        await persistModelRolesEnvFile(ctx.envFile, roles);
      });
      return { handled: true, result: ctx.buildSettingsSnapshot(agent) };
    }

    case "settings.testConnection": {
      const agent = await ctx.ensureInitialSessionAgent();
      const endpoint = String(params.endpoint ?? agent.getEndpoint()).replace(/\/+$/, "");
      if (!isHttpEndpoint(endpoint)) throw new Error("endpoint 必须是 http(s) URL");
      const provider = String(params.provider ?? agent.getProvider()).trim() || undefined;
      const sameAsActive =
        normalizeLlmEndpoint(endpoint) === normalizeLlmEndpoint(agent.getEndpoint()) &&
        (provider === undefined || provider === agent.getProvider());
      const apiKey =
        typeof params.apiKey === "string" && params.apiKey.trim()
          ? params.apiKey.trim()
          : sameAsActive
            ? agent.getApiKey()
            : "";
      const started = Date.now();
      try {
        let headers: Record<string, string>;
        try {
          headers = await managedRequestHeaders({
            provider: sameAsActive ? (provider ?? agent.getProvider()) : provider,
            endpoint,
            apiKey: apiKey || undefined,
            authStateDir: ctx.stateDir,
          });
        } catch (error) {
          return {
            handled: true,
            result: {
              ok: false,
              status: 0,
              latencyMs: Date.now() - started,
              message: `连接失败：${error instanceof Error ? error.message : String(error)}`,
            },
          };
        }
        const resp = await axios.get(`${endpoint}/models`, {
          headers,
          timeout: 8000,
          maxRedirects: 0,
          validateStatus: () => true,
        });
        const latencyMs = Date.now() - started;
        const ok = resp.status >= 200 && resp.status < 300;
        return {
          handled: true,
          result: {
            ok,
            status: resp.status,
            latencyMs,
            message: ok
              ? `连接成功（HTTP ${resp.status} · ${latencyMs}ms）`
              : `端点返回 HTTP ${resp.status}（${latencyMs}ms），请检查 API Key 或端点路径`,
          },
        };
      } catch (err) {
        return {
          handled: true,
          result: {
            ok: false,
            status: 0,
            latencyMs: Date.now() - started,
            message: `连接失败：${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    case "mcp.list": {
      const store = await loadMcpStore(path.join(ctx.stateDir, "mcp-servers.json"));
      const servers: DesktopMcpServerItem[] = Object.entries(store.servers).map(([name, cfg]) => ({
        name,
        command: cfg.command,
        args: cfg.args ?? [],
        transport: cfg.transport ?? "stdio",
        url: cfg.url,
        enabled: cfg.enabled !== false,
        preset: cfg.preset,
        addedAt: cfg.addedAt,
      }));
      return { handled: true, result: { servers } };
    }

    case "mcp.presets": {
      return {
        handled: true,
        result: {
          presets: listMcpPresets().map((p) => ({
            id: p.id,
            description: p.description,
            requiredEnv: p.requiredEnv ?? [],
            transport: p.server.transport ?? "stdio",
            command: p.server.command,
            args: p.server.args,
          })),
        },
      };
    }

    case "mcp.addPreset": {
      const presetId = String(params.presetId ?? "");
      const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
      return { handled: true, result: await addMcpPresetToStore(presetId, { name, stateDir: ctx.stateDir }) };
    }

    case "mcp.addCustom": {
      const name = String(params.name ?? "");
      const transport = params.transport === "http" ? "http" : "stdio";
      const command = String(params.command ?? "");
      const args = Array.isArray(params.args) ? params.args.map(String) : [];
      const url = typeof params.url === "string" ? params.url : undefined;
      return {
        handled: true,
        result: await addCustomMcpToStore(
          name,
          { command, args, enabled: true, transport, url },
          { stateDir: ctx.stateDir }
        ),
      };
    }

    case "mcp.toggle": {
      const name = String(params.name ?? "");
      const storePath = path.join(ctx.stateDir, "mcp-servers.json");
      const store = await loadMcpStore(storePath);
      if (!store.servers[name]) throw new Error(`未找到 MCP Server: ${name}`);
      store.servers[name].enabled = !store.servers[name].enabled;
      await saveMcpStore(store, storePath);
      return { handled: true, result: { ok: true, name, enabled: store.servers[name].enabled } };
    }

    case "mcp.remove": {
      const name = String(params.name ?? "");
      return { handled: true, result: await removeMcpFromStore(name, { stateDir: ctx.stateDir }) };
    }

    case "mcp.probe": {
      const name = typeof params.name === "string" ? params.name.trim() : "";
      const timeoutMs = Number(params.timeoutMs ?? 6000) || 6000;
      const storePath = path.join(ctx.stateDir, "mcp-servers.json");
      const store = await loadMcpStore(storePath);
      if (name && !store.servers[name]) throw new Error(`未找到 MCP Server: ${name}`);
      const targets = name ? [name] : Object.keys(store.servers);
      if (targets.length === 0) {
        return { handled: true, result: { servers: [] } };
      }
      const servers = await Promise.all(
        targets.map((target) => probeMcpServer({ ...store.servers[target], name: target }, { timeoutMs }))
      );
      return { handled: true, result: { servers } };
    }

    case "skills.list": {
      const dirs = getSkillDirs({ cwd: ctx.workspaceDir });
      const skills = await listSkills(dirs);
      const items: DesktopSkillItem[] = skills.map((s) => ({
        name: s.name,
        description: s.description,
        tags: s.tags ?? [],
        triggers: s.triggers ?? [],
        path: s.path,
      }));
      return { handled: true, result: { skills: items, dirs } };
    }

    case "skills.read": {
      const targetPath = path.resolve(String(params.path ?? ""));
      const dirs = getSkillDirs({ cwd: ctx.workspaceDir }).map((d) => path.resolve(d));
      const allowed = dirs.some((dir) => {
        const rel = path.relative(dir, targetPath);
        return !rel.startsWith("..") && !path.isAbsolute(rel);
      });
      if (!allowed) throw new Error("只能预览受信任技能目录中的 SKILL 文件");
      const content = await readFile(targetPath, "utf8");
      return { handled: true, result: { path: targetPath, content: content.slice(0, 200_000) } };
    }

    case "permissions.get": {
      const agent = await ctx.ensureInitialSessionAgent();
      return {
        handled: true,
        result: buildLocalPermissionsReport({
          defaultMode: agent.getPermissionMode(),
          rules: ctx.loadedConfig?.guard?.permissions?.rules,
        }),
      };
    }

    case "permissions.explain": {
      const agent = await ctx.ensureInitialSessionAgent();
      const toolName = String(params.toolName ?? "");
      return {
        handled: true,
        result: explainLocalPermissionDecision(
          {
            defaultMode: agent.getPermissionMode(),
            rules: ctx.loadedConfig?.guard?.permissions?.rules,
          },
          toolName
        ),
      };
    }

    case "memory.report": {
      return {
        handled: true,
        result: buildLocalMemoryReport(ctx.stateDir, {
          count: Math.min(50, Math.max(5, Number(params.limit ?? 20) || 20)),
        }),
      };
    }

    case "memory.list": {
      return {
        handled: true,
        result: await listDesktopMemoryEntries(ctx.stateDir, ctx.workspaceDir, Number(params.limit ?? 200)),
      };
    }

    case "memory.add": {
      return {
        handled: true,
        result: {
          entry: await addDesktopMemoryEntry(ctx.stateDir, ctx.workspaceDir, {
            content: params.content,
            scope: params.scope,
            importance: params.importance,
          }),
        },
      };
    }

    case "memory.update": {
      return {
        handled: true,
        result: {
          entry: await updateDesktopMemoryEntry(ctx.stateDir, ctx.workspaceDir, {
            id: params.id,
            content: params.content,
          }),
        },
      };
    }

    case "memory.delete": {
      return {
        handled: true,
        result: await deleteDesktopMemoryEntry(ctx.stateDir, ctx.workspaceDir, { id: params.id }),
      };
    }

    case "memory.search": {
      const query = String(params.query ?? "").trim();
      if (!query) return { handled: true, result: { query: "", totalMatches: 0, entries: [] } };
      return {
        handled: true,
        result: searchLocalMemoryEntries(ctx.stateDir, {
          query,
          count: 20,
        }),
      };
    }

    case "system.doctor": {
      const agent = await ctx.ensureInitialSessionAgent();
      const stats = agent.getSessionStats();
      return {
        handled: true,
        result: await buildDoctorReport({
          workspaceDir: ctx.workspaceDir,
          agentLoop: {
            getWorkspaceDir: () => ctx.workspaceDir,
            getSessionStats: () => ({
              sessionId: stats.sessionId,
              turnCount: stats.turnCount,
              tokens: stats.tokens,
            }),
            getPermissionMode: () => agent.getPermissionMode(),
          },
          writeLine: () => {},
          writeError: () => {},
        }),
      };
    }

    case "system.overview": {
      const mem = process.memoryUsage();
      const agent = await ctx.ensureInitialSessionAgent();
      const stats = agent.getSessionStats();
      return {
        handled: true,
        result: {
          version: getPackageVersion(),
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          pid: process.pid,
          uptimeSec: Math.floor(process.uptime()),
          rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
          workspaceDir: ctx.workspaceDir,
          stateDir: ctx.stateDir,
          activeSessionsCount: ctx.activeSessionsCount(),
          pendingApprovalsCount: ctx.pendingApprovalsCount(),
          sessionTokens: stats.tokens,
          turnCount: stats.turnCount,
          toolCount: agent.getToolCount(),
        },
      };
    }

    case "computerUse.status":
      return { handled: true, result: ctx.computerUseService.getStatus() };

    case "computerUse.listWindows":
      return { handled: true, result: await ctx.computerUseService.listWindows() };

    case "computerUse.capture":
      return {
        handled: true,
        result: await ctx.computerUseService.captureWindow({
          pid: Number(params.pid),
          windowId: Number(params.windowId),
          windowTitle: typeof params.windowTitle === "string" ? params.windowTitle : undefined,
          appName: typeof params.appName === "string" ? params.appName : undefined,
        }),
      };

    case "computerUse.startStream":
      return {
        handled: true,
        result: await ctx.computerUseService.startStream({
          pid: Number(params.pid),
          windowId: Number(params.windowId),
          windowTitle: typeof params.windowTitle === "string" ? params.windowTitle : undefined,
          appName: typeof params.appName === "string" ? params.appName : undefined,
          intervalMs: params.intervalMs !== undefined ? Number(params.intervalMs) : undefined,
        }),
      };

    case "computerUse.stopStream":
      return { handled: true, result: await ctx.computerUseService.stopStream() };

    case "computerUse.pause":
      return { handled: true, result: ctx.computerUseService.pause() };

    case "computerUse.resume":
      return { handled: true, result: ctx.computerUseService.resume() };

    case "computerUse.takeover":
      return {
        handled: true,
        result: ctx.computerUseService.takeover(
          typeof params.sessionId === "string" ? params.sessionId : undefined
        ),
      };

    default:
      return { handled: false };
  }
}
