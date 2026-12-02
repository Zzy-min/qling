import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import axios from "axios";

import { CognitiveIndex } from "../../dist/memory/cognitive-index.js";
import {
  extractDreamMemoriesLLM,
  extractDreamStructuredLLM,
} from "../../dist/memory/memory-llm-dream.js";
import { promotePracticeToSkillDraft } from "../../dist/memory/lifecycle.js";

describe("Batch 4: Bi-Temporal Memory & Structured Dream", () => {
  it("idempotently migrates legacy SQLite DBs and supports supersedeEdge + asOf time-travel", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-bitemporal-"));
    const dbPath = path.join(tmpDir, "cognitive_knowledge.db");
    let index;

    try {
      // Seed a legacy schema without bi-temporal or scope columns
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE embeddings (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          vector BLOB NOT NULL,
          metadata TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE kg_nodes (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          label TEXT NOT NULL,
          metadata TEXT,
          last_seen INTEGER NOT NULL
        );
        CREATE TABLE kg_edges (
          source TEXT NOT NULL,
          target TEXT NOT NULL,
          relation TEXT NOT NULL,
          weight REAL DEFAULT 1.0,
          PRIMARY KEY (source, target, relation)
        );
      `);
      legacy.close();

      index = new CognitiveIndex(tmpDir);
      await index.init();

      index.link(
        { id: "proj:qling", type: "project", label: "qling" },
        "uses_runtime",
        { id: "tech:node18", type: "technology", label: "Node 18" },
        { validFrom: "2025-01-01T00:00:00.000Z", observedAt: "2025-01-01T00:00:00.000Z" }
      );

      const sup = index.supersedeEdge(
        { id: "proj:qling", type: "project", label: "qling" },
        "uses_runtime",
        { id: "tech:node22", type: "technology", label: "Node 22" },
        { validAt: "2026-01-01T00:00:00.000Z" }
      );
      assert.equal(sup.invalidatedCount, 1);

      const active = index.getActiveEdges("proj:qling", "uses_runtime");
      assert.equal(active.length, 1);
      assert.equal(active[0].target, "tech:node22");

      const historical = index.getActiveEdges("proj:qling", "uses_runtime", { includeHistorical: true });
      assert.equal(historical.length, 2);

      const asOf2025 = index.getActiveEdges("proj:qling", "uses_runtime", {
        asOf: "2025-06-01T00:00:00.000Z",
      });
      assert.equal(asOf2025.length, 1);
      assert.equal(asOf2025[0].target, "tech:node18");

      // Scope & valid_to filtering on vector search
      index.upsertVector(
        { id: "v1", content: "active workspace A", source: "mem", importance: 0.9, createdAt: 1 },
        [1, 0, 0],
        { scopeKey: "ws:a" }
      );
      index.upsertVector(
        { id: "v2", content: "expired workspace A", source: "mem", importance: 0.9, createdAt: 2 },
        [1, 0, 0],
        { scopeKey: "ws:a", validTo: "2026-01-01T00:00:00.000Z" }
      );
      index.upsertVector(
        { id: "v3", content: "active workspace B", source: "mem", importance: 0.9, createdAt: 3 },
        [1, 0, 0],
        { scopeKey: "ws:b" }
      );

      const wsAResults = index.searchVector([1, 0, 0], 10, { scopeKey: "ws:a" });
      assert.equal(wsAResults.length, 1);
      assert.equal(wsAResults[0].entry.id, "v1");
    } finally {
      index?.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("extractDreamStructuredLLM routes via LlmHttpClient, honors qling-auth guard, and parses structured & legacy JSON", async (t) => {
    const originalAdapter = axios.defaults.adapter;
    const calls = [];
    axios.defaults.adapter = async (config) => {
      calls.push(config);
      return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        config,
        data: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  add_facts: [
                    { subject: "qling", relation: "uses", object: "KV-Cache routing", confidence: 0.95 },
                  ],
                  invalidate_facts: [
                    { subject: "qling", relation: "browser_act_default", old_object: "disabled", reason: "enabled in v1.6" },
                  ],
                  practice_candidates: [
                    {
                      name: "run-layer-check",
                      description: "Verify dependency layers before commit",
                      steps: ["npm run build", "node scripts/dep-layers.mjs --strict"],
                      hit_count: 3,
                      confidence: 0.92,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        },
      };
    };
    t.after(() => {
      axios.defaults.adapter = originalAdapter;
    });

    // qling-auth: marker must make 0 HTTP calls
    await extractDreamStructuredLLM(["hello"], 24, {
      enabled: true,
      apiKey: "qling-auth:account-1",
      endpoint: "https://example.invalid/v1",
      model: "gpt-test",
      maxTokens: 200,
    });
    assert.equal(calls.length, 0);

    const structured = await extractDreamStructuredLLM(["we enabled KV-Cache routing"], 24, {
      enabled: true,
      apiKey: "sk-dream-test",
      endpoint: "https://dream.example/v1",
      model: "gpt-test",
      maxTokens: 300,
    });
    assert.equal(calls.length, 1);
    assert.equal(structured.add_facts.length, 1);
    assert.equal(structured.invalidate_facts.length, 1);
    assert.equal(structured.practice_candidates.length, 1);
    assert.deepEqual(structured.legacy_memories, ["qling uses KV-Cache routing"]);

    const legacyMems = await extractDreamMemoriesLLM(["we enabled KV-Cache routing"], 24, {
      enabled: true,
      apiKey: "sk-dream-test",
      endpoint: "https://dream.example/v1",
      model: "gpt-test",
      maxTokens: 300,
    });
    assert.deepEqual(legacyMems, ["qling uses KV-Cache routing"]);
  });

  it("promotePracticeToSkillDraft enforces hit_count >= 3 and confidence >= 0.85 and writes draft-only SKILL.md", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-skill-draft-"));
    try {
      const lowHits = await promotePracticeToSkillDraft(
        { name: "low-hits", description: "d", steps: ["step 1"], hit_count: 2, confidence: 0.95 },
        tmpDir
      );
      assert.equal(lowHits.created, false);
      assert.equal(lowHits.reason, "threshold_not_met");

      const lowConf = await promotePracticeToSkillDraft(
        { name: "low-conf", description: "d", steps: ["step 1"], hit_count: 5, confidence: 0.8 },
        tmpDir
      );
      assert.equal(lowConf.created, false);
      assert.equal(lowConf.reason, "threshold_not_met");

      const promoted = await promotePracticeToSkillDraft(
        {
          name: "../Verify Layer Graph!",
          description: "Strict layer verification",
          steps: ["npm run build", "node scripts/dep-layers.mjs --strict"],
          hit_count: 3,
          confidence: 0.9,
        },
        tmpDir
      );
      assert.equal(promoted.created, true);
      assert.ok(promoted.path?.startsWith(tmpDir));
      const md = await fs.readFile(promoted.path, "utf8");
      assert.match(md, /status: draft/);
      assert.match(md, /auto_activate: false/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
