// ============================================================
// Phase D: SWE-bench Verified / Multilingual 真实容器/仓库评测运行器
// 输出标准 predictions.jsonl，并记录实测 cacheHitRate 与单任务成本
// ============================================================

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { TaskCostLedger } from "../metrics/task-cost-ledger.js";
import { startSweBenchContainer, stopSweBenchContainer } from "./swebench-container.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_ENTRY = path.join(
  path.dirname(createRequire(import.meta.url).resolve("@qlingzzy/qling/package.json")), "dist/index.js"
);
const DEFAULT_CONTAINER_EXEC_SCRIPT = path.resolve(
  THIS_DIR,
  "../../benchmarks/swebench/container_test_exec.mjs",
);
export const AUTH_ERROR_RE = /needs_login|401|403|unauthorized|重新授权|缺少可用连接|qling setup|qling login|QLING_API_KEY_MISSING/i;

export interface SweBenchTask {
  instance_id: string;
  repo_dir: string;
  problem_statement: string;
  model?: string;
  docker_container?: string;
  test_command?: string;
}

export interface SweBenchPrediction {
  instance_id: string;
  model_name_or_path: string;
  model_patch: string;
}

export interface SweBenchInstanceTelemetry {
  instance_id: string;
  ok: boolean;
  durationMs: number;
  cacheHitRate: number | null;
  costUsd: number | null;
  costCny: number | null;
  patchBytes: number;
  attempts: number;
  authError?: boolean;
  errorSummary?: string;
}

export interface SweBenchRunResult {
  prediction: SweBenchPrediction;
  telemetry: SweBenchInstanceTelemetry;
}

export function formatSweBenchPrediction(input: {
  instanceId: string;
  modelNameOrPath: string;
  modelPatch: string;
}): SweBenchPrediction {
  return {
    instance_id: input.instanceId,
    model_name_or_path: input.modelNameOrPath,
    model_patch: input.modelPatch,
  };
}

export function buildSweBenchPrompt(task: SweBenchTask): string {
  if (!task.docker_container) return task.problem_statement;
  const exampleCmd = task.test_command?.trim() || "pytest -q";
  return (
    `${task.problem_statement}\n\n` +
    `Container verification bridge (REAL SWE-bench Docker environment \`${task.docker_container}\`):\n` +
    `- To run real tests inside the official container with your current workspace edits synced into \`/testbed\` (and conda/language toolchain activated), run via \`bash\`:\n` +
    `  \`node "${DEFAULT_CONTAINER_EXEC_SCRIPT}" --container ${task.docker_container} --repo "${task.repo_dir}" -- "${exampleCmd}"\`\n` +
    `- Replace \`${exampleCmd}\` with the focused test command for the file/module you are fixing.`
  );
}

export async function writePredictionsJsonl(
  outPath: string,
  predictions: SweBenchPrediction[],
): Promise<void> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const content = predictions.map((item) => JSON.stringify(item)).join("\n") + (predictions.length ? "\n" : "");
  await fs.writeFile(outPath, content, "utf8");
}

export interface SweBenchExecOutcome {
  ok: boolean;
  cacheHitRate?: number | null;
  costUsd?: number | null;
  costCny?: number | null;
  patch?: string;
  authError?: boolean;
  errorSummary?: string;
}

export type SweBenchExecutor = (input: {
  repoDir: string;
  prompt: string;
  model: string;
  timeoutMs?: number;
}) => Promise<SweBenchExecOutcome>;

export function buildSweBenchChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  deadlineMs: number,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    QLING_SANDBOX_DRIVER: "soft-path",
    QLING_GUARD_PERMISSIONS_DEFAULT: "allow",
    QLING_PERMISSIONS_MODE: "allow",
    QLING_TURBO_MODE: "true",
    QLING_HEADLESS_RUN: "true",
    QLING_TRUST_ALL_WORKSPACES: "true",
    QLING_FEATURES_SEMANTIC_MEMORY: "false",
    QLING_RUN_DEADLINE_MS: String(deadlineMs),
  };
}

