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
import { buildSweBenchPrompt, runSweBenchInstance } from "../../dist/eval/swebench-runner.js";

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
});
