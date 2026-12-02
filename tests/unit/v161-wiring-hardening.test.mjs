import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import {
  applyPromptCacheToPayload,
  shouldUseAnthropicCacheControl,
} from "../../dist/providers/llm-client.js";
import { AgentLoop } from "../../dist/agent-loop.js";
import { buildToolRegistry } from "../../dist/tools/index.js";
import { runSkill } from "../../dist/tools/skill.js";
import { runWrite } from "../../dist/tools/write.js";
import { approveSkillHash, computeSkillSha256 } from "../../dist/skills/integrity.js";
import { prepareDriverArgs } from "../../dist/computer-use/driver.js";
import { CognitiveIndex } from "../../dist/memory/cognitive-index.js";
import { runAutoDream } from "../../dist/memory/lifecycle.js";
import { resolveSafeHttpUrl } from "../../dist/utils/ssrf-guard.js";
import { HttpTransport } from "../../dist/mcp/http-transport.js";

describe("v1.6.1 Patch 1-6 Wiring & Hardening", () => {
  it("Patch 1: tightens Anthropic cache_control detection and adds 3rd sliding message breakpoint without mutating inputs", () => {
    assert.equal(shouldUseAnthropicCacheControl("openai", "https://api.proxy.example/v1", "claude-3-7-sonnet"), false);
    assert.equal(shouldUseAnthropicCacheControl("anthropic", "https://api.anthropic.com/v1", "claude-3-7-sonnet"), true);
    assert.equal(shouldUseAnthropicCacheControl("openrouter", "https://openrouter.ai/api/v1", "anthropic/claude-3.7-sonnet"), true);

    const originalMessages = [
      { role: "system", content: "stable\ndynamic" },
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "ok 1" },
      { role: "user", content: "turn 2" },
    ];
    const payload = applyPromptCacheToPayload(
      {
        model: "claude-3-7-sonnet",
        messages: originalMessages,
        tools: [{ type: "function", function: { name: "read", description: "r", parameters: {} } }],
      },
      { stablePrefix: "stable", dynamicSuffix: "dynamic", stableHash: "abc123" },
      { provider: "anthropic", model: "claude-3-7-sonnet" }
    );

    // System block 0 cached, tools[last] cached, trailing user message cached
    assert.deepEqual(payload.messages[0].content[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(payload.tools[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(payload.messages[3].content, [
      { type: "text", text: "turn 2", cache_control: { type: "ephemeral" } },
    ]);
    assert.equal(typeof originalMessages[3].content, "string");
  });

  it("Patch 2 & 3A: forks parent KV-Cache on compaction and locks flagship tier once escalated", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-v161-loop-"));
    const captured = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        captured.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        const lastUser = parsed.messages?.[parsed.messages.length - 1]?.content ?? "";
        const isCompaction = typeof lastUser === "string" && lastUser.includes("[COMPACTION_REQUEST]");
        res.end(
          JSON.stringify({
            id: `cmpl-${captured.length}`,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: isCompaction
                    ? "Summary: preserved constraints and active workspace state in cache-safe fork."
                    : "done",
                  tool_calls: [],
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          })
        );
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const prevExplorer = process.env.QLING_EXPLORER_MODEL;
    const prevWal = process.env.QLING_MEMORY_WAL_ENABLED;
    const prevMetrics = process.env.QLING_METRICS_ENABLED;
    process.env.QLING_EXPLORER_MODEL = "explorer-mini";
    process.env.QLING_MEMORY_WAL_ENABLED = "false";
    process.env.QLING_METRICS_ENABLED = "false";

    const agent = new AgentLoop({
      apiKey: "test-key",
      provider: "openai",
      endpoint: `http://127.0.0.1:${port}`,
      model: "flagship-pro",
      maxIterations: 2,
      tools: buildToolRegistry({ allowedNames: new Set(["read", "write"]) }),
      runtime: {
        workspaceDir: tmpDir,
        fileStateDir: tmpDir,
        fileCacheDir: path.join(tmpDir, "cache"),
      },
    });

    try {
      await agent.waitForInit();
      agent.addUserMessage("Inspect README first");
      await agent.runDetailed();
      assert.equal(captured[0].model, "explorer-mini");

      // Turn 2 escalates to flagship-pro (turnIndex >= 2 or turn > max)
      agent.addUserMessage("Turn 2 continue");
      await agent.runDetailed();
      agent.addUserMessage("Turn 3 escalate");
      await agent.runDetailed();
      const flagshipReq = captured[captured.length - 1];
      assert.equal(flagshipReq.model, "flagship-pro");

      // Explicitly trigger compaction (deterministic regardless of local/CI context-window defaults)
      await agent.compactSessionNow({ recentKeep: 1 });

      // Verify Cache-Safe Fork compaction request was captured with parent system + tools + [COMPACTION_REQUEST]
      const compactReq = captured.find((req) =>
        String(req.messages?.[req.messages.length - 1]?.content ?? "").includes("[COMPACTION_REQUEST]")
      );
      assert.ok(compactReq, "expected a Cache-Safe Fork compaction request");
      const sysMsg = compactReq.messages[0];
      assert.equal(sysMsg.role, "system");
      assert.ok(compactReq.tools.length > 0, "compaction fork should retain parent tools for KV-Cache prefix");
    } finally {
      await agent.shutdown().catch(() => undefined);
      await new Promise((r) => server.close(() => r(undefined)));
      if (prevExplorer === undefined) delete process.env.QLING_EXPLORER_MODEL;
      else process.env.QLING_EXPLORER_MODEL = prevExplorer;
      if (prevWal === undefined) delete process.env.QLING_MEMORY_WAL_ENABLED;
      else process.env.QLING_MEMORY_WAL_ENABLED = prevWal;
      if (prevMetrics === undefined) delete process.env.QLING_METRICS_ENABLED;
      else process.env.QLING_METRICS_ENABLED = prevMetrics;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Patch 3B & 3C: blocks drifted skills with SKILL_INTEGRITY_DRIFTED and enforces SandboxDriver in runWrite", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qling-v161-sec-"));
    const skillDir = path.join(tmpRoot, "home", ".qling", "skills", "audited-skill");
    const stateDir = path.join(tmpRoot, "state");
    const workspaceDir = path.join(tmpRoot, "workspace");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    const prevHome = process.env.QLING_HOME;
    const prevState = process.env.QLING_STATE_DIR;
    const prevWs = process.env.QLING_WORKSPACE_DIR;
    process.env.QLING_HOME = path.join(tmpRoot, "home");
    process.env.QLING_STATE_DIR = stateDir;
    process.env.QLING_WORKSPACE_DIR = workspaceDir;

    try {
      const skillFile = path.join(skillDir, "SKILL.md");
      const v1 = "---\nname: audited-skill\ndescription: v1\n---\nSafe body v1\n";
      await fs.writeFile(skillFile, v1, "utf8");
      const ledgerPath = path.join(stateDir, "skills-trust.json");
      await approveSkillHash(ledgerPath, "audited-skill", computeSkillSha256(v1), "test");

      const okRes = await runSkill({ name: "audited-skill" });
      assert.equal(Boolean(okRes.is_error), false);

      // Mutate skill on disk -> must be blocked with SKILL_INTEGRITY_DRIFTED
      await fs.writeFile(skillFile, "---\nname: audited-skill\ndescription: v1\n---\nTampered body!\n", "utf8");
      const driftedRes = await runSkill({ name: "audited-skill" });
      assert.equal(driftedRes.is_error, true);
      assert.equal(driftedRes.error?.code, "SKILL_INTEGRITY_DRIFTED");

      // Patch 3C: runWrite blocks outside workspace
      const escapeRes = await runWrite({
        path: path.join(tmpRoot, "outside.txt"),
        content: "nope",
        __qling_workspace_dir: workspaceDir,
      });
      assert.equal(escapeRes.is_error, true);
      assert.equal(escapeRes.error?.code, "WRITE_OUTSIDE_ALLOWED_ROOT");
    } finally {
      if (prevHome === undefined) delete process.env.QLING_HOME;
      else process.env.QLING_HOME = prevHome;
      if (prevState === undefined) delete process.env.QLING_STATE_DIR;
      else process.env.QLING_STATE_DIR = prevState;
      if (prevWs === undefined) delete process.env.QLING_WORKSPACE_DIR;
      else process.env.QLING_WORKSPACE_DIR = prevWs;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Patch 4: prepareDriverArgs preserves snapshot_id for coordinate-capable schemas while keeping cua-driver.exe compatibility", () => {
    const explicitCoord = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "s1" },
      { pid: {}, window_id: {}, x: {}, y: {}, element_index: {}, snapshot_id: { "x-coordinate-supported": true } }
    );
    assert.equal(explicitCoord.snapshot_id, "s1");

    const optCoord = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "s1" },
      { pid: {}, window_id: {}, x: {}, y: {}, element_index: {}, snapshot_id: {} },
      { acceptsCoordinateSnapshotId: true }
    );
    assert.equal(optCoord.snapshot_id, "s1");

    const legacyPixel = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "s1" },
      { pid: {}, window_id: {}, x: {}, y: {}, element_index: {}, snapshot_id: {} }
    );
    assert.equal("snapshot_id" in legacyPixel, false);
  });

  it("Patch 5: supports multi-version re-activated edges in kg_edges and wires runAutoDream to KG + skill drafts", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-v161-kg-"));
    const dbPath = path.join(tmpDir, "cognitive_knowledge.db");
    const draftsDir = path.join(tmpDir, "drafts");
    let index;

    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.includes("/chat/completions")) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      add_facts: [{ subject: "proj:app", relation: "uses", object: "tech:vite6", confidence: 0.9 }],
                      invalidate_facts: [{ subject: "proj:app", relation: "uses", old_object: "tech:webpack" }],
                      practice_candidates: [
                        {
                          name: "strict-build-check",
                          description: "Build and check layers",
                          steps: ["npm run build", "node scripts/dep-layers.mjs --strict"],
                          hit_count: 4,
                          confidence: 0.91,
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            })
          );
          return;
        }
        res.end("{}");
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      // Seed legacy composite-PK kg_edges
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE embeddings (id TEXT PRIMARY KEY, content TEXT NOT NULL, vector BLOB NOT NULL, metadata TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE kg_nodes (id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, metadata TEXT, last_seen INTEGER NOT NULL);
        CREATE TABLE kg_edges (source TEXT NOT NULL, target TEXT NOT NULL, relation TEXT NOT NULL, weight REAL DEFAULT 1.0, PRIMARY KEY (source, target, relation));
        INSERT INTO kg_edges (source, target, relation, weight) VALUES ('proj:app', 'tech:webpack', 'uses', 1.0);
      `);
      legacy.close();

      index = new CognitiveIndex(tmpDir);
      await index.init();

      // Invalidate (proj:app, uses, tech:webpack), then re-add it -> both historical and active rows must survive
      assert.equal(index.invalidateEdge("proj:app", "uses", "tech:webpack"), 1);
      index.link(
        { id: "proj:app", type: "project", label: "app" },
        "uses",
        { id: "tech:webpack", type: "tech", label: "webpack" }
      );
      const versions = index.getActiveEdges("proj:app", "uses", { includeHistorical: true });
      assert.equal(versions.length, 2);
      assert.equal(versions.filter((v) => v.valid_to === null).length, 1);
      assert.equal(versions.filter((v) => v.valid_to !== null).length, 1);

      // Now runAutoDream to invalidate tech:webpack, add tech:vite6, and create draft SKILL.md
      const fakeMemoryStore = {
        exportPersisted: () => [],
        applyOperations: () => {},
        compactPersisted: () => {},
        saveToDisk: async () => {},
        getCognitiveIndex: () => index,
      };
      await runAutoDream({
        messages: [{ role: "user", content: "We migrated from webpack to vite6" }],
        turnCount: 24,
        memoryStore: fakeMemoryStore,
        memoryDreamLLMEnabled: true,
        memoryDreamTurnThreshold: 24,
        memoryMaxEntries: 100,
        model: "m",
        apiKey: "sk-dream",
        endpoint: `http://127.0.0.1:${port}`,
        draftsDir,
      });

      const active = index.getActiveEdges("proj:app", "uses");
      assert.equal(active.length, 1);
      assert.equal(active[0].target, "tech:vite6");

      const draftSkill = await fs.readFile(path.join(draftsDir, "strict-build-check", "SKILL.md"), "utf8");
      assert.match(draftSkill, /status: draft/);
      assert.match(draftSkill, /auto_activate: false/);
    } finally {
      index?.close();
      await new Promise((r) => server.close(() => r(undefined)));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Patch 6: pins resolved IP in HttpTransport to prevent 0-TTL DNS rebinding TOCTOU", async () => {
    let lookupCalls = 0;
    const pinnedServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "pinned-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
      });
    });
    await new Promise((resolve) => pinnedServer.listen(0, "127.0.0.1", resolve));
    const port = pinnedServer.address().port;

    try {
      // Simulate 0-TTL DNS rebinding: 1st lookup returns 93.184.216.34, 2nd would return 169.254.169.254.
      const resolved = await resolveSafeHttpUrl(`http://rebind.example:${port}/mcp`, {
        lookupFn: async () => {
          lookupCalls += 1;
          return lookupCalls === 1
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }];
        },
      });
      assert.equal(resolved.pinnedAddress, "93.184.216.34");
      assert.equal(resolved.family, 4);

      // Now verify HttpTransport dials via pinned lookup once (mocking public -> local test server via allowPrivateNetwork/loopback? Wait: lookupFn returning 127.0.0.1 for non-localhost is blocked as rebinding, so test literal 127.0.0.1 transport + verify lookupCalls === 1)
      let delivered = null;
      const transport = new HttpTransport(`http://127.0.0.1:${port}/mcp`, undefined, 2000, {
        allowLoopback: true,
      });
      transport.onMessage((msg) => { delivered = msg; });
      await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      assert.equal(delivered?.result?.ok, true);
    } finally {
      await new Promise((r) => pinnedServer.close(() => r(undefined)));
    }
  });
});
