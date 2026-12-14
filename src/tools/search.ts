// ============================================================
// 轻灵 - search 工具
// 文件内容搜索（grep）和文件名搜索（glob）
// 优先使用 ripgrep，失败时降级到 Node 原生遍历（带智能忽略与 .gitignore 过滤）
// ============================================================

import { readdir, readFile, stat } from "fs/promises";
import { existsSync, Dirent } from "fs";
import { basename, join, relative } from "path";
import { spawn } from "child_process";
import { createInterface } from "node:readline";
import { ToolResult } from "../types.js";
import { getErrorMessage, toolError, toolSuccess } from "./error-utils.js";
import { getRuntimeRootsFromEnv, isWithinAllowedRoots, resolveToolPath } from "../runtime-paths.js";

const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024; // 2MB
/** Sprint 3: 默认更紧的结果预算，减少上下文膨胀 */
export const SEARCH_DEFAULT_LIMIT = 40;
export const SEARCH_MAX_LIMIT = 200;
/** 单行匹配展示上限（字符，含路径前缀后） */
export const SEARCH_MAX_LINE_CHARS = 240;

const DEFAULT_IGNORES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  "out",
  "target",
  ".qling",
  ".idea",
  ".vscode",
  "bin",
  "obj",
]);

export { searchTool } from "./manifest.js";

export async function runSearch(args: {
  pattern: string;
  path?: string;
  target?: string;
  file_glob?: string;
  context?: number;
  limit?: number;
}): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "").trim();
  if (!pattern) {
    return toolError("SEARCH_EMPTY_PATTERN", "pattern is required");
  }

  const roots = getRuntimeRootsFromEnv();
  const searchPath = args.path ?? roots.workspaceDir ?? roots.fileCacheDir;
  const target = args.target ?? "content";
  if (target !== "content" && target !== "files") {
    return toolError("SEARCH_INVALID_TARGET", `unsupported target: ${target}`);
  }
  const context = clamp(args.context ?? 0, 0, 10);
  // Sprint 3: tighter limit 40；单行过长截断，避免冲垮上下文
  const limit = clamp(args.limit ?? SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
  const absPath = resolveToolPath(searchPath, roots, "workspace");
  if (!isWithinAllowedRoots(absPath, roots)) {
    return toolError("SEARCH_OUTSIDE_ALLOWED_ROOT", `${absPath} is outside allowed roots`);
  }

  try {
    await stat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return toolError("SEARCH_PERMISSION_DENIED", `permission denied for ${searchPath}`);
    }
    return toolError("SEARCH_PATH_NOT_FOUND", `path not found: ${searchPath}`);
  }

  // 1. Try Ripgrep first
  const rgResult = await searchWithRipgrep(absPath, pattern, target, args.file_glob, context, limit);
  if (rgResult !== null) {
    return rgResult;
  }

  // 2. Try Git grep fallback
  const gitGrepResult = await searchWithGitGrep(absPath, pattern, target, args.file_glob, context, limit);
  if (gitGrepResult !== null) {
    return gitGrepResult;
  }

  // 3. Fallback to Node.js native search
  try {
    if (target === "files") {
      return await searchFilesNative(absPath, pattern, limit);
    }
    return await searchContentNative(absPath, pattern, args.file_glob, context, limit);
  } catch (err: unknown) {
    return toolError("SEARCH_FAILED", getErrorMessage(err));
  }
}

