// ============================================================
// Qling Desktop — Managed Git Worktree Service (adapters 层)
// 四重安全不变量：
//   1. 严格名称消毒：折叠连续 `.`，拒绝 `.` / `..` / `*.lock` / 路径穿越
//   2. 严格边界锁死：仅允许创建/删除 `<repoRoot>/.qling-worktrees/<name>`
//   3. 悬空软链拦截：无条件 `lstat` 拒绝符号链接 worktree
//   4. 活跃会话租约：前缀匹配拒绝删除正在使用的 worktree 或其祖先目录
// ============================================================

import { execFile } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { DesktopWorktreeItem } from "./protocol.js";

const execFileAsync = promisify(execFile);

export const MANAGED_WORKTREES_DIR = ".qling-worktrees";

export function resolveManagedWorktreesRoot(repoRoot: string): string {
  const normalized = path.resolve(repoRoot);
  return path.resolve(path.dirname(normalized), `.${path.basename(normalized)}-worktrees`);
}

function normalizePlatformPath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizePlatformPath(rootDir);
  const normCandidate = normalizePlatformPath(candidatePath);
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(prefix);
}

export function sanitizeWorktreeName(name: string): string {
  if (typeof name !== "string") {
    throw new Error("Worktree name must be a string");
  }
  const raw = name.trim();
  if (!raw || raw.includes("/") || raw.includes("\\") || raw.includes("\0") || raw.includes("..")) {
    throw new Error("Invalid worktree name: path traversal or separators are not allowed");
  }
  const collapsedDots = raw.replace(/\.{2,}/g, ".");
  const sanitized = collapsedDots
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!sanitized || sanitized === "." || sanitized === ".." || sanitized.includes("..") || sanitized.endsWith(".lock")) {
    throw new Error(`Invalid worktree name: ${raw}`);
  }
  return sanitized;
}

async function resolveGitRepoRoot(workspaceDir: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    cwd: workspaceDir,
    timeout: 15_000,
  });
  const root = String(stdout ?? "").trim();
  if (!root) throw new Error("Current workspace is not a Git repository");
  return realpath(root).catch(() => path.resolve(root));
}

export async function listManagedWorktrees(workspaceDir: string): Promise<DesktopWorktreeItem[]> {
  let repoRoot: string;
  try {
    repoRoot = await resolveGitRepoRoot(workspaceDir);
  } catch {
    return [];
  }
  const managedRoot = resolveManagedWorktreesRoot(repoRoot);
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoRoot,
    timeout: 15_000,
  });

  const items: DesktopWorktreeItem[] = [];
  let current: Partial<DesktopWorktreeItem> = {};
  const flush = () => {
    if (!current.path) return;
    const isManaged = isInsideDirectory(managedRoot, current.path);
    const isMain = normalizePlatformPath(current.path) === normalizePlatformPath(repoRoot);
    if (isManaged || isMain) {
      items.push({
        name: isMain ? "main" : path.basename(current.path),
        branch: current.branch ?? "(detached)",
        path: current.path,
        head: current.head ?? "",
        ...(isMain ? { isMain: true } : {}),
      });
    }
    current = {};
  };

  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) current.path = line.slice("worktree ".length).trim();
    else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length).trim().slice(0, 8);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
  }
  flush();
  return items;
}

export async function createManagedWorktree(
  workspaceDir: string,
  input: { name: string; baseBranch?: string },
): Promise<DesktopWorktreeItem> {
  const repoRoot = await resolveGitRepoRoot(workspaceDir);
  const safeName = sanitizeWorktreeName(input.name);
  const managedRoot = resolveManagedWorktreesRoot(repoRoot);
  await mkdir(managedRoot, { recursive: true });

  const targetPath = path.resolve(managedRoot, safeName);
  if (!isInsideDirectory(managedRoot, targetPath)) {
    throw new Error("Refusing to create worktree outside managed directory");
  }

  const branchName = `qling/${safeName}`;
  const args = ["worktree", "add", "-b", branchName, targetPath];
  if (input.baseBranch && input.baseBranch.trim()) {
    args.push(input.baseBranch.trim());
  }
  await execFileAsync("git", args, { cwd: repoRoot, timeout: 30_000 });
  const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: targetPath,
    timeout: 10_000,
  });
  return {
    name: safeName,
    branch: branchName,
    path: targetPath,
    head: String(headOut ?? "").trim(),
  };
}

export async function removeManagedWorktree(
  workspaceDir: string,
  worktreePath: string,
  options: { activeSessionWorkspaces?: string[]; force?: boolean } = {},
): Promise<{ removed: boolean; path: string }> {
  const repoRoot = await resolveGitRepoRoot(workspaceDir);
  const managedRoot = resolveManagedWorktreesRoot(repoRoot);
  const resolvedTarget = path.resolve(repoRoot, worktreePath);

  if (!isInsideDirectory(managedRoot, resolvedTarget)) {
    throw new Error("Refusing to remove worktree outside managed worktrees directory");
  }

  // Unconditionally inspect lstat (without existsSync pre-check) so dangling symlinks are blocked.
  try {
    const st = await lstat(resolvedTarget);
    if (st.isSymbolicLink()) {
      throw new Error("Refusing to remove symlink worktree");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  const normTarget = normalizePlatformPath(resolvedTarget);
  const targetPrefix = normTarget.endsWith(path.sep) ? normTarget : normTarget + path.sep;
  for (const active of options.activeSessionWorkspaces ?? []) {
    if (!active) continue;
    const normActive = normalizePlatformPath(active);
    if (normActive === normTarget || normActive.startsWith(targetPrefix)) {
      throw new Error("Cannot remove worktree currently in use by an active session");
    }
  }

  const args = ["worktree", "remove"];
  if (options.force) args.push("--force");
  args.push(resolvedTarget);
  await execFileAsync("git", args, { cwd: repoRoot, timeout: 30_000 });
  return { removed: true, path: resolvedTarget };
}
