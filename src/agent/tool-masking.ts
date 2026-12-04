// ============================================================
// 轻灵 — Plan 模式只读门禁与静态工具屏蔽（agent-runtime 层）
// 保持工具 Schema 冻结以保护 Prompt Cache 前缀，在执行前强拦截变更操作。
// ============================================================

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
  "env",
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

const PLAN_MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "patch",
  "patch_anchored",
  "multiedit",
  "apply_patch",
  "delete",
  "rm",
  "move",
  "rename",
  "mkdir",
]);

const PLAN_READONLY_COMPUTER_ACTIONS = new Set(["list_windows", "capture", "wait"]);

export function isBashCommandReadOnly(cmd: string): boolean {
  if (!cmd || typeof cmd !== "string") return false;
  if (SHELL_METACHAR_RE.test(cmd)) return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  const tokens = trimmed.split(/\s+/);
  const head = (tokens[0] ?? "").toLowerCase();
  if (!READONLY_HEAD_COMMANDS.has(head)) return false;

  if (head === "find" && /\s-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b/i.test(trimmed)) {
    return false;
  }
  if (head === "git") {
    const sub = (tokens[1] ?? "").toLowerCase();
    if (!READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
    if (sub === "branch" && /\s(-[dDmMcC]|--delete|--move|--copy)\b/.test(trimmed)) {
      return false;
    }
    if (sub === "tag" && /\s(-d|--delete|-f|--force|-a|-s)\b/.test(trimmed)) {
      return false;
    }
  }
  return true;
}

export function checkPlanModeToolGate(
  toolName: string,
  args: Record<string, unknown>,
  sessionMode: "agent" | "plan" = "agent",
): { allowed: boolean; reason?: string } {
  if (sessionMode !== "plan") return { allowed: true };

  if (PLAN_MUTATING_TOOLS.has(toolName)) {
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

  if (toolName === "bash") {
    const cmd = String(args.command ?? args.cmd ?? "");
    if (!isBashCommandReadOnly(cmd)) {
      return {
        allowed: false,
        reason: "PLAN_MODE_READONLY_BLOCKED: mutating or compound bash command is blocked in plan mode",
      };
    }
  }

  return { allowed: true };
}
