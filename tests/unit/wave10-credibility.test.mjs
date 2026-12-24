import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { validatePackaging } from "../../scripts/validate-packaging.mjs";
import {
  importExternalSession,
  parseClaudeCodeTranscript,
  parseClaudeCodeTranscriptDetailed,
  parseCodexSession,
  parseCodexSessionDetailed,
} from "../../dist/session/session-importer.js";
import {
  aggregateBenchmarkScoreboard,
  renderScoreboardMarkdown,
} from "../../dist/eval/benchmark-scoreboard.js";
import { parseHeadlessRunOutput, runSweBenchInstance } from "../../dist/eval/swebench-runner.js";
import { runPublicBenchmarkSuite } from "../../dist/eval/public-benchmarks.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function copyRepoVersionFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "qling-w10-ver-"));
  await cp(path.join(REPO_ROOT, "packaging"), path.join(dir, "packaging"), { recursive: true });
  await cp(path.join(REPO_ROOT, "package.json"), path.join(dir, "package.json"));
  await cp(path.join(REPO_ROOT, "README.md"), path.join(dir, "README.md"));
  await cp(path.join(REPO_ROOT, "README.en.md"), path.join(dir, "README.en.md"));
  await cp(path.join(REPO_ROOT, "desktop", "package.json"), path.join(dir, "desktop", "package.json"));
  return dir;
}