// rg separates file names with NUL; git --heading prints the path once.
function formatGrep(stdout: string, context: number, limit: number, gitRoot?: string, glob?: string): ToolResult {
  const matcher = glob ? globToRegExp(glob, process.platform === "win32" ? "i" : "") : null;
  const blocks: string[][] = [];
  let file = "";
  const recent: string[] = [];
  let previous = 0;
  let active: Array<{ until: number; block: string[] }> = [];
  let truncated = false;
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw) {
      if (gitRoot) file = "";
      continue;
    }
    if (gitRoot && !file) {
      file = join(gitRoot, raw);
      previous = 0;
      continue;
    }
    if (raw === "--") continue;
    const separator = gitRoot ? -1 : raw.indexOf("\0");
    const match = /^(\d+)([:-])(.*)$/.exec(raw.slice(separator + 1));
    if (!match || (!gitRoot && separator < 0)) continue;
    if (!gitRoot) {
      const path = raw.slice(0, separator);
      if (file !== path) previous = 0;
      file = path;
    }
    if (!file || (matcher && !matcher.test(basename(file)))) continue;
    const line = Number(match[1]);
    if (!previous || line !== previous + 1) {
      recent.length = 0;
      active = [];
    }
    previous = line;
    const content = match[3];
    const plain = truncateSearchLine(`    ${line}: ${content}`);
    if (context) {
      active = active.filter(item => item.until >= line);
      for (const item of active) item.block.push(plain);
    }
    if (match[2] === ":") {
      if (blocks.length >= limit) truncated = true;
      else if (!context) blocks.push([truncateSearchLine(`${file}:${line}:${content}`)]);
      else {
        const block = [`${file}:${line}:`, ...recent, truncateSearchLine(`  > ${line}: ${content}`)];
        blocks.push(block);
        active.push({ block, until: line + context });
      }
    }
    if (truncated && !active.length) break;
    if (context) {
      recent.push(plain);
      if (recent.length > context) recent.shift();
    }
  }
  if (!blocks.length) return toolSuccess("No matches found.");
  const suffix = truncated ? `\n... (truncated at ${limit} results)` : "";
  return toolSuccess(`${blocks.length}${truncated ? "+" : ""} match(es):\n${blocks.flat().join("\n")}${suffix}`);
}

