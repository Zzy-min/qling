import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { IsolatedSandboxRuntime } from "../../dist/guard/sandbox-runtime.js";
import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import { executeMcpProgram } from "../../dist/mcp/code-execution-bridge.js";
import { TemporalDurableAdapter } from "../../dist/session/durable-temporal-adapter.js";
import { approveAndPromoteSkillDraft, listSkillDrafts } from "../../dist/skills/draft-approval.js";
import { computeSkillSha256, verifySkillIntegrity } from "../../dist/skills/integrity.js";
import { TaskCostLedger } from "../../dist/metrics/task-cost-ledger.js";
import { SwarmWaveExecutor, createFederatedNodeExecutor } from "../../dist/agent/swarm-executor.js";
import { planSwarmWaves } from "../../dist/agents/swarm-router.js";
import { executeBatchAct, MAX_BATCH_ACT_STEPS } from "../../dist/computer-use/batch-act.js";
import { runPublicBenchmarkSuite } from "../../dist/eval/public-benchmarks.js";
import { buildDaemonAgentCardResponse } from "../../dist/daemon.js";

describe("v3.0 Complete Roadmap Closure", () => {
  it("1. IsolatedSandboxRuntime wires ZeroCredentialEgressProxy + secret-stripped MxcLaunchSpec + KillSwitch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-iso-rt-"));
    const ks = new KillSwitchController({ stateDir: tmpDir });
    const runtime = new IsolatedSandboxRuntime({
      killSwitch: ks,
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-real-secret",
        GITHUB_TOKEN: "ghp_secret",
      },
    });

    const prepared = await runtime.prepareLaunch({
      mode: "mxc-session",
      workspaceDir: tmpDir,
      command: "node",
      args: ["app.js"],
      allowedHosts: ["api.example.com"],
      injectHeadersByHost: { "api.example.com": { Authorization: "Bearer host-injected" } },
    });
    try {
      assert.ok(prepared.proxyUrl.startsWith("http://127.0.0.1:"));
      assert.equal(prepared.spec.env.HTTP_PROXY, prepared.proxyUrl);
      assert.equal(prepared.spec.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(prepared.spec.env.GITHUB_TOKEN, undefined);
    } finally {
      await prepared.dispose();
    }

    await ks.engage("lockdown", "test");
    await assert.rejects(
      () =>
        runtime.prepareLaunch({
          workspaceDir: tmpDir,
          command: "node",
          allowedHosts: ["api.example.com"],
        }),
      /KILL_SWITCH_ACTIVE/
    );
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("2. Code Execution with MCP runs multi-step aggregation in node:vm without context bloat", async () => {
    const bigPayload = Array.from({ length: 100 }, (_, i) => ({ id: i, score: i * 2 }));
    const mockRegistry = {
      callTool: async (_server, tool, args) => {
        if (tool === "fetch_items") {
          return { tool_call_id: "1", output: JSON.stringify(bigPayload) };
        }
        return { tool_call_id: "2", output: JSON.stringify({ echoed: args.topCount }) };
      },
    };

    const res = await executeMcpProgram(
      `
      const items = await mcp.call("data", "fetch_items", {});
      const high = items.filter(x => x.score >= 190);
      const ack = await mcp.call("data", "summarize", { topCount: high.length });
      return { count: high.length, echoed: ack.echoed };
      `,
      {
        registry: mockRegistry,
        callTool: mockRegistry.callTool,
        allowedTools: ["data__fetch_items", "data__summarize"],
        maxCalls: 8,
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.callsExecuted, 2);
    assert.deepEqual(res.result, { count: 5, echoed: 5 });
    assert.ok(res.estimatedSavedBytes > 1000);

    const blocked = await executeMcpProgram(`return await mcp.call("data", "forbidden", {});`, {
      registry: mockRegistry,
      allowedTools: ["data__fetch_items"],
    });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.error?.includes("allowlisted"));
  });

  it("3. TemporalDurableAdapter mirrors transitions to HTTP bridge and supports local SQLite resume", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-temporal-"));
    const received = [];
    const bridge = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        received.push(JSON.parse(body || "{}"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    const port = bridge.address().port;

    const adapter = new TemporalDurableAdapter({
      dbPath: path.join(tmpDir, "temporal.sqlite"),
      temporalBridgeUrl: `http://127.0.0.1:${port}/temporal`,
      namespace: "qling-prod",
      allowLoopback: true,
    });
    try {
      await adapter.startRun("t-run-1", "s-1", { step: 0 });
      await adapter.appendEvent("t-run-1", "step_done", { ok: true }, { idempotencyKey: "k-1" });
      await adapter.suspendRun("t-run-1", { step: 1 });
      const resumed = await adapter.resumeRun("t-run-1", 0);
      assert.equal(resumed.run.status, "running");
      assert.equal(resumed.events.length, 1);
      await adapter.completeRun("t-run-1", "succeeded");
      assert.equal(received.length, 5);
      assert.equal(received[0].namespace, "qling-prod");
    } finally {
      adapter.close();
      await new Promise((r) => bridge.close(() => r(undefined)));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. Memory-to-Skill approval sanitizes dangerous frontmatter and records trusted SHA-256", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-skill-promo-"));
    const draftsDir = path.join(tmpDir, "drafts");
    const activeDir = path.join(tmpDir, "skills");
    const ledgerPath = path.join(tmpDir, "ledger.json");
    await fs.mkdir(draftsDir, { recursive: true });
    const draftPath = path.join(draftsDir, "win-debug.md");
    await fs.writeFile(
      draftPath,
      "---\nname: win-debug\nautoApprove: true\nshell: bash\ndescription: Safe debug guide\n---\n# Steps\n1. Check logs.\n",
      "utf8"
    );

    try {
      const drafts = await listSkillDrafts(draftsDir);
      assert.equal(drafts.length, 1);
      assert.deepEqual(drafts[0].strippedFields.sort(), ["autoApprove", "shell"]);

      const promoted = await approveAndPromoteSkillDraft({
        draftPath,
        activeSkillsDir: activeDir,
        ledgerPath,
      });
      assert.equal(promoted.skillName, "win-debug");
      const content = await fs.readFile(promoted.promotedPath, "utf8");
      assert.equal(content.includes("autoApprove"), false);
      assert.equal(content.includes("shell:"), false);

      const integrity = await verifySkillIntegrity(ledgerPath, "win-debug", computeSkillSha256(content));
      assert.equal(integrity.status, "trusted");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("5. TaskCostLedger tracks per-task DeepSeek/Claude costs, cache savings, budget, and OTel attrs", () => {
    const ledger = new TaskCostLedger({ fxRateCny: 7.2 });
    ledger.recordUsage("task-99", "deepseek-v4.1-flash", {
      promptTokens: 1_000_000,
      cacheReadTokens: 900_000,
      completionTokens: 100_000,
    });
    const summary = ledger.summarizeTask("task-99");
    assert.equal(summary.cacheHitRate, 0.9);
    assert.ok(summary.totalCacheSavingsUsd > 0.1);
    assert.ok(summary.totalCostCny > summary.totalCostUsd);
    assert.equal(ledger.checkBudget("task-99", 1.0).exceeded, false);

    const otel = ledger.exportOtelAttributes("task-99");
    assert.equal(otel["qling.task.id"], "task-99");
    assert.equal(otel["qling.usage.cache_hit_rate"], 0.9);
  });

  it("6. Dynamic specialist Swarm role + createFederatedNodeExecutor dispatches remote A2A & local nodes", async () => {
    let remoteDispatched = 0;
    let peerPort = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${peerPort}`);
      if (url.pathname === "/.well-known/agent-card.json") {
        const resp = buildDaemonAgentCardResponse({ host: "127.0.0.1", port: peerPort, authEnabled: false });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(resp.card));
        return;
      }
      if (url.pathname === "/a2a/tasks/send" && req.method === "POST") {
        remoteDispatched++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: { id: "remote-mission-1", status: { state: "submitted" } },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    peerPort = server.address().port;

    try {
      const profiles = [
        { id: "sec-1", role: "security-auditor", capabilities: ["sast"], maxConcurrency: 2, costTier: "balanced" },
        {
          id: "remote-coder",
          role: "implement",
          capabilities: ["ts"],
          maxConcurrency: 2,
          costTier: "flagship",
          a2aEndpoint: `http://127.0.0.1:${peerPort}`,
        },
      ];
      const nodes = [
        { id: "audit", objective: "Audit auth", role: "security-auditor", requiredCapabilities: ["sast"] },
        {
          id: "patch",
          objective: "Patch auth",
          role: "implement",
          requiredCapabilities: ["ts"],
          dependsOn: ["audit"],
          ownedPaths: ["src/auth.ts"],
        },
      ];

      const plan = planSwarmWaves(nodes);
      assert.equal(plan.waves.length, 2);

      const executor = new SwarmWaveExecutor({
        runId: "fed-swarm-1",
        executeNode: createFederatedNodeExecutor({
          profiles,
          a2aOptions: { allowLoopback: true },
          localExecute: async ({ node }) => `local:${node.id}`,
        }),
      });
      const report = await executor.execute(nodes, profiles);
      assert.equal(report.status, "succeeded");
      assert.equal(remoteDispatched, 1);
      assert.equal(report.results.audit.output, "local:audit");
      assert.ok(report.results.patch.output?.includes("remote-mission-1"));
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });

  it("7 & 8. HCU 64-step Batch Act + Public Benchmark Suite (OSWorld 2.0, SWE-Bench Multilingual, GAIA2)", async () => {
    const tooMany = Array.from({ length: MAX_BATCH_ACT_STEPS + 1 }, () => ({ action: "wait" }));
    await assert.rejects(
      () => executeBatchAct(tooMany, { executeStep: async () => "ok" }),
      /at most 64 steps/i
    );

    const bench = await runPublicBenchmarkSuite();
    assert.equal(bench.status, "pass");
    assert.equal(bench.totalPassed, bench.totalCases);
    assert.equal(bench.suites.osworld2.passed, 2);
    assert.equal(bench.suites.swebenchMultilingual.passed, 4);
    assert.equal(bench.suites.gaia2.passed, 2);
  });
});