test("W10-01: validatePackaging checks repo desktop version and honest README release claims", async () => {
  const real = await validatePackaging(REPO_ROOT);
  assert.deepEqual(real.errors, []);

  const dir = await copyRepoVersionFixture();
  try {
    const desktopFile = path.join(dir, "desktop", "package.json");
    const desktopPkg = JSON.parse(await readFile(desktopFile, "utf8"));
    desktopPkg.version = "1.5.0";
    await writeFile(desktopFile, JSON.stringify(desktopPkg), "utf8");
    const mismatchDesktop = await validatePackaging(dir);
    assert.ok(mismatchDesktop.errors.some((e) => e.includes("desktop/package.json version")));

    desktopPkg.version = real.sourceVersion;
    await writeFile(desktopFile, JSON.stringify(desktopPkg), "utf8");

    const readmeZh = path.join(dir, "README.md");
    await writeFile(
      readmeZh,
      (await readFile(readmeZh, "utf8")).replace(
        `源码版本（\`main\`）：**${real.sourceVersion}**`,
        `源码版本：**1.5.0**。\`v${real.sourceVersion}\` 已全渠道发布`,
      ),
      "utf8",
    );
    const badZh = await validatePackaging(dir);
    assert.ok(badZh.errors.some((e) => e.includes("README.md missing matching source version")));
    assert.ok(badZh.errors.some((e) => e.includes("README.md claims unpublished source version")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("W10-02/03: Claude Code parser separates tool_result from user messages and reports corrupted/approval records", () => {
  const raw = [
    JSON.stringify({ type: "user", message: { role: "user", content: "Run tests" } }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret" },
          { type: "text", text: "Running build" },
          { type: "tool_use", id: "call_1", name: "bash", input: { command: "npm test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "BUILD OK" }],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_2", content: "LINT OK" },
          { type: "text", text: "Now summarize" },
        ],
      },
    }),
    "{corrupted json line",
    JSON.stringify({ type: "permission_grant", permissionMode: "allow" }),
    JSON.stringify({ type: "summary", summary: "ignored" }),
  ].join("\n");

  const { messages, report } = parseClaudeCodeTranscriptDetailed(raw);
  assert.equal(parseClaudeCodeTranscript(raw).length, messages.length);

  // User message containing only tool_result must NEVER become role: "user"
  assert.ok(!messages.some((m) => m.role === "user" && m.content.includes("BUILD OK")));
  assert.deepEqual(
    messages.find((m) => m.role === "tool" && m.tool_call_id === "call_1"),
    { role: "tool", tool_call_id: "call_1", content: "BUILD OK" },
  );
  // Mixed user + tool_result emits both cleanly
  assert.ok(messages.some((m) => m.role === "tool" && m.tool_call_id === "call_2" && m.content === "LINT OK"));
  assert.ok(messages.some((m) => m.role === "user" && m.content === "Now summarize"));
  // Assistant tool_use preserved as structured tool_calls
  const assistant = messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.tool_calls?.[0]?.function?.name, "bash");

  assert.equal(report.totalRecords, 7);
  assert.equal(report.corruptedRecords, 1);
  assert.equal(report.skippedRecords, 3);
  assert.equal(report.toolCalls, 1);
  assert.equal(report.toolResults, 2);
  assert.equal(report.unsupportedTypes.permission_grant, 1);
  assert.equal(report.unsupportedTypes.summary, 1);
  assert.equal(report.recoveryLevel, "conversation");
  assert.equal(report.inheritedApprovals, false);
  assert.ok(report.warnings.some((w) => w.includes("invalid JSON")));
  assert.ok(report.warnings.some((w) => w.includes("NOT inherited")));
});

test("W10-02/03: Codex parser handles function_call/function_call_output and importExternalSession attaches report", async () => {
  const codexRaw = [
    JSON.stringify({ type: "session_meta", payload: { id: "s1", approval_policy: "never" } }),
    JSON.stringify({ payload: { role: "user", content: [{ type: "input_text", text: "Fix bug" }] } }),
    JSON.stringify({ payload: { type: "function_call", call_id: "fc1", name: "read", arguments: "{\"path\":\"a.ts\"}" } }),
    JSON.stringify({ payload: { type: "function_call_output", call_id: "fc1", output: "const x = 1;" } }),
    JSON.stringify({ payload: { role: "assistant", content: [{ type: "output_text", text: "Done" }] } }),
    "not-json",
  ].join("\n");

  const detailed = parseCodexSessionDetailed(codexRaw);
  assert.equal(parseCodexSession(codexRaw).length, detailed.messages.length);
  assert.equal(detailed.report.toolCalls, 1);
  assert.equal(detailed.report.toolResults, 1);
  assert.equal(detailed.report.corruptedRecords, 1);
  assert.equal(detailed.report.skippedRecords, 2);
  assert.equal(detailed.messages[1].role, "assistant");
  assert.equal(detailed.messages[1].tool_calls?.[0]?.id, "fc1");
  assert.equal(detailed.messages[2].role, "tool");
  assert.equal(detailed.messages[2].content, "const x = 1;");

  const dir = await mkdtemp(path.join(tmpdir(), "qling-w10-imp-"));
  try {
    const file = path.join(dir, "codex.jsonl");
    await writeFile(file, codexRaw, "utf8");
    const imported = await importExternalSession({
      source: "codex",
      filePath: file,
      stateDir: dir,
      name: "w10-codex-handoff",
    });
    assert.equal(imported.report.recoveryLevel, "conversation");
    assert.equal(imported.report.inheritedApprovals, false);
    assert.equal(imported.report.corruptedRecords, 1);
    const saved = JSON.parse(await readFile(imported.snapshotPath, "utf8"));
    assert.equal(saved.activeRun ?? null, null);
    assert.equal(saved.recoveryState ?? null, null);
    assert.ok(saved.messages.at(-1).content.includes("审批授权未继承"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("W10-04/05: scoreboard splits coverage/verifiedPassRate/confirmedResolveRate and keeps missing telemetry null", () => {
  // Partial verified: 1 verified pass + 1 pending
  const partial = aggregateBenchmarkScoreboard([
    { suite: "swe-bench-verified", taskId: "a", resolved: true, evaluationStatus: "verified", durationMs: 100, cacheHitRate: 0.8, costUsd: 0 },
    { suite: "swe-bench-verified", taskId: "b", resolved: false, evaluationStatus: "pending_official_eval", durationMs: 200, cacheHitRate: null, costUsd: null },
  ]).suites[0];
  assert.equal(partial.totalTasks, 2);
  assert.equal(partial.verifiedTasks, 1);
  assert.equal(partial.pendingTasks, 1);
  assert.equal(partial.verificationCoverage, 0.5);
  assert.equal(partial.verifiedResolveRate, 1);
  assert.equal(partial.confirmedResolveRate, 0.5);
  assert.equal(partial.resolveRate, 0.5);
  // Missing values excluded from denominator; genuine 0 cost preserved!
  assert.equal(partial.knownCacheHitTasks, 1);
  assert.equal(partial.avgCacheHitRate, 0.8);
  assert.equal(partial.knownCostTasks, 1);
  assert.equal(partial.avgCostUsd, 0);
  assert.equal(partial.avgCostCny, 0);

  // All pending + all missing telemetry -> null, never 0
  const allPendingBoard = aggregateBenchmarkScoreboard(
    [{ suite: "waa", taskId: "p1", resolved: true, evaluationStatus: "pending_official_eval", durationMs: 50 }],
    0.75,
    { evaluationKind: "fixture_adapter" },
  );
  const allPending = allPendingBoard.suites[0];
  assert.equal(allPending.verifiedResolveRate, null);
  assert.equal(allPending.avgCacheHitRate, null);
  assert.equal(allPending.meetsCacheTarget, null);
  assert.equal(allPending.avgCostUsd, null);
  assert.equal(allPending.avgCostCny, null);

  const md = renderScoreboardMarkdown(allPendingBoard);
  assert.ok(md.includes("Fixture Adapter Test (NOT official benchmark score)"));
  assert.ok(md.includes("| waa | 0/1 | 0.0% | N/A | 0/1 (0.0%) | 1 |"));
  assert.ok(md.includes("| N/A | UNKNOWN | 50 | N/A |"));

  // All verified
  const allVerified = aggregateBenchmarkScoreboard([
    { suite: "osworld-v2", taskId: "v1", resolved: true, evaluationStatus: "verified", durationMs: 10, cacheHitRate: 0, costUsd: 0.02 },
    { suite: "osworld-v2", taskId: "v2", resolved: false, evaluationStatus: "verified", durationMs: 20, cacheHitRate: 1, costUsd: 0.04 },
  ]).suites[0];
  assert.equal(allVerified.verificationCoverage, 1);
  assert.equal(allVerified.verifiedResolveRate, 0.5);
  assert.equal(allVerified.avgCacheHitRate, 0.5);
  assert.equal(allVerified.avgCostUsd, 0.03);
});

test("W10-05/06: swebench-runner preserves null vs zero telemetry and public-benchmarks marks fixture_adapter", async () => {
  const missing = parseHeadlessRunOutput(JSON.stringify({ type: "result", ok: true }), "", true);
  assert.equal(missing.costUsd, null);
  assert.equal(missing.costCny, null);
  assert.equal(missing.cacheHitRate, null);

  const zero = parseHeadlessRunOutput(
    JSON.stringify({ type: "result", ok: true, usage: { costUsd: 0, cacheHitRate: 0 } }),
    "",
    true,
  );
  assert.equal(zero.costUsd, 0);
  assert.equal(zero.costCny, 0);
  assert.equal(zero.cacheHitRate, 0);

  const dir = await mkdtemp(path.join(tmpdir(), "qling-w10-swe-"));
  try {
    const res = await runSweBenchInstance(
      { instance_id: "i1", repo_dir: dir, problem_statement: "p" },
      { executor: async () => ({ ok: true }) },
    );
    assert.equal(res.telemetry.costUsd, null);
    assert.equal(res.telemetry.costCny, null);
    assert.equal(res.telemetry.cacheHitRate, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const pub = await runPublicBenchmarkSuite();
  assert.equal(pub.evaluationKind, "fixture_adapter");
  assert.equal(pub.isOfficialBenchmarkResult, false);
  assert.ok(pub.disclaimer.includes("NOT"));
  assert.equal(pub.suites.osworld2.evaluationKind, "fixture_adapter");
  assert.equal(pub.suites.swebenchMultilingual.evaluationKind, "fixture_adapter");
  assert.equal(pub.suites.gaia2.evaluationKind, "fixture_adapter");
});
