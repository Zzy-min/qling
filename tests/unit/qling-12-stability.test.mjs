import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { buildSafeEnv, decodeShellOutput, runBash } from "../../dist/tools/bash.js";
import { runWithRuntimeRoots } from "../../dist/runtime-paths.js";
import { runPatch } from "../../dist/tools/patch.js";
import { CuaMcpDriver, resolveDefaultCuaDriverPath } from "../../dist/computer-use/driver.js";
import {
  buildComputerUseDoctorCheck,
  buildDoctorReport,
  buildEnvHarmonyCheck,
} from "../../dist/doctor.js";
import {
  isNonProjectDeliverablePath,
  isVerificationCandidateRelevant,
  requiresProjectVerificationForPaths,
  resolveAutoVerifyTimeoutMs,
  runWriteToolVerification,
} from "../../dist/execution/verification-loop.js";
import { selectToolsForRequest } from "../../dist/harness/tool-capability.js";
import { classifyToolInvocation } from "../../dist/harness/tool-capability.js";
import { resolveEffectiveToolTimeoutMs } from "../../dist/agent/tool-orchestrator.js";
import { buildToolRegistry } from "../../dist/tools/index.js";
import { computerUseTool } from "../../dist/computer-use/schema.js";
import { bgWaitTool } from "../../dist/tools/bg-task.js";
import { RecoveryController } from "../../dist/execution/recovery-controller.js";
import { ExecutionEventBus } from "../../dist/execution/event-bus.js";
import { RunCheckpointStore } from "../../dist/runtime/run-checkpoint.js";
import { runVisionAnalyze, shouldBypassProxyForUrl, visionAnalyzeTool } from "../../dist/tools/vision-analyze.js";
import { isPlanRelevantToPrompt } from "../../dist/plan/task-plan.js";
import { DesktopSessionSupervisor } from "../../dist/desktop/session-supervisor.js";
import { runVerify } from "../../dist/tools/verify.js";
import { distillSuccessfulBashPractices, runInnerIterationLoop } from "../../dist/agent/main-loop.js";
import { ContextCompactor } from "../../dist/context-compactor.js";
import { ComputerUseController } from "../../dist/computer-use/controller.js";
import { RunEfficiencyGuard } from "../../dist/agent/run-efficiency.js";
import { buildFactLedger, unresolvedVerifications } from "../../dist/context-compactor.js";
import { HookManager } from "../../dist/pipeline/hooks.js";
import { guardConfigFromEnv } from "../../dist/config.js";
import { bashTool } from "../../dist/tools/bash.js";
import { execFileSync, spawnSync } from "node:child_process";

test("RC-01: decodeShellOutput decodes Windows GB18030/CP936 stderr cleanly without U+FFFD mojibake and preserves UTF-8", () => {
  // Real CP936 bytes for "系统找不到指定的路径。\r\n"
  const cp936Bytes = Buffer.from([
    0xcf, 0xb5, 0xcd, 0xb3, 0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd,
    0xd6, 0xb8, 0xb6, 0xa8, 0xb5, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6,
    0xa1, 0xa3, 0x0d, 0x0a,
  ]);
  const decodedWin = decodeShellOutput(cp936Bytes, { platform: "win32" });
  assert.equal(decodedWin.includes("\uFFFD"), false);
  assert.equal(decodedWin, "系统找不到指定的路径。\r\n");

  // Valid UTF-8 Chinese + emoji remains intact on win32
  const utf8Bytes = Buffer.from("验证通过 ✅ 100%", "utf-8");
  assert.equal(decodeShellOutput(utf8Bytes, { platform: "win32" }), "验证通过 ✅ 100%");

  // Truncated UTF-8 multi-byte tail at cap does not corrupt earlier UTF-8 text into GB18030
  const truncatedUtf8 = Buffer.from("多步骤任务输出正常——中", "utf-8").subarray(0, -1);
  const decodedTruncated = decodeShellOutput(truncatedUtf8, { platform: "win32", truncated: true });
  assert.equal(decodedTruncated.includes("\uFFFD"), false);
  assert.equal(decodedTruncated, "多步骤任务输出正常——");
});

test("RC-01: buildSafeEnv injects UTF-8 Python defaults on Windows and runBash decodes real cmd.exe Chinese error", async () => {
  const safe = buildSafeEnv([], {});
  if (process.platform === "win32") {
    assert.equal(safe.PYTHONUTF8, "1");
    assert.equal(safe.PYTHONIOENCODING, "utf-8");

    const res = await runBash({ command: "dir Z:\\__nonexistent_qling_12_path__" });
    assert.equal(res.is_error, true);
    const errText = String(res.error ?? res.output ?? "");
    assert.ok(errText.length > 0);
    assert.equal(errText.includes("\uFFFD"), false, `Expected clean error output, got: ${errText}`);
  }
});

