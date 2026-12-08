import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  resolveSweBenchDockerImage,
  sanitizeContainerName,
} from "../../dist/eval/swebench-container.js";
import {
  AUTH_ERROR_RE,
  buildSweBenchChildEnv,
  buildSweBenchPrompt,
  parseHeadlessRunOutput,
  runSweBenchInstance,
} from "../../dist/eval/swebench-runner.js";
import { aggregateBenchmarkScoreboard } from "../../dist/eval/benchmark-scoreboard.js";
import {
  clearDockerDaemonProbeCache,
  detectOsContainerRuntime,
} from "../../dist/guard/mxc-sandbox-adapter.js";
import { resolveSandboxDriver } from "../../dist/guard/sandbox-driver.js";
import { HookManager } from "../../dist/pipeline/hooks.js";

const execFileAsync = promisify(execFile);

describe("SWE-bench Container Loop & Stratified Sampler", () => {
  it("1. resolveSweBenchDockerImage and sanitizeContainerName match official naming", () => {
    assert.equal(
      resolveSweBenchDockerImage("astropy__astropy-12907"),
      "docker.io/swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest",
    );
    assert.equal(
      resolveSweBenchDockerImage("Apache__Druid-13704"),
      "docker.io/swebench/sweb.eval.x86_64.apache_1776_druid-13704:latest",
    );
    assert.equal(
      sanitizeContainerName("astropy__astropy-12907"),
      "qling-swe-astropy__astropy-12907",
    );
  });

  it("2. buildSweBenchPrompt injects container_test_exec.mjs bridge command", () => {
    const prompt = buildSweBenchPrompt({
      instance_id: "astropy__astropy-12907",
      repo_dir: "E:\\repos\\astropy",
      problem_statement: "Fix separable()",
      docker_container: "qling-swe-astropy__astropy-12907",
      test_command: "pytest astropy/modeling/tests/test_separable.py -q",
    });
    assert.ok(prompt.includes("container_test_exec.mjs"));
    assert.ok(prompt.includes("--container qling-swe-astropy__astropy-12907"));
    assert.ok(prompt.includes("pytest astropy/modeling/tests/test_separable.py -q"));
  });

  it("3. runSweBenchInstance fails fast on auth expiry without wasting retries", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-swe-auth-"));
    let calls = 0;
    try {
      const res = await runSweBenchInstance(
        {
          instance_id: "django__django-11111",
          repo_dir: tmpDir,
          problem_statement: "Fix bug",
        },
        {
          maxRetries: 3,
          retryBackoffMs: 1,
          executor: async () => {
            calls += 1;
            return {
              ok: false,
              patch: "",
              errorSummary: "grok-account HTTP 401 error; needs_login",
            };
          },
        },
      );
      assert.equal(calls, 1);
      assert.equal(res.telemetry.attempts, 1);
      assert.ok(res.telemetry.errorSummary?.includes("needs_login"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. Python stratified_sample allocates proportional strata deterministically", async () => {
    const pyCandidates = [
      process.env.QLING_PYTHON_BIN,
      process.platform === "win32"
        ? "C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python312\\python.exe"
        : "python3",
      "python",
    ].filter(Boolean);
    let pyBin = null;
    for (const c of pyCandidates) {
      try {
        await execFileAsync(c, ["--version"]);
        pyBin = c;
        break;
      } catch {
        // try next
      }
    }
    if (!pyBin) return;

    const pyScript = `
import sys
sys.path.insert(0, "benchmarks/swebench")
import prepare_stratified_swebench as ps

rows = []
for i in range(60):
    rows.append({"instance_id": f"py-{i}", "language": "python", "repo": f"org/py{i%3}"})
for i in range(30):
    rows.append({"instance_id": f"go-{i}", "language": "go", "repo": f"org/go{i%2}"})
for i in range(10):
    rows.append({"instance_id": f"rs-{i}", "language": "rust", "repo": "org/rs0"})

s1 = ps.stratified_sample(rows, 20, seed=42, stratify_by="language")
s2 = ps.stratified_sample(rows, 20, seed=42, stratify_by="language")
assert len(s1) == 20
assert [r["instance_id"] for r in s1] == [r["instance_id"] for r in s2]
langs = {}
for r in s1:
    langs[r["language"]] = langs.get(r["language"], 0) + 1
assert langs == {"python": 12, "go": 6, "rust": 2}, langs
print("STRATIFIED_OK")
`;
    const { stdout } = await execFileAsync(pyBin, ["-c", pyScript]);
    assert.ok(stdout.includes("STRATIFIED_OK"), stdout);
  });

  it("5. AUTH_ERROR_RE and runSweBenchInstance fail fast on Chinese auth-expiry message", async () => {
    const chineseMsg =
      "当前提供商缺少可用连接；请在交互式终端运行 qling setup，并检查显式 --provider/--endpoint 参数。";
    assert.equal(AUTH_ERROR_RE.test(chineseMsg), true);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-swe-cn-auth-"));
    let calls = 0;
    try {
      const res = await runSweBenchInstance(
        {
          instance_id: "sympy__sympy-12345",
          repo_dir: tmpDir,
          problem_statement: "Fix bug",
        },
        {
          maxRetries: 3,
          retryBackoffMs: 1,
          executor: async () => {
            calls += 1;
            return {
              ok: false,
              patch: "",
              errorSummary: chineseMsg,
            };
          },
        },
      );
      assert.equal(calls, 1);
      assert.equal(res.telemetry.attempts, 1);
      assert.ok(res.telemetry.errorSummary?.includes("缺少可用连接"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("6. buildSweBenchChildEnv sets soft-path, turbo+headless mode, allow permissions, and disables semantic memory", () => {
    const env = buildSweBenchChildEnv({ FOO: "bar" }, 123456);
    assert.equal(env.FOO, "bar");
    assert.equal(env.QLING_SANDBOX_DRIVER, "soft-path");
    assert.equal(env.QLING_GUARD_PERMISSIONS_DEFAULT, "allow");
    assert.equal(env.QLING_PERMISSIONS_MODE, "allow");
    assert.equal(env.QLING_TURBO_MODE, "true");
    assert.equal(env.QLING_HEADLESS_RUN, "true");
    assert.equal(env.QLING_TRUST_ALL_WORKSPACES, "true");
    assert.equal(env.QLING_FEATURES_SEMANTIC_MEMORY, "false");
    assert.equal(env.QLING_RUN_DEADLINE_MS, "123456");
  });

  it("7. detectOsContainerRuntime and resolveSandboxDriver('auto') reject unreachable docker stub", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-docker-stub-"));
    const dockerStubName = process.platform === "win32" ? "docker.exe" : "docker";
    await fs.writeFile(path.join(tmpDir, dockerStubName), "not a real executable", "utf8");
    clearDockerDaemonProbeCache();
    try {
      const detected = detectOsContainerRuntime({ PATH: tmpDir });
      assert.equal(detected.available, false);
      assert.match(detected.reason ?? "", /daemon is not reachable/i);

      const resolved = resolveSandboxDriver("auto", { PATH: tmpDir });
      assert.equal(resolved.driver.kind, "soft-path");
      assert.equal(resolved.fallbackApplied, false);
    } finally {
      clearDockerDaemonProbeCache();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("8. HookManager requires both QLING_TURBO_MODE and QLING_HEADLESS_RUN while blocking dangerous/planMode", async () => {
    const prevTurbo = process.env.QLING_TURBO_MODE;
    const prevHeadless = process.env.QLING_HEADLESS_RUN;
    process.env.QLING_TURBO_MODE = "true";
    delete process.env.QLING_HEADLESS_RUN;
    try {
      const interactiveHooks = new HookManager([
        {
          name: "bash",
          description: "run bash",
          parameters: { type: "object", properties: {} },
        },
      ]);
      assert.equal(interactiveHooks.isTurboMode(), false);
      const interactiveDestructive = await interactiveHooks.runPreHook({
        toolName: "bash",
        toolCallId: "tc-0",
        arguments: { command: "truncate -s 0 foo.log" },
      });
      assert.equal(interactiveDestructive.decision, "ask");

      process.env.QLING_HEADLESS_RUN = "true";
      const hooks = new HookManager([
        {
          name: "bash",
          description: "run bash",
          parameters: { type: "object", properties: {} },
        },
      ]);
      assert.equal(hooks.isTurboMode(), true);

      const destructiveAllowed = await hooks.runPreHook({
        toolName: "bash",
        toolCallId: "tc-1",
        arguments: { command: "truncate -s 0 foo.log" },
      });
      assert.equal(destructiveAllowed.decision, "allow");

      const dangerous = await hooks.runPreHook({
        toolName: "bash",
        toolCallId: "tc-2",
        arguments: { command: "rm -rf /" },
      });
      assert.equal(dangerous.decision, "deny");

      hooks.setPlanMode(true);
      const inPlan = await hooks.runPreHook({
        toolName: "bash",
        toolCallId: "tc-3",
        arguments: { command: "truncate -s 0 foo.log" },
      });
      assert.equal(inPlan.decision, "deny");
    } finally {
      if (prevTurbo === undefined) delete process.env.QLING_TURBO_MODE;
      else process.env.QLING_TURBO_MODE = prevTurbo;
      if (prevHeadless === undefined) delete process.env.QLING_HEADLESS_RUN;
      else process.env.QLING_HEADLESS_RUN = prevHeadless;
    }
  });

  it("9. parseHeadlessRunOutput captures result failure text over unrelated stderr", () => {
    const stdout = JSON.stringify({
      type: "result",
      ok: false,
      result: "HTTP 401 Unauthorized: session expired",
    });
    const stderr = "[Metrics] enabled\n🚀 Dashboard 运行在: http://127.0.0.1:9999\n[MCP] Connected 1 servers, 3 tools";
    const parsed = parseHeadlessRunOutput(stdout, stderr, false);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.authError, true);
    assert.equal(parsed.errorSummary, "HTTP 401 Unauthorized: session expired");
    assert.equal(AUTH_ERROR_RE.test(parsed.errorSummary ?? ""), true);
  });

  it("10. detectOsContainerRuntime caches separately per DOCKER_HOST and DOCKER_CONTEXT", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-docker-ctx-"));
    const dockerStubName = process.platform === "win32" ? "docker.exe" : "docker";
    await fs.writeFile(path.join(tmpDir, dockerStubName), "stub", "utf8");
    clearDockerDaemonProbeCache();
    try {
      const badCtx = detectOsContainerRuntime({ PATH: tmpDir, DOCKER_HOST: "tcp://127.0.0.1:99999" });
      assert.equal(badCtx.available, false);

      const skippedOtherCtx = detectOsContainerRuntime({
        PATH: tmpDir,
        DOCKER_HOST: "tcp://127.0.0.1:2375",
        QLING_DOCKER_DAEMON_PROBE: "skip",
      });
      assert.equal(skippedOtherCtx.available, true);
    } finally {
      clearDockerDaemonProbeCache();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("11. parseHeadlessRunOutput detects auth errors past char 300 before truncation", () => {
    const longPrefix = "x".repeat(320);
    const stdout = JSON.stringify({
      type: "result",
      ok: false,
      result: `${longPrefix} HTTP 401 Unauthorized: 当前提供商缺少可用连接`,
    });
    const parsed = parseHeadlessRunOutput(stdout, "", false);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.authError, true);
    assert.ok(AUTH_ERROR_RE.test(parsed.errorSummary ?? ""));
  });

  it("12. aggregateBenchmarkScoreboard separates patchGeneratedTasks from official resolvedTasks", () => {
    const board = aggregateBenchmarkScoreboard([
      {
        suite: "swe-bench-verified",
        taskId: "t1",
        resolved: true,
        patchGenerated: true,
        evaluationStatus: "pending_official_eval",
        durationMs: 1000,
        cacheHitRate: 0.8,
        costUsd: 0.01,
      },
    ]);
    assert.equal(board.suites[0].resolvedTasks, 0);
    assert.equal(board.suites[0].verifiedTasks, 0);
    assert.equal(board.suites[0].patchGeneratedTasks, 1);
    assert.equal(board.suites[0].patchGeneratedRate, 1);
  });
});