export async function resetRepoWorktree(repoDir: string): Promise<void> {
  try {
    await fs.stat(path.join(repoDir, ".git"));
  } catch {
    return;
  }
  await execFileAsync("git", ["reset", "--hard", "HEAD"], {
    cwd: repoDir,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  await execFileAsync("git", ["clean", "-fd"], {
    cwd: repoDir,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

export function parseHeadlessRunOutput(
  stdoutText: string,
  stderrText: string,
  exitedOk: boolean,
  model = "deepseek-v4-1-flash-1017",
): SweBenchExecOutcome {
  let cacheHitRate: number | null = null;
  let costUsd: number | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let hasCacheReadTokens = false;
  let resultOk = exitedOk;
  let fullErrorText = "";

  for (const line of stdoutText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const usage =
        parsed.usage && typeof parsed.usage === "object"
          ? (parsed.usage as Record<string, unknown>)
          : null;
      const rawCacheRate = usage?.cacheHitRate ?? parsed.cacheHitRate;
      if (typeof rawCacheRate === "number" && Number.isFinite(rawCacheRate) && rawCacheRate >= 0) {
        cacheHitRate = rawCacheRate;
      }

      const rawCost = usage?.costUsd ?? parsed.costUsd;
      const parsedCost = typeof rawCost === "number" ? rawCost : typeof rawCost === "string" ? Number(rawCost) : NaN;
      if (Number.isFinite(parsedCost) && parsedCost >= 0) costUsd = parsedCost;

      if (typeof usage?.promptTokens === "number") promptTokens = usage.promptTokens;
      if (typeof usage?.completionTokens === "number") completionTokens = usage.completionTokens;
      if (typeof usage?.cacheReadTokens === "number") {
        cacheReadTokens = usage.cacheReadTokens;
        hasCacheReadTokens = true;
      }

      if (parsed.type === "result" && typeof parsed.ok === "boolean") {
        resultOk = parsed.ok;
        if (!parsed.ok && !fullErrorText && typeof parsed.result === "string" && parsed.result.trim()) {
          fullErrorText = parsed.result.trim();
        }
      }
      if (parsed.type === "error" && parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as Record<string, unknown>;
        fullErrorText = String(errObj.message ?? errObj.code ?? "").trim();
      }
    } catch {
      // ignore non-json stdout line
    }
  }

  if (costUsd === null && (promptTokens > 0 || completionTokens > 0)) {
    const ledger = new TaskCostLedger({ fxRateCny: 7.25 });
    const record = ledger.recordUsage("swebench", model || "deepseek-v4-1-flash-1017", {
      promptTokens: Math.max(0, promptTokens - cacheReadTokens),
      cacheReadTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    });
    costUsd = record.costUsd;
  }
  if (cacheHitRate === null && hasCacheReadTokens && promptTokens > 0) {
    cacheHitRate = Number(Math.min(1, cacheReadTokens / Math.max(promptTokens, cacheReadTokens)).toFixed(4));
  }

  const stderrTail = stderrText.trim();
  const candidateFullText = fullErrorText || (!resultOk ? stderrTail : "");
  const authMatch = candidateFullText ? AUTH_ERROR_RE.exec(candidateFullText) : null;
  const authError = Boolean(authMatch);

  let errorSummary = "";
  if (fullErrorText) {
    errorSummary =
      authMatch && authMatch.index > 200
        ? fullErrorText.slice(Math.max(0, authMatch.index - 60), authMatch.index + 180)
        : fullErrorText.slice(0, 240);
  } else if (!resultOk && stderrTail) {
    errorSummary =
      authMatch && authMatch.index > 200
        ? stderrTail.slice(Math.max(0, authMatch.index - 60), authMatch.index + 180)
        : stderrTail.split(/\r?\n/).slice(-3).join(" | ").slice(0, 240);
  }

  return {
    ok: resultOk,
    cacheHitRate,
    costUsd,
    costCny: costUsd === null ? null : Number((costUsd * 7.25).toFixed(4)),
    ...(authError ? { authError: true } : {}),
    ...(errorSummary ? { errorSummary } : {}),
  };
}

async function defaultQlingSweExecutor(input: {
  repoDir: string;
  prompt: string;
  model: string;
  timeoutMs?: number;
}): Promise<SweBenchExecOutcome> {
  const timeoutMs = input.timeoutMs ?? 8 * 60_000;
  const deadlineMs = Math.max(15_000, Math.floor(timeoutMs * 0.92));
  const cliArgs = [DEFAULT_CLI_ENTRY, "run", "--json", "--workspace", input.repoDir];
  if (input.model && input.model !== "default") {
    cliArgs.push("--model", input.model);
  }
  cliArgs.push(input.prompt);

  let stdoutText = "";
  let stderrText = "";
  let exitedOk = true;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, cliArgs, {
      cwd: input.repoDir,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: buildSweBenchChildEnv(process.env, deadlineMs),
    });
    stdoutText = String(stdout ?? "");
    stderrText = String(stderr ?? "");
  } catch (err: unknown) {
    exitedOk = false;
    if (err && typeof err === "object") {
      if ("stdout" in err) stdoutText = String((err as { stdout?: unknown }).stdout ?? "");
      if ("stderr" in err) stderrText = String((err as { stderr?: unknown }).stderr ?? "");
    }
  }

  return parseHeadlessRunOutput(stdoutText, stderrText, exitedOk, input.model);
}

export async function extractGitDiff(repoDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--no-color", "HEAD"], {
      cwd: repoDir,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return String(stdout ?? "");
  } catch {
    return "";
  }
}

export async function runSweBenchInstance(
  task: SweBenchTask,
  options: {
    modelNameOrPath?: string;
    modelLabel?: string;
    timeoutMs?: number;
    maxRetries?: number;
    retryBackoffMs?: number;
    containerMode?: boolean;
    executor?: SweBenchExecutor;
  } = {},
): Promise<SweBenchRunResult> {
  const startedAt = Date.now();
  const model = options.modelNameOrPath ?? task.model ?? "default";
  const modelLabel =
    options.modelLabel ?? (model && model !== "default" ? model : "deepseek-v4-1-flash-1017");
  const execFn = options.executor ?? defaultQlingSweExecutor;
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? 3000);

  let managedContainerName: string | undefined;
  let effectiveTask = task;
  if (options.containerMode && !task.docker_container && !options.executor) {
    try {
      const startedContainer = await startSweBenchContainer(task.instance_id);
      managedContainerName = startedContainer.containerName;
      effectiveTask = { ...task, docker_container: managedContainerName };
    } catch (err) {
      console.error(
        `[swebench-container] Failed to start container for ${task.instance_id}; falling back to host-only: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  const prompt = buildSweBenchPrompt(effectiveTask);
  let attempts = 0;
  let execOutcome: SweBenchExecOutcome = { ok: false };
  let modelPatch = "";

  try {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1;
      const attemptStart = Date.now();
      execOutcome = await execFn({
        repoDir: effectiveTask.repo_dir,
        prompt,
        model,
        timeoutMs: options.timeoutMs,
      });
      modelPatch = execOutcome.patch ?? (await extractGitDiff(effectiveTask.repo_dir));
      const attemptDurationMs = Date.now() - attemptStart;

      if (execOutcome.authError || (execOutcome.errorSummary && AUTH_ERROR_RE.test(execOutcome.errorSummary))) {
        break;
      }

      const isTransientFastFailure =
        !execOutcome.ok && Buffer.byteLength(modelPatch, "utf8") === 0 && attemptDurationMs < 60_000;
      if (!isTransientFastFailure || attempt >= maxRetries) {
        break;
      }
      if (retryBackoffMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryBackoffMs * (attempt + 1)));
      }
    }
  } finally {
    if (managedContainerName) {
      await stopSweBenchContainer(managedContainerName);
    }
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  const costUsd =
    typeof execOutcome.costUsd === "number" && Number.isFinite(execOutcome.costUsd) && execOutcome.costUsd >= 0
      ? execOutcome.costUsd
      : null;
  const costCny =
    typeof execOutcome.costCny === "number" && Number.isFinite(execOutcome.costCny) && execOutcome.costCny >= 0
      ? execOutcome.costCny
      : costUsd === null
        ? null
        : Number((costUsd * 7.25).toFixed(4));
  const cacheHitRate =
    typeof execOutcome.cacheHitRate === "number" &&
    Number.isFinite(execOutcome.cacheHitRate) &&
    execOutcome.cacheHitRate >= 0
      ? execOutcome.cacheHitRate
      : null;

  return {
    prediction: formatSweBenchPrediction({
      instanceId: task.instance_id,
      modelNameOrPath: modelLabel,
      modelPatch,
    }),
    telemetry: {
      instance_id: task.instance_id,
      ok: Boolean(execOutcome.ok),
      durationMs,
      cacheHitRate,
      costUsd,
      costCny,
      patchBytes: Buffer.byteLength(modelPatch, "utf8"),
      attempts,
      ...(execOutcome.authError || (execOutcome.errorSummary && AUTH_ERROR_RE.test(execOutcome.errorSummary))
        ? { authError: true }
        : {}),
      ...(execOutcome.errorSummary ? { errorSummary: execOutcome.errorSummary } : {}),
    },
  };
}
