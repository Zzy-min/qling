// ============================================================
// Phase 2: SWE-bench Docker 容器测试桥接（adapters 层）
// 负责镜像解析、容器启停、非破坏性工作区补丁同步与真实测试执行。
// ============================================================

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 32 * 1024;

export function resolveSweBenchDockerImage(instanceId: string): string {
  const normalized = instanceId.trim().replace(/__/g, "_1776_").toLowerCase();
  return `docker.io/swebench/sweb.eval.x86_64.${normalized}:latest`;
}

export function sanitizeContainerName(instanceId: string): string {
  const slug = instanceId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `qling-swe-${slug || "task"}`;
}

function truncateTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `...[truncated ${text.length - maxChars} chars]...\n${text.slice(-maxChars)}`;
}

export async function runDockerCommand(
  dockerArgs: string[],
  options: { timeoutMs?: number; input?: string } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const bin = process.platform === "win32" ? "wsl.exe" : "docker";
  const args =
    process.platform === "win32" ? ["-d", "Ubuntu", "--", "docker", ...dockerArgs] : dockerArgs;

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore kill errors
            }
          }, timeoutMs)
        : null;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_OUTPUT_CHARS * 4) {
        stdout = stdout.slice(-MAX_OUTPUT_CHARS * 2);
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > MAX_OUTPUT_CHARS * 4) {
        stderr = stderr.slice(-MAX_OUTPUT_CHARS * 2);
      }
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout: truncateTail(stdout),
        stderr: truncateTail(`${stderr}\n${err.message}`.trim()),
      });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const exitCode = timedOut ? 124 : (code ?? 1);
      const timeoutNote = timedOut ? `\n[docker command timed out after ${timeoutMs}ms]` : "";
      resolve({
        exitCode,
        stdout: truncateTail(stdout),
        stderr: truncateTail(`${stderr}${timeoutNote}`.trim()),
      });
    });

    if (options.input !== undefined) {
      child.stdin?.write(options.input, "utf8");
    }
    child.stdin?.end();
  });
}

export async function startSweBenchContainer(
  instanceId: string,
  options: { pullTimeoutMs?: number; containerName?: string } = {},
): Promise<{ containerName: string; image: string }> {
  const image = resolveSweBenchDockerImage(instanceId);
  const containerName = options.containerName ?? sanitizeContainerName(instanceId);

  const inspectRes = await runDockerCommand(["image", "inspect", image], { timeoutMs: 15_000 });
  if (inspectRes.exitCode !== 0) {
    const pullRes = await runDockerCommand(["pull", image], {
      timeoutMs: options.pullTimeoutMs ?? 15 * 60_000,
    });
    if (pullRes.exitCode !== 0) {
      throw new Error(`Failed to pull ${image}: ${pullRes.stderr || pullRes.stdout}`);
    }
  }

  await runDockerCommand(["rm", "-f", containerName], { timeoutMs: 20_000 });
  const runRes = await runDockerCommand(
    ["run", "-d", "--name", containerName, image, "sleep", "7200"],
    { timeoutMs: 30_000 },
  );
  if (runRes.exitCode !== 0) {
    throw new Error(`Failed to start container ${containerName}: ${runRes.stderr || runRes.stdout}`);
  }
  return { containerName, image };
}

export async function stopSweBenchContainer(
  containerName: string,
  options: { removeImage?: string } = {},
): Promise<void> {
  await runDockerCommand(["rm", "-f", containerName], { timeoutMs: 20_000 }).catch(() => undefined);
  if (options.removeImage) {
    await runDockerCommand(["rmi", "-f", options.removeImage], { timeoutMs: 30_000 }).catch(
      () => undefined,
    );
  }
}

export async function pruneSweBenchImages(): Promise<number> {
  const listRes = await runDockerCommand(
    ["images", "--format", "{{.Repository}}:{{.Tag}}"],
    { timeoutMs: 20_000 },
  );
  if (listRes.exitCode !== 0) return 0;
  const targets = listRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes("sweb.eval."));
  if (targets.length === 0) return 0;
  await runDockerCommand(["rmi", "-f", ...targets], { timeoutMs: 60_000 }).catch(() => undefined);
  return targets.length;
}

export async function syncAndExecInContainer(input: {
  containerName: string;
  repoDir: string;
  command: string;
  timeoutMs?: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const timeoutMs = input.timeoutMs ?? 120_000;
  let patch = "";
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--no-color", "HEAD"], {
      cwd: input.repoDir,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    patch = String(stdout ?? "");
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Failed to read git diff from ${input.repoDir}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const resetRes = await runDockerCommand(
    ["exec", input.containerName, "bash", "-lc", "cd /testbed && git checkout -- . && git clean -fd"],
    { timeoutMs: 30_000 },
  );
  if (resetRes.exitCode !== 0) {
    return resetRes;
  }

  if (patch.trim().length > 0) {
    const applyRes = await runDockerCommand(
      [
        "exec",
        "-i",
        input.containerName,
        "bash",
        "-lc",
        "cd /testbed && git apply --whitespace=nowarn -",
      ],
      { timeoutMs: 30_000, input: patch },
    );
    if (applyRes.exitCode !== 0) {
      return {
        exitCode: applyRes.exitCode,
        stdout: applyRes.stdout,
        stderr: `Failed to apply workspace patch inside /testbed: ${applyRes.stderr}`,
      };
    }
  }

  const wrappedScript = [
    "set -o pipefail",
    "cd /testbed",
    "if [ -f /opt/miniconda3/etc/profile.d/conda.sh ]; then",
    "  source /opt/miniconda3/etc/profile.d/conda.sh",
    "  conda activate testbed 2>/dev/null || true",
    "fi",
    input.command,
  ].join("\n");

  return runDockerCommand(
    ["exec", "-i", input.containerName, "bash", "-s"],
    { timeoutMs, input: wrappedScript },
  );
}
