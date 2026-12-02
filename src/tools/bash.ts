// ============================================================
// 轻灵 - bash 工具 v3
// - exec → spawn（非阻塞父进程）
// - 超时自动 kill
// - stdout/stderr 正确路由（避免 NotADirectoryError）
// ============================================================

import { spawn, execFileSync } from "child_process";
import { stat } from "fs/promises";
import { ToolDefinition, ToolResult } from "../types.js";
import { toolError, toolSuccess } from "./error-utils.js";
import { getRuntimeExecutionIdentity, getRuntimeRootsFromEnv, resolveToolPath } from "../runtime-paths.js";
import { KillSwitchController } from "../guard/kill-switch.js";
import { resolveSandboxDriver } from "../guard/sandbox-driver.js";
import { IsolatedSandboxRuntime, type PreparedSandboxLaunch } from "../guard/sandbox-runtime.js";

const MAX_COMMAND_LENGTH = 5000;
const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB per stream

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT_DECODER = new TextDecoder("utf-8");
let cachedGb18030Decoder: TextDecoder | null | undefined;

function getGb18030Decoder(): TextDecoder | null {
  if (cachedGb18030Decoder !== undefined) return cachedGb18030Decoder;
  try {
    cachedGb18030Decoder = new TextDecoder("gb18030");
  } catch {
    cachedGb18030Decoder = null;
  }
  return cachedGb18030Decoder;
}

/**
 * Decode raw shell stdout/stderr bytes without corrupting Windows CP936/GB18030 diagnostics.
 * Validates strict UTF-8 first (handling trailing multi-byte splits when truncated at cap),
 * and falls back to GB18030 on win32 when legacy console tools emit local ANSI/OEM bytes.
 */
export function decodeShellOutput(
  buf: Buffer,
  options: { platform?: NodeJS.Platform; truncated?: boolean } = {}
): string {
  if (buf.byteLength === 0) return "";
  const platform = options.platform ?? process.platform;
  try {
    return UTF8_FATAL_DECODER.decode(buf);
  } catch {
    if (options.truncated && buf.byteLength > 4) {
      for (let trim = 1; trim <= 3; trim++) {
        try {
          return UTF8_FATAL_DECODER.decode(buf.subarray(0, buf.byteLength - trim));
        } catch {
          // keep probing trailing incomplete UTF-8 sequence
        }
      }
    }
    if (platform === "win32") {
      const gbDecoder = getGb18030Decoder();
      if (gbDecoder) return gbDecoder.decode(buf);
    }
    return UTF8_LENIENT_DECODER.decode(buf);
  }
}

export function resolveBashLaunch(input: {
  platform: NodeJS.Platform;
  runtime: string | undefined;
  command: string;
  cwd: string;
}): { shell: string; shellArgs: string[] } {
  if (input.platform === "win32" && input.runtime === "wsl") {
    const match = input.cwd.match(/^([A-Za-z]):[\\/](.*)$/);
    const wslCwd = match
      ? `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, "/")}`
      : input.cwd.replace(/\\/g, "/");
    return { shell: "wsl.exe", shellArgs: ["--cd", wslCwd, "sh", "-lc", input.command] };
  }
  return input.platform === "win32"
    ? { shell: "cmd.exe", shellArgs: ["/c", input.command] }
    : { shell: "/bin/sh", shellArgs: ["-c", input.command] };
}

