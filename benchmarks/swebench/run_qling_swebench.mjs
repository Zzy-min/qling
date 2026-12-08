#!/usr/bin/env node
/**
 * Phase D: SWE-bench Verified / Multilingual 批量运行入口
 * Usage: node benchmarks/swebench/run_qling_swebench.mjs --tasks tasks.json --out predictions.jsonl [--model deepseek-v4.1-flash]
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  AUTH_ERROR_RE,
  resetRepoWorktree,
  runSweBenchInstance,
  writePredictionsJsonl,
} from "../../dist/eval/swebench-runner.js";
import { pruneSweBenchImages } from "../../dist/eval/swebench-container.js";
import { aggregateBenchmarkScoreboard, renderScoreboardMarkdown } from "../../dist/eval/benchmark-scoreboard.js";

function parseArgs(argv) {
  const args = {
    tasks: "",
    out: "predictions.jsonl",
    model: "",
    modelLabel: "deepseek-v4-1-flash-1017",
    suite: "swe-bench-verified",
    resume: false,
    retryEmpty: false,
    containerMode: false,
    pruneImagesEvery: 10,
    retries: 2,
    timeoutMs: 8 * 60_000,
    officialReport: "",
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tasks") args.tasks = argv[++i] ?? "";
    else if (argv[i] === "--out") args.out = argv[++i] ?? args.out;
    else if (argv[i] === "--model") args.model = argv[++i] ?? args.model;
    else if (argv[i] === "--model-label") args.modelLabel = argv[++i] ?? args.modelLabel;
    else if (argv[i] === "--suite") args.suite = argv[++i] ?? args.suite;
    else if (argv[i] === "--resume") args.resume = true;
    else if (argv[i] === "--retry-empty") args.retryEmpty = true;
    else if (argv[i] === "--container-mode") args.containerMode = true;
    else if (argv[i] === "--prune-images-every") args.pruneImagesEvery = Math.max(0, Number(argv[++i] ?? args.pruneImagesEvery) || 0);
    else if (argv[i] === "--retries") args.retries = Number(argv[++i] ?? args.retries);
    else if (argv[i] === "--timeout-ms") args.timeoutMs = Number(argv[++i] ?? args.timeoutMs) || args.timeoutMs;
    else if (argv[i] === "--official-report") args.officialReport = argv[++i] ?? "";
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.tasks) {
  console.error("Usage: node benchmarks/swebench/run_qling_swebench.mjs --tasks <tasks.json> --out <predictions.jsonl>");
  process.exit(1);
}

let officialResolvedIds = null;
if (opts.officialReport) {
  const report = JSON.parse(await fs.readFile(path.resolve(opts.officialReport), "utf8"));
  if (Array.isArray(report?.resolved_ids)) {
    officialResolvedIds = new Set(report.resolved_ids.map(String));
  }
}

const outPath = path.resolve(opts.out);
const telemetryPath = path.resolve(path.dirname(outPath), "telemetry.jsonl");
await fs.mkdir(path.dirname(outPath), { recursive: true });

const tasks = JSON.parse(await fs.readFile(path.resolve(opts.tasks), "utf8"));
const existingPredictions = new Map();
const existingMetrics = new Map();

if (opts.resume) {
  try {
    const rawPreds = await fs.readFile(outPath, "utf8");
    for (const line of rawPreds.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (parsed?.instance_id) existingPredictions.set(parsed.instance_id, parsed);
    }
  } catch {
    // no existing predictions
  }
  try {
    const rawTel = await fs.readFile(telemetryPath, "utf8");
    for (const line of rawTel.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (parsed?.taskId) existingMetrics.set(parsed.taskId, parsed);
    }
  } catch {
    // no existing telemetry
  }
}

const predictions = [];
const metrics = [];

for (let idx = 0; idx < tasks.length; idx++) {
  const task = tasks[idx];
  const prevPred = existingPredictions.get(task.instance_id);
  const prevBytes = prevPred ? Buffer.byteLength(prevPred.model_patch || "", "utf8") : 0;
  if (opts.resume && prevPred && (!opts.retryEmpty || prevBytes > 0)) {
    predictions.push(prevPred);
    const prevMetric = existingMetrics.get(task.instance_id);
    const resumedMetric = prevMetric
      ? {
          ...prevMetric,
          patchGenerated: prevMetric.patchGenerated ?? prevBytes > 0,
          resolved: officialResolvedIds ? officialResolvedIds.has(task.instance_id) : false,
          evaluationStatus: officialResolvedIds ? "verified" : "pending_official_eval",
        }
      : {
          suite: opts.suite,
          taskId: task.instance_id,
          patchGenerated: prevBytes > 0,
          resolved: officialResolvedIds ? officialResolvedIds.has(task.instance_id) : false,
          evaluationStatus: officialResolvedIds ? "verified" : "pending_official_eval",
          durationMs: 0,
          cacheHitRate: 0,
          costUsd: 0,
          costCny: 0,
        };
    metrics.push(resumedMetric);
    console.log(`[${idx + 1}/${tasks.length}] ${task.instance_id} (resumed, patchBytes=${prevBytes})`);
    continue;
  }

  await resetRepoWorktree(task.repo_dir);
  const res = await runSweBenchInstance(task, {
    modelNameOrPath: opts.model || "default",
    modelLabel: opts.model || opts.modelLabel,
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.retries,
    containerMode: opts.containerMode,
  });
  predictions.push(res.prediction);
  const metric = {
    suite: opts.suite,
    taskId: task.instance_id,
    patchGenerated: res.telemetry.patchBytes > 0,
    resolved: officialResolvedIds ? officialResolvedIds.has(task.instance_id) : false,
    evaluationStatus: officialResolvedIds ? "verified" : "pending_official_eval",
    durationMs: res.telemetry.durationMs,
    cacheHitRate: res.telemetry.cacheHitRate,
    costUsd: res.telemetry.costUsd,
    costCny: res.telemetry.costCny,
    attempts: res.telemetry.attempts,
    ...(res.telemetry.authError ? { authError: true } : {}),
    ...(res.telemetry.errorSummary ? { errorSummary: res.telemetry.errorSummary } : {}),
  };
  metrics.push(metric);

  await writePredictionsJsonl(outPath, predictions);
  await fs.writeFile(
    telemetryPath,
    metrics.map((m) => JSON.stringify(m)).join("\n") + (metrics.length ? "\n" : ""),
    "utf8",
  );
  console.log(
    `[${idx + 1}/${tasks.length}] ${task.instance_id} ok=${res.telemetry.ok} patchBytes=${res.telemetry.patchBytes} durationMs=${res.telemetry.durationMs} costUsd=${res.telemetry.costUsd.toFixed(5)}`,
  );

  if (res.telemetry.authError || (res.telemetry.errorSummary && AUTH_ERROR_RE.test(res.telemetry.errorSummary))) {
    console.error(`[swebench] Auth expired or missing (${res.telemetry.errorSummary}); stopping batch cleanly for --resume.`);
    process.exit(3);
  }
  if (opts.containerMode && opts.pruneImagesEvery > 0 && predictions.length % opts.pruneImagesEvery === 0) {
    const pruned = await pruneSweBenchImages();
    if (pruned > 0) console.log(`[swebench-container] Pruned ${pruned} sweb.eval images`);
  }
}

await writePredictionsJsonl(outPath, predictions);
const board = aggregateBenchmarkScoreboard(metrics);
await fs.writeFile(path.resolve(path.dirname(outPath), "scoreboard.md"), renderScoreboardMarkdown(board), "utf8");
console.log(JSON.stringify(board, null, 2));