test("RC-05: runPatch succeeds on Windows files with mixed CRLF and LF line endings", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-12-patch-"));
  try {
    const file = path.join(tmpDir, "mixed.ts");
    // Mixed CRLF in original section + LF in appended section
    const mixedContent =
      "export function alpha() {\r\n  return 1;\r\n}\r\n\nexport function beta() {\n  return 2;\n}\n";
    await fs.writeFile(file, mixedContent, "utf-8");

    const res = await runPatch({
      path: file,
      __qling_workspace_dir: tmpDir,
      chunks: [
        {
          search: "export function alpha() {\n  return 1;\n}",
          replace: "export function alpha() {\n  return 42;\n}",
        },
      ],
    });
    assert.equal(res.is_error, undefined, String(res.error ?? res.output ?? ""));
    const updated = await fs.readFile(file, "utf-8");
    assert.match(updated, /return 42;/);
    assert.match(updated, /export function beta\(\)/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("RC-03 & RC-06: resolveDefaultCuaDriverPath discovers binary on PATH and doctor checks env harmony without mutating summary", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-12-cua-"));
  try {
    const fakeBin = path.join(tmpDir, process.platform === "win32" ? "cua-driver.exe" : "cua-driver");
    await fs.writeFile(fakeBin, "binary", "utf-8");

    const found = resolveDefaultCuaDriverPath({ PATH: tmpDir }, process.platform);
    assert.equal(found, fakeBin);

    const cuCheck = buildComputerUseDoctorCheck({ PATH: tmpDir });
    assert.equal(cuCheck.status, "pass");
    assert.match(cuCheck.detail, /cua-driver/);

    const harmonyWarn = buildEnvHarmonyCheck({
      QLING_LLM_PROVIDER: "mistral",
      QLING_LLM_MODEL: "deepseek-v4-1-flash-1017",
      HTTP_PROXY: "http://127.0.0.1:7897",
      NODE_USE_ENV_PROXY: "0",
    });
    assert.equal(harmonyWarn.status, "warn");
    assert.match(harmonyWarn.detail, /provider\(mistral\)\/model\(deepseek/);
    assert.match(harmonyWarn.detail, /NODE_USE_ENV_PROXY=0/);

    const report = await buildDoctorReport(
      {
        workspaceDir: tmpDir,
        agentLoop: {
          getSessionId: () => "sess-doc",
          getSessionStats: () => ({ sessionId: "sess-doc", turnCount: 1, tokens: 10 }),
          getPermissionMode: () => "ask",
        },
      },
      {
        env: {
          QLING_FILE_STATE_DIR: tmpDir,
          QLING_FILE_CACHE_DIR: tmpDir,
          QLING_LLM_PROVIDER: "deepseek",
          QLING_LLM_MODEL: "deepseek-chat",
          QLING_LLM_ENDPOINT: "https://api.deepseek.com",
          QLING_LLM_API_KEY: "sk-test",
          QLING_CHANNEL_TELEGRAM_TOKEN: "tg-secret-token",
        },
        exists: () => true,
        gitBranch: () => "main",
        nodeVersion: "22.23.3",
        daemonProbe: async () => ({ ok: true, detail: "ok" }),
        ollamaProbe: async () => ({ ok: true, detail: "ok" }),
      }
    );
    const totalCounted = report.summary.pass + report.summary.warn + report.summary.fail;
    assert.equal(report.checks.length, totalCounted, "summary counts must match checks.length exactly");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("RC-B: runBash on Windows preserves double quotes cleanly without escaping into backslash-quote", async () => {
  if (process.platform !== "win32") return;
  // bash resolves cwd against the runtime roots; without a pinned workspace the call fails before
  // the quoting path is exercised.
  const workspaceDir = process.cwd();
  const roots = { workspaceDir, fileStateDir: workspaceDir, fileCacheDir: workspaceDir };
  const run = (command) => runWithRuntimeRoots(roots, () => runBash({ command }));

  const echoRes = await run('echo "HELLO_WORLD"');
  assert.equal(echoRes.is_error, undefined, String(echoRes.error ?? echoRes.output ?? ""));
  assert.match(String(echoRes.output ?? ""), /"HELLO_WORLD"/);

  // This asserts quote handling, not that a `python` alias exists on PATH (runners often only
  // ship `python3` or a versioned install). Pick whichever interpreter actually runs.
  const pythonCmd = (() => {
    for (const candidate of ["python", "python3"]) {
      try {
        const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
        if (probe.status === 0) return candidate;
      } catch {
        // try the next candidate
      }
    }
    return null;
  })();
  if (!pythonCmd) return;
  const pyRes = await run(`${pythonCmd} -c "import sys; print('QUOTED_OK', sys.version_info[0])"`);
  assert.equal(pyRes.is_error, undefined, String(pyRes.error ?? pyRes.output ?? ""));
  assert.match(String(pyRes.output ?? ""), /QUOTED_OK\s+\d/);
});

test("RC-A: isNonProjectDeliverablePath & ecosystem relevance prevent post-write npm test freeze on scratch/non-Node scripts", async () => {
  assert.equal(isNonProjectDeliverablePath(".tmp-heart/probe_env.py"), true);
  assert.equal(isNonProjectDeliverablePath(".tmp-heart\\probe_screen.ps1"), true);
  assert.equal(isNonProjectDeliverablePath("qling_tmp/extract.py"), true);
  assert.equal(isNonProjectDeliverablePath("tmp/check.py"), true);
  assert.equal(isNonProjectDeliverablePath("src/agent/main-loop.ts"), false);

  assert.equal(isVerificationCandidateRelevant("project:node:test", ["script.py", "helper.ps1"]), false);
  assert.equal(isVerificationCandidateRelevant("project:node:test", ["src/app.ts"]), true);
  assert.equal(isVerificationCandidateRelevant("project:python:pytest", ["src/app.ts"]), false);
  assert.equal(isVerificationCandidateRelevant("project:python:pytest", ["src/extract.py"]), true);
  assert.equal(resolveAutoVerifyTimeoutMs({}), 120_000);
  assert.equal(resolveAutoVerifyTimeoutMs({ QLING_VERIFY_TIMEOUT_MS: "45000" }), 45_000);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-12-verify-skip-"));
  try {
    let verifierCalled = 0;
    const bus = new ExecutionEventBus();
    bus.startRun({ runId: "run-rc-a", sessionId: "sess-rc-a" });
    const recovery = new RecoveryController();
    recovery.startRun({ runId: "run-rc-a", sessionId: "sess-rc-a", originalTask: "helper py" });

    // Writing a .py helper script outside .tmp-heart/ when only project:node:test is configured
    const t0 = Date.now();
    const outcome = await runWriteToolVerification(
      [{ call: { id: "c1", name: "write", arguments: { path: "helper.py", content: "print(1)\n" } } }],
      {
        verificationCommand: null,
        workspaceDir: tmpDir,
        projectProfile: {
          revision: "r1",
          dirtyFingerprint: "d1",
          parserVersion: "project-profile-v3",
          ecosystems: ["node"],
          manifests: ["package.json"],
          lockfiles: [],
          testCommands: [
            { id: "project:node:test", stage: "targeted", command: "npm test", reason: "node test" },
          ],
          runtime: "native",
          environmentStatus: "ready",
          blockers: [],
        },
        observations: [
          {
            tool: "write",
            failed: false,
            actionFingerprint: "write:helper.py",
            mutation: "created",
            targetPath: "helper.py",
            changedPaths: ["helper.py"],
          },
        ],
        runCommand: async () => {
          verifierCalled++;
          return { code: 0, stdout: "", stderr: "" };
        },
        recoveryController: recovery,
        executionEventBus: bus,
        emit() {},
        getRecoveryState: () => recovery.getRecoveryState(),
        verifier: { verify: async () => ({ verdict: "PASS", details: "ok" }) },
        messages: [],
        runId: "run-rc-a",
      }
    );
    const elapsed = Date.now() - t0;
    assert.equal(verifierCalled, 0, "project:node:test must NOT run when only helper.py changed");
    assert.equal(outcome.kind, "advisory");
    assert.ok(elapsed < 1000, `Expected fast completion < 1000ms, got ${elapsed}ms`);

    // Also verify .tmp-heart/probe_env.py short-circuits cleanly as deliverable without running project tests
    const deliverableOutcome = await runWriteToolVerification(
      [{ call: { id: "c2", name: "write", arguments: { path: ".tmp-heart/probe_env.py", content: "print(1)\n" } } }],
      {
        verificationCommand: null,
        workspaceDir: tmpDir,
        projectProfile: {
          revision: "r1",
          dirtyFingerprint: "d1",
          parserVersion: "project-profile-v3",
          ecosystems: ["node"],
          manifests: ["package.json"],
          lockfiles: [],
          testCommands: [
            { id: "project:node:test", stage: "targeted", command: "npm test", reason: "node test" },
          ],
          runtime: "native",
          environmentStatus: "ready",
          blockers: [],
        },
        observations: [
          {
            tool: "write",
            failed: false,
            actionFingerprint: "write:.tmp-heart/probe_env.py",
            mutation: "created",
            targetPath: ".tmp-heart/probe_env.py",
            changedPaths: [".tmp-heart/probe_env.py"],
          },
        ],
        runCommand: async () => {
          verifierCalled++;
          return { code: 0, stdout: "", stderr: "" };
        },
        recoveryController: recovery,
        executionEventBus: bus,
        emit() {},
        getRecoveryState: () => recovery.getRecoveryState(),
        verifier: { verify: async () => ({ verdict: "PASS", details: "ok" }) },
        messages: [],
        runId: "run-rc-a",
      }
    );
    assert.equal(verifierCalled, 0);
    assert.equal(deliverableOutcome.kind, "deliverable");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("RC-C: selectToolsForRequest retains computer_use for Chinese desktop prompts when enabled, and excludes it when absent", () => {
  const withoutCu = buildToolRegistry().filter((t) => t.name !== "computer_use");
  const selectedWithout = selectToolsForRequest(withoutCu, "使用computer use 在画图板上画一个爱心", 8);
  assert.equal(selectedWithout.some((t) => t.name === "computer_use"), false);

  const withCu = [...withoutCu, computerUseTool];
  const selectedWith = selectToolsForRequest(withCu, "使用computer use 在画图板上画一个爱心", 8);
  assert.equal(selectedWith.some((t) => t.name === "computer_use"), true);
});

test("Systemic #1: RunCheckpointStore hashes untracked files in parallel without per-file git subprocess stall", async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "qling-12-cp-ws-"));
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "qling-12-cp-state-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "test@example.local"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: ws });
    await fs.writeFile(path.join(ws, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: ws });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: ws });

    await Promise.all(
      Array.from({ length: 40 }, (_, idx) =>
        fs.writeFile(path.join(ws, `untracked-${idx}.py`), `print(${idx})\n`, "utf8")
      )
    );

    const store = new RunCheckpointStore({ stateDir: state, workspaceDir: ws, runId: "run-fast-cp" });
    const t0 = Date.now();
    const saved = await store.save({
      sequence: 1,
      phase: "verify",
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costIsPartial: false, usageIsIncomplete: false, incompleteReasons: [] },
      toolMetrics: { calls: 1, failures: 0, policyRedirects: 0 },
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2000, `Expected <2000ms for 40 untracked files, took ${elapsedMs}ms`);
    assert.deepEqual(await store.assessWorkspace(saved), { consistent: true, mismatches: [] });

    await fs.writeFile(path.join(ws, "untracked-5.py"), "print(999)\n", "utf8");
    const modAssess = await store.assessWorkspace(saved);
    assert.equal(modAssess.consistent, false);
    assert.ok(modAssess.mismatches.includes("untracked-5.py"));

    await fs.writeFile(path.join(ws, "untracked-extra.py"), "print('extra')\n", "utf8");
    const addAssess = await store.assessWorkspace(saved);
    assert.equal(addAssess.consistent, false);
    assert.ok(addAssess.mismatches.includes("<changed-file-set>"));
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
    await fs.rm(state, { recursive: true, force: true });
  }
});

test("Systemic #2: shouldBypassProxyForUrl honors NO_PROXY and runVisionAnalyze retries direct on TLS proxy disconnect", async () => {
  assert.equal(
    shouldBypassProxyForUrl("https://api.deepseek.com/chat/completions", {
      NO_PROXY: "localhost,127.0.0.1,api.deepseek.com",
    }),
    true
  );
  assert.equal(
    shouldBypassProxyForUrl("https://api.openai.com/v1/chat/completions", {
      NO_PROXY: "localhost,api.deepseek.com",
    }),
    false
  );

  // Case A: endpoint in NO_PROXY passes proxy: false immediately
  const configsA = [];
  const resA = await runVisionAnalyze(
    {
      image_path: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      prompt: "inspect",
    },
    {
      env: {
        DEEPSEEK_API_KEY: "ds-key",
        NO_PROXY: "api.deepseek.com",
      },
      postImpl: async (_url, _body, cfg) => {
        configsA.push(cfg);
        return { data: { choices: [{ message: { content: "DIRECT_OK" } }] } };
      },
    }
  );
  assert.equal(resA.is_error, undefined);
  assert.equal(configsA[0].proxy, false);

  // Case B: endpoint not in NO_PROXY retries once with proxy: false after TLS socket disconnect
  const configsB = [];
  let attemptB = 0;
  const resB = await runVisionAnalyze(
    {
      image_path: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      prompt: "inspect",
    },
    {
      env: {
        DEEPSEEK_API_KEY: "ds-key",
      },
      postImpl: async (_url, _body, cfg) => {
        attemptB++;
        configsB.push(cfg);
        if (attemptB === 1) {
          throw new Error("Client network socket disconnected before secure TLS connection was established");
        }
        return { data: { choices: [{ message: { content: "RETRY_DIRECT_OK" } }] } };
      },
    }
  );
  assert.equal(resB.is_error, undefined);
  assert.equal(configsB.length, 2);
  assert.equal(configsB[0].proxy, undefined);
  assert.equal(configsB[1].proxy, false);
});

test("Systemic #3: isPlanRelevantToPrompt rejects stale or cross-session plan on generic '继续'", () => {
  const now = 1_795_652_600_000;
  const staleNewsPlan = {
    planId: "plan_news",
    objective: "汇总今天的新闻头条",
    baselineObjectiveHash: "h1",
    strategyTier: "full_plan",
    status: "pending",
    steps: [{ id: "step-1", title: "news", dependsOn: [], order: 1, requiredTools: [], expectedOutput: "", acceptanceCriteria: "", status: "pending", recoveryStrategy: "", updatedAt: now - 10 * 3600_000 }],
    replanCount: 0,
    replanHistory: [],
    createdAt: now - 10 * 3600_000,
    updatedAt: now - 10 * 3600_000,
  };
  assert.equal(isPlanRelevantToPrompt(staleNewsPlan, "继续", { nowMs: now }), false);

  const crossSessionFreshPlan = {
    ...staleNewsPlan,
    sessionId: "session-other",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };
  assert.equal(
    isPlanRelevantToPrompt(crossSessionFreshPlan, "继续", { sessionId: "session-current", nowMs: now }),
    false
  );

  const sameSessionFreshPlan = {
    ...staleNewsPlan,
    sessionId: "session-current",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };
  assert.equal(
    isPlanRelevantToPrompt(sameSessionFreshPlan, "继续", { sessionId: "session-current", nowMs: now }),
    true
  );
});

test("Systemic #4 & #5: bg_wait honors timeout_ms up to 600s and Windows runBash exits promptly after spawning detached child", async () => {
  const cap = classifyToolInvocation({
    name: "bg_wait",
    arguments: { task_id: "t1", timeout_ms: 180000 },
    definition: bgWaitTool,
  });
  const effectiveTimeout = resolveEffectiveToolTimeoutMs(
    { name: "bg_wait", arguments: { task_id: "t1", timeout_ms: 180000 } },
    cap
  );
  assert.ok(effectiveTimeout !== undefined && effectiveTimeout >= 180_000, `Got ${effectiveTimeout}`);

  if (process.platform === "win32") {
    const t0 = Date.now();
    // Spawn a detached child holding inherited stdio pipe handles for 8s via cmd /c start /b
    const ws = process.cwd();
    const res = await runWithRuntimeRoots(
      { workspaceDir: ws, fileStateDir: ws, fileCacheDir: ws },
      () => runBash({ command: 'start "" /b ping -n 8 127.0.0.1 >nul', timeout: 30 })
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(res.is_error, undefined, String(res.error ?? res.output ?? ""));
    assert.ok(elapsedMs < 6000, `Expected prompt exit drain < 6000ms, got ${elapsedMs}ms`);
  }
});

test("Regression: isPlanRelevantToPrompt rejects unowned plan on generic '继续' when sessionId is specified", () => {
  const now = 1_795_656_800_000;
  const unownedNewsPlan = {
    planId: "plan_news_unowned",
    objective: "汇总今天的新闻头条",
    baselineObjectiveHash: "h1",
    strategyTier: "full_plan",
    status: "pending",
    steps: [],
    replanCount: 0,
    replanHistory: [],
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };
  assert.equal(
    isPlanRelevantToPrompt(unownedNewsPlan, "继续", { sessionId: "sess-ppt", nowMs: now }),
    false
  );
  assert.equal(
    isPlanRelevantToPrompt({ ...unownedNewsPlan, sessionId: "sess-ppt" }, "继续", { sessionId: "sess-ppt", nowMs: now }),
    true
  );
});

test("Regression: runVisionAnalyze falls back to active LLM when primary vision endpoint hits TLS disconnect", async () => {
  const calls = [];
  const res = await runVisionAnalyze(
    {
      image_path: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      prompt: "inspect slide overlap",
    },
    {
      env: {
        QLING_VISION_PROVIDER: "deepseek",
        QLING_VISION_ENDPOINT: "https://api.deepseek.com",
        QLING_VISION_MODEL: "deepseek-flash",
        DEEPSEEK_API_KEY: "ds-key",
        QLING_LLM_PROVIDER: "mistral",
        QLING_LLM_ENDPOINT: "https://api.mistral.ai/v1",
        QLING_LLM_MODEL: "deepseek-v4-1-flash-1017",
        MISTRAL_API_KEY: "test-key",
      },
      postImpl: async (url, body, cfg) => {
        calls.push({ url, model: body.model, auth: cfg?.headers?.Authorization, proxy: cfg?.proxy });
        if (String(url).includes("api.deepseek.com")) {
          throw new Error("Client network socket disconnected before secure TLS connection was established");
        }
        return { data: { choices: [{ message: { content: "FALLBACK_MISTRAL_OK" } }] } };
      },
    }
  );

  assert.equal(res.is_error, undefined, res.output);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
  assert.equal(calls[0].proxy, undefined);
  assert.equal(calls[1].url, "https://api.deepseek.com/chat/completions");
  assert.equal(calls[1].proxy, false);
  assert.equal(calls[2].url, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(calls[2].model, "deepseek-v4-1-flash-1017");
  assert.equal(calls[2].auth, "Bearer test-key");
  assert.equal(res.meta?.provider, "mistral");
  assert.equal(res.meta?.model, "deepseek-v4-1-flash-1017");
  assert.equal(res.meta?.fallbackFrom, "deepseek");
  assert.ok(res.output.includes("FALLBACK_MISTRAL_OK"));
});

test("Regression: DesktopSessionSupervisor auto-wires computer_use despite schema default false and respects explicit opt-out", async () => {
  const prevFeature = process.env.QLING_FEATURES_COMPUTER_USE;
  const prevDriver = process.env.QLING_COMPUTER_USE_DRIVER_PATH;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-autowire-"));
  const stateDir = path.join(tmpDir, ".qling");
  const envFile = path.join(stateDir, ".env");

  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(envFile, "", "utf8");

    // Case 1: QLING_FEATURES_COMPUTER_USE unset -> applyConfigToProcessEnv sets default "false",
    // yet supervisor still auto-wires computer_use when driverPath exists.
    delete process.env.QLING_FEATURES_COMPUTER_USE;
    delete process.env.QLING_COMPUTER_USE_DRIVER_PATH;
    const supOn = new DesktopSessionSupervisor({
      workspaceDir: tmpDir,
      stateDir,
      envFile,
      onPushEvent: () => {},
      computerUseDriverPath: "C:\\mock\\cua-driver.exe",
    });
    try {
      await supOn.init();
      assert.equal(process.env.QLING_FEATURES_COMPUTER_USE, "true");
      assert.equal(process.env.QLING_COMPUTER_USE_DRIVER_PATH, "C:\\mock\\cua-driver.exe");
      assert.equal(buildToolRegistry().some((t) => t.name === "computer_use"), true);
    } finally {
      await supOn.shutdown();
    }

    // Case 2: explicit QLING_FEATURES_COMPUTER_USE=false before startup is honored
    process.env.QLING_FEATURES_COMPUTER_USE = "false";
    delete process.env.QLING_COMPUTER_USE_DRIVER_PATH;
    const supOff = new DesktopSessionSupervisor({
      workspaceDir: tmpDir,
      stateDir,
      envFile,
      onPushEvent: () => {},
      computerUseDriverPath: "C:\\mock\\cua-driver.exe",
    });
    try {
      await supOff.init();
      assert.equal(process.env.QLING_FEATURES_COMPUTER_USE, "false");
      assert.equal(buildToolRegistry().some((t) => t.name === "computer_use"), false);
    } finally {
      await supOff.shutdown();
    }
  } finally {
    if (prevFeature === undefined) delete process.env.QLING_FEATURES_COMPUTER_USE;
    else process.env.QLING_FEATURES_COMPUTER_USE = prevFeature;
    if (prevDriver === undefined) delete process.env.QLING_COMPUTER_USE_DRIVER_PATH;
    else process.env.QLING_COMPUTER_USE_DRIVER_PATH = prevDriver;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: _scratch/ and scratch/ are treated as non-project deliverables and verify lists registered commands on miss", async () => {
  assert.equal(isNonProjectDeliverablePath("_scratch/draw_heart.py"), true);
  assert.equal(isNonProjectDeliverablePath("scratch/demo.py"), true);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-verify-miss-"));
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "qling-verify-miss-state-"));
  const prevWs = process.env.QLING_WORKSPACE_DIR;
  const prevState = process.env.QLING_FILE_STATE_DIR;
  try {
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }), "utf8");
    process.env.QLING_WORKSPACE_DIR = root;
    process.env.QLING_FILE_STATE_DIR = state;
    const res = await runVerify({ verifierId: "v1", commandId: "syntax-check" });
    assert.equal(res.is_error, true);
    assert.equal(res.error?.code, "VERIFY_COMMAND_NOT_REGISTERED");
    assert.match(res.output, /\(registered:/);
  } finally {
    if (prevWs === undefined) delete process.env.QLING_WORKSPACE_DIR;
    else process.env.QLING_WORKSPACE_DIR = prevWs;
    if (prevState === undefined) delete process.env.QLING_FILE_STATE_DIR;
    else process.env.QLING_FILE_STATE_DIR = prevState;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    await fs.rm(state, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: computer_use description allows launching missing app and distillSuccessfulBashPractices skips computer_use prompts", () => {
  assert.match(computerUseTool.description, /launch it via bash/i);
  assert.match(computerUseTool.description, /instead of refusing/i);

  const saved = [];
  const fakeMemoryStore = {
    addPractice(task, cmds, files) {
      saved.push({ task, cmds, files });
    },
  };
  distillSuccessfulBashPractices(
    [{ call: { id: "c1", name: "bash", arguments: { command: 'python -c "import PIL; print(1)"' } } }],
    [
      { role: "user", content: "用 computer use 画一个红色的爱心" },
      { role: "tool", tool_call_id: "c1", content: "1" },
    ],
    fakeMemoryStore
  );
  assert.equal(saved.length, 0);
});

test("Regression: ComputerUseController maps frame bboxes and sends valid cua-driver drag args (from_x/from_y/to_x/to_y without snapshot_id)", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-drag-fix-"));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrData = Buffer.alloc(13, 3);
  ihdrData.writeUInt32BE(800, 0);
  ihdrData.writeUInt32BE(600, 4);
  const pngB64 = Buffer.concat([sig, ihdrLen, Buffer.from("IHDR", "ascii"), ihdrData, Buffer.alloc(4, 3)]).toString("base64");

  const dragCalls = [];
  const driver = {
    generation: 1,
    async connect() {},
    async close() {},
    async call(name, args) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [{ pid: 99, window_id: 200, is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ok: true,
            pid: 99,
            window_id: 200,
            snapshot_id: "native-snap-1",
            screenshot_width: 800,
            screenshot_height: 600,
            elements: [
              { element_index: 5, role: "Button", label: "Canvas", enabled: true, frame: { x: 100, y: 120, w: 400, h: 300 } },
            ],
          },
          content: [{ type: "image", mimeType: "image/png", data: pngB64 }],
        };
      }
      if (name === "drag") {
        dragCalls.push(args);
        // Validate exact cua-driver drag schema contract (additionalProperties: false, no x/y/snapshot_id)
        const allowed = new Set(["button", "delivery_mode", "duration_ms", "from_x", "from_y", "from_zoom", "modifier", "pid", "scope", "session", "steps", "target", "to_x", "to_y", "window_id"]);
        for (const k of Object.keys(args)) {
          assert.ok(allowed.has(k), `Unexpected cua-driver drag key: ${k}`);
        }
        assert.ok(typeof args.from_x === "number" && typeof args.from_y === "number");
        assert.ok(typeof args.to_x === "number" && typeof args.to_y === "number");
        return { structuredContent: { ok: true, verdict: "confirmed" } };
      }
      return { structuredContent: { ok: true } };
    },
  };

  const controller = new ComputerUseController({ enabled: true, driver, stateDir });
  try {
    const cap = JSON.parse((await controller.execute({ action: "capture", pid: 99, window_id: 200 })).output);
    assert.deepEqual(cap.data.elements[0].bbox, { x: 100, y: 120, width: 400, height: 300 });

    const dragRes = JSON.parse(
      (await controller.execute({
        action: "drag",
        pid: 99,
        window_id: 200,
        snapshot_id: cap.snapshot_id,
        x: 200,
        y: 220,
        to_x: 320,
        to_y: 340,
        duration_ms: 150,
      })).output
    );
    assert.equal(dragRes.ok, true);
    assert.equal(dragRes.verdict, "confirmed");
    assert.equal(dragCalls.length, 1);
    assert.equal(dragCalls[0].from_x, 200);
    assert.equal(dragCalls[0].from_y, 220);
    assert.equal(dragCalls[0].to_x, 320);
    assert.equal(dragCalls[0].to_y, 340);
    assert.equal(dragCalls[0].duration_ms, 150);
    assert.equal(dragCalls[0].snapshot_id, undefined);
    assert.equal(dragCalls[0].x, undefined);
    assert.equal(dragCalls[0].y, undefined);
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: vision_analyze timeoutPolicy >= 90s and RunEfficiencyGuard preserves computer_use progress", () => {
  const cap = classifyToolInvocation({
    name: "vision_analyze",
    arguments: { prompt: "inspect" },
    definition: visionAnalyzeTool,
  });
  assert.ok(cap.timeoutPolicy.defaultMs >= 90_000, `Got ${cap.timeoutPolicy.defaultMs}`);

  const tracker = new RunEfficiencyGuard({ noProgressReplanLimit: 4, noProgressNarrowLimit: 6, noProgressHaltLimit: 8 });
  for (let i = 0; i < 10; i++) {
    const signal = tracker.recordObservationProgress([
      {
        tool: "computer_use",
        domain: "computer_use",
        actionKind: "mutate",
        stateChanged: true,
        stateFingerprint: `frame:step-${i}`,
        failed: false,
        actionFingerprint: `cu:step-${i}`,
        output: JSON.stringify({ ok: true, action: "drag", verdict: "confirmed" }),
      },
    ]);
    assert.equal(signal, null, `Step ${i} should not halt or narrow active computer_use progress`);
  }

  // Tightened pendingVisualConfirmation semantics: unverifiable click followed by
  // stateChanged=true capture advances cleanly, whereas repeated stateChanged=false catches dead-button loops.
  const pairedGuard = new RunEfficiencyGuard();
  for (let i = 0; i < 8; i++) {
    assert.equal(
      pairedGuard.recordObservationProgress([
        { tool: "computer_use", domain: "computer_use", actionKind: "mutate", failed: false, actionFingerprint: `cu:click-${i}` },
      ]),
      null
    );
    assert.equal(
      pairedGuard.recordObservationProgress([
        { tool: "computer_use", domain: "computer_use", actionKind: "observe", refreshPrimitive: true, stateChanged: true, stateFingerprint: `frame:ok-${i}`, failed: false, actionFingerprint: "cu:capture" },
      ]),
      null
    );
  }
  const deadClickGuard = new RunEfficiencyGuard();
  let deadLoopSignal = null;
  for (let i = 0; i < 8; i++) {
    deadClickGuard.recordObservationProgress([
      { tool: "computer_use", domain: "computer_use", actionKind: "mutate", failed: false, actionFingerprint: `cu:dead-click-${i}` },
    ]);
    const capSig = deadClickGuard.recordObservationProgress([
      { tool: "computer_use", domain: "computer_use", actionKind: "observe", refreshPrimitive: true, stateChanged: false, stateFingerprint: "frame:stuck", failed: false, actionFingerprint: "cu:capture" },
    ]);
    if (capSig?.disposition === "pause") {
      deadLoopSignal = capSig;
      break;
    }
  }
  assert.equal(deadLoopSignal?.code, "NO_PROGRESS_HALT");
  assert.equal(deadLoopSignal?.stallKind, "zero_delta_mutation");
});

test("Regression: CuaMcpDriver strips snapshot_id for pixel click while preserving it for element_index", async () => {
  const rawCalls = [];
  const driver = new CuaMcpDriver({ command: "C:\\mock\\cua-driver.exe" });
  driver.schemas = new Map([
    [
      "click",
      {
        name: "click",
        description: "click",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            pid: { type: "integer" },
            window_id: { type: "integer" },
            element_index: { type: "integer" },
            snapshot_id: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            button: { type: "string", enum: ["left", "right", "middle"] },
            delivery_mode: { type: "string", enum: ["background", "foreground"] },
          },
        },
      },
    ],
    [
      "hotkey",
      {
        name: "hotkey",
        description: "hotkey",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            pid: { type: "integer" },
            window_id: { type: "integer" },
            element_index: { type: "integer" },
            snapshot_id: { type: "string" },
            keys: { type: "array", items: { type: "string" } },
            delivery_mode: { type: "string", enum: ["background", "foreground"] },
          },
        },
      },
    ],
    [
      "press_key",
      {
        name: "press_key",
        description: "press_key",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            pid: { type: "integer" },
            window_id: { type: "integer" },
            element_index: { type: "integer" },
            snapshot_id: { type: "string" },
            key: { type: "string" },
            delivery_mode: { type: "string", enum: ["background", "foreground"] },
          },
        },
      },
    ],
  ]);
  driver.client = {
    async callToolRaw(name, args) {
      rawCalls.push({ name, args });
      return { structuredContent: { ok: true } };
    },
  };

  await driver.call("click", {
    pid: 1,
    window_id: 2,
    x: 100,
    y: 200,
    snapshot_id: "s12345678",
    button: "left",
    delivery_mode: "background",
  });
  assert.equal(rawCalls.length, 1);
  assert.equal(Object.hasOwn(rawCalls[0].args, "snapshot_id"), false);
  assert.equal(rawCalls[0].args.x, 100);
  assert.equal(rawCalls[0].args.y, 200);

  await driver.call("click", {
    pid: 1,
    window_id: 2,
    element_index: 5,
    snapshot_id: "s12345678",
    button: "left",
    delivery_mode: "background",
  });
  assert.equal(rawCalls.length, 2);
  assert.equal(rawCalls[1].args.snapshot_id, "s12345678");
  assert.equal(rawCalls[1].args.element_index, 5);

  await driver.call("hotkey", {
    pid: 1,
    window_id: 2,
    snapshot_id: "s12345678",
    keys: ["alt", "f10"],
    delivery_mode: "background",
  });
  assert.equal(rawCalls.length, 3);
  assert.equal(rawCalls[2].name, "hotkey");
  assert.equal(Object.hasOwn(rawCalls[2].args, "snapshot_id"), false);
  assert.deepEqual(rawCalls[2].args.keys, ["alt", "f10"]);

  await driver.call("press_key", {
    pid: 1,
    window_id: 2,
    snapshot_id: "s12345678",
    key: "enter",
    delivery_mode: "background",
  });
  assert.equal(rawCalls.length, 4);
  assert.equal(rawCalls[3].name, "press_key");
  assert.equal(Object.hasOwn(rawCalls[3].args, "snapshot_id"), false);
  assert.equal(rawCalls[3].args.key, "enter");
});

