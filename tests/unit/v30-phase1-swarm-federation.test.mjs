import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SwarmWaveExecutor } from "../../dist/agent/swarm-executor.js";
import { discoverA2APeer, sendA2ATask } from "../../dist/channels/a2a-client.js";
import {
  buildDaemonAgentCardResponse,
  DaemonMissionScheduler,
  handleDaemonControlPlaneRoute,
} from "../../dist/daemon.js";
import { DashboardServer } from "../../dist/dashboard-server.js";
import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import { MissionManager } from "../../dist/mission/manager.js";
import { DurableEventLog } from "../../dist/session/durable-event-log.js";

describe("v3.0 Phase 1 Swarm Executor, A2A Peer Client & Dashboard KillSwitch", () => {
  it("Track 1: executes Swarm DAG waves, resumes idempotently from DurableEventLog, and aborts on KillSwitch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-swarm-exec-"));
    const durableLog = new DurableEventLog(path.join(tmpDir, "swarm.sqlite"));
    const killSwitch = new KillSwitchController({ stateDir: tmpDir });

    const profiles = [
      { id: "scout-1", role: "explore", capabilities: ["scan"], maxConcurrency: 2, costTier: "fast" },
      { id: "coder-1", role: "implement", capabilities: ["ts"], maxConcurrency: 2, costTier: "balanced" },
      { id: "rev-1", role: "review", capabilities: ["audit"], maxConcurrency: 1, costTier: "flagship" },
    ];
    const nodes = [
      { id: "n1", objective: "Scan", role: "explore", requiredCapabilities: ["scan"] },
      {
        id: "n2",
        objective: "Edit A",
        role: "implement",
        requiredCapabilities: ["ts"],
        dependsOn: ["n1"],
        ownedPaths: ["src/a.ts"],
      },
      {
        id: "n3",
        objective: "Review",
        role: "review",
        requiredCapabilities: ["audit"],
        dependsOn: ["n2"],
      },
    ];

    try {
      // 1. Mid-run KillSwitch abort + suspend
      const events = [];
      const exec1 = new SwarmWaveExecutor({
        runId: "swarm-run-1",
        sessionId: "sess-swarm",
        durableLog,
        killSwitch,
        onAgUiEvent: (evt) => events.push(evt),
        executeNode: async ({ node }) => {
          if (node.id === "n1") {
            await killSwitch.engage("mid_run_stop", "test");
            return "scan-ok";
          }
          return "should-not-run";
        },
      });
      const aborted = await exec1.execute(nodes, profiles);
      assert.equal(aborted.status, "aborted_kill_switch");
      assert.equal(aborted.results.n1.status, "succeeded");
      assert.equal(aborted.results.n2, undefined);
      assert.ok(events.some((e) => e.type === "RUN_ERROR" && e.code === "KILL_SWITCH_ACTIVE"));

      // 2. Reset KillSwitch and resume: n1 must NOT re-execute!
      await killSwitch.reset();
      const executedNodes = [];
      const exec2 = new SwarmWaveExecutor({
        runId: "swarm-run-1",
        sessionId: "sess-swarm",
        durableLog,
        killSwitch,
        executeNode: async ({ node, dependencyOutputs }) => {
          executedNodes.push(node.id);
          if (node.id === "n2") return `edited(${dependencyOutputs.n1})`;
          if (node.id === "n3") return `reviewed(${dependencyOutputs.n2})`;
          return "unexpected";
        },
      });
      const completed = await exec2.execute(nodes, profiles);
      assert.equal(completed.status, "succeeded");
      assert.deepEqual(executedNodes, ["n2", "n3"]);
      assert.equal(completed.results.n3.output, "reviewed(edited(scan-ok))");

      // 3. continue-independent skips downstream dependent of failed node while running independent node
      const exec3 = new SwarmWaveExecutor({
        runId: "swarm-run-2",
        failurePolicy: "continue-independent",
        executeNode: async ({ node }) => {
          if (node.id === "fail-root") throw new Error("boom");
          return `ok:${node.id}`;
        },
      });
      const partial = await exec3.execute(
        [
          { id: "fail-root", objective: "Fail", role: "explore", requiredCapabilities: [] },
          { id: "indep", objective: "Ok", role: "explore", requiredCapabilities: [] },
          { id: "child", objective: "Child", role: "review", requiredCapabilities: [], dependsOn: ["fail-root"] },
        ],
        profiles
      );
      assert.equal(partial.status, "failed");
      assert.equal(partial.results.indep.status, "succeeded");
      assert.equal(partial.results.child.status, "skipped");
    } finally {
      durableLog.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track 2: discovers Ed25519-signed A2A peer, rejects tampering/SSRF, and dispatches tasks/send", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-a2a-peer-"));
    const manager = new MissionManager(tmpDir);
    await manager.init();
    const killSwitch = new KillSwitchController({ stateDir: tmpDir });
    const durableLog = new DurableEventLog(path.join(tmpDir, "a2a.sqlite"));
    const missionScheduler = new DaemonMissionScheduler({
      manager,
      maxConcurrent: 2,
      executeMission: async (m) => {
        await manager.updateStatus(m.id, "succeeded");
      },
    });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    let serverPort = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${serverPort}`);
      if (url.pathname === "/.well-known/agent-card.json" && req.method === "GET") {
        const resp = buildDaemonAgentCardResponse({
          host: "127.0.0.1",
          port: serverPort,
          authEnabled: true,
          ed25519PrivateKeyPem: privPem,
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "x-a2a-signature": resp.signature,
        });
        res.end(JSON.stringify(resp.card));
        return;
      }
      if (url.pathname === "/redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:1/" });
        res.end();
        return;
      }
      if (url.pathname === "/a2a/tasks/send" && req.method === "POST") {
        assert.equal(req.headers.authorization, "Bearer peer-token");
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const result = await handleDaemonControlPlaneRoute(
          "POST",
          url.pathname,
          url.searchParams,
          async () => JSON.parse(raw || "{}"),
          {
            manager,
            missionScheduler,
            activeMissionAgents: new Map(),
            killSwitch,
            durableLog,
          }
        );
        res.writeHead(result?.status ?? 404, { "content-type": "application/json" });
        res.end(JSON.stringify(result?.body ?? {}));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    serverPort = server.address().port;

    try {
      const baseUrl = `http://127.0.0.1:${serverPort}`;
      const peer = await discoverA2APeer(baseUrl, {
        allowLoopback: true,
        verifyJws: { alg: "EdDSA", publicKeyPem: pubPem },
      });
      assert.equal(peer.verified, true);
      assert.equal(peer.card.protocolVersion, "1.0.0");

      const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
      await assert.rejects(
        () => discoverA2APeer(baseUrl, { allowLoopback: true, verifyJws: { alg: "EdDSA", publicKeyPem: wrongKey } }),
        /JWS verification failed/i
      );

      await assert.rejects(
        () => discoverA2APeer("http://169.254.169.254"),
        /SSRF|private|metadata|blocked/i
      );

      const taskRes = await sendA2ATask(
        baseUrl,
        { text: "Run peer diagnostics", sessionId: "fed-1", rpcId: "r-1" },
        { allowLoopback: true, bearerToken: "peer-token" }
      );
      assert.equal(taskRes.status.state, "submitted");
      assert.ok(taskRes.id);

      await missionScheduler.waitForIdle();
    } finally {
      await missionScheduler.waitForIdle().catch(() => undefined);
      await new Promise((r) => server.close(() => r(undefined)));
      durableLog.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track 3: toggles DashboardServer POST /api/governance/kill-switch safely", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-dash-ks-"));
    const prevStateDir = process.env.QLING_FILE_STATE_DIR;
    process.env.QLING_FILE_STATE_DIR = tmpDir;

    const port = 19600 + Math.floor(Math.random() * 400);
    const server = new DashboardServer({
      port,
      collector: { queryRecent: async () => ({ events: [] }) },
      workflowRuntime: { getCheckpoint: () => null },
      agentLoop: {
        getSessionId: () => "dash-ks",
        getMissionManager: () => ({ refresh: async () => undefined, listMissions: () => [] }),
      },
    });
    await server.start();
    const actualPort = server.options?.port ?? port;

    try {
      const engageRes = await fetch(`http://127.0.0.1:${actualPort}/api/governance/kill-switch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "engage", reason: "ui_test" }),
      });
      assert.equal(engageRes.status, 200);
      const engageJson = await engageRes.json();
      assert.equal(engageJson.killSwitch.active, true);

      const resetRes = await fetch(`http://127.0.0.1:${actualPort}/api/governance/kill-switch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reset" }),
      });
      assert.equal(resetRes.status, 200);
      const resetJson = await resetRes.json();
      assert.equal(resetJson.killSwitch.active, false);
    } finally {
      server.stop();
      if (prevStateDir === undefined) delete process.env.QLING_FILE_STATE_DIR;
      else process.env.QLING_FILE_STATE_DIR = prevStateDir;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
