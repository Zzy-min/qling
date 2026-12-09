// ============================================================
// Qling Desktop — Safe Workspace File Tree, Preview, Git Diff & Artifacts Service
// Enforces strict workspace jail and sensitive credential file redaction.
// ============================================================

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type {
  DesktopArtifactSummary,
  DesktopFileReadResult,
  DesktopGitDiffPayload,
  DesktopGitFileChange,
  DesktopWorkspaceEntry,
} from "./protocol.js";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-portable",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "coverage",
  ".superpowers",
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[._-])(secret|secrets|credential|credentials|token|tokens)\.(json|ya?ml|toml|txt|env)$/i,
  // Files written by the managed auth service: `credential-<uuid>.json`. Their `private-file:`
  // payload is plain base64 on macOS/Linux, so they must never reach a workspace preview.
  /^credential-[a-f0-9-]+\.json$/i,
  // The auth state directory itself, wherever the state dir happens to sit inside a workspace.
  /^\.qling-auth$/i,
];

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const EXT_LANGUAGE: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".css": "css",
  ".html": "html",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".cs": "csharp",
  ".sh": "bash",
  ".ps1": "powershell",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sql": "sql",
  ".xml": "xml",
  ".txt": "text",
  ".log": "text",
  ".csv": "text",
  ".ini": "text",
  ".cfg": "text",
};

const MAX_TEXT_BYTES = 512 * 1024;
/** Hard ceiling for editor saves: a UI textarea must never be able to rewrite a huge file. */
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TREE_ENTRIES = 600;
/** Bytes needed to decide whether a file is binary before committing to a full preview read. */
const SNIFF_BYTES = 4096;

/** Bounded parallelism for directory metadata reads; enough to hide latency without fd storms. */
const TREE_IO_CONCURRENCY = 16;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function isSensitiveWorkspaceFile(relativePath: string): boolean {
  const segments = relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_NAME_PATTERNS.some((re) => re.test(seg))) return true;
  }
  return false;
}

/** Read at most `limit` bytes from a file without loading the whole file into memory. */
async function readPrefix(fullPath: string, limit: number): Promise<Buffer> {
  const handle = await open(fullPath, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, limit));
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** Extensions we are willing to render as text even when the file is larger than the sniff window. */
function looksLikeTextExtension(ext: string): boolean {
  return ext === "" ? true : ext in EXT_LANGUAGE;
}

export function resolveSafeWorkspacePath(workspaceDir: string, relativePath: string): {
  fullPath: string;
  normalizedRel: string;
} {
  const root = path.resolve(workspaceDir);
  const cleaned = String(relativePath ?? "").trim();
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error("文件路径无效");
  }
  const fullPath = path.resolve(root, cleaned);
  const rel = path.relative(root, fullPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("禁止访问工作区目录之外的路径");
  }
  return {
    fullPath,
    normalizedRel: rel.replace(/\\/g, "/"),
  };
}

function isRealPathInsideRoot(realRoot: string, realTarget: string): { inside: boolean; relPosix: string } {
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  if (normTarget === normRoot) {
    return { inside: true, relPosix: "" };
  }
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (!normTarget.startsWith(prefix)) {
    return { inside: false, relPosix: "" };
  }
  const rel = realTarget.slice(realRoot.endsWith(path.sep) ? realRoot.length : realRoot.length + 1);
  return { inside: true, relPosix: rel.replace(/\\/g, "/") };
}

