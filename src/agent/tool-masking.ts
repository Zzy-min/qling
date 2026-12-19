// ============================================================
// 轻灵 — Plan 模式只读门禁与静态工具屏蔽（agent-runtime 层）
// 保持工具 Schema 冻结以保护 Prompt Cache 前缀，在执行前强拦截变更操作。
// ============================================================

import path from "node:path";
import { isPlanObservation } from "../guard/plan-tools.js";
import { commandBasename } from "../guard/shell-split.js";

export interface BashReadOnlyContext {
  platform?: NodeJS.Platform;
  cwd?: string;
}

const SHELL_METACHAR_RE = /[;&|`<>()\r\n\0]|\$\(|\$\{/;

const READONLY_HEAD_COMMANDS = new Set([
  "ls",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "find",
  "git",
  "which",
  "where",
  "stat",
  "file",
  "uname",
  "whoami",
  "date",
  "echo",
  "printenv",
  "tree",
  "du",
  "df",
  "ps",
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "describe",
  "tag",
  "ls-files",
  "grep",
  "blame",
  "shortlog",
]);

const READONLY_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
  "--points-at",
  "--sort",
  "--format",
  "--color",
  "--no-color",
  "--abbrev",
  "--column",
  "--no-column",
]);

const GIT_BRANCH_QUERY_FLAGS = new Set(["-l", "--list", "--contains", "--points-at", "--merged", "--no-merged"]);
const READONLY_GIT_TAG_FLAGS = new Set([
  "-l",
  "--list",
  "-n",
  "--sort",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--format",
  "--column",
  "--no-column",
  "--ignore-case",
  "-i",
  "--color",
  "--no-color",
  "--omit-empty",
]);
const GIT_TAG_QUERY_FLAGS = new Set(["-l", "--list", "--contains", "--no-contains", "--points-at", "--merged", "--no-merged"]);

const PLAN_READONLY_COMPUTER_ACTIONS = new Set(["list_windows", "capture", "wait"]);

function isExternalWindowsAbsolutePath(target: string, cwd?: string): boolean {
  if (!path.win32.isAbsolute(target)) return false;
  if (!cwd) return true;
  const relative = path.win32.relative(path.win32.resolve(cwd), path.win32.resolve(target));
  return relative === ".." ||
    relative.startsWith(`..${path.win32.sep}`) ||
    path.win32.isAbsolute(relative);
}

export function isBashCommandReadOnly(cmd: string, context: BashReadOnlyContext = {}): boolean {
  if (!cmd || typeof cmd !== "string") return false;
  if (SHELL_METACHAR_RE.test(cmd)) return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  const tokens = trimmed.split(/\s+/);
  const rawHead = tokens[0] ?? "";
  let head = rawHead.toLowerCase();
  let allowWindowsHeadPath = false;
  if (context.platform === "win32") {
    // cmd.exe searches the current directory before PATH for a bare name.
    // Plan Mode therefore requires an absolute executable outside the cwd.
    if (!rawHead || !/[\\/]/.test(rawHead) || !isExternalWindowsAbsolutePath(rawHead, context.cwd)) {
      return false;
    }
    head = commandBasename(rawHead);
    allowWindowsHeadPath = true;
  }
  if (!READONLY_HEAD_COMMANDS.has(head)) return false;

  if (tokens.some((t, index) =>
    !(allowWindowsHeadPath && index === 0) &&
    (/[\\$^%]/.test(t) || (/['"]/.test(t) && !/^'[^'"]+'$/.test(t)))
  )) return false;
  const args = tokens.slice(1).map(t => t.replace(/^'|'$/g, ""));
  if (head === "date") return args.length === 0;
  if (head === "find") return args.every(t => !t.startsWith("-") ||
    /^-(?:name|iname|path|ipath|type|maxdepth|mindepth|print0?|size|mtime|empty)$/.test(t));
  if (head === "rg") return args.every(t => !t.startsWith("-") ||
    /^(?:-[niwslFHhvgm]+|--(?:files|hidden|line-number|ignore-case|fixed-strings|glob|type))$/.test(t));
  if (head === "git") {
    const sub = (tokens[1] ?? "").toLowerCase();
    if (!READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
    const rest = args.slice(1);
    if (
      rest.some(
        (tok) =>
          /^-[^-]*[oO]/.test(tok) ||
          /^--(?:out|open-f|ext-d|textc)/.test(tok)
      )
    ) {
      return false;
    }
    if (sub === "branch") {
      if (/\s(-[dDmMcCfu]|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream|--edit-description|--track|--no-track)\b/.test(trimmed)) {
        return false;
      }
      let hasQueryFlag = false;
      let hasPositional = false;
      for (const tok of rest) {
        if (tok.startsWith("-")) {
          const flagName = tok.split("=")[0] ?? tok;
          if (!READONLY_GIT_BRANCH_FLAGS.has(flagName)) return false;
          if (GIT_BRANCH_QUERY_FLAGS.has(flagName)) hasQueryFlag = true;
        } else {
          hasPositional = true;
        }
      }
      if (hasPositional && !hasQueryFlag) return false;
    }
    if (sub === "tag") {
      if (/\s(-[dfasumF]|--delete|--force|--annotate|--sign)\b/.test(trimmed)) {
        return false;
      }
      let hasQueryFlag = false;
      let hasPositional = false;
      for (const tok of rest) {
        if (tok.startsWith("-")) {
          const flagName = tok.split("=")[0] ?? tok;
          if (!READONLY_GIT_TAG_FLAGS.has(flagName)) return false;
          if (GIT_TAG_QUERY_FLAGS.has(flagName)) hasQueryFlag = true;
        } else {
          hasPositional = true;
        }
      }
      if (hasPositional && !hasQueryFlag) return false;
    }
  }
  return true;
}

export function checkPlanModeToolGate(
  toolName: string,
  args: Record<string, unknown>,
  sessionMode: "agent" | "plan" = "agent",
  declaredReadOnly = false,
  bashContext: BashReadOnlyContext = {},
): { allowed: boolean; reason?: string } {
  if (sessionMode !== "plan") return { allowed: true };

  if (toolName !== "bash" && !isPlanObservation(toolName, declaredReadOnly)) {
    return {
      allowed: false,
      reason: `PLAN_MODE_READONLY_BLOCKED: tool '${toolName}' is blocked in plan mode`,
    };
  }

  if (toolName === "computer_use") {
    const action = String(args.action ?? "").trim().toLowerCase();
    if (!PLAN_READONLY_COMPUTER_ACTIONS.has(action)) {
      return {
        allowed: false,
        reason: `PLAN_MODE_READONLY_BLOCKED: computer_use action '${action || "unknown"}' is blocked in plan mode`,
      };
    }
  }

  if (toolName === "url_fetch") {
    const method = String(args.method ?? "GET").trim().toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return {
        allowed: false,
        reason: `PLAN_MODE_READONLY_BLOCKED: url_fetch method '${method}' is blocked in plan mode`,
      };
    }
  }

  if (toolName === "bash") {
    const cmd = String(args.command ?? args.cmd ?? "");
    if (!isBashCommandReadOnly(cmd, bashContext)) {
      return {
        allowed: false,
        reason: "PLAN_MODE_READONLY_BLOCKED: mutating or compound bash command is blocked in plan mode",
      };
    }
  }

  return { allowed: true };
}
