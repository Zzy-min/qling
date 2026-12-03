import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { runSweBenchInstance, writePredictionsJsonl } from "../../dist/eval/swebench-runner.js";
import { aggregateBenchmarkScoreboard, renderScoreboardMarkdown } from "../../dist/eval/benchmark-scoreboard.js";

const execFileAsync = promisify(execFile);

describe("Phase D Public Benchmark Harnesses (SWE-bench / WAA / OSWorld 2.1)", () => {
  it("1. SWE-bench runner formats predictions.jsonl and captures cacheHitRate & cost telemetry", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-swe-"));
    try {
      const res = await runSweBenchInstance(
        {
          instance_id: "django__django-10001",
          repo_dir: tmpDir,
          problem_statement: "Fix query filter bug",
        },
        {
          modelNameOrPath: "deepseek-v4.1-flash",
          executor: async () => ({
            ok: true,
            cacheHitRate: 0.82,
            costUsd: 0.045,
            patch: "diff --git a/foo.py b/foo.py\n+fixed\n",
          }),
        }
      );
      assert.equal(res.prediction.instance_id, "django__django-10001");
      assert.equal(res.prediction.model_name_or_path, "deepseek-v4.1-flash");
      assert.ok(res.prediction.model_patch.includes("+fixed"));
      assert.equal(res.telemetry.cacheHitRate, 0.82);
      assert.equal(res.telemetry.costUsd, 0.045);

      const jsonlPath = path.join(tmpDir, "predictions.jsonl");
      await writePredictionsJsonl(jsonlPath, [res.prediction]);
      const line = (await fs.readFile(jsonlPath, "utf8")).trim();
      assert.equal(JSON.parse(line).instance_id, "django__django-10001");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. Benchmark scoreboard aggregates resolveRate, cacheHitRate (>=75% gate), median duration, and USD/CNY cost", () => {
    const board = aggregateBenchmarkScoreboard([
      { suite: "swe-bench-verified", taskId: "t1", resolved: true, durationMs: 12000, cacheHitRate: 0.8, costUsd: 0.04 },
      { suite: "swe-bench-verified", taskId: "t2", resolved: false, durationMs: 18000, cacheHitRate: 0.76, costUsd: 0.06 },
      { suite: "waa", taskId: "w1", resolved: true, durationMs: 25000, cacheHitRate: 0.78, costUsd: 0.08 },
      { suite: "osworld-v2", taskId: "o1", resolved: true, durationMs: 30000, cacheHitRate: 0.72, costUsd: 0.12 },
    ]);
    assert.equal(board.suites.length, 3);
    const swe = board.suites.find((s) => s.suite === "swe-bench-verified");
    assert.equal(swe.resolveRate, 0.5);
    assert.equal(swe.meetsCacheTarget, true);
    const osw = board.suites.find((s) => s.suite === "osworld-v2");
    assert.equal(osw.meetsCacheTarget, false);

    const md = renderScoreboardMarkdown(board);
    assert.ok(md.includes("| swe-bench-verified | 1/2 | 50.0% |"));
  });

  it("3. Python WAA & OSWorld wrappers pass syntax + reset/predict smoke execution", async () => {
    const pythonCandidates = [
      process.env.QLING_PYTHON_BIN,
      process.platform === "win32"
        ? "C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python312\\python.exe"
        : "python3",
      "python",
    ].filter(Boolean);

    let pyBin = null;
    for (const candidate of pythonCandidates) {
      try {
        await execFileAsync(candidate, ["--version"]);
        pyBin = candidate;
        break;
      } catch {
        // try next
      }
    }
    if (!pyBin) return;

    const script = [
      "import sys",
      "sys.path.insert(0, '.')",
      "from benchmarks.waa.mm_agents.qling.agent import QlingWaaAgent",
      "from benchmarks.osworld.qling_osworld_agent import QlingOSWorldAgent",
      "waa = QlingWaaAgent(executor=lambda instr, obs: {'action': 'CLICK', 'coordinates': [10, 20], 'done': True, 'cost_usd': 0.01, 'cache_hit_rate': 0.8})",
      "waa.reset()",
      "r1 = waa.predict('Click OK', {'accessibility_tree': 'Button OK'})",
      "assert r1['action'] == 'CLICK' and r1['done'] is True",
      "osw = QlingOSWorldAgent(executor=lambda instr, obs: {'actions': ['pyautogui.click(10, 20)'], 'cost_usd': 0.02, 'cache_hit_rate': 0.77})",
      "osw.reset()",
      "r2 = osw.predict('Open terminal', {'accessibility_tree': 'Desktop'})",
      "assert len(r2['actions']) == 1",
      "print('PY_BENCH_OK')",
    ].join("\n");

    const { stdout } = await execFileAsync(pyBin, ["-c", script], { cwd: path.resolve(".") });
    assert.ok(stdout.includes("PY_BENCH_OK"));
  });
});
