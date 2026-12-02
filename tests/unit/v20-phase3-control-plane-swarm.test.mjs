import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  DaemonMissionScheduler,
  handleDaemonControlPlaneRoute,
} from "../../dist/daemon.js";
import { MissionManager } from "../../dist/mission/manager.js";
import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import { DurableEventLog } from "../../dist/session/durable-event-log.js";
import { DashboardServer } from "../../dist/dashboard-server.js";
import { runSearchToolCatalog } from "../../dist/tools/mcp-catalog.js";
import {
  planSwarmWaves,
  selectAgentForNode,
  SwarmOrchestrator,
} from "../../dist/agents/swarm-router.js";
import { runV2ArchitectureBenchmark } from "../../dist/eval/benchmark-suite.js";

describe("v2.0 Phase 3 Control Plane, Dashboard AG-UI, Swarm Router & Benchmark", () => {
  it("Track 1: wires KillSwitch, DurableEventLog, and A2A tasks/send into daemon control plane", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-daemon-cp-"));
    const manager = new MissionManager(tmpDir);
    await manager.init();
    const killSwitch = new KillSwitchController({ stateDir: tmpDir });
    const durableLog = new DurableEventLog(path.join(tmpDir, "durable.sqlite"));
    let canceled = false;
    const activeMissionAgents = new Map([
      ["active-1", { cancelActiveRun: () => { canceled = true; } }],
    ]);
    const enqueued = [];
    const missionScheduler = new DaemonMissionScheduler({
      manager,
      maxConcurrent: 2,
      executeMission: async (mission) => {
        await manager.updateStatus(mission.id, "succeeded");
      },
    });
    const origEnqueue = missionScheduler.enqueue.bind(missionScheduler);
    missionScheduler.enqueue = (id, payload) => {
      enqueued.push(id);
      return origEnqueue(id, payload);
    };

    const ctx = {
      manager,
      missionScheduler,
      activeMissionAgents,
      killSwitch,
      durableLog,
    };

    try {
      const ksInitial = await handleDaemonControlPlaneRoute(
        "GET",
        "/kill-switch",
        new URLSearchParams(),
        async () => ({}),
        ctx
      );
      assert.equal(ksInitial?.status, 200);
      assert.equal(ksInitial?.body.active, false);

      const triggered = await handleDaemonControlPlaneRoute(
        "POST",
        "/kill-switch/trigger",
        new URLSearchParams(),
        async () => ({ reason: "emergency_test", source: "unit" }),
        ctx
      );
      assert.equal(triggered?.status, 200);
      assert.equal(triggered?.body.active, true);
      assert.equal(canceled, true);

      const blockedA2a = await handleDaemonControlPlaneRoute(
        "POST",
        "/a2a/tasks/send",
        new URLSearchParams(),
        async () => ({
          jsonrpc: "2.0",
          id: "rpc-1",
          method: "tasks/send",
          params: { message: { role: "user", parts: [{ type: "text", text: "Run checks" }] } },
        }),
        ctx
      );
      assert.equal(blockedA2a?.status, 503);
      assert.equal(blockedA2a?.body.error.message, "KILL_SWITCH_ACTIVE");

      const reset = await handleDaemonControlPlaneRoute(
        "POST",
        "/kill-switch/reset",
        new URLSearchParams(),
        async () => ({}),
        ctx
      );
      assert.equal(reset?.body.active, false);

      const acceptedA2a = await handleDaemonControlPlaneRoute(
        "POST",
        "/a2a/tasks/send",
        new URLSearchParams(),
        async () => ({
          jsonrpc: "2.0",
          id: "rpc-2",
          method: "tasks/send",
          params: {
            sessionId: "a2a-s1",
            message: { role: "user", parts: [{ type: "text", text: "Verify build" }] },
          },
        }),
        ctx
      );
      assert.equal(acceptedA2a?.status, 200);
      const missionId = acceptedA2a?.body.result.id;
      assert.ok(missionId);
      assert.ok(enqueued.includes(missionId));

      await missionScheduler.waitForIdle();

      const runsResp = await handleDaemonControlPlaneRoute(
        "GET",
        "/durable/runs",
        new URLSearchParams("sessionId=a2a-s1"),
        async () => ({}),
        ctx
      );
      assert.equal(runsResp?.status, 200);
      assert.equal(runsResp?.body.length, 1);

      const suspendResp = await handleDaemonControlPlaneRoute(
        "POST",
        `/durable/runs/${encodeURIComponent(missionId)}/suspend`,
        new URLSearchParams(),
        async () => ({ checkpoint: { step: "paused_here" } }),
        ctx
      );
      assert.equal(suspendResp?.status, 200);
      assert.equal(suspendResp?.body.status, "suspended");

      const resumeResp = await handleDaemonControlPlaneRoute(
        "POST",
        `/durable/runs/${encodeURIComponent(missionId)}/resume`,
        new URLSearchParams(),
        async () => ({ afterSeq: 0 }),
        ctx
      );
      assert.equal(resumeResp?.status, 200);
      assert.equal(resumeResp?.body.run.status, "running");
      assert.equal(resumeResp?.body.checkpoint.step, "paused_here");
      assert.equal(resumeResp?.body.events.length, 1);
    } finally {
      await missionScheduler.waitForIdle().catch(() => undefined);
      durableLog.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track 2: serves GET /api/governance and GET /api/ag-ui/stream?once=1 on DashboardServer", async () => {
    const port = 19100 + Math.floor(Math.random() * 500);
    const server = new DashboardServer({
      port,
      collector: { queryRecent: async () => ({ events: [] }) },
      workflowRuntime: { getCheckpoint: () => null },
      agentLoop: {
        getSessionId: () => "dash-sess-1",
        getMissionManager: () => ({ refresh: async () => undefined, listMissions: () => [] }),
      },
    });
    await server.start();
    const actualPort = server.options?.port ?? port;

    try {
      const govRes = await fetch(`http://127.0.0.1:${actualPort}/api/governance`);
      assert.equal(govRes.status, 200);
      const govJson = await govRes.json();
      assert.equal(govJson.a2a.protocolVersion, "1.0.0");
      assert.equal(govJson.a2a.discoveryPath, "/.well-known/agent-card.json");
      assert.ok(govJson.sandbox.activeKind);

      const sseRes = await fetch(`http://127.0.0.1:${actualPort}/api/ag-ui/stream?once=1`);
      assert.equal(sseRes.status, 200);
      assert.ok((sseRes.headers.get("content-type") ?? "").includes("text/event-stream"));
      const sseText = await sseRes.text();
      assert.ok(sseText.startsWith("event: STATE_SNAPSHOT\ndata: "));
      assert.ok(sseText.includes("dash-sess-1"));
    } finally {
      server.stop();
    }
  });

  it("Track 3: supports mode='stubs' lazy discovery in runSearchToolCatalog while preserving hydrate mode", async () => {
    const mockRegistry = {
      listDeferredToolStubs: () => [
        { fullName: "mcp__gh__create_issue", serverName: "gh", name: "create_issue", summary: "Create issue" },
      ],
      searchTools: (query) => [
        {
          fullName: "mcp__gh__create_issue",
          serverName: "gh",
          name: "create_issue",
          description: `Matched ${query}`,
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
          score: 3,
        },
      ],
    };

    const stubsRes = await runSearchToolCatalog({ mode: "stubs" }, mockRegistry);
    assert.ok(!stubsRes.is_error);
    const stubsPayload = JSON.parse(stubsRes.output);
    assert.equal(stubsPayload.mode, "stubs");
    assert.equal(stubsPayload.count, 1);
    assert.equal("inputSchema" in stubsPayload.stubs[0], false);

    const hydrateRes = await runSearchToolCatalog({ query: "create_issue" }, mockRegistry);
    assert.ok(!hydrateRes.is_error);
    const hydratePayload = JSON.parse(hydrateRes.output);
    assert.equal(hydratePayload.matches.length, 1);
    assert.ok(hydratePayload.matches[0].inputSchema.properties.title);
  });

  it("Track 4: plans DAG waves, splits conflicting write ownership paths, detects cycles, and routes agents", () => {
    const nodes = [
      { id: "explore", objective: "Scan repo", role: "explore", requiredCapabilities: ["search"] },
      {
        id: "impl-a",
        objective: "Edit auth A",
        role: "implement",
        requiredCapabilities: ["ts"],
        dependsOn: ["explore"],
        ownedPaths: ["src/auth"],
      },
      {
        id: "impl-b",
        objective: "Edit auth B (overlapping)",
        role: "implement",
        requiredCapabilities: ["ts"],
        dependsOn: ["explore"],
        ownedPaths: ["src/auth/login.ts"],
      },
      {
        id: "impl-c",
        objective: "Edit UI (disjoint)",
        role: "implement",
        requiredCapabilities: ["ts"],
        dependsOn: ["explore"],
        ownedPaths: ["desktop/src"],
      },
      {
        id: "review",
        objective: "Review changes",
        role: "review",
        requiredCapabilities: ["audit"],
        dependsOn: ["impl-a", "impl-b", "impl-c"],
        preferCostTier: "flagship",
      },
    ];

    const plan = planSwarmWaves(nodes);
    assert.equal(plan.totalNodes, 5);
    // Wave 0: explore; Wave 1: impl-a + impl-c; Wave 2: impl-b (split due to src/auth conflict); Wave 3: review
    assert.equal(plan.waves.length, 4);
    assert.deepEqual(plan.waves[0].map((n) => n.id), ["explore"]);
    assert.deepEqual(plan.waves[1].map((n) => n.id), ["impl-a", "impl-c"]);
    assert.deepEqual(plan.waves[2].map((n) => n.id), ["impl-b"]);
    assert.deepEqual(plan.waves[3].map((n) => n.id), ["review"]);

    assert.throws(
      () =>
        planSwarmWaves([
          { id: "a", objective: "A", role: "explore", requiredCapabilities: [], dependsOn: ["b"] },
          { id: "b", objective: "B", role: "explore", requiredCapabilities: [], dependsOn: ["a"] },
        ]),
      /cycle/i
    );

    const profiles = [
      { id: "scout-1", role: "explore", capabilities: ["search"], maxConcurrency: 2, costTier: "fast" },
      { id: "coder-1", role: "implement", capabilities: ["ts"], maxConcurrency: 3, costTier: "balanced" },
      { id: "reviewer-pro", role: "review", capabilities: ["audit"], maxConcurrency: 1, costTier: "flagship" },
    ];
    const picked = selectAgentForNode(nodes[4], profiles);
    assert.equal(picked?.agentId, "reviewer-pro");

    const orchestrator = new SwarmOrchestrator();
    const result = orchestrator.planAndAssign(nodes, profiles);
    assert.equal(result.unassigned.length, 0);
    assert.equal(result.assignments.length, 5);
    orchestrator.registerWave(result.plan.waves[1]);
  });

  it("Track 5: runs deterministic v2-architecture benchmark suite and passes all checks", () => {
    const report = runV2ArchitectureBenchmark();
    assert.equal(report.eval, "v2-architecture");
    assert.equal(report.status, "pass");
    assert.equal(report.passed, report.total);
    assert.ok(report.metrics.axCompressionRatio >= 0.4);
    assert.equal(report.metrics.anthropicBreakpoints, 3);
    assert.equal(report.metrics.strippedSecretsCount, 3);
  });
});
