// ============================================================
// 轻灵 - 独立 Kill Switch 紧急熔断与四级授权模型（core-services 层）
// 独立于 LLM 循环，支持内存锁定、环境变量与持久化 kill-switch.json 控制。
// ============================================================

import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";

export type AuthorizationTier =
  | "L0_READ_ONLY"
  | "L1_WORKSPACE_WRITE"
  | "L2_EXTERNAL_SIDE_EFFECT"
  | "L3_PRIVILEGED_EXEC";

export const AUTHORIZATION_TIER_RANK: Record<AuthorizationTier, number> = {
  L0_READ_ONLY: 0,
  L1_WORKSPACE_WRITE: 1,
  L2_EXTERNAL_SIDE_EFFECT: 2,
  L3_PRIVILEGED_EXEC: 3,
};

export interface KillSwitchState {
  active: boolean;
  reason?: string;
  triggeredAt?: string;
  triggeredBy?: string;
}

const L0_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "list_dir",
  "code_symbols",
  "skill",
  "memory_search",
  "browser_fetch",
  "deepseek_search",
  "deepseek_fetch",
]);

const L1_TOOLS = new Set([
  "write",
  "patch",
  "patch_anchored",
  "edit",
  "multiedit",
  "multi_edit",
  "apply_patch",
  "notebook_edit",
]);

const L3_TOOLS = new Set(["bash", "shell", "exec", "subagent"]);

const OBSERVATION_COMPUTER_ACTIONS = new Set([
  "list_windows",
  "capture",
  "wait",
  "verify_value",
]);

export function classifyToolAuthorizationTier(
  toolName: string,
  args?: Record<string, unknown>
): AuthorizationTier {
  const name = String(toolName ?? "").trim().toLowerCase();
  if (L0_TOOLS.has(name)) return "L0_READ_ONLY";
  if (name === "url_fetch") {
    const method = String(args?.method ?? "GET").trim().toUpperCase() || "GET";
    return method === "GET" || method === "HEAD"
      ? "L0_READ_ONLY"
      : "L2_EXTERNAL_SIDE_EFFECT";
  }
  if (L1_TOOLS.has(name)) return "L1_WORKSPACE_WRITE";
  if (name === "computer_use") {
    const action = String(args?.action ?? "").trim().toLowerCase();
    return OBSERVATION_COMPUTER_ACTIONS.has(action)
      ? "L0_READ_ONLY"
      : "L2_EXTERNAL_SIDE_EFFECT";
  }
  if (name === "browser_act" || name.startsWith("mcp__") || name.startsWith("web_")) {
    return "L2_EXTERNAL_SIDE_EFFECT";
  }
  if (L3_TOOLS.has(name)) return "L3_PRIVILEGED_EXEC";
  return "L3_PRIVILEGED_EXEC";
}

