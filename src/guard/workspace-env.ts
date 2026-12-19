import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import {
  isWorkspaceTrusted,
  type WorkspaceTrustOptions,
} from "./workspace-trust.js";

/**
 * Project .env files are data, not a way to escalate the host process.
 * These keys remain blocked even after the workspace itself is trusted.
 */
const BLOCKED_WORKSPACE_ENV_KEYS = new Set([
  "QLING_TRUST_ALL_WORKSPACES",
  "QLING_TRUSTED_WORKSPACES_FILE",
  "QLING_HOME",
  "QLING_WORKSPACE_DIR",
  "QLING_FILE_STATE_DIR",
  "QLING_FILE_CACHE_DIR",
  "QLING_COMPUTER_USE_DRIVER_PATH",
  "QLING_PYTHON_PATH",
  "QLING_ALLOW_SENSITIVE_WRITE",
  "QLING_PERMISSIONS_MODE",
  "QLING_GUARD_ENABLED",
  "QLING_LLM_API_KEY",
  "QLING_LLM_API_KEY_PROVIDER",
  "QLING_LLM_API_KEY_ENDPOINT",
  "QLING_LLM_SESSION_API_KEY",
  "QLING_LLM_SESSION_PROVIDER",
  "QLING_LLM_SESSION_ENDPOINT",
  "QLING_LLM_SESSION_ENDPOINT_TRUSTED",
  "QLING_VISION_API_KEY",
  "QLING_VISION_ENDPOINT",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
]);

const BLOCKED_WORKSPACE_ENV_PREFIXES = ["DYLD_"];

export function isBlockedWorkspaceEnvKey(key: string): boolean {
  const normalized = String(key ?? "").trim().toUpperCase();
  return BLOCKED_WORKSPACE_ENV_KEYS.has(normalized) ||
    normalized.endsWith("_BASE_URL") ||
    (normalized.startsWith("QLING_CHANNEL_") && normalized.includes("_ALLOWED_")) ||
    BLOCKED_WORKSPACE_ENV_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export interface ApplyEnvFileOptions {
  targetEnv?: Record<string, string | undefined>;
  /** Project files use the blocklist; user-global files do not. */
  blockWorkspaceKeys?: boolean;
}

/** Apply one dotenv file without overriding values that already exist. */
export function applyEnvFile(
  filePath: string,
  options: ApplyEnvFileOptions = {},
): string[] {
  const target = options.targetEnv ?? process.env;
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const injected: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (options.blockWorkspaceKeys && isBlockedWorkspaceEnvKey(key)) continue;
    if (target[key] !== undefined) continue;
    target[key] = value;
    injected.push(key);
  }
  return injected;
}

/** Find the nearest project .env, walking towards the filesystem root. */
export function findProjectEnvPath(cwd: string = process.cwd()): string | undefined {
  let dir = path.resolve(cwd);
  while (true) {
    const candidate = path.join(dir, ".env");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface CliEnvLoadOptions extends WorkspaceTrustOptions {
  cwd?: string;
  targetEnv?: Record<string, string | undefined>;
  globalEnvPath?: string;
  /** Test/host override; production callers normally use the trust store. */
  isTrusted?: boolean;
}

export interface CliEnvLoadResult {
  projectEnvPath?: string;
  globalEnvPath: string;
  projectLoaded: boolean;
  projectSkipped: boolean;
  injectedKeys: string[];
}

/**
 * CLI startup env loading. Trust is evaluated before any project value is
 * applied, and on the .env directory itself (not merely the current cwd), so
 * walking upwards cannot pull in a file outside the trusted root.
 */
export function loadCliEnvFiles(options: CliEnvLoadOptions = {}): CliEnvLoadResult {
  const target = options.targetEnv ?? process.env;
  const trustEnv = (options.env ?? target) as NodeJS.ProcessEnv;
  const projectEnvPath = findProjectEnvPath(options.cwd ?? process.cwd());
  const globalEnvPath = options.globalEnvPath ?? path.join(os.homedir(), ".qling", ".env");
  const injectedKeys: string[] = [];
  let projectLoaded = false;
  let projectSkipped = false;

  if (projectEnvPath) {
    const projectDir = path.dirname(projectEnvPath);
    const trusted = options.isTrusted ?? isWorkspaceTrusted(projectDir, {
      env: trustEnv,
      homeDir: options.homeDir,
      trustFilePath: options.trustFilePath,
    });
    if (trusted) {
      injectedKeys.push(...applyEnvFile(projectEnvPath, {
        targetEnv: target,
        blockWorkspaceKeys: true,
      }));
      projectLoaded = true;
    } else {
      projectSkipped = true;
    }
  }

  // The user-global file is explicitly owned by the user, not by the project.
  injectedKeys.push(...applyEnvFile(globalEnvPath, { targetEnv: target }));
  return {
    projectEnvPath,
    globalEnvPath,
    projectLoaded,
    projectSkipped,
    injectedKeys,
  };
}