export async function listWorkspaceTree(
  workspaceDir: string,
  options: { maxDepth?: number; query?: string } = {}
): Promise<DesktopWorkspaceEntry[]> {
  const root = path.resolve(workspaceDir);
  let realRoot = root;
  try {
    realRoot = await realpath(root);
  } catch {
    return [];
  }
  const maxDepth = Math.min(6, Math.max(1, options.maxDepth ?? 4));
  const query = (options.query ?? "").trim().toLowerCase();
  let count = 0;

  async function walk(dir: string, depth: number): Promise<DesktopWorkspaceEntry[]> {
    if (depth > maxDepth || count >= MAX_TREE_ENTRIES) return [];
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const sorted = [...dirents].sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    // Metadata lookups (realpath + stat) ran strictly serially before: a 600-entry workspace paid
    // 1,800 sequential syscalls before the tree could render. Resolve them with a small pool, then
    // walk the directories in sorted order so the entry limit and the ordering stay deterministic.
    const candidates = sorted.filter(
      (entry) => !entry.isSymbolicLink() && !(entry.isDirectory() && IGNORED_DIRS.has(entry.name))
    );
    const resolved = await mapWithConcurrency(candidates, TREE_IO_CONCURRENCY, async (entry) => {
      const fullPath = path.join(dir, entry.name);
      let real: string;
      try {
        real = await realpath(fullPath);
      } catch {
        return null;
      }
      if (!isRealPathInsideRoot(realRoot, real).inside) return null;
      const rel = path.relative(root, fullPath).split(path.sep).join("/");
      let size: number | undefined;
      let modifiedAt: string | undefined;
      if (entry.isFile()) {
        try {
          const info = await stat(fullPath);
          size = info.size;
          modifiedAt = info.mtime.toISOString();
        } catch {
          return null;
        }
      }
      return {
        name: entry.name,
        fullPath,
        rel,
        isDir: entry.isDirectory(),
        sensitive: isSensitiveWorkspaceFile(rel),
        size,
        modifiedAt,
      };
    });

    const out: DesktopWorkspaceEntry[] = [];
    for (const item of resolved) {
      if (!item) continue;
      if (count >= MAX_TREE_ENTRIES) break;
      if (query && !item.isDir && !item.rel.toLowerCase().includes(query)) continue;
      if (item.isDir) {
        const children = await walk(item.fullPath, depth + 1);
        if (query && !item.name.toLowerCase().includes(query) && children.length === 0) continue;
        count++;
        out.push({
          name: item.name,
          relativePath: item.rel,
          kind: "dir",
          sensitive: item.sensitive,
          children,
        });
      } else {
        count++;
        out.push({
          name: item.name,
          relativePath: item.rel,
          kind: "file",
          size: item.size ?? 0,
          modifiedAt: item.modifiedAt ?? new Date(0).toISOString(),
          sensitive: item.sensitive,
        });
      }
    }
    return out;
  }

  return walk(root, 1);
}