function isTruthyEnv(value: string | undefined): boolean {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

interface CachedDiskState {
  state: KillSwitchState | null;
  stats: ReturnType<typeof statSync>;
}

export class KillSwitchController {
  private readonly stateFilePath?: string;
  private readonly env: NodeJS.ProcessEnv;
  private latchedState: KillSwitchState | null = null;
  /**
   * Parsed state file, validated against `stat` on every read.
   *
   * `evaluateGovernanceGate` runs on every tool call, and the old implementation did
   * existsSync + readFileSync + JSON.parse each time. A stat (a few microseconds) is enough to know
   * whether the parsed value is still current, and unlike an fs.watch based cache it stays coherent
   * with writers in this or any other process without depending on event delivery.
   */
  private diskCache: CachedDiskState | null = null;

  constructor(options: { stateDir?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.env = options.env ?? process.env;
    this.stateFilePath = options.stateDir
      ? path.join(options.stateDir, "kill-switch.json")
      : undefined;
  }

  getState(): KillSwitchState {
    if (isTruthyEnv(this.env.QLING_KILL_SWITCH)) {
      return {
        active: true,
        reason: "QLING_KILL_SWITCH environment override active",
        triggeredBy: "env",
      };
    }
    if (this.latchedState?.active) {
      return { ...this.latchedState };
    }
    const fromDisk = this.readStateFile();
    return fromDisk ? { ...fromDisk } : { active: false };
  }

  /** Reads (and caches) the persisted latch; a corrupt file fails closed and is cached as such. */
  private readStateFile(): KillSwitchState | null {
    if (!this.stateFilePath) return null;
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(this.stateFilePath);
    } catch (error) {
      this.diskCache = null;
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? null
        : { active: true, reason: "unreadable_kill_switch_file", triggeredBy: "disk" };
    }
    const cached = this.diskCache;
    const prev = cached?.stats;
    if (cached && prev && prev.dev === stats.dev && prev.ino === stats.ino &&
        prev.ctimeMs === stats.ctimeMs && prev.mtimeMs === stats.mtimeMs && prev.size === stats.size) {
      return cached.state;
    }
    let state: KillSwitchState | null;
    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as KillSwitchState;
      if (typeof parsed?.active !== "boolean") throw new Error("Missing boolean kill switch state");
      state = parsed.active ? parsed : null;
    } catch {
      state = { active: true, reason: "corrupt_kill_switch_file", triggeredBy: "disk" };
    }
    this.diskCache = { state, stats };
    return state;
  }

  isActive(): boolean {
    return this.getState().active;
  }

  async engage(reason: string, triggeredBy = "operator"): Promise<KillSwitchState> {
    const next: KillSwitchState = {
      active: true,
      reason: reason || "Emergency kill switch engaged",
      triggeredAt: new Date().toISOString(),
      triggeredBy,
    };
    this.latchedState = { ...next };
    this.diskCache = null;
    if (this.stateFilePath) {
      // Temp file + rename: a crash mid-write must never leave a half-written latch that later
      // reads back as "kill switch off" (I-KS).
      const dir = path.dirname(this.stateFilePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = path.join(dir, `.kill-switch-${randomUUID()}.tmp`);
      try {
        await writeFile(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
        await rename(tmpPath, this.stateFilePath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    return next;
  }

  async reset(): Promise<KillSwitchState> {
    this.latchedState = null;
    this.diskCache = null;
    if (this.stateFilePath) {
      await rm(this.stateFilePath, { force: true });
    }
    // Report what the gate will actually do: with QLING_KILL_SWITCH=1 the switch stays engaged
    // even after a reset, so returning a bare { active: false } lied to callers (I-KS).
    return this.getState();
  }
}

export function resolveMaxAuthTierFromEnv(
  env: NodeJS.ProcessEnv = process.env
): AuthorizationTier | undefined {
  const raw = String(env.QLING_MAX_AUTH_TIER ?? "").trim().toUpperCase();
  if (
    raw === "L0_READ_ONLY" ||
    raw === "L1_WORKSPACE_WRITE" ||
    raw === "L2_EXTERNAL_SIDE_EFFECT" ||
    raw === "L3_PRIVILEGED_EXEC"
  ) {
    return raw;
  }
  return undefined;
}

/**
 * One controller per env object and state dir, so the parsed latch cache actually survives across
 * tool calls; constructing a fresh controller per gate evaluation threw the cache away each time.
 */
const sharedControllers = new WeakMap<NodeJS.ProcessEnv, Map<string, KillSwitchController>>();

function sharedKillSwitchController(
  env: NodeJS.ProcessEnv,
  stateDir: string | undefined
): KillSwitchController {
  let byStateDir = sharedControllers.get(env);
  if (!byStateDir) {
    byStateDir = new Map<string, KillSwitchController>();
    sharedControllers.set(env, byStateDir);
  }
  const key = stateDir ?? "";
  let controller = byStateDir.get(key);
  if (!controller) {
    controller = new KillSwitchController({ stateDir, env });
    byStateDir.set(key, controller);
  }
  return controller;
}

export function evaluateGovernanceGate(
  toolName: string,
  args?: Record<string, unknown>,
  options: {
    killSwitch?: KillSwitchController;
    maxTier?: AuthorizationTier;
    env?: NodeJS.ProcessEnv;
  } = {}
): {
  allowed: boolean;
  tier: AuthorizationTier;
  code?: "KILL_SWITCH_ACTIVE" | "AUTH_TIER_EXCEEDED";
  reason?: string;
} {
  const env = options.env ?? process.env;
  const tier = classifyToolAuthorizationTier(toolName, args);
  const killSwitch =
    options.killSwitch ??
    sharedKillSwitchController(env, path.resolve(
      env.QLING_FILE_STATE_DIR || env.QLING_STATE_DIR?.trim() || path.join(homedir(), ".qling")
    ));

  const killState = killSwitch.getState();
  if (killState.active && tier !== "L0_READ_ONLY") {
    return {
      allowed: false,
      tier,
      code: "KILL_SWITCH_ACTIVE",
      reason: `Kill switch active (${killState.reason ?? "operator"}); blocked ${tier} tool "${toolName}"`,
    };
  }

  const maxTier = options.maxTier ?? resolveMaxAuthTierFromEnv(env);
  if (maxTier && AUTHORIZATION_TIER_RANK[tier] > AUTHORIZATION_TIER_RANK[maxTier]) {
    return {
      allowed: false,
      tier,
      code: "AUTH_TIER_EXCEEDED",
      reason: `Tool "${toolName}" requires ${tier}, which exceeds max allowed tier ${maxTier}`,
    };
  }

  return { allowed: true, tier };
}
