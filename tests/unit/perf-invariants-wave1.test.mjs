import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";

import { DesktopComputerUseService } from "../../dist/desktop/computer-use-service.js";
import { buildRepoMapSection } from "../../dist/pipeline/sections.js";
import { CognitiveIndex } from "../../dist/memory/cognitive-index.js";
import { loadMandatoryRuleFiles } from "../../dist/agent/rule-files.js";
import { assembleStructuredSystemPrompt } from "../../dist/agent/system-prompt.js";
import { buildDefaultRegistry } from "../../dist/pipeline/sections.js";
import { saveWorkspaceTaskPlan, loadWorkspaceTaskPlan } from "../../dist/plan/task-plan.js";
import { MemoryCardIndex } from "../../dist/memory/memory-card-index.js";
import { WriteAheadLog } from "../../dist/memory/wal.js";
import { PersistedMemory, MemoryStore } from "../../dist/memory.js";
import { AgentLoop } from "../../dist/agent-loop.js";

function makePng(seedByte, payloadBytes = 256) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(100, 0);
  ihdrData.writeUInt32BE(80, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrCrc = Buffer.alloc(4);
  const idatLen = Buffer.alloc(4);
  idatLen.writeUInt32BE(payloadBytes, 0);
  const idatType = Buffer.from("IDAT", "ascii");
  const idatData = Buffer.alloc(payloadBytes, seedByte & 0xff);
  const idatCrc = Buffer.alloc(4);
  const iendLen = Buffer.alloc(4);
  const iendType = Buffer.from("IEND", "ascii");
  const iendCrc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, idatLen, idatType, idatData, idatCrc, iendLen, iendType, iendCrc]);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Reference O(K^2*N) MMR matching original MemoryCardIndex behavior
function refMmrOrder(scored, limit, lambda, vecs) {
  const tokenize = (value) => {
    const normalized = value.toLowerCase();
    const tokens = normalized.split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length >= 2);
    if (/\p{Script=Han}/u.test(normalized)) {
      for (let i = 0; i + 2 <= normalized.length; i++) {
        const g = normalized.slice(i, i + 2);
        if (/^\p{Script=Han}{2}$/u.test(g)) tokens.push(g);
      }
    }
    return new Set(tokens);
  };
  const jaccard = (a, b) => {
    const ta = tokenize(a);
    const tb = tokenize(b);
    if (ta.size === 0 || tb.size === 0) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    return inter / (ta.size + tb.size - inter);
  };
  const cosine = (a, b) => {
    if (!a || !b || a.length !== b.length || a.length === 0) return 0;
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      d += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (na === 0 || nb === 0) return 0;
    return Math.max(0, Math.min(1, d / (Math.sqrt(na) * Math.sqrt(nb))));
  };
  const pool = [...scored];
  const selected = [];
  while (selected.length < limit && pool.length > 0) {
    let bestIndex = 0;
    let bestMmr = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[i];
      let maxSim = 0;
      for (const ch of selected) {
        const vs = cosine(vecs.get(cand.id), vecs.get(ch.id));
        const ts = jaccard(cand.content, ch.content);
        maxSim = Math.max(maxSim, vs * 0.7 + ts * 0.3);
      }
      const mmr = lambda * cand.score - (1 - lambda) * maxSim;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIndex = i;
      }
    }
    selected.push(pool.splice(bestIndex, 1)[0]);
  }
  return selected.map((x) => x.id);
}