test("Regression: ComputerUseController defaults capture max_elements to 300 and attaches actionable hints on STALE_SNAPSHOT / CAPTURE_REQUIRED", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-hints-"));
  const getWindowStateCalls = [];
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrData = Buffer.alloc(13, 4);
  ihdrData.writeUInt32BE(100, 0);
  ihdrData.writeUInt32BE(100, 4);
  const pngB64 = Buffer.concat([sig, ihdrLen, Buffer.from("IHDR", "ascii"), ihdrData, Buffer.alloc(4, 4)]).toString("base64");

  const controller = new ComputerUseController({
    enabled: true,
    stateDir,
    driver: {
      generation: 1,
      async connect() {},
      async close() {},
      async call(name, args) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              windows: [{ pid: 77, window_id: 88, is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 100, height: 100 } }],
            },
          };
        }
        if (name === "get_window_state") {
          getWindowStateCalls.push(args);
          return {
            structuredContent: {
              ok: true,
              pid: 77,
              window_id: 88,
              snapshot_id: "s00000001",
              screenshot_width: 100,
              screenshot_height: 100,
              elements: [{ index: 1, role: "Button", label: "OK", enabled: true }],
            },
            content: [{ type: "image", mimeType: "image/png", data: pngB64 }],
          };
        }
        return { structuredContent: { ok: true } };
      },
    },
  });

  try {
    const noCap = JSON.parse((await controller.execute({ action: "click", pid: 77, window_id: 88, element: 1 })).output);
    assert.equal(noCap.code, "CAPTURE_REQUIRED");
    assert.match(noCap.hint ?? "", /capture/i);

    await controller.execute({ action: "capture", pid: 77, window_id: 88 });
    assert.equal(getWindowStateCalls[0].max_elements, 300);

    const stale = JSON.parse((await controller.execute({ action: "click", pid: 77, window_id: 88, element: 1 })).output);
    assert.equal(stale.code, "STALE_SNAPSHOT");
    assert.match(stale.hint ?? "", /snapshot_id/i);
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: runVisionAnalyze falls back to active LLM on Axios ECONNABORTED timeout", async () => {
  const calls = [];
  const res = await runVisionAnalyze(
    {
      image_path: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      prompt: "inspect timeout fallback",
    },
    {
      env: {
        QLING_VISION_PROVIDER: "deepseek",
        QLING_VISION_ENDPOINT: "https://api.deepseek.com",
        QLING_VISION_MODEL: "deepseek-flash",
        DEEPSEEK_API_KEY: "ds-key",
        QLING_LLM_PROVIDER: "mistral",
        QLING_LLM_ENDPOINT: "https://api.mistral.ai/v1",
        QLING_LLM_MODEL: "deepseek-v4-1-flash-1017",
        MISTRAL_API_KEY: "test-key",
      },
      postImpl: async (url, _body, cfg) => {
        calls.push({ url, timeout: cfg?.timeout, proxy: cfg?.proxy });
        if (String(url).includes("api.deepseek.com")) {
          const err = new Error("timeout of 25000ms exceeded");
          err.code = "ECONNABORTED";
          throw err;
        }
        return { data: { choices: [{ message: { content: "TIMEOUT_FALLBACK_OK" } }] } };
      },
    }
  );
  assert.equal(res.is_error, undefined, res.output);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].timeout <= 25_000, `Expected capped primary timeout <= 25000, got ${calls[0].timeout}`);
  assert.equal(res.meta?.provider, "mistral");
  assert.equal(res.meta?.fallbackFrom, "deepseek");
  assert.ok(res.output.includes("TIMEOUT_FALLBACK_OK"));
});

