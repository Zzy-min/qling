#!/usr/bin/env node
/**
 * Phase D: SWE-bench Verified / Multilingual 批量运行入口
 * Usage: node benchmarks/swebench/run_qling_swebench.mjs --tasks tasks.json --out predictions.jsonl [--model deepseek-v4.1-flash]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { runSweBenchInstance, writePredictionsJsonl } from "../../dist/eval/swebench-runner.js";
import { aggregateBenchmarkScoreboard, renderScoreboardMarkdown } from "../../dist/eval/benchmark-scoreboard.js";

function parseArgs(argv) {
  const args = { tasks: "", out: "predictions.jsonl", model: "deepseek-v4.1-flash", suite: "swe-bench-verified" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tasks") args.tasks = argv[++i] ?? "";
    else if (argv[i] === "--out") args.out = argv[++i] ?? args.out;
    else if (argv[i] === "--model") args.model = argv[++i] ?? args.model;
    else if (argv[i] === "--suite") args.suite = argv[++i] ?? args.suite;
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.tasks) {
  console.error("Usage: node benchmarks/swebench/run_qling_swebench.mjs --tasks <tasks.json> --out <predictions.jsonl>");
  process.exit(1);
}

const tasks = JSON.parse(await fs.readFile(path.resolve(opts.tasks), "utf8"));
const predictions = [];
const metrics = [];

for (const task of tasks) {
  const res = await runSweBenchInstance(task, { modelNameOrPath: opts.model });
  predictions.push(res.prediction);
  metrics.push({
    suite: opts.suite,
    taskId: task.instance_id,
    resolved: res.telemetry.ok && res.telemetry.patchBytes > 0,
    durationMs: res.telemetry.durationMs,
    cacheHitRate: res.telemetry.cacheHitRate,
    costUsd: res.telemetry.costUsd,
    costCny: res.telemetry.costCny,
  });
}

await writePredictionsJsonl(path.resolve(opts.out), predictions);
const board = aggregateBenchmarkScoreboard(metrics);
await fs.writeFile(path.resolve(path.dirname(opts.out), "scoreboard.md"), renderScoreboardMarkdown(board), "utf8");
console.log(JSON.stringify(board, null, 2));