test("P1 invariant: push events deduplicate PNG dataUrl while RPC getStatus preserves it", () => {
  const events = [];
  const svc = new DesktopComputerUseService({
    onPushEvent: (ev) => events.push(ev),
  });
  const buf = makePng(7, 512);
  const b64 = buf.toString("base64");
  const hash = createHash("sha256").update(buf).digest("hex");

  svc.ingestAgentFrame({
    snapshotId: "s1",
    pid: 1,
    windowId: 2,
    windowTitle: "Win",
    width: 100,
    height: 80,
    capturedAt: 1000,
    frameHash: hash,
    pngBase64: b64,
    pngBytes: buf,
    elementCount: 3,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "computerUse.frame");
  assert.ok(events[0].frame.dataUrl.startsWith("data:image/png;base64,"));
  assert.equal(events[0].state.latestFrame.dataUrl, "", "state.latestFrame must not duplicate dataUrl in frame event");

  // Duplicate frame emits zero extra events
  svc.ingestAgentFrame({
    snapshotId: "s2",
    pid: 1,
    windowId: 2,
    windowTitle: "Win",
    width: 100,
    height: 80,
    capturedAt: 2000,
    frameHash: hash,
    pngBase64: b64,
    elementCount: 3,
  });
  assert.equal(events.length, 1);

  // Action push omits dataUrl in state
  svc.ingestAgentAction({
    id: "act1",
    action: "click",
    phase: "end",
    status: "succeeded",
    deliveryMode: "background",
    pid: 1,
    windowId: 2,
    timestamp: 3000,
  });
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "computerUse.action");
  assert.equal(events[1].state.latestFrame.dataUrl, "");

  // RPC getStatus() still returns full dataUrl by default
  const rpcStatus = svc.getStatus();
  assert.ok(rpcStatus.latestFrame.dataUrl.startsWith("data:image/png;base64,"));
  svc.dispose?.();
});

test("P2 invariant: buildRepoMapSection matches naive budget semantics", () => {
  const symbols = Array.from({ length: 120 }, (_, i) => ({
    file: `src/f${i % 6}.ts`,
    name: `fn_${i}`,
    type: "function",
    line: i + 1,
    signature: `(x: number): string`,
  }));
  const sec = buildRepoMapSection(symbols, { maxSymbols: 100, maxChars: 1200 });
  assert.ok(sec.content.includes("已截断"));
  assert.ok(sec.content.includes("fn_0"));
});