async function searchWithRipgrep(
  absPath: string,
  pattern: string,
  target: string,
  fileGlob: string | undefined,
  context: number,
  limit: number
): Promise<ToolResult | null> {
  let args = ["--color=never"];

  // Add default ignores explicitly to rg
  for (const folder of DEFAULT_IGNORES) {
    args.push("--glob", `!**/${folder}/**`);
  }

  // Add .gitignore explicitly if it exists
  const gitignorePath = join(absPath, ".gitignore");
  if (existsSync(gitignorePath)) {
    args.push("--ignore-file", gitignorePath);
  }

  if (target === "files") {
    args.push("--files");
    if (fileGlob) {
      args.push("--glob", fileGlob);
    }
  } else {
    args.push("--line-number", "--with-filename", "--null");
    if (context > 0) {
      args.push("-C", String(context));
    }
    if (fileGlob) {
      args.push("--glob", fileGlob);
    }
    args.push("-e", pattern);
  }
  args.push(absPath);

  const child = spawn("rg", args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const exit = new Promise<number | null>(done => {
    child.once("error", () => done(null));
    child.once("close", done);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const matches: string[] = [];
  const matcher = target === "files" ? globToRegExp(pattern, process.platform === "win32" ? "i" : "") : null;
  try {
    let count = 0, remaining = 0, sawLine = false;
    for await (const line of lines) {
      if (!line) continue;
      sawLine = true;
      if (matcher) {
        if (!matcher.test(basename(line))) continue;
        matches.push(line);
        if (matches.length > limit) break;
      } else {
        const nul = line.indexOf("\0");
        if (nul < 0) continue;
        const prefix = /^\d+([:-])/.exec(line.slice(nul + 1));
        if (!prefix) continue;
        // Preserve path and line number; formatGrep applies the final display cap.
        matches.push(line.slice(0, nul + prefix[0].length + SEARCH_MAX_LINE_CHARS + 2));
        if (count >= limit && remaining > 0) remaining--;
        if (prefix[1] === ":" && ++count === limit) remaining = context;
        if (count > limit && !remaining) break;
      }
    }
    const truncated = matcher ? matches.length > limit : count > limit;
    if (truncated) child.kill();
    const code = await exit;
    if (!truncated && code !== 0 && code !== 1) return null;
    if (!matcher) return formatGrep(matches.join("\n"), context, limit);
    if (!matches.length) return toolSuccess(sawLine ? "No files found matching pattern." : "No matches found.");
    const suffix = truncated ? `\n... (truncated at ${limit} results)` : "";
    return toolSuccess(`Found ${truncated ? limit + "+" : matches.length} file(s):\n${matches.slice(0, limit).join("\n")}${suffix}`);
  } finally {
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

async function loadGitignores(absPath: string): Promise<((p: string) => boolean)[]> {
  const gitignorePath = join(absPath, ".gitignore");
  if (!existsSync(gitignorePath)) return [];
  try {
    const content = await readFile(gitignorePath, "utf-8");
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    return lines.map((line) => {
      let regexStr = line
        .replace(/\./g, "\\.")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
      if (line.endsWith("/")) {
        regexStr = regexStr + ".*";
      } else {
        regexStr = regexStr + "($|/.*)";
      }
      if (!line.startsWith("/")) {
        regexStr = "(^|/)" + regexStr;
      } else {
        regexStr = "^" + regexStr.slice(1);
      }
      try {
        const regex = new RegExp(regexStr);
        return (p: string) => regex.test(p);
      } catch {
        return () => false;
      }
    });
  } catch {
    return [];
  }
}

async function searchWithGitGrep(
  absPath: string,
  pattern: string,
  target: string,
  fileGlob: string | undefined,
  context: number,
  limit: number,
  signal?: AbortSignal
): Promise<ToolResult | null> {
  const flags = process.platform === "win32" ? "i" : "";
  if (signal?.aborted) return null;
  if (target === "files") {
    const child = spawn("git", ["ls-files", "."], {
      cwd: absPath,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const exit = new Promise<number | null>((done) => {
      child.once("error", () => done(null));
      child.once("close", done);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const onAbort = () => {
      lines.close();
      child.stdout?.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const matcher = globToRegExp(pattern, flags);
    const fileMatcher = fileGlob ? globToRegExp(fileGlob, flags) : null;
    const matched: string[] = [];
    try {
      for await (const rawLine of lines) {
        if (signal?.aborted) break;
        const line = rawLine.trim();
        if (!line) continue;
        const absFile = join(absPath, line);
        const base = basename(absFile);
        if (fileMatcher && !fileMatcher.test(base)) continue;
        if (!matcher.test(base)) continue;
        matched.push(absFile);
        if (matched.length > limit) break;
      }
      const truncated = matched.length > limit;
      if (truncated) {
        lines.close();
        child.stdout?.destroy();
        child.kill();
      }
      const code = await exit;
      if (!truncated && code !== 0 && code !== 1) return null;
      if (matched.length === 0) {
        return toolSuccess("No files found matching pattern.");
      }
      const sliced = matched.slice(0, limit);
      const suffix = truncated ? `\n... (truncated at ${limit} results)` : "";
      return toolSuccess(`Found ${truncated ? `${limit}+` : sliced.length} file(s):\n${sliced.join("\n")}${suffix}`);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      lines.close();
      child.stdout?.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }

  const args = ["-c", "core.quotePath=false", "grep", "--heading", "--break", "-n", "-I", "--no-color"];
  if (context > 0) {
    args.push("-C", String(context));
  }
  args.push("-e", pattern);
  if (fileGlob) {
    args.push("--", `:(glob)**/${fileGlob}`, `:(glob)${fileGlob}`);
  }

  const child = spawn("git", args, {
    cwd: absPath,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exit = new Promise<number | null>((done) => {
    child.once("error", () => done(null));
    child.once("close", done);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const onAbort = () => {
    lines.close();
    child.stdout?.destroy();
    if (child.exitCode === null && !child.killed) child.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const fileMatcher = fileGlob ? globToRegExp(fileGlob, flags) : null;
  const collected: string[] = [];
  try {
    let currentFile = "";
    let currentFileAllowed = true;
    let count = 0;
    let remaining = 0;
    for await (const rawLine of lines) {
      if (signal?.aborted) break;
      if (!rawLine) {
        if (currentFile && currentFileAllowed) collected.push("");
        currentFile = "";
        currentFileAllowed = true;
        continue;
      }
      if (!currentFile) {
        currentFile = rawLine;
        currentFileAllowed = !fileMatcher || fileMatcher.test(basename(join(absPath, currentFile)));
        if (currentFileAllowed) collected.push(rawLine);
        continue;
      }
      if (!currentFileAllowed) continue;
      if (rawLine === "--") {
        collected.push("--");
        continue;
      }
      const prefix = /^\d+([:-])/.exec(rawLine);
      if (!prefix) continue;
      collected.push(rawLine.slice(0, prefix[0].length + SEARCH_MAX_LINE_CHARS + 2));
      if (count >= limit && remaining > 0) remaining--;
      if (prefix[1] === ":" && ++count === limit) remaining = context;
      if (count > limit && !remaining) break;
    }
    const truncated = count > limit;
    if (truncated) {
      lines.close();
      child.stdout?.destroy();
      child.kill();
    }
    const code = await exit;
    if (!truncated && code !== 0 && code !== 1) return null;
    return formatGrep(collected.join("\n"), context, limit, absPath, fileGlob);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    lines.close();
    child.stdout?.destroy();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

async function searchFilesNative(absPath: string, pattern: string, limit: number): Promise<ToolResult> {
  const flags = process.platform === "win32" ? "i" : "";
  const matcher = globToRegExp(pattern, flags);
  const matched: string[] = [];
  let truncated = false;
  let budgetExceeded = false;

  try {
    await walkFiles(absPath, async (filePath) => {
      if (!matcher.test(basename(filePath))) {
        return true;
      }
      matched.push(filePath);
      if (matched.length >= limit) {
        truncated = true;
        return false;
      }
      return true;
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "TRAVERSAL_BUDGET_EXCEEDED") {
      budgetExceeded = true;
    } else {
      throw err;
    }
  }

  if (matched.length === 0) {
    if (budgetExceeded) {
      return toolSuccess("No files found matching pattern. (Warning: Traversal budget of 10,000 files was exceeded)");
    }
    return toolSuccess("No files found matching pattern.");
  }

  const suffix = (truncated ? `\n... (truncated at ${limit} results)` : "") +
                 (budgetExceeded ? `\n⚠️ Warning: Search traversal budget of 10,000 files was exceeded. Results may be incomplete.` : "");
  return toolSuccess(
    `Found ${truncated ? `${limit}+` : matched.length} file(s):\n${matched.join("\n")}${suffix}`
  );
}

async function searchContentNative(
  absPath: string,
  pattern: string,
  fileGlob: string | undefined,
  context: number,
  limit: number
): Promise<ToolResult> {
  const flags = process.platform === "win32" ? "i" : "";
  const contentRegex = buildRegex(pattern, flags);
  const fileMatcher = fileGlob ? globToRegExp(fileGlob, flags) : null;
  const outputs: string[] = [];
  let matches = 0;
  let truncated = false;
  let budgetExceeded = false;

  try {
    const mayMatch = new RegExp(contentRegex.source, flags + "m");
    const batch: string[] = [];
    const flush = async () => {
      const results = await Promise.all(batch.splice(0).map(async filePath => {
        try {
          if ((await stat(filePath)).size > MAX_SEARCH_FILE_BYTES) return;
          const text = await readFile(filePath, "utf-8");
          return { filePath, text };
        } catch { return; }
      }));
      for (const result of results) {
        if (!result || !mayMatch.test(result.text)) continue;
        const lines = result.text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (!contentRegex.test(lines[i])) continue;
          outputs.push(formatMatch(result.filePath, lines, i, context));
          if (++matches >= limit) {
            truncated = true;
            return false;
          }
        }
      }
      return true;
    };
    try {
      await walkFiles(absPath, async filePath => {
        if (!fileMatcher || fileMatcher.test(basename(filePath))) batch.push(filePath);
        return batch.length < 16 || flush();
      });
    } finally {
      if (batch.length) await flush();
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "TRAVERSAL_BUDGET_EXCEEDED") {
      budgetExceeded = true;
    } else {
      throw err;
    }
  }

  if (matches === 0) {
    if (budgetExceeded) {
      return toolSuccess("No matches found. (Warning: Traversal budget of 10,000 files was exceeded)");
    }
    return toolSuccess("No matches found.");
  }

  const suffix = (truncated ? `\n... (truncated at ${limit} results)` : "") +
                 (budgetExceeded ? `\n⚠️ Warning: Search traversal budget of 10,000 files was exceeded. Results may be incomplete.` : "");
  return toolSuccess(`${truncated ? `${limit}+` : matches} match(es):\n${outputs.join("\n")}${suffix}`);
}

function formatMatch(filePath: string, lines: string[], matchIndex: number, context: number): string {
  if (context <= 0) {
    return truncateSearchLine(`${filePath}:${matchIndex + 1}:${lines[matchIndex]}`);
  }

  const start = Math.max(0, matchIndex - context);
  const end = Math.min(lines.length - 1, matchIndex + context);
  const block: string[] = [`${filePath}:${matchIndex + 1}:`];
  for (let i = start; i <= end; i++) {
    const marker = i === matchIndex ? ">" : " ";
    block.push(truncateSearchLine(`  ${marker} ${i + 1}: ${lines[i]}`));
  }
  return block.join("\n");
}

async function walkFiles(
  rootPath: string,
  onFile: (filePath: string) => Promise<boolean>
): Promise<void> {
  const rootStat = await stat(rootPath);
  if (rootStat.isFile()) {
    await onFile(rootPath);
    return;
  }
  if (!rootStat.isDirectory()) return;

  const gitignores = await loadGitignores(rootPath);

  const stack: string[] = [rootPath];
  let visitCount = 0;
  const TRAVERSAL_BUDGET = 10000;

  while (stack.length > 0) {
    const current = stack.pop()!;
    visitCount++;
    if (visitCount > TRAVERSAL_BUDGET) {
      throw new Error("TRAVERSAL_BUDGET_EXCEEDED");
    }

    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      const nameLower = entry.name.toLowerCase();

      // Check default ignores
      if (DEFAULT_IGNORES.has(nameLower)) {
        continue;
      }

      const fullPath = join(current, entry.name);
      const relativePath = relative(rootPath, fullPath).replace(/\\/g, "/");

      // Check gitignore matches
      if (gitignores.some((fn) => fn(relativePath))) {
        continue;
      }

      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      visitCount++;
      if (visitCount > TRAVERSAL_BUDGET) {
        throw new Error("TRAVERSAL_BUDGET_EXCEEDED");
      }

      const shouldContinue = await onFile(fullPath);
      if (!shouldContinue) return;
    }
  }
}

function globToRegExp(glob: string, flags = ""): RegExp {
  let pattern = "^";
  for (const ch of glob) {
    if (ch === "*") {
      pattern += ".*";
      continue;
    }
    if (ch === "?") {
      pattern += ".";
      continue;
    }
    pattern += escapeRegExp(ch);
  }
  pattern += "$";
  return new RegExp(pattern, flags);
}

function buildRegex(pattern: string, flags = ""): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (err) {
    const msg = getErrorMessage(err);
    throw new Error(`[SEARCH_INVALID_REGEX] invalid regex pattern: ${msg}`);
  }
}

function escapeRegExp(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Truncate long match lines so search results stay harness-friendly. */
export function truncateSearchLine(line: string, maxChars = SEARCH_MAX_LINE_CHARS): string {
  const text = String(line ?? "");
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