test("Regression: ComputerUseController reconnects once on stale observation error and surfaces driver_message", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-reconnect-"));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrData = Buffer.alloc(13, 5);
  ihdrData.writeUInt32BE(120, 0);
  ihdrData.writeUInt32BE(90, 4);
  const pngB64 = Buffer.concat([sig, ihdrLen, Buffer.from("IHDR", "ascii"), ihdrData, Buffer.alloc(4, 5)]).toString("base64");

  let connects = 0;
  let closes = 0;
  let listCalls = 0;
  let captureCalls = 0;
  let alwaysFailList = false;

  const controller = new ComputerUseController({
    enabled: true,
    stateDir,
    driver: {
      generation: 1,
      async connect() { connects++; },
      async close() { closes++; },
      async call(name, args) {
        if (name === "list_windows") {
          listCalls++;
          if (alwaysFailList) {
            return { isError: true, structuredContent: { ok: false, message: "daemon session expired" } };
          }
          if (listCalls === 1) {
            return { isError: true, structuredContent: { ok: false, message: "stale pipe" } };
          }
          return {
            structuredContent: {
              windows: [{ pid: args?.pid ?? 55, window_id: 66, is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 120, height: 90 } }],
            },
          };
        }
        if (name === "get_window_state") {
          captureCalls++;
          if (captureCalls === 1) {
            return { isError: true, structuredContent: { ok: false, message: "capture handle stale" } };
          }
          return {
            structuredContent: {
              ok: true,
              pid: 55,
              window_id: 66,
              snapshot_id: "s00000099",
              screenshot_width: 120,
              screenshot_height: 90,
              elements: [],
            },
            content: [{ type: "image", mimeType: "image/png", data: pngB64 }],
          };
        }
        return { structuredContent: { ok: true } };
      },
    },
  });

  try {
    const listed = JSON.parse((await controller.execute({ action: "list_windows" })).output);
    assert.equal(listed.ok, true);
    assert.equal(listCalls, 2);
    assert.ok(closes >= 1 && connects >= 2);

    const cap = JSON.parse((await controller.execute({ action: "capture", pid: 55, window_id: 66 })).output);
    assert.equal(cap.ok, true);
    assert.equal(captureCalls, 2);

    alwaysFailList = true;
    const failed = JSON.parse((await controller.execute({ action: "list_windows" })).output);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "DRIVER_REJECTED");
    assert.equal(failed.driver_message, "daemon session expired");
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: VERIFY_COMMAND_NOT_REGISTERED does not permanently poison RunEfficiencyGuard or unresolvedVerifications", () => {
  const guard = new RunEfficiencyGuard();
  const sig = guard.recordObservationProgress([
    {
      tool: "verify",
      failed: true,
      progressKind: "verification_delta",
      verificationVerdict: "fail",
      failureCode: "VERIFY_COMMAND_NOT_REGISTERED",
      command: "python-compile",
      verifierId: "python-syntax",
      evidenceFingerprint: "ev-1",
    },
  ]);
  assert.equal(sig, null);
  assert.deepEqual(guard.getProgressState().unresolvedVerificationFamilies, []);

  const ledger = buildFactLedger([
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "tc-v1",
          type: "function",
          function: {
            name: "verify",
            arguments: JSON.stringify({ verifierId: "python-syntax", commandId: "python-compile" }),
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "tc-v1",
      content: JSON.stringify({
        is_error: true,
        error: { code: "VERIFY_COMMAND_NOT_REGISTERED", message: "unknown verification commandId: python-compile" },
        output: "Error: [VERIFY_COMMAND_NOT_REGISTERED] unknown verification commandId: python-compile",
      }),
    },
  ]);
  assert.deepEqual(unresolvedVerifications(ledger), []);
});