export async function readWorkspaceFileSafe(
  workspaceDir: string,
  relativePath: string
): Promise<DesktopFileReadResult> {
  const { fullPath, normalizedRel } = resolveSafeWorkspacePath(workspaceDir, relativePath);
  const realRoot = await realpath(path.resolve(workspaceDir));
  let realTarget: string;
  try {
    realTarget = await realpath(fullPath);
  } catch {
    throw new Error("目标文件不存在或无法访问");
  }
  const realCheck = isRealPathInsideRoot(realRoot, realTarget);
  if (!realCheck.inside) {
    throw new Error("禁止访问工作区目录之外的路径");
  }
  if (isSensitiveWorkspaceFile(normalizedRel) || isSensitiveWorkspaceFile(realCheck.relPosix)) {
    throw new Error(`出于安全策略，已阻断在桌面界面预览敏感凭据文件：${normalizedRel}`);
  }
  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw new Error("目标不是常规文件");
  }
  const ext = path.extname(fullPath).toLowerCase();
  const language = EXT_LANGUAGE[ext] ?? "text";

  if (IMAGE_MIME[ext]) {
    if (info.size > MAX_IMAGE_BYTES) {
      return {
        relativePath: normalizedRel,
        fullPath,
        kind: "binary",
        language,
        size: info.size,
        truncated: true,
        content: `图片体积 ${(info.size / 1024 / 1024).toFixed(2)} MB 超过预览上限（4 MB）。`,
      };
    }
    const buf = await readFile(realTarget);
    return {
      relativePath: normalizedRel,
      fullPath: realTarget,
      kind: "image",
      language,
      size: info.size,
      truncated: false,
      dataUrl: `data:${IMAGE_MIME[ext]};base64,${buf.toString("base64")}`,
    };
  }

  // Read only a bounded prefix: a multi-gigabyte log or binary must never be pulled into host
  // memory just to decide whether it is previewable. The binary sniff needs 4 KiB; the text
  // preview needs MAX_TEXT_BYTES. Extra bytes only decide `truncated`.
  const sniffLimit = Math.min(info.size, SNIFF_BYTES);
  const readLimit = looksLikeTextExtension(ext) ? Math.min(info.size, MAX_TEXT_BYTES + 1) : sniffLimit;
  const rawBuf = await readPrefix(realTarget, Math.max(readLimit, sniffLimit));
  const sample = rawBuf.subarray(0, Math.min(rawBuf.length, SNIFF_BYTES));
  const looksBinary = sample.includes(0);
  if (looksBinary) {
    return {
      relativePath: normalizedRel,
      fullPath,
      kind: "binary",
      language,
      size: info.size,
      truncated: false,
      content: `二进制文件（${info.size} bytes），不支持文本预览。`,
    };
  }
  if (!looksLikeTextExtension(ext) && info.size > SNIFF_BYTES) {
    // Unknown extension that is not obviously text: never stream it wholesale into the preview.
    return {
      relativePath: normalizedRel,
      fullPath,
      kind: "binary",
      language,
      size: info.size,
      truncated: false,
      content: `二进制文件（${info.size} bytes），不支持文本预览。`,
    };
  }

  const truncated = info.size > MAX_TEXT_BYTES;
  const text = (truncated ? rawBuf.subarray(0, MAX_TEXT_BYTES) : rawBuf).toString("utf8");
  return {
    relativePath: normalizedRel,
    fullPath,
    kind: ext === ".md" || ext === ".markdown" ? "markdown" : "text",
    language,
    size: info.size,
    truncated,
    content: text,
  };
}

/**
 * Saves of one path are serialised: two editors (or a double-click) saving the same file in the same
 * millisecond would otherwise race on the temp file and on the rename.
 */
const pathWriteQueue = new Map<string, Promise<unknown>>();

async function withPathWriteLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = pathWriteQueue.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  pathWriteQueue.set(key, tail);
  void tail.finally(() => {
    if (pathWriteQueue.get(key) === tail) pathWriteQueue.delete(key);
  });
  return run;
}

/** Windows refuses a rename onto a file another handle holds open; that is transient, so retry. */
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 4 || !RENAME_RETRY_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
}

/**
 * Save an existing workspace file from the desktop editor.
 *
 * The write is refused unless the *resolved parent directory* is inside the real workspace root, so a
 * symlinked folder cannot redirect a save outside the sandbox; the target itself must be a regular
 * file (lstat, not stat) so a symlink cannot be followed either. Content goes through a temp file plus
 * rename so a crash mid-write cannot truncate the user's file.
 */
