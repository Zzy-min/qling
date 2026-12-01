import { AsyncLocalStorage } from "async_hooks";
import { existsSync } from "fs";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "fs/promises";
import { dirname, join, normalize, relative, resolve, sep } from "path";
import { resolveQlingHome } from "../guard/workspace-trust.js";
import { clearSkillCache } from "./registry.js";
import { formatSkillScanBlockMessage, scanSkillContent } from "./security-scan.js";

export type SkillManageAction = "create" | "patch" | "edit" | "write_file";

export interface SkillManageArgs {
  action: SkillManageAction;
  name: string;
  content?: string;
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
  file_path?: string;
  description?: string;
}

export interface SkillManageOptions {
  homeDir?: string;
  searchDirs?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface SkillManageResult {
  ok: boolean;
  action: SkillManageAction;
  name: string;
  path?: string;
  message: string;
  code?: string;
}

const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ALLOWED_SUPPORT_PREFIXES = ["references/", "templates/", "scripts/"] as const;

const reviewReadStorage = new AsyncLocalStorage<Set<string>>();

function normalizeReadKey(filePath: string): string {
  return resolve(filePath).replace(/\\/g, "/").toLowerCase();
}

export function runWithSkillReviewContext<T>(fn: () => Promise<T>): Promise<T> {
  return reviewReadStorage.run(new Set<string>(), fn);
}

export function isInSkillReviewContext(): boolean {
  return reviewReadStorage.getStore() !== undefined;
}

export function markSkillReadInReview(filePath: string): void {
  const store = reviewReadStorage.getStore();
  if (!store || !filePath) return;
  store.add(normalizeReadKey(filePath));
}

export function hasSkillReadInReview(filePath: string): boolean {
  const store = reviewReadStorage.getStore();
  if (!store) return true;
  return store.has(normalizeReadKey(filePath));
}

async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, "utf-8");
  try {
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function getUserSkillsRoot(options?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const home = options?.homeDir
    ? resolve(options.homeDir)
    : resolveQlingHome(options?.env ?? process.env);
  return join(home, ".qling", "skills");
}

function findExistingSkillFile(name: string, dirs: string[]): string | null {
  for (const dir of dirs) {
    const candidates = [
      join(dir, name, "SKILL.md"),
      join(dir, name, "index.md"),
      join(dir, `${name}.md`),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return resolve(candidate);
    }
  }
  return null;
}

function resolveSupportSubpath(skillDir: string, rawSubpath: string): string | null {
  const cleaned = String(rawSubpath ?? "").trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\0")) return null;
  if (!ALLOWED_SUPPORT_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) {
    return null;
  }
  const normalized = normalize(cleaned).replace(/\\/g, "/");
  if (normalized.startsWith("..") || normalized.includes("/../")) return null;
  const target = resolve(skillDir, normalized);
  const root = resolve(skillDir);
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}

/**
 * Resolve a support-file path against the *physical* skill root.
 *
 * A lexical `path.resolve` check is not enough: `references/` may be a symlink pointing outside the
 * skill directory, and `atomicWriteText` would follow it. Symlinks are resolved for the skill root,
 * for the deepest existing ancestor of the destination, and for the destination itself, so a write
 * can only ever land inside the canonical skill directory.
 */
async function resolvePhysicalSupportSubpath(
  skillDir: string,
  rawSubpath: string,
): Promise<{ ok: true; target: string } | { ok: false; reason: string }> {
  const lexical = resolveSupportSubpath(skillDir, rawSubpath);
  if (!lexical) return { ok: false, reason: "非法技能子路径" };

  let physicalRoot: string;
  try {
    physicalRoot = await realpath(resolve(skillDir));
  } catch {
    // The skill dir may not exist yet; anchor on its nearest existing ancestor.
    const anchor = await deepestExistingAncestor(resolve(skillDir));
    physicalRoot = anchor ? await realpath(anchor).catch(() => anchor) : resolve(skillDir);
  }

  const insideRoot = (candidate: string): boolean =>
    candidate === physicalRoot || candidate.startsWith(physicalRoot + sep);

  // Check the parent that will actually receive the file, then the destination if it exists.
  const parent = dirname(lexical);
  const existingParent = await deepestExistingAncestor(parent);
  if (existingParent) {
    const realParent = await realpath(existingParent).catch(() => existingParent);
    if (!insideRoot(realParent) && !(physicalRoot + sep).startsWith(realParent + sep)) {
      return { ok: false, reason: "技能支持文件路径经由符号链接逃逸到技能目录之外" };
    }
    // Resolve the remaining (not yet existing) segments relative to the real parent.
    const remainder = relative(existingParent, lexical).replace(/\\/g, "/");
    const projected = remainder ? resolve(realParent, remainder) : realParent;
    if (!insideRoot(projected)) {
      return { ok: false, reason: "技能支持文件路径经由符号链接逃逸到技能目录之外" };
    }
    return { ok: true, target: projected };
  }

  return { ok: true, target: lexical };
}

async function deepestExistingAncestor(start: string): Promise<string | null> {
  let current = resolve(start);
  for (; ;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function ensureSkillFrontmatter(name: string, content: string, description?: string): string {
  const trimmed = content.trimStart();
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return content;
  }
  const desc = (description || `Skill for ${name}`).replace(/\r?\n/g, " ").trim();
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${content}`;
}

export async function manageSkill(
  args: SkillManageArgs,
  options: SkillManageOptions = {},
): Promise<SkillManageResult> {
  const action = args.action;
  const name = String(args.name ?? "").trim();
  if (!VALID_SKILL_NAME_RE.test(name)) {
    return {
      ok: false,
      action,
      name,
      code: "SKILL_INVALID_NAME",
      message: `Invalid skill name "${name}". Use 1-64 alphanumeric, '-' or '_' characters.`,
    };
  }

  const userSkillsRoot = getUserSkillsRoot(options);
  const searchDirs = options.searchDirs?.length ? options.searchDirs : [userSkillsRoot];

  if (action === "create") {
    const rawContent = String(args.content ?? "");
    if (!rawContent.trim()) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_EMPTY_CONTENT",
        message: "content is required for action='create'.",
      };
    }
    const existing = findExistingSkillFile(name, [userSkillsRoot]);
    if (existing) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_ALREADY_EXISTS",
        message: `Skill "${name}" already exists at ${existing}. Use action='patch' or 'edit' after reading it.`,
      };
    }
    const finalContent = ensureSkillFrontmatter(name, rawContent, args.description);
    const scan = scanSkillContent(finalContent);
    if (!scan.ok) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_SECURITY_BLOCKED",
        message: formatSkillScanBlockMessage(name, scan),
      };
    }
    const targetPath = join(userSkillsRoot, name, "SKILL.md");
    await atomicWriteText(targetPath, finalContent);
    clearSkillCache();
    return {
      ok: true,
      action,
      name,
      path: targetPath,
      message: `Created skill "${name}" at ${targetPath}.`,
    };
  }

  if (action === "patch" || action === "edit") {
    const existing = findExistingSkillFile(name, searchDirs);
    if (!existing) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_NOT_FOUND",
        message: `Skill "${name}" not found. Use action='create' to create a new skill.`,
      };
    }
    if (isInSkillReviewContext() && !hasSkillReadInReview(existing)) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_READ_BEFORE_WRITE",
        message: `Read-before-write guard: call skill(name="${name}") or read(path="${existing}") during this review before modifying it.`,
      };
    }

    let nextContent: string;
    if (action === "patch") {
      const oldStr = args.old_string ?? "";
      const newStr = args.new_string ?? "";
      if (!oldStr) {
        return {
          ok: false,
          action,
          name,
          code: "SKILL_INVALID_PATCH",
          message: "old_string is required for action='patch'.",
        };
      }
      const current = await readFile(existing, "utf-8");
      if (!current.includes(oldStr)) {
        return {
          ok: false,
          action,
          name,
          code: "SKILL_PATCH_NOT_FOUND",
          message: `old_string was not found in ${existing}.`,
        };
      }
      if (args.replace_all) {
        nextContent = current.split(oldStr).join(newStr);
      } else {
        const firstIdx = current.indexOf(oldStr);
        const secondIdx = current.indexOf(oldStr, firstIdx + oldStr.length);
        if (secondIdx !== -1) {
          return {
            ok: false,
            action,
            name,
            code: "SKILL_PATCH_AMBIGUOUS",
            message: `old_string matched multiple locations in ${existing}. Provide more context or set replace_all=true.`,
          };
        }
        nextContent = current.slice(0, firstIdx) + newStr + current.slice(firstIdx + oldStr.length);
      }
    } else {
      const rawContent = String(args.content ?? "");
      if (!rawContent.trim()) {
        return {
          ok: false,
          action,
          name,
          code: "SKILL_EMPTY_CONTENT",
          message: "content is required for action='edit'.",
        };
      }
      nextContent = rawContent;
    }

    const scan = scanSkillContent(nextContent);
    if (!scan.ok) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_SECURITY_BLOCKED",
        message: formatSkillScanBlockMessage(name, scan),
      };
    }

    // If the matched skill lives outside user/workspace (e.g. bundled read-only), copy-on-write to user skills dir.
    const inUserOrWorkspace = searchDirs
      .filter((d) => !d.endsWith(`${sep}node_modules`) && existsSync(d))
      .some((d) => resolve(existing).startsWith(resolve(d) + sep));
    const targetPath = inUserOrWorkspace ? existing : join(userSkillsRoot, name, "SKILL.md");

    await atomicWriteText(targetPath, nextContent);
    clearSkillCache();
    return {
      ok: true,
      action,
      name,
      path: targetPath,
      message: `${action === "patch" ? "Patched" : "Updated"} skill "${name}" at ${targetPath}.`,
    };
  }

  if (action === "write_file") {
    const filePath = String(args.file_path ?? "").trim();
    const rawContent = String(args.content ?? "");
    if (!filePath) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_MISSING_FILE_PATH",
        message: "file_path is required for action='write_file' (must start with references/, templates/, or scripts/).",
      };
    }
    const existingSkill = findExistingSkillFile(name, searchDirs);
    const skillDir = existingSkill ? dirname(existingSkill) : join(userSkillsRoot, name);
    const supportPath = await resolvePhysicalSupportSubpath(skillDir, filePath);
    if (!supportPath.ok) {
      return {
        ok: false,
        action,
        name,
        code: supportPath.reason.includes("符号链接") ? "SKILL_PATH_ESCAPE" : "SKILL_INVALID_SUBPATH",
        message: supportPath.reason.includes("符号链接")
          ? supportPath.reason
          : `Invalid file_path "${filePath}". Must start with references/, templates/, or scripts/ without '..'.`,
      };
    }
    const targetPath = supportPath.target;
    if (existsSync(targetPath) && isInSkillReviewContext() && !hasSkillReadInReview(targetPath)) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_READ_BEFORE_WRITE",
        message: `Read-before-write guard: read "${targetPath}" during this review before overwriting it.`,
      };
    }
    const scan = scanSkillContent(rawContent);
    if (!scan.ok) {
      return {
        ok: false,
        action,
        name,
        code: "SKILL_SECURITY_BLOCKED",
        message: formatSkillScanBlockMessage(name, scan),
      };
    }
    await atomicWriteText(targetPath, rawContent);
    clearSkillCache();
    return {
      ok: true,
      action,
      name,
      path: targetPath,
      message: `Wrote support file "${filePath}" for skill "${name}" at ${targetPath}.`,
    };
  }

  return {
    ok: false,
    action,
    name,
    code: "SKILL_INVALID_ACTION",
    message: `Unsupported action "${String(action)}". Use create | patch | edit | write_file.`,
  };
}
