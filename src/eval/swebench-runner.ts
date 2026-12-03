// ============================================================
// Phase D: SWE-bench Verified / Multilingual 真实容器/仓库评测运行器
// 输出标准 predictions.jsonl，并记录实测 cacheHitRate 与单任务成本
// ============================================================

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SweBenchTask {
  instance_id: string;
  repo_dir: string;
  problem_statement: string;
  model?: string;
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
  cacheHitRate: number;
  costUsd: number;
  costCny: number;
  patchBytes: number;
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

export async function writePredictionsJsonl(
  outPath: string,
  predictions: SweBenchPrediction[],
): Promise<void> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const content = predictions.map((item) => JSON.stringify(item)).join("\n") + (predictions.length ? "\n" : "");
  await fs.writeFile(outPath, content, "utf8");
}

export type SweBenchExecutor = (input: {
  repoDir: string;
  prompt: string;
  model: string;
}) => Promise<{
  ok: boolean;
  cacheHitRate?: number;
  costUsd?: number;
  costCny?: number;
  patch?: string;
}>;

async function defaultQlingSweExecutor(input: {
  repoDir: string;
  prompt: string;
  model: string;
}): Promise<{ ok: boolean; cacheHitRate?: number; costUsd?: number; costCny?: number; patch?: string }> {
  const cliEntry = path.resolve("dist/index.js");
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliEntry, "run", "--json", "--model", input.model, input.prompt],
    { cwd: input.repoDir, timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  let cacheHitRate = 0;
  let costUsd = 0;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.cacheHitRate === "number") cacheHitRate = parsed.cacheHitRate;
      if (typeof parsed.costUsd === "number") costUsd = parsed.costUsd;
    } catch {
      // ignore non-json stdout line
    }
  }
  return { ok: true, cacheHitRate, costUsd, costCny: Number((costUsd * 7.25).toFixed(4)) };
}

export async function extractGitDiff(repoDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--no-color"], {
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
    executor?: SweBenchExecutor;
  } = {},
): Promise<SweBenchRunResult> {
  const startedAt = Date.now();
  const model = options.modelNameOrPath ?? task.model ?? "deepseek-v4.1-flash";
  const execFn = options.executor ?? defaultQlingSweExecutor;
  const execOutcome = await execFn({
    repoDir: task.repo_dir,
    prompt: task.problem_statement,
    model,
  });
  const modelPatch = execOutcome.patch ?? (await extractGitDiff(task.repo_dir));
  const durationMs = Math.max(1, Date.now() - startedAt);
  const costUsd = Number(execOutcome.costUsd ?? 0);
  const costCny = Number(execOutcome.costCny ?? costUsd * 7.25);

  return {
    prediction: formatSweBenchPrediction({
      instanceId: task.instance_id,
      modelNameOrPath: model,
      modelPatch,
    }),
    telemetry: {
      instance_id: task.instance_id,
      ok: Boolean(execOutcome.ok),
      durationMs,
      cacheHitRate: Number(execOutcome.cacheHitRate ?? 0),
      costUsd,
      costCny,
      patchBytes: Buffer.byteLength(modelPatch, "utf8"),
    },
  };
}