export async function writeWorkspaceFileSafe(
  workspaceDir: string,
  relativePath: string,
  content: string
): Promise<{ relativePath: string; fullPath: string; size: number }> {
  const { fullPath, normalizedRel } = resolveSafeWorkspacePath(workspaceDir, relativePath);
  if (isSensitiveWorkspaceFile(normalizedRel)) {
    throw new Error(`出于安全策略，已阻断在桌面界面改写敏感凭据文件：${normalizedRel}`);
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(
      `内容体积 ${(bytes / 1024).toFixed(0)} KB 超过桌面编辑上限（${MAX_WRITE_BYTES / 1024 / 1024} MB）。`
    );
  }

  const realRoot = await realpath(path.resolve(workspaceDir));
  let realParent: string;
  try {
    realParent = await realpath(path.dirname(fullPath));
  } catch {
    throw new Error("目标目录不存在或无法访问");
  }
  const parentCheck = isRealPathInsideRoot(realRoot, realParent);
  if (!parentCheck.inside) {
    throw new Error("禁止访问工作区目录之外的路径");
  }
  const baseName = path.basename(fullPath);
  const realRel = [parentCheck.relPosix, baseName].filter(Boolean).join("/");
  if (isSensitiveWorkspaceFile(realRel)) {
    throw new Error(`出于安全策略，已阻断在桌面界面改写敏感凭据文件：${normalizedRel}`);
  }
  // Every filesystem call below targets the *resolved* parent, so a symlink swapped in between the
  // validation above and the write cannot redirect the save (I-WS).
  const targetPath = path.join(realParent, baseName);

  let existing: Awaited<ReturnType<typeof lstat>>;
  try {
    existing = await lstat(targetPath);
  } catch {
    throw new Error("目标文件不存在，桌面编辑器只支持改写已有文件");
  }
  if (!existing.isFile()) {
    throw new Error("目标不是常规文件");
  }

  // Random nonce, not just pid+clock: two saves of the same file in the same millisecond would
  // otherwise fight over one temp file and fail with ENOENT.
  const tmpPath = path.join(
    realParent,
    `.${baseName}.qling-save-${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.tmp`
  );
  await withPathWriteLock(targetPath, async () => {
    try {
      await writeFile(tmpPath, content, "utf8");
      await renameWithRetry(tmpPath, targetPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw new Error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return { relativePath: normalizedRel, fullPath: targetPath, size: bytes };
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 6000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function getGitBranch(workspaceDir: string): Promise<string | null> {
  const out = await runGit(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const trimmed = out?.trim();
  return trimmed || null;
}

function countDiffLines(diffText: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function splitCombinedGitDiff(rawDiff: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawDiff.trim()) return map;
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);
  for (const chunk of chunks) {
    const full = "diff --git " + chunk;
    const firstLine = full.slice(0, full.indexOf("\n"));
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine.trim());
    if (match) {
      const targetPath = match[2].replace(/^"|"$/g, "").replace(/\\/g, "/");
      map.set(targetPath, full.trimEnd());
    }
  }
  return map;
}

export async function getWorkspaceGitDiff(workspaceDir: string): Promise<DesktopGitDiffPayload> {
  const root = path.resolve(workspaceDir);
  const branch = await getGitBranch(root);
  if (!branch) {
    return { isGitRepo: false, branch: null, files: [], diffByPath: {} };
  }

  const [porcelain, unstagedRaw, stagedRaw] = await Promise.all([
    runGit(root, ["status", "--porcelain=v1", "-uall"]),
    runGit(root, ["diff", "--no-color"]),
    runGit(root, ["diff", "--cached", "--no-color"]),
  ]);
  if (porcelain === null) {
    return { isGitRepo: true, branch, files: [], diffByPath: {} };
  }

  const unstagedMap = splitCombinedGitDiff(unstagedRaw ?? "");
  const stagedMap = splitCombinedGitDiff(stagedRaw ?? "");

  const files: DesktopGitFileChange[] = [];
  const diffByPath: Record<string, string> = {};
  const lines = porcelain.split(/\r?\n/).filter(Boolean).slice(0, 120);

  for (const line of lines) {
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    let relPath = line.slice(3).trim();
    if (relPath.includes(" -> ")) {
      relPath = relPath.split(" -> ").pop()!.trim();
    }
    relPath = relPath.replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (!relPath || isSensitiveWorkspaceFile(relPath)) continue;

    let status: DesktopGitFileChange["status"] = "modified";
    if (x === "?" && y === "?") status = "untracked";
    else if (x === "A" || y === "A") status = "added";
    else if (x === "D" || y === "D") status = "deleted";
    else if (x === "R" || y === "R") status = "renamed";
    const staged = x !== " " && x !== "?";

    let diffText = "";
    if (status === "untracked") {
      if (files.length < 25) {
        try {
          const preview = await readWorkspaceFileSafe(root, relPath);
          if (preview.content && preview.kind !== "binary") {
            const previewLines = preview.content.split(/\r?\n/).slice(0, 120);
            diffText = [
              `--- /dev/null`,
              `+++ b/${relPath}`,
              `@@ -0,0 +1,${previewLines.length} @@`,
              ...previewLines.map((l) => `+${l}`),
            ].join("\n");
          }
        } catch {
          diffText = "";
        }
      }
    } else {
      const stagedPart = stagedMap.get(relPath) ?? "";
      const unstagedPart = unstagedMap.get(relPath) ?? "";
      diffText = [stagedPart, unstagedPart].filter(Boolean).join("\n\n");
    }

    if (diffText.length > 120_000) {
      diffText = diffText.slice(0, 120_000) + "\n… [Diff 内容过长，已截断]";
    }
    const counts = countDiffLines(diffText);
    files.push({
      relativePath: relPath,
      status,
      staged,
      additions: counts.additions,
      deletions: counts.deletions,
    });
    if (diffText) {
      diffByPath[relPath] = diffText;
    }
  }

  return { isGitRepo: true, branch, files, diffByPath };
}

export async function listWorkspaceArtifacts(
  workspaceDir: string,
  stateDir: string
): Promise<DesktopArtifactSummary[]> {
  const root = path.resolve(workspaceDir);
  const items: DesktopArtifactSummary[] = [];

  async function scanDocsDir(dir: string, depth: number): Promise<void> {
    if (depth > 4 || items.length >= 60) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (items.length >= 60) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDocsDir(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (![".md", ".txt", ".json", ".png", ".jpg", ".svg"].includes(ext)) continue;
        const rel = path.relative(root, fullPath).replace(/\\/g, "/");
        if (isSensitiveWorkspaceFile(rel)) continue;
        try {
          const info = await stat(fullPath);
          items.push({
            id: `doc:${rel}`,
            title: entry.name,
            relativePath: rel,
            fullPath,
            category: IMAGE_MIME[ext] ? "image" : rel.includes("reviews") ? "report" : "doc",
            size: info.size,
            updatedAt: info.mtime.toISOString(),
          });
        } catch {
          // ignore unreadable
        }
      }
    }
  }

  await scanDocsDir(path.join(root, "docs"), 1);

  const shaDir = path.join(stateDir, "artifacts", "sha256");
  try {
    const entries = await readdir(shaDir, { withFileTypes: true });
    for (const entry of entries.slice(0, 30)) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(shaDir, entry.name);
      const info = await stat(fullPath);
      const ext = path.extname(entry.name).toLowerCase();
      items.push({
        id: `artifact:${entry.name}`,
        title: entry.name,
        relativePath: `artifacts/sha256/${entry.name}`,
        fullPath,
        category: IMAGE_MIME[ext] ? "image" : "artifact",
        size: info.size,
        updatedAt: info.mtime.toISOString(),
      });
    }
  } catch {
    // artifacts dir optional
  }

  return items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export async function applyWorkspaceGitHunk(
  workspaceDir: string,
  input: { relativePath: string; patch: string; action: "stage" | "revert" },
): Promise<{ ok: boolean; error?: string }> {
  resolveSafeWorkspacePath(workspaceDir, input.relativePath);
  if (!input.patch || typeof input.patch !== "string") {
    return { ok: false, error: "补丁内容为空" };
  }
  const args =
    input.action === "stage"
      ? ["apply", "--cached", "--whitespace=nowarn", "-"]
      : ["apply", "-R", "--whitespace=nowarn", "-"];
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd: workspaceDir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) => {
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `git apply exited ${code}` });
    });
    child.stdin?.write(input.patch, "utf8");
    child.stdin?.end();
  });
}