test("Regression: DesktopSessionSupervisor persists and restores last selected Agent mode (auto / plan / agent) across sessions and restarts", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-mode-persist-"));
  const stateDir = path.join(tmpDir, ".qling");
  const envFile = path.join(stateDir, ".env");
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(envFile, "", "utf8");

    // 1. Fresh state starts in agent / ask
    const sup1 = new DesktopSessionSupervisor({
      workspaceDir: tmpDir,
      stateDir,
      envFile,
      onPushEvent: () => {},
    });
    try {
      await sup1.init();
      const s1 = (await sup1.dispatch("app.bootstrap")).activeSession;
      assert.equal(s1.mode, "agent");
      assert.equal(s1.permissionMode, "ask");

      // 2. Switch to auto -> updates session & persists desktop-preferences.json
      const updated = await sup1.dispatch("agent.setMode", { sessionId: s1.sessionId, mode: "auto" });
      assert.equal(updated.mode, "auto");
      assert.equal(updated.permissionMode, "allow");

      const prefRaw = await fs.readFile(path.join(stateDir, "desktop-preferences.json"), "utf8");
      assert.equal(JSON.parse(prefRaw).agentMode, "auto");

      // 3. New session in same supervisor inherits auto / allow
      const created = await sup1.dispatch("session.create", { workspaceDir: tmpDir });
      assert.equal(created.mode, "auto");
      assert.equal(created.permissionMode, "allow");
    } finally {
      await sup1.shutdown();
    }

    // 4. Restarted supervisor on same stateDir restores auto / allow automatically
    const sup2 = new DesktopSessionSupervisor({
      workspaceDir: tmpDir,
      stateDir,
      envFile,
      onPushEvent: () => {},
    });
    try {
      await sup2.init();
      const s2 = (await sup2.dispatch("app.bootstrap")).activeSession;
      assert.equal(s2.mode, "auto");
      assert.equal(s2.permissionMode, "allow");

      // 5. Switch to plan -> persists and survives next restart
      const planned = await sup2.dispatch("agent.setMode", { sessionId: s2.sessionId, mode: "plan" });
      assert.equal(planned.mode, "plan");
      assert.equal(planned.permissionMode, "ask");
    } finally {
      await sup2.shutdown();
    }

    const sup3 = new DesktopSessionSupervisor({
      workspaceDir: tmpDir,
      stateDir,
      envFile,
      onPushEvent: () => {},
    });
    try {
      await sup3.init();
      const s3 = (await sup3.dispatch("app.bootstrap")).activeSession;
      assert.equal(s3.mode, "plan");
      assert.equal(s3.permissionMode, "ask");
    } finally {
      await sup3.shutdown();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: non-project deliverable mutations skip host verification gate and continuous verify gate nudges cap cleanly", async () => {
  const nodeProfile = {
    revision: "rev1",
    dirtyFingerprint: "fp1",
    parserVersion: "test",
    ecosystems: ["node"],
    manifests: ["package.json"],
    lockfiles: [],
    testCommands: [
      { id: "project:node:test", stage: "targeted", command: "npm test", reason: "node test" },
      { id: "project:node:build", stage: "affected", command: "npm run build", reason: "node build" },
    ],
    runtime: "native",
    environmentStatus: "ready",
    blockers: [],
  };

  assert.equal(requiresProjectVerificationForPaths({
    verificationCommand: null,
    projectProfile: nodeProfile,
    changedPaths: ["pptwork/build_ppt.py", "deck.pptx", "report.xlsx", "preview.png"],
  }), false);
  assert.equal(requiresProjectVerificationForPaths({
    verificationCommand: null,
    projectProfile: nodeProfile,
    changedPaths: ["src/agent/main-loop.ts"],
  }), true);
  assert.equal(requiresProjectVerificationForPaths({
    verificationCommand: "npm test",
    projectProfile: nodeProfile,
    changedPaths: ["pptwork/build_ppt.py"],
  }), true);
  assert.equal(requiresProjectVerificationForPaths({
    verificationCommand: null,
    projectProfile: { ...nodeProfile, environmentStatus: "degraded" },
    changedPaths: ["pptwork/build_ppt.py"],
  }), true);
  assert.equal(requiresProjectVerificationForPaths({
    verificationCommand: null,
    projectProfile: nodeProfile,
    changedPaths: ["<unknown-background-outcome>"],
  }), true);

  const verifyCap = classifyToolInvocation({
    name: "verify",
    arguments: { commandId: "project:node:test" },
  });
  assert.ok((verifyCap.timeoutPolicy?.defaultMs ?? 0) >= 600_000);

  // 1) PPT/Python deliverable in a Node repo finishes without injecting verification-required-v3
  const ws1 = await fs.mkdtemp(path.join(os.tmpdir(), "qling-ppt-gate-skip-"));
  try {
    await fs.mkdir(path.join(ws1, "pptwork"), { recursive: true });
    const bus1 = new ExecutionEventBus();
    bus1.startRun({ runId: "run-ppt-skip", sessionId: "session-ppt-skip" });
    const rec1 = new RecoveryController();
    rec1.startRun({ runId: "run-ppt-skip", sessionId: "session-ppt-skip", originalTask: "生成PPT" });
    let chat1 = 0;
    const messages1 = [{ role: "user", content: "生成PPT" }];
    const outcome1 = await runInnerIterationLoop({
      messages: messages1,
      turnCount: 0,
      sessionId: "session-ppt-skip",
      maxIterations: 5,
      iterationPolicy: "continuous",
      toolRepeatLimit: 6,
      parseRetries: 0,
      verificationCommand: null,
      deterministicVerificationAvailable: true,
      projectProfile: nodeProfile,
      counters: { sessionTokens: 0, sessionPromptTokens: 0, sessionCompletionTokens: 0, tokenUsageSource: "unknown" },
      compactionCount: 0,
      toolCallTotal: 0,
      toolFailureTotal: 0,
      retryCountTotal: 0,
      loggingFormat: "json",
      activeRunId: "run-ppt-skip",
      compactor: new ContextCompactor(1_000_000, "test"),
      pipeline: {
        isPlanMode: () => false,
        execute: async (call) => {
          await fs.writeFile(path.join(ws1, "pptwork", "build_ppt.py"), "print('ok')\n", "utf8");
          return { tool_call_id: call.id, output: "written", is_error: false };
        },
      },
      tools: [],
      guardConfig: { enabled: false },
      channel: null,
      approvalGate: {},
      knowledgeAdapter: { onToolCall() {}, onToolResult() {}, onAssistantMessage() {}, async onTurnEnd() {} },
      memoryStore: { link() {}, addConversationTurn() {}, addPractice() {} },
      workspaceDir: ws1,
      fileStateDir: ws1,
      workflowRuntime: {},
      executionEventBus: bus1,
      recoveryController: rec1,
      verifier: { verify: async () => ({ verdict: "PASS", details: "ok", steps: [] }) },
      buildSystemPrompt: async () => "system",
      chat: async () => {
        chat1++;
        if (chat1 === 1) {
          return {
            content: "",
            tool_calls: [{
              id: "write-ppt-py",
              type: "function",
              function: { name: "write", arguments: JSON.stringify({ path: "pptwork/build_ppt.py", content: "print('ok')\n" }) },
            }],
          };
        }
        return { content: "已生成 pptwork/build_ppt.py 并完成交付。", tool_calls: [] };
      },
      emit() {},
      runVerificationCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      getRecoveryState: () => rec1.getRecoveryState(),
      reflectiveThink: async () => ({ decision: "proceed", reason: "" }),
      checkAutoDream: async () => {},
    });
    assert.equal(outcome1.status, "succeeded");
    assert.equal(chat1, 2);
    assert.equal(messages1.some((m) => /尚无通过的确定性验证/.test(m.content ?? "")), false);
  } finally {
    await fs.rm(ws1, { recursive: true, force: true }).catch(() => {});
  }

  // 2) Relevant Node source edit in continuous mode nudges at most 2 times and pauses on the 3rd finish attempt
  const ws2 = await fs.mkdtemp(path.join(os.tmpdir(), "qling-node-gate-cap-"));
  try {
    await fs.mkdir(path.join(ws2, "src"), { recursive: true });
    await fs.writeFile(path.join(ws2, "src", "app.ts"), "export const v = 1;\n", "utf8");
    const bus2 = new ExecutionEventBus();
    bus2.startRun({ runId: "run-node-cap", sessionId: "session-node-cap" });
    const rec2 = new RecoveryController();
    rec2.startRun({ runId: "run-node-cap", sessionId: "session-node-cap", originalTask: "update src/app.ts" });
    let chat2 = 0;
    const messages2 = [{ role: "user", content: "update src/app.ts" }];
    const outcome2 = await runInnerIterationLoop({
      messages: messages2,
      turnCount: 0,
      sessionId: "session-node-cap",
      maxIterations: 10,
      iterationPolicy: "continuous",
      toolRepeatLimit: 6,
      parseRetries: 0,
      verificationCommand: null,
      deterministicVerificationAvailable: true,
      projectProfile: nodeProfile,
      counters: { sessionTokens: 0, sessionPromptTokens: 0, sessionCompletionTokens: 0, tokenUsageSource: "unknown" },
      compactionCount: 0,
      toolCallTotal: 0,
      toolFailureTotal: 0,
      retryCountTotal: 0,
      loggingFormat: "json",
      activeRunId: "run-node-cap",
      compactor: new ContextCompactor(1_000_000, "test"),
      pipeline: {
        isPlanMode: () => false,
        execute: async (call) => {
          await fs.writeFile(path.join(ws2, "src", "app.ts"), "export const v = 2;\n", "utf8");
          return { tool_call_id: call.id, output: "written", is_error: false };
        },
      },
      tools: [],
      guardConfig: { enabled: false },
      channel: null,
      approvalGate: {},
      knowledgeAdapter: { onToolCall() {}, onToolResult() {}, onAssistantMessage() {}, async onTurnEnd() {} },
      memoryStore: { link() {}, addConversationTurn() {}, addPractice() {} },
      workspaceDir: ws2,
      fileStateDir: ws2,
      workflowRuntime: {},
      executionEventBus: bus2,
      recoveryController: rec2,
      verifier: { verify: async () => ({ verdict: "PASS", details: "ok", steps: [] }) },
      buildSystemPrompt: async () => "system",
      chat: async () => {
        chat2++;
        if (chat2 === 1) {
          return {
            content: "",
            tool_calls: [{
              id: "write-app-ts",
              type: "function",
              function: { name: "write", arguments: JSON.stringify({ path: "src/app.ts", content: "export const v = 2;\n" }) },
            }],
          };
        }
        return { content: "done without running verify", tool_calls: [] };
      },
      emit() {},
      runVerificationCommand: async () => ({ code: 1, stdout: "", stderr: "fail" }),
      getRecoveryState: () => rec2.getRecoveryState(),
      reflectiveThink: async () => ({ decision: "proceed", reason: "" }),
      checkAutoDream: async () => {},
    });
    assert.equal(outcome2.status, "paused");
    assert.equal(outcome2.completionStatus, "incomplete");
    assert.equal(chat2, 4);
    assert.match(outcome2.text, /已停止自动重试以避免无限循环/);
    const nudgeMsg = messages2.find((m) => m.synthetic_reason === "efficiency_recovery")?.content ?? "";
    assert.match(nudgeMsg, /project:node:test/);
  } finally {
    await fs.rm(ws2, { recursive: true, force: true }).catch(() => {});
  }
});