test("P2 invariant: CognitiveIndex.getAllSymbols caches and invalidates on write", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p2-cog-"));
  try {
    const idx = new CognitiveIndex(dir);
    await idx.init();
    idx.upsertSymbolNode("src/a.ts", { name: "alpha", type: "function", line: 1, signature: "()" });
    const first = idx.getAllSymbols();
    const second = idx.getAllSymbols();
    assert.equal(first, second, "unchanged DB must return cached array reference");
    assert.equal(first.length, 1);

    idx.upsertSymbolNode("src/b.ts", { name: "beta", type: "class", line: 10, signature: "{}" });
    const third = idx.getAllSymbols();
    assert.notEqual(third, first);
    assert.equal(third.length, 2);

    idx.clearSymbolsForFile("src/a.ts");
    assert.equal(idx.getAllSymbols().length, 1);
    idx.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P2 invariant: rule-files cache invalidates immediately on edit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p2-rules-"));
  try {
    const agentsPath = path.join(dir, "AGENTS.md");
    await fs.writeFile(agentsPath, "rule version 1", "utf8");
    const r1 = await loadMandatoryRuleFiles({ workspaceDir: dir, stateDir: dir, homeDir: dir });
    assert.ok(r1.some((f) => f.content.includes("rule version 1")));

    await new Promise((r) => setTimeout(r, 25));
    await fs.writeFile(agentsPath, "rule version 2 longer text", "utf8");
    const r2 = await loadMandatoryRuleFiles({ workspaceDir: dir, stateDir: dir, homeDir: dir });
    assert.ok(r2.some((f) => f.content.includes("rule version 2 longer text")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P2 invariant: system-prompt caches memoryStr per (mutationVersion, lastUserMsg)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p2-mem-"));
  try {
    const store = new MemoryStore(path.join(dir, "memory"), { workspaceDir: dir });
    await store.init();
    store.add("alpha cache invariant", "fact", 0.9);
    let calls = 0;
    const orig = store.getRelevant.bind(store);
    store.getRelevant = async (...args) => {
      calls++;
      return orig(...args);
    };
    const registry = buildDefaultRegistry([]);
    const messages = [{ role: "user", content: "alpha cache invariant" }];

    await assembleStructuredSystemPrompt({
      baseSystemPrompt: "base",
      sectionRegistry: registry,
      memoryStore: store,
      messages,
      workspaceDir: dir,
      fileStateDir: dir,
      runtimeRootDir: dir,
    });
    assert.equal(calls, 1);

    await assembleStructuredSystemPrompt({
      baseSystemPrompt: "base",
      sectionRegistry: registry,
      memoryStore: store,
      messages,
      workspaceDir: dir,
      fileStateDir: dir,
      runtimeRootDir: dir,
    });
    assert.equal(calls, 1, "unchanged memory + prompt must reuse cached memoryStr");

    store.add("new memory invalidates cache", "fact", 0.8);
    await assembleStructuredSystemPrompt({
      baseSystemPrompt: "base",
      sectionRegistry: registry,
      memoryStore: store,
      messages,
      workspaceDir: dir,
      fileStateDir: dir,
      runtimeRootDir: dir,
    });
    assert.equal(calls, 2, "memory mutation must invalidate cache");
    await store.shutdown();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P2 invariant: task-plan cache invalidates on saveWorkspaceTaskPlan", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p2-plan-"));
  try {
    saveWorkspaceTaskPlan(dir, {
      id: "p1",
      objective: "First objective",
      status: "in_progress",
      steps: [{ id: "s1", title: "Step 1", status: "in_progress", dependsOn: [], requiredTools: [], acceptanceCriteria: [], affectedFiles: [], evidence: [] }],
      replanHistory: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const a = loadWorkspaceTaskPlan(dir);
    const b = loadWorkspaceTaskPlan(dir);
    assert.equal(a, b, "unchanged plan must return cached object");
    assert.equal(a.objective, "First objective");

    saveWorkspaceTaskPlan(dir, {
      ...a,
      objective: "Updated objective",
    });
    const c = loadWorkspaceTaskPlan(dir);
    assert.equal(c.objective, "Updated objective");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P3 invariant: subagent skips WAL/Metrics/Dashboard while preserving jsonHookRunner", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p3-sub-"));
  const prevWal = process.env.QLING_MEMORY_WAL_ENABLED;
  const prevMetrics = process.env.QLING_METRICS_ENABLED;
  const prevDash = process.env.QLING_FEATURES_DASHBOARD;
  process.env.QLING_MEMORY_WAL_ENABLED = "true";
  process.env.QLING_METRICS_ENABLED = "true";
  process.env.QLING_FEATURES_DASHBOARD = "true";
  try {
    // Seed a real PreToolUse hook so installJsonHooks returns an active runner.
    await fs.writeFile(
      path.join(dir, "hooks.json"),
      JSON.stringify({ hooks: [{ event: "PreToolUse", matcher: "bash", command: "node -e \"process.exit(0)\"" }] }),
      "utf8",
    );
    const loop = new AgentLoop({
      apiKey: "sk-test-subagent",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      tools: [],
      runtime: { workspaceDir: dir, fileStateDir: dir },
      subagent: { parentSessionId: "parent-1", role: "explore" },
    });
    await loop.initPromise;
    assert.equal(loop.wal, null, "subagent must not initialize WAL");
    assert.equal(loop.metricsCollector, null, "subagent must not initialize MetricsCollector");
    assert.equal(loop.dashboardServer, null, "subagent must not initialize DashboardServer");
    assert.ok(Object.prototype.hasOwnProperty.call(loop, "jsonHookRunner"), "subagent MUST still run installJsonHooks");
    await loop.shutdown();
  } finally {
    process.env.QLING_MEMORY_WAL_ENABLED = prevWal;
    process.env.QLING_METRICS_ENABLED = prevMetrics;
    process.env.QLING_FEATURES_DASHBOARD = prevDash;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P4 property test: O(K*N) MMR matches reference O(K^2*N) order and preserves invariants", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p4-mmr-"));
  try {
    const idx = new MemoryCardIndex({ memoryDir: dir, now: () => 1_700_000_000_000 });
    await idx.init();
    const rng = mulberry32(1337);
    const vecs = new Map();
    const batch = [];
    for (let i = 0; i < 40; i++) {
      const vec = Array.from({ length: 16 }, () => rng() - 0.5);
      vecs.set(`c_${i}`, vec);
      batch.push({
        card: {
          id: `c_${i}`,
          kind: "fact",
          scope: "workspace",
          content: `token_${i % 5} shared alpha beta item ${i} 中文测试${i % 3}`,
          sourceEventIds: [],
          confidence: 0.7 + rng() * 0.3,
          importance: 0.2 + rng() * 0.8,
          sensitivity: "internal",
          createdAt: 1_700_000_000_000 - i * 10_000,
          lastAccessedAt: 1_700_000_000_000,
        },
        vector: vec,
      });
    }
    // Secret card must be excluded unless includeSensitive is true
    batch.push({
      card: {
        id: "secret_1",
        kind: "fact",
        scope: "workspace",
        content: "alpha beta secret token",
        sourceEventIds: [],
        confidence: 1,
        importance: 1,
        sensitivity: "secret",
        createdAt: 1_700_000_000_000,
        lastAccessedAt: 1_700_000_000_000,
      },
      vector: vecs.get("c_0"),
    });
    idx.upsertMany(batch);

    const qVec = vecs.get("c_0");
    const hits = idx.search("alpha beta", { scopes: ["workspace"], limit: 12, queryVector: qVec, mmrLambda: 0.65 });
    assert.ok(!hits.some((h) => h.card.id === "secret_1"), "secret card must be excluded");

    const allHits = idx.search("alpha beta", { scopes: ["workspace"], limit: 40, queryVector: qVec, mmrLambda: 1 });
    const expectedIds = refMmrOrder(
      allHits.map((h) => ({ id: h.card.id, content: h.card.content, score: h.score })),
      12,
      0.65,
      vecs,
    );
    assert.deepEqual(hits.map((h) => h.card.id), expectedIds, "O(K*N) MMR must match O(K^2*N) reference order");

    const sensitiveHits = idx.search("alpha beta", { scopes: ["workspace"], limit: 50, includeSensitive: true });
    assert.ok(sensitiveHits.some((h) => h.card.id === "secret_1"));

    idx.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P7 invariant: WAL recovers lastSeq from wal.jsonl even when wal-state.json is missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p7-wal-"));
  try {
    const wal = new WriteAheadLog({ walDir: dir, checkpointPath: path.join(dir, "memory.json") });
    await wal.init();
    const s1 = await wal.append("add", { id: "a1", content: "one", source: "t", createdAt: 1, importance: 0.5 });
    const s2 = await wal.append("add", { id: "a2", content: "two", source: "t", createdAt: 2, importance: 0.7 });
    assert.equal(s1, 1);
    assert.equal(s2, 2);
    await wal.close();

    // Simulate missing wal-state.json crash recovery
    await fs.rm(path.join(dir, "wal-state.json"), { force: true });
    const wal2 = new WriteAheadLog({ walDir: dir, checkpointPath: path.join(dir, "memory.json") });
    await wal2.init();
    assert.equal(wal2.getLastSeq(), 2, "must recover lastSeq from wal.jsonl without wal-state.json");
    const s3 = await wal2.append("add", { id: "a3", content: "three", source: "t", createdAt: 3, importance: 0.9 });
    assert.equal(s3, 3);
    await wal2.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("P7 property test: applyWALEntries matches sequential applyWALEntry", () => {
  const rng = mulberry32(99);
  const ops = [];
  for (let i = 0; i < 200; i++) {
    const r = rng();
    const id = `e_${Math.floor(rng() * 30)}`;
    if (r < 0.55) {
      ops.push({ seq: i + 1, op: "add", timestamp: i, data: { id, content: `val_${i}`, source: "t", createdAt: i, importance: Math.round(rng() * 100) / 100 }, checksum: "" });
    } else if (r < 0.8) {
      ops.push({ seq: i + 1, op: "update", timestamp: i, data: { id, content: `upd_${i}`, source: "t", createdAt: i, importance: Math.round(rng() * 100) / 100 }, checksum: "" });
    } else {
      ops.push({ seq: i + 1, op: "remove", timestamp: i, data: { id }, checksum: "" });
    }
  }
  const seqMem = new PersistedMemory(os.tmpdir());
  for (const op of ops) seqMem.applyWALEntry(op);

  const batchMem = new PersistedMemory(os.tmpdir());
  batchMem.applyWALEntries(ops);

  // Verify batch output is properly sorted by descending importance
  for (let i = 1; i < batchMem.entries.length; i++) {
    assert.ok(
      batchMem.entries[i - 1].importance >= batchMem.entries[i].importance,
      "applyWALEntries output must be sorted descending by importance",
    );
  }
  const byId = (arr) => [...arr].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(byId(batchMem.entries), byId(seqMem.entries));
});
