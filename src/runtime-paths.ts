import * as os from "os";
import * as path from "path";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync } from "node:fs";

export interface RuntimeRoots {
  workspaceDir: string | null;
  fileCacheDir: string;
  fileStateDir: string;
}

export interface RuntimeExecutionIdentity {
  sessionId?: string;
  runId?: string;
  leaseToken?: string;
}

export type DefaultRootKind = "workspace" | "file_cache" | "file_state";

/** write/patch 沙箱：默认仅工作区 */
export type WriteSandboxMode = "workspace" | "roots" | "off";

const HOME = os.homedir();
const DEFAULT_STATE_DIR = path.join(HOME, ".qling");
const DEFAULT_CACHE_DIR = path.join(DEFAULT_STATE_DIR, "cache");
const runtimeRootsContext = new AsyncLocalStorage<RuntimeRoots>();
const runtimeExecutionContext = new AsyncLocalStorage<RuntimeExecutionIdentity>();

/** Bind tool path resolution to one Agent runtime without mutating process.env. */
export function runWithRuntimeRoots<T>(roots: RuntimeRoots, operation: () => T): T {
  return runtimeRootsContext.run({
    workspaceDir: roots.workspaceDir ? path.resolve(roots.workspaceDir) : null,
    fileCacheDir: path.resolve(roots.fileCacheDir),
    fileStateDir: path.resolve(roots.fileStateDir),
  }, operation);
}

export function runWithRuntimeExecutionIdentity<T>(identity: RuntimeExecutionIdentity, operation: () => T): T {
  return runtimeExecutionContext.run({ ...identity }, operation);
}

export function getRuntimeExecutionIdentity(): RuntimeExecutionIdentity {
  return { ...(runtimeExecutionContext.getStore() ?? {}) };
}

/** 默认拒绝写入的敏感文件名模式（小写比较） */
const SENSITIVE_BASENAME_EXACT = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
  "service-account.json",
  ".npmrc",
  ".pypirc",
]);

const SENSITIVE_BASENAME_SUFFIXES = [".pem", ".key", ".p12", ".pfx"];

export function getRuntimeRootsFromEnv(env: NodeJS.ProcessEnv = process.env): RuntimeRoots {
  const scoped = env === process.env ? runtimeRootsContext.getStore() : undefined;
  if (scoped) return { ...scoped };
  const state = path.resolve(env.QLING_FILE_STATE_DIR ?? DEFAULT_STATE_DIR);
  const cache = path.resolve(env.QLING_FILE_CACHE_DIR ?? path.join(state, "cache"));
  const ws = env.QLING_WORKSPACE_DIR?.trim();

  return {
    workspaceDir: ws ? path.resolve(ws) : null,
    fileCacheDir: cache,
    fileStateDir: state,
  };
}

export function resolveWriteSandboxMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): WriteSandboxMode {
  const raw = String(env.QLING_WRITE_SANDBOX ?? "workspace").trim().toLowerCase();
  if (raw === "off" || raw === "false" || raw === "0" || raw === "none") return "off";
  if (raw === "roots" || raw === "all" || raw === "legacy") return "roots";
  return "workspace";
}

/** 有效工作区：显式 workspace，否则 cwd */
export function resolveEffectiveWorkspace(roots: RuntimeRoots): string {
  return path.resolve(roots.workspaceDir ?? process.cwd());
}

/**
 * 写工具路径是否允许。
 * - workspace: 仅工作区（默认）
 * - roots: workspace + state + cache
 * - off: 不检查
 */
export function isPathAllowedForWrite(
  absPath: string,
  roots: RuntimeRoots,
  mode?: WriteSandboxMode
): boolean {
  const m = mode ?? resolveWriteSandboxMode();
  if (m === "off") return true;
  const target = path.resolve(absPath);
  if (m === "roots") return isWithinAllowedRoots(target, roots);
  const ws = resolveEffectiveWorkspace(roots);
  return isSubPath(target, ws);
}

export interface SensitiveWriteCheck {
  blocked: boolean;
  code: string;
  reason: string;
}

export interface SensitiveWriteOptions {
  forceBlockSensitive?: boolean;
}

const DANGEROUS_WRITE_PATTERNS = [
  "/etc/passwd",
  "/etc/shadow",
  "/etc/sudoers",
  "C:\\Windows\\System32",
  "/sys/",
  "/proc/",
];

function matchDangerousPattern(absPath: string): string | null {
  const normalized = absPath.replace(/\\/g, "/").toLowerCase();
  for (const pattern of DANGEROUS_WRITE_PATTERNS) {
    if (normalized.includes(pattern.replace(/\\/g, "/").toLowerCase())) {
      return pattern;
    }
  }
  return null;
}

export function checkDangerousWritePath(absPath: string): string | null {
  const logical = matchDangerousPattern(absPath);
  if (logical) return logical;
  const physical = resolvePhysicalPath(absPath);
  if (physical === null) {
    return "<unresolved-symlink>";
  }
  if (physical !== path.resolve(absPath)) {
    return matchDangerousPattern(physical);
  }
  return null;
}

/**
 * 敏感写目标检测（.env / 密钥文件 / .git config & hooks）。
 * QLING_ALLOW_SENSITIVE_WRITE=1 时放行（除非 forceBlockSensitive 为 true）。
 */