export const bashTool: ToolDefinition = {
  name: "bash",
  description:
    "Execute shell commands (git, npm, file ops). Do not run opencli unless the user explicitly asked for it. Web search uses deepseek_search, not the shell.",
  longDescription: `执行 shell 命令的万能工具。**Linux**: 通过 /bin/sh 执行。**Windows**: 通过 cmd.exe 执行（而非 PowerShell）。
**重要 - Windows 用户**：Windows 上请使用标准的 cmd.exe 命令（dir, type, copy, del 等），不要使用 PowerShell 独有语法（Invoke-WebRequest 等）。cmd.exe 不支持 PowerShell cmdlet。
**Linux 用户**：通过 /bin/sh 执行标准 POSIX 命令。

**使用场景**:
- git 操作（git add, git commit, git push）
- npm/node 命令（npm install, node scripts）
- 文件操作（ls, cp, mv, mkdir）
- 进程管理（ps, kill, pgrep）
- 网络工具（curl, wget, ping）。网页搜索用 deepseek_search，不要用 curl 或 opencli 代替
- 编译构建（make, gcc, cargo）

**注意事项**:
- rm -rf 等危险操作会被 Hook 拦截并要求确认
- Windows 下需要通过 cmd.exe /c 执行
- 长时间运行的命令建议设置 timeout
- 仅当用户明确要求时才执行 opencli；其 delete/publish 须再次确认`,
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Shell command to execute",
      },
      cwd: {
        type: "string",
        description: "Working directory (optional, defaults to current)",
      },
      timeout: {
        type: "number",
        description:
          "Timeout in seconds. Foreground default 60 max 300. Background: max lifetime seconds (default 1800; 0 = no auto-kill).",
      },
      background: {
        type: "boolean",
        description:
          "If true, run in background and return task_id immediately (use bg_wait/bg_kill or /tasks wait|kill).",
      },
      env_allowlist: {
        type: "array",
        description: "Extra environment keys to inherit from host process",
      },
      env_inject: {
        type: "object",
        description: "Explicit env key/value overrides (guarded by key format check)",
      },
    },
    required: ["command"],
  },
  paramSchema: {
    command: {
      type: "string",
      description: "要执行的完整 shell 命令",
      minLength: 1,
      maxLength: 5000,
    },
    cwd: {
      type: "string",
      description: "工作目录路径（可选）。Linux 格式: /home/user/project，Windows 格式: C:\\Users\\...",
    },
    timeout: {
      type: "number",
      description:
        "超时秒数。前台默认 60、最大 300。后台=最长存活秒（默认 1800，0=不自动 kill）。",
      minimum: 0,
      maximum: 86400,
      default: 60,
    },
    background: {
      type: "boolean",
      description: "true 时后台执行并立即返回 task_id",
      default: false,
    },
    env_allowlist: {
      type: "array",
      description: "额外继承的环境变量名数组，例如 [\"HTTP_PROXY\"]",
      items: { type: "string", description: "环境变量名" },
    },
    env_inject: {
      type: "object",
      description: "显式注入的环境变量键值对（键必须匹配 ^[A-Z_][A-Z0-9_]*$）",
    },
  },
  examples: [
    "git status",
    "npm install express",
    "curl -X GET https://api.example.com/data",
    "ls -la /tmp",
  ],
  seeAlso: ["read", "write"],
  scenes: ["coding", "system"],
  priority: 8,
  readOnly: false,
  destructive: false,
  concurrencySafe: false,
  dangerousPatterns: [
    "rm -rf /",
    "rm -rf /*",
    ":(){ :|:& };:",  // fork bomb
    "mkfs",
    "dd if=/dev/zero",
    "> /etc/passwd",
  ],
  effortHint: "medium",
};

