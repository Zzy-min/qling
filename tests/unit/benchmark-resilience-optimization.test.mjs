import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

describe("Benchmark Resilience & Optimization Fixes", () => {
  it("1. time-budget evaluates ok / wrap_up / exhausted and formats actionable wrap-up prompt", async () => {
    const mod = await import("../../dist/agent/time-budget.js");

    assert.equal(mod.resolveRunTimeBudgetMs({}), null);
    assert.equal(mod.resolveRunTimeBudgetMs({ QLING_RUN_DEADLINE_MS: "120000" }), 120000);
    assert.equal(mod.resolveRunTimeBudgetMs({ QLING_RUN_TIME_BUDGET_MS: "90000" }), 90000);

    const okState = mod.evaluateTimeBudgetState({ startedAtMs: 0, nowMs: 50_000, budgetMs: 100_000 });
    assert.equal(okState.stage, "ok");

    const wrapState = mod.evaluateTimeBudgetState({ startedAtMs: 0, nowMs: 75_000, budgetMs: 100_000 });
    assert.equal(wrapState.stage, "wrap_up");
    const noMutMsg = mod.formatTimeBudgetWrapUpMessage(wrapState, false);
    const hasMutMsg = mod.formatTimeBudgetWrapUpMessage(wrapState, true);
    assert.match(noMutMsg, /patch_anchored/);
    assert.match(hasMutMsg, /最小范围的定向验证/);

    const stopState = mod.evaluateTimeBudgetState({ startedAtMs: 0, nowMs: 93_000, budgetMs: 100_000 });
    assert.equal(stopState.stage, "exhausted");
  });

  it("2. UsageLedger tracks cacheReadTokens / cacheHitRate and formatHeadlessResult emits them", async () => {
    const { UsageLedger } = await import("../../dist/usage-ledger.js");
    const { formatHeadlessResult } = await import("../../dist/cli/headless-json.js");

    const ledger = new UsageLedger({
      inputUsdPerMillion: "0.14",
      cacheReadUsdPerMillion: "0.005",
      outputUsdPerMillion: "0.28",
    });
    ledger.record({
      promptTokens: 1000,
      cacheReadTokens: 800,
      completionTokens: 100,
    });
    const snap = ledger.snapshot();
    assert.equal(snap.cacheReadTokens, 800);
    assert.equal(snap.cacheHitRate, 0.8);
    assert.ok(snap.costUsd && Number(snap.costUsd) > 0);

    const jsonLine = formatHeadlessResult(
      { status: "succeeded", text: "done" },
      {
        sessionId: "sess-1",
        turnCount: 2,
        tokens: snap.totalTokens,
        promptTokens: snap.promptTokens,
        completionTokens: snap.completionTokens,
        tokenSource: "provider",
        cacheReadTokens: snap.cacheReadTokens,
        cacheHitRate: snap.cacheHitRate,
        costUsd: snap.costUsd,
      },
    );
    const parsed = JSON.parse(jsonLine);
    assert.equal(parsed.usage.cacheReadTokens, 800);
    assert.equal(parsed.usage.cacheHitRate, 0.8);
    assert.equal(parsed.usage.costUsd, snap.costUsd);
  });

  it("3. swebench-runner retries transient fast failures and appends container verification hint", async () => {
    const { buildSweBenchPrompt, runSweBenchInstance } = await import("../../dist/eval/swebench-runner.js");
    const prompt = buildSweBenchPrompt({
      instance_id: "repo-1",
      repo_dir: "/tmp/repo",
      problem_statement: "Fix bug X",
      docker_container: "swebench-eval-repo-1",
      test_command: "pytest tests/test_x.py",
    });
    assert.match(prompt, /--container swebench-eval-repo-1/);
    assert.match(prompt, /pytest tests\/test_x\.py/);

    let calls = 0;
    const outcome = await runSweBenchInstance(
      { instance_id: "repo-1", repo_dir: "/tmp/repo", problem_statement: "Fix bug X" },
      {
        maxRetries: 2,
        retryBackoffMs: 1,
        executor: async () => {
          calls++;
          if (calls === 1) {
            return { ok: false, patch: "", errorSummary: "429 rate limit" };
          }
          return {
            ok: true,
            patch: "diff --git a/x.py b/x.py\n+fixed\n",
            cacheHitRate: 0.82,
            costUsd: 0.0012,
          };
        },
      },
    );
    assert.equal(calls, 2);
    assert.equal(outcome.telemetry.attempts, 2);
    assert.equal(outcome.telemetry.ok, true);
    assert.equal(outcome.telemetry.cacheHitRate, 0.82);
    assert.ok(outcome.telemetry.patchBytes > 0);
  });

  it("4. OSWorld & WAA Python agents support screenshot persistence, loop guard, coord clamping, and session resume", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-bench-py-"));
    const pyScript = `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "benchmarks/osworld")
sys.path.insert(0, "benchmarks/waa/mm_agents/qling")
from qling_osworld_agent import (
    compact_a11y_tree,
    detect_action_loop,
    parse_qling_osworld_actions,
    save_observation_screenshot,
    to_host_path,
)
from agent import parse_qling_waa_action

assert to_host_path("/mnt/e/tmp/a.png", True) == "E:\\\\tmp\\\\a.png"
shot = save_observation_screenshot({"screenshot": b"PNGDATA"}, Path(${JSON.stringify(tmpDir)}), 1)
assert shot and Path(shot).read_bytes() == b"PNGDATA"

actions = parse_qling_osworld_actions(json.dumps({
    "type": "result",
    "result": json.dumps({"actions": ["pyautogui.click(9999, -5)", "DONE"]})
}))
assert actions == ["pyautogui.click(1919, 0)", "DONE"], actions

loop_msg = detect_action_loop([
    {"actions": ["pyautogui.click(10, 20)"]},
    {"actions": ["pyautogui.click(10, 20)"]},
])
assert loop_msg and "LOOP GUARD" in loop_msg

waa = parse_qling_waa_action(json.dumps({
    "type": "result",
    "session": {"id": "sess-waa"},
    "usage": {"costUsd": "0.004", "cacheHitRate": 0.75},
    "result": json.dumps({"action": "CLICK", "coordinates": [100, 200], "text": "", "done": False})
}))
assert waa["action"] == "CLICK" and waa["coordinates"] == [100, 200]
assert abs(waa["cost_usd"] - 0.004) < 1e-9
print("PY_BENCH_RESILIENCE_OK")
`;
    const pyCmd = process.platform === "win32" ? "python" : "python3";
    const { stdout } = await execFileAsync(pyCmd, ["-c", pyScript], { cwd: process.cwd() });
    assert.match(stdout, /PY_BENCH_RESILIENCE_OK/);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("5. OSWorld foreground-first compact_a11y_tree, build_wsl_env, and SoM annotation work cleanly", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-osworld-som-"));
    const pyScript = `
import sys
from pathlib import Path
from PIL import Image
sys.path.insert(0, "benchmarks/osworld")
from qling_osworld_agent import (
    build_wsl_env,
    extract_a11y_elements,
    save_annotated_screenshot,
)

env = build_wsl_env({"WSLENV": "EXISTING_VAR"}, deadline_ms=75000)
assert env["QLING_PERMISSIONS_MODE"] == "allow"
assert env["QLING_TRUST_ALL_WORKSPACES"] == "true"
assert "QLING_PERMISSIONS_MODE" in env["WSLENV"]
assert "QLING_TRUST_ALL_WORKSPACES" in env["WSLENV"]
assert "EXISTING_VAR" in env["WSLENV"]

ax_xml = """
<desktop>
  <application name="gnome-shell">
    <push-button name="01" showing="true" screencoord="(0, 0)" size="(0, 0)" />
    <push-button name="HiddenBtn" showing="false" screencoord="(10, 10)" size="(40, 20)" />
    <push-button name="Activities" showing="true" screencoord="(10, 5)" size="(80, 20)" />
  </application>
  <application name="gnome-control-center">
    <toggle-button name="Dim Screen" showing="true" screencoord="(500, 300)" size="(60, 30)" />
  </application>
</desktop>
"""
text, boxes = extract_a11y_elements(ax_xml, max_chars=2000)
assert "Dim Screen" in text
assert "HiddenBtn" not in text
assert text.index("Dim Screen") < text.index("Activities")
assert len(boxes) == 2 and boxes[0]["cx"] == 530 and boxes[0]["cy"] == 315

raw_png = Path(${JSON.stringify(tmpDir)}) / "base.png"
Image.new("RGB", (640, 480), color=(30, 30, 30)).save(raw_png)
som_path = save_annotated_screenshot({"screenshot": raw_png.read_bytes()}, Path(${JSON.stringify(tmpDir)}), 1, boxes)
assert som_path and (som_path.endswith("step_001_grid.jpg") or som_path.endswith("step_001_som.png")) and Path(som_path).exists()
print("PY_OSWORLD_SOM_OK")
`;
    const pyCmd = process.platform === "win32" ? "python" : "python3";
    const { stdout } = await execFileAsync(pyCmd, ["-c", pyScript], { cwd: process.cwd() });
    assert.match(stdout, /PY_OSWORLD_SOM_OK/);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