export function checkSensitiveWriteTarget(
  absPath: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: SensitiveWriteOptions = {}
): SensitiveWriteCheck | null {
  const base = path.basename(absPath);
  const baseLower = base.toLowerCase().replace(/[. ]+$/, "");
  const norm = path.resolve(absPath).replace(/\\/g, "/").toLowerCase();

  const physical = resolvePhysicalPath(absPath);
  if (physical === null) {
    return {
      blocked: true,
      code: "WRITE_SENSITIVE_PATH",
      reason: `refusing to write through unresolved or dangling symlink '${base}'.`,
    };
  }

  if (!options.forceBlockSensitive) {
    const allow = String(env.QLING_ALLOW_SENSITIVE_WRITE ?? "").trim().toLowerCase();
    if (allow === "1" || allow === "true" || allow === "yes" || allow === "on") {
      return null;
    }
  }

  if (SENSITIVE_BASENAME_EXACT.has(baseLower) || baseLower.startsWith(".env.")) {
    return {
      blocked: true,
      code: "WRITE_SENSITIVE_PATH",
      reason: `refusing to write sensitive file '${base}'.${options.forceBlockSensitive ? "" : " Set QLING_ALLOW_SENSITIVE_WRITE=1 to override."}`,
    };
  }
  if (SENSITIVE_BASENAME_SUFFIXES.some((s) => baseLower.endsWith(s))) {
    return {
      blocked: true,
      code: "WRITE_SENSITIVE_PATH",
      reason: `refusing to write key-like file '${base}'.${options.forceBlockSensitive ? "" : " Set QLING_ALLOW_SENSITIVE_WRITE=1 to override."}`,
    };
  }
  // 路径中显式 .git/credentials、.git/config(.worktree)、.git/hooks、.git/modules 等
  if (norm.includes("/.git/credentials") || norm.endsWith("/.git-credentials")) {
    return {
      blocked: true,
      code: "WRITE_SENSITIVE_PATH",
      reason: "refusing to write git credentials store.",
    };
  }
  if (
    norm.endsWith("/.git/config") ||
    norm.endsWith("/.git/config.worktree") ||
    norm.includes("/.git/hooks/") ||
    norm.endsWith("/.git/hooks") ||
    norm.includes("/.git/modules/") ||
    norm.endsWith("/.git/modules")
  ) {
    return {
      blocked: true,
      code: "WRITE_SENSITIVE_PATH",
      reason: "refusing to write git config/hooks (potential command execution).",
    };
  }
  return physical !== path.resolve(absPath)
    ? checkSensitiveWriteTarget(physical, env, options)
    : null;
}

export function resolveToolPath(
  inputPath: string,
  roots: RuntimeRoots,
  defaultRoot: DefaultRootKind = "workspace"
): string {
  const raw = inputPath.trim();
  if (!raw) return raw;

  const normalized = raw.replace(/\\/g, "/");

  if (normalized.startsWith("workspace_dir/")) {
    const rel = normalized.slice("workspace_dir/".length);
    const base = roots.workspaceDir ?? roots.fileCacheDir;
    return path.resolve(base, rel);
  }
  if (normalized.startsWith("file_cache_dir/")) {
    return path.resolve(roots.fileCacheDir, normalized.slice("file_cache_dir/".length));
  }
  if (normalized.startsWith("file_state_dir/")) {
    return path.resolve(roots.fileStateDir, normalized.slice("file_state_dir/".length));
  }

  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }

  const fallback = pickDefaultRoot(defaultRoot, roots);
  return path.resolve(fallback, raw);
}

export function isWithinAllowedRoots(absPath: string, roots: RuntimeRoots): boolean {
  const candidates = [roots.fileCacheDir, roots.fileStateDir];
  if (roots.workspaceDir) candidates.push(roots.workspaceDir);

  const target = path.resolve(absPath);
  return candidates.some((root) => isSubPath(target, path.resolve(root)));
}

function pickDefaultRoot(kind: DefaultRootKind, roots: RuntimeRoots): string {
  if (kind === "file_cache") return roots.fileCacheDir;
  if (kind === "file_state") return roots.fileStateDir;
  return roots.workspaceDir ?? roots.fileCacheDir;
}

/** Workspace-local runtime state must stay inside its root even when the write sandbox is off. */
export function resolveWorkspaceStatePath(workspaceDir: string, ...parts: string[]): string {
  const target = path.resolve(workspaceDir, ...parts);
  if (!isSubPath(target, workspaceDir)) throw new Error("Task state path escapes the authorized workspace");
  return target;
}

export function isSubPath(target: string, base: string): boolean {
  const rel = path.relative(base, target);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) return false;
  const physicalTarget = resolvePhysicalPath(target);
  const physicalBase = resolvePhysicalPath(base);
  if (!physicalTarget || !physicalBase) return false;
  const physicalRelative = path.relative(physicalBase, physicalTarget);
  return physicalRelative === "" || (!physicalRelative.startsWith("..") && !path.isAbsolute(physicalRelative));
}

/** Resolve the nearest existing ancestor too, so a new file cannot escape via a junction. */
function resolvePhysicalPath(input: string): string | null {
  let current = path.resolve(input);
  const tail: string[] = [];
  while (true) {
    try {
      lstatSync(current); // A dangling link must fail closed rather than be treated as a new directory.
      return path.resolve(realpathSync(current), ...tail.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return null;
      try { if (lstatSync(current).isSymbolicLink()) return null; } catch { /* missing ancestor */ }
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}