export async function runBash(
  args: {
    command: string;
    cwd?: string;
    timeout?: number;
    background?: boolean;
    env_allowlist?: string[];
    env_inject?: Record<string, string>;
  },
  context?: { signal?: AbortSignal }
): Promise<ToolResult> {
  const abortSignal = context?.signal;
  if (abortSignal?.aborted) {
    return toolError("TOOL_CANCELED", "bash command canceled before execution");
  }
  const command = String(args.command ?? "").trim();
  if (!command) {
    return toolError("BASH_EMPTY_COMMAND", "command is required");
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    return toolError(
      "BASH_COMMAND_TOO_LONG",
      `command exceeds ${MAX_COMMAND_LENGTH} characters (current: ${command.length})`
    );
  }

  const background = Boolean(args.background);
  const roots = getRuntimeRootsFromEnv();
  const killSwitch = new KillSwitchController({ stateDir: roots.fileStateDir });
  if (killSwitch.isActive()) {
    return toolError("KILL_SWITCH_ACTIVE", "Execution blocked by active KillSwitch");
  }
  const cwdInput = String(args.cwd ?? ".").trim();
  const cwd = resolveToolPath(cwdInput, roots, "workspace");
  let selectedRuntime = process.env.QLING_CODE_RUNTIME;
  if (
    process.platform === "win32" &&
    selectedRuntime === "auto" &&
    process.env.QLING_FEATURES_RELIABILITY_V2 === "true"
  ) {
    const { inspectProjectProfileCached } = await import("../runtime/project-profile.js");
    selectedRuntime = (await inspectProjectProfileCached({
      workspaceDir: roots.workspaceDir ?? cwd,
      requestedRuntime: "auto",
    })).runtime;
  }
  const launch = resolveBashLaunch({
    platform: process.platform,
    runtime: selectedRuntime,
    command,
    cwd,
  });
  const { isBashCwdAllowed, resolveSandboxProfile } = await import(
    "../runtime/sandbox-profile.js"
  );
  const profile = resolveSandboxProfile();
  if (!isBashCwdAllowed(cwd, profile, roots)) {
    return toolError(
      "BASH_OUTSIDE_ALLOWED_ROOT",
      `${cwd} is outside sandbox profile "${profile}" for bash cwd`
    );
  }
  try {
    const cwdStat = await stat(cwd);
    if (!cwdStat.isDirectory()) {
      return toolError("BASH_INVALID_CWD", `${cwd} is not a directory`);
    }
  } catch {
    const workspace = roots.workspaceDir ?? process.cwd();
    return toolError(
      "BASH_CWD_NOT_FOUND",
      `cwd not found: ${cwd}. workspace: ${workspace}. ` +
      "If the command belongs to the active project, omit cwd or use a path inside workspace; no fallback was executed."
    );
  }

  if (abortSignal?.aborted) {
    return toolError("TOOL_CANCELED", "bash command canceled before execution");
  }

  if (background) {
    try {
      const { getBackgroundTaskRegistry } = await import("../runtime/background-tasks.js");
      const reg = getBackgroundTaskRegistry();
      const rawTimeout = args.timeout;
      const timeoutSec =
        typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
          ? Math.max(0, Math.min(86400, Math.floor(rawTimeout)))
          : 1800;
      const task = reg.startShell({
        command,
        cwd,
        env: buildSafeEnv(args.env_allowlist ?? [], args.env_inject ?? {}),
        executable: launch.shell,
        executableArgs: launch.shellArgs,
        runtime: selectedRuntime === "wsl" ? "wsl" : "native",
        owner: {
          workspaceDir: getRuntimeRootsFromEnv().workspaceDir ?? cwd,
          ...getRuntimeExecutionIdentity(),
        },
        timeoutSec,
      });
      return {
        ...toolSuccess([
          "background: started",
          `task_id: ${task.taskId}`,
          `status: ${task.status}`,
          `pid: ${task.pid ?? "-"}`,
          `cwd: ${task.cwd}`,
          `command: ${task.command}`,
          `max_lifetime_sec: ${timeoutSec === 0 ? "none" : timeoutSec}`,
          "use bg_wait / bg_kill or /tasks wait|kill with this task_id",
        ].join("\n")),
        meta: { backgroundTaskId: task.taskId },
      };
    } catch (err) {
      return toolError(
        "BASH_BACKGROUND_START_FAILED",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const timeoutSec = Math.max(1, Math.min(300, args.timeout ?? 60));
  const sandboxResolution = resolveSandboxDriver();
  let preparedIsolation: PreparedSandboxLaunch | null = null;
  if (!sandboxResolution.fallbackApplied && sandboxResolution.driver.kind !== "soft-path") {
    const allowedHosts = String(process.env.QLING_EGRESS_ALLOWLIST ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    preparedIsolation = await new IsolatedSandboxRuntime({ killSwitch }).prepareLaunch({
      mode: sandboxResolution.driver.kind,
      workspaceDir: roots.workspaceDir ?? cwd,
      command: launch.shell,
      args: launch.shellArgs,
      allowedHosts,
    });
  }

  return new Promise((resolve) => {
    const timeout = timeoutSec * 1000;
    const isWinCmd = !preparedIsolation && process.platform === "win32" && launch.shell.toLowerCase() === "cmd.exe";
    const spawnCmd = preparedIsolation ? preparedIsolation.spec.binaryPath : launch.shell;
    const spawnArgs = preparedIsolation
      ? preparedIsolation.spec.args
      : isWinCmd && launch.shellArgs.length === 2 && launch.shellArgs[0] === "/c"
        ? ["/d", "/s", "/c", `"${launch.shellArgs[1]}"`]
        : launch.shellArgs;
    const proc = spawn(spawnCmd, spawnArgs, {
      cwd,
      env: preparedIsolation
        ? preparedIsolation.spec.env
        : buildSafeEnv(args.env_allowlist ?? [], args.env_inject ?? {}),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
      detached: process.platform !== "win32",
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChildTree = () => {
      if (process.platform === "win32") {
        // Windows: 用 taskkill 强制终止进程树
        if (proc.pid) {
          try {
            execFileSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
              timeout: 5000,
              windowsHide: true,
              stdio: "ignore",
            });
          } catch {
            try {
              proc.kill();
            } catch {
              // ignore already exited
            }
          }
        }
      } else {
        const signalGroup = (sig: NodeJS.Signals) => {
          if (proc.pid) {
            try {
              process.kill(-proc.pid, sig);
              return;
            } catch {
              // fallback to direct child signal
            }
          }
          try {
            proc.kill(sig);
          } catch {
            // ignore
          }
        };
        signalGroup("SIGTERM");
        killEscalationTimer = setTimeout(() => {
          if (!settled) {
            signalGroup("SIGKILL");
          }
        }, 2000);
        killEscalationTimer.unref?.();
      }
    };

    const appendCappedChunk = (
      chunks: Buffer[],
      incoming: Buffer,
      currentBytes: number
    ): { bytes: number; truncated: boolean } => {
      if (currentBytes >= MAX_OUTPUT_BYTES) {
        return { bytes: currentBytes, truncated: true };
      }
      const remaining = MAX_OUTPUT_BYTES - currentBytes;
      if (incoming.byteLength <= remaining) {
        chunks.push(incoming);
        return {
          bytes: currentBytes + incoming.byteLength,
          truncated: false,
        };
      }
      chunks.push(incoming.subarray(0, remaining));
      return {
        bytes: MAX_OUTPUT_BYTES,
        truncated: true,
      };
    };

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;

      const stdout = decodeShellOutput(
        stdoutChunks.length === 1 ? stdoutChunks[0] : Buffer.concat(stdoutChunks, stdoutBytes),
        { truncated: stdoutTruncated }
      );
      const stderr = decodeShellOutput(
        stderrChunks.length === 1 ? stderrChunks[0] : Buffer.concat(stderrChunks, stderrBytes),
        { truncated: stderrTruncated }
      );
      const stdoutSuffix = stdoutTruncated ? `\n[stdout truncated at ${MAX_OUTPUT_BYTES} bytes]` : "";
      const stderrSuffix = stderrTruncated ? `\n[stderr truncated at ${MAX_OUTPUT_BYTES} bytes]` : "";

      // 主动取消（AbortSignal）
      if (aborted) {
        resolve(
          toolError(
            "TOOL_CANCELED",
            `killed by abort signal\nstdout:\n${stdout}${stdoutSuffix}\nstderr:\n${stderr}${stderrSuffix}`
          )
        );
        return;
      }

      // 超时
      if (timedOut) {
        resolve(
          toolError(
            "BASH_TIMEOUT",
            `killed after ${timeoutSec}s timeout\nstdout:\n${stdout}${stdoutSuffix}\nstderr:\n${stderr}${stderrSuffix}`
          )
        );
        return;
      }

      // 组合输出（避免 stderr 干扰主输出）
      const combined =
        stderr.trim().length > 0
          ? `stdout:\n${stdout}${stdoutSuffix}\nstderr:\n${stderr}${stderrSuffix}`
          : `${stdout || "(no output)"}${stdoutSuffix}`;

      if (code !== 0 || signal) {
        resolve({ ...toolError("BASH_EXIT_NON_ZERO", `exit code: ${code ?? "null"}\n${combined}`), meta: { command, exitCode: code, signal } });
        return;
      }

      if (stderr.trim()) {
        resolve({ ...toolSuccess(combined), meta: { command, exitCode: code } });
      } else {
        resolve({ ...toolSuccess(combined), meta: { command, exitCode: code } });
      }
    };

    // 超时控制
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildTree();
    }, timeout);

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      clearTimeout(timer);
      terminateChildTree();
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const cleanup = () => {
      if (preparedIsolation) {
        const iso = preparedIsolation;
        preparedIsolation = null;
        void iso.dispose().catch(() => undefined);
      }
      clearTimeout(timer);
      if (killEscalationTimer !== undefined) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      if (exitDrainTimer !== undefined) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = undefined;
      }
      if (abortSignal) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      const next = appendCappedChunk(stdoutChunks, chunk, stdoutBytes);
      stdoutBytes = next.bytes;
      stdoutTruncated ||= next.truncated;
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const next = appendCappedChunk(stderrChunks, chunk, stderrBytes);
      stderrBytes = next.bytes;
      stderrTruncated ||= next.truncated;
    });

    // Windows GUI apps launched via `start "" <app>` inside cmd.exe can inherit
    // stdout/stderr pipe handles after cmd.exe itself exits. Drain briefly and resolve
    // instead of hanging until the 120s tool timeout.
    proc.on("exit", (code, signal) => {
      if (process.platform === "win32" && !settled && exitDrainTimer === undefined) {
        exitDrainTimer = setTimeout(() => {
          if (settled) return;
          try { proc.stdout?.destroy(); } catch {}
          try { proc.stderr?.destroy(); } catch {}
          cleanup();
          finish(code, signal);
        }, 1500);
        exitDrainTimer.unref?.();
      }
    });

    proc.on("close", (code, signal) => {
      cleanup();
      finish(code, signal);
    });

    proc.on("error", (err) => {
      cleanup();
      if (!settled) {
        settled = true;
        resolve(toolError("BASH_SPAWN_ERROR", `spawn error: ${err.message}`));
      }
    });
  });
}