test("Regression: Turbo mode auto-approves computer_use and complex bash while still blocking foreground/dangerous actions, and persists across restarts", async () => {
  const config = guardConfigFromEnv({});
  config.permissions.default = "allow";
  config.audit.jsonl_path = "";
  const hm = new HookManager([computerUseTool, bashTool], config);

  const cuCtx = (args) => ({
    toolName: "computer_use",
    arguments: args,
    inputSchema: computerUseTool.parameters,
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: false,
    dangerousPatterns: [],
  });
  const bashCtx = (command) => ({
    toolName: "bash",
    arguments: { command },
    inputSchema: bashTool.parameters,
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: false,
    dangerousPatterns: bashTool.dangerousPatterns ?? [],
  });

  // In Auto mode (turboMode=false), computer_use input and complex bash ask
  assert.equal((await hm.runPreHook(cuCtx({ action: "click", x: 10, y: 20 }))).decision, "ask");
  assert.equal((await hm.runPreHook(bashCtx("echo $(pwd)"))).decision, "ask");

  // Enable Turbo mode -> computer_use input & complex bash auto-allow
  hm.setTurboMode(true);
  assert.equal((await hm.runPreHook(cuCtx({ action: "click", x: 10, y: 20 }))).decision, "allow");
  assert.equal((await hm.runPreHook(cuCtx({ action: "drag", x: 10, y: 20, to_x: 50, to_y: 60 }))).decision, "allow");
  assert.equal((await hm.runPreHook(bashCtx("echo $(pwd)"))).decision, "allow");

  // Hard safety invariants remain denied even in Turbo
  assert.equal((await hm.runPreHook(cuCtx({ action: "click", element: 1, delivery_mode: "foreground" }))).decision, "deny");
  assert.equal((await hm.runPreHook(cuCtx({ action: "key", keys: "alt+f4" }))).decision, "deny");
  assert.equal((await hm.runPreHook(bashCtx("rm -rf /"))).decision, "deny");

  // DesktopSessionSupervisor persists and restores turbo across new session & restart
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-turbo-persist-"));
  const stateDir = path.join(tmpDir, ".qling");
  const envFile = path.join(stateDir, ".env");
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(envFile, "", "utf8");

    const sup1 = new DesktopSessionSupervisor({ workspaceDir: tmpDir, stateDir, envFile, onPushEvent: () => {} });
    try {
      await sup1.init();
      const s1 = (await sup1.dispatch("app.bootstrap")).activeSession;
      const turboRes = await sup1.dispatch("agent.setMode", { sessionId: s1.sessionId, mode: "turbo" });
      assert.equal(turboRes.mode, "turbo");
      assert.equal(turboRes.permissionMode, "allow");
      const created = await sup1.dispatch("session.create", { workspaceDir: tmpDir });
      assert.equal(created.mode, "turbo");
    } finally {
      await sup1.shutdown();
    }

    const sup2 = new DesktopSessionSupervisor({ workspaceDir: tmpDir, stateDir, envFile, onPushEvent: () => {} });
    try {
      await sup2.init();
      const s2 = (await sup2.dispatch("app.bootstrap")).activeSession;
      assert.equal(s2.mode, "turbo");
      assert.equal(s2.permissionMode, "allow");
    } finally {
      await sup2.shutdown();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