const PROTECTED_TOOL_ENV_PREFIXES = [
  "QLING_LLM_",
  "QLING_MCP_",
  "QLING_TELEGRAM_",
  "QLING_SLACK_",
  "QLING_DISCORD_",
];

export function isProtectedToolEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return PROTECTED_TOOL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)(?:_|$)/.test(upper);
}

export function buildSafeEnv(envAllowlist: string[], envInject: Record<string, string>): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  const baseKeys = new Set([
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TERM",
    "LANG",
    "LC_ALL",
    "PYTHONIOENCODING",
    "PYTHONUTF8",
  ]);

  for (const [key, value] of Object.entries(process.env)) {
    if (!isProtectedToolEnvKey(key) && (key.startsWith("QLING_") || baseKeys.has(key.toUpperCase()))) {
      safe[key] = value;
    }
  }

  if (process.platform === "win32") {
    if (!safe.PYTHONIOENCODING) safe.PYTHONIOENCODING = "utf-8";
    if (!safe.PYTHONUTF8) safe.PYTHONUTF8 = "1";
  }

  for (const key of envAllowlist) {
    const normalized = key.trim();
    if (!isSafeEnvKey(normalized) || isProtectedToolEnvKey(normalized)) continue;
    if (process.env[normalized] !== undefined) {
      safe[normalized] = process.env[normalized];
    }
  }

  for (const [key, value] of Object.entries(envInject)) {
    const normalized = key.trim();
    if (!isSafeEnvKey(normalized) || isProtectedToolEnvKey(normalized)) continue;
    safe[normalized] = String(value);
  }

  return safe;
}

function isSafeEnvKey(key: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(key);
}
