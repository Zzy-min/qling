import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { FullscreenRenderer } from "../../dist/tui/fullscreen.js";
import { MCPRegistry } from "../../dist/mcp/registry.js";
import { ToolCatalog } from "../../dist/mcp/tool-catalog.js";
import { DashboardServer } from "../../dist/dashboard-server.js";

test("P5 invariant: streaming coalesces frames, bounds width cache, and renders exact final markdown", () => {
  const tui = new FullscreenRenderer(
    {
      title: "Invariant",
      subtitle: "test",
      status: "idle",
      provider: "openai",
      model: "gpt-4o-mini",
      workspace: "qling",
      sessionId: "s1",
      uiMode: "chat",
    },
    { columns: 100, rows: 30, color: true, unicode: true },
    { write: () => true },
  );
  tui.start();
  for (let i = 0; i < 40; i++) {
    tui.appendUser(`u${i}`);
    tui.appendAssistant(`a${i}`);
  }
  const before = tui.getWriteWatermark().writtenFrames;
  let text = "";
  for (let i = 0; i < 150; i++) {
    if (i === 50) text += "\n\n## Heading\n\n```ts\nconst ok = true;\n```\n\n";
    text += `chunk_${i} 中文 `;
    tui.streamAssistant(text);
  }
  tui.completeAssistant(text);
  const after = tui.getWriteWatermark().writtenFrames;
  assert.ok(after - before < 40, `expected frame coalescing (<40), got ${after - before}`);

  // Verify final markdown rendered accurately
  const snap = tui.snapshot().join("\n");
  assert.ok(snap.includes("const ok = true;"));
  assert.ok(snap.includes("chunk_149"));

  // Resize across 5 widths and ensure bodyCacheByWidth stays bounded to <= 2
  for (const cols of [80, 90, 100, 110, 120]) {
    tui.resize({ columns: cols, rows: 30, color: true, unicode: true });
  }
  assert.ok(tui.bodyCacheByWidth.size <= 2, `bodyCacheByWidth exceeded 2: ${tui.bodyCacheByWidth.size}`);
  tui.stop();
});

test("P6 invariant: MCPRegistry caches catalog until dirty/changed and connects concurrently", async () => {
  const reg = new MCPRegistry();
  let connectedA = false;
  let connectedB = false;
  const toolsA = [{ serverName: "a", name: "read", description: "read file", inputSchema: { type: "object" } }];
  const toolsB = [{ serverName: "b", name: "write", description: "write file", inputSchema: { type: "object" } }];

  reg.clients.set("a", {
    isConnected: () => connectedA,
    getTools: () => toolsA,
    connect: async () => {
      await new Promise((r) => setTimeout(r, 60));
      connectedA = true;
      return { serverName: "a", tools: toolsA, status: "connected" };
    },
    disconnect: async () => {
      connectedA = false;
    },
  });
  reg.clients.set("b", {
    isConnected: () => connectedB,
    getTools: () => toolsB,
    connect: async () => {
      await new Promise((r) => setTimeout(r, 60));
      connectedB = true;
      return { serverName: "b", tools: toolsB, status: "connected" };
    },
    disconnect: async () => {
      connectedB = false;
    },
  });

  const t0 = Date.now();
  const res = await reg.connectAll();
  const elapsed = Date.now() - t0;
  assert.equal(res.length, 2);
  assert.ok(elapsed < 115, `expected concurrent connectAll (<115ms), got ${elapsed}ms`);

  let replaceCalls = 0;
  const origReplace = reg.catalog.replace.bind(reg.catalog);
  reg.catalog.replace = (...args) => {
    replaceCalls++;
    return origReplace(...args);
  };

  assert.ok(reg.getCatalogTool("mcp__a__read"));
  assert.equal(replaceCalls, 1);
  // Repeated reads reuse cached catalog
  for (let i = 0; i < 20; i++) {
    assert.ok(reg.getCatalogTool("mcp__b__write"));
    assert.ok(reg.searchTools("file", 5).length > 0);
  }
  assert.equal(replaceCalls, 1, "catalog must not rebuild when server state is unchanged");

  // External disconnect invalidates via fingerprint
  connectedB = false;
  assert.equal(reg.getCatalogTool("mcp__b__write"), undefined);
  assert.equal(replaceCalls, 2, "disconnect must invalidate catalog immediately");
});

test("P6 invariant: ToolCatalog O(1) lookup and precomputed BM25 search match expected ranking", () => {
  const catalog = new ToolCatalog();
  catalog.replace([
    { serverName: "fs", name: "read_text", description: "read UTF-8 text files", inputSchema: { type: "object" } },
    { serverName: "db", name: "query_sql", description: "execute SQL query", inputSchema: { type: "object" } },
  ]);
  assert.equal(catalog.get("mcp__fs__read_text")?.name, "read_text");
  assert.equal(catalog.get("db__query_sql")?.name, "query_sql");
  const hits = catalog.search("sql query", 5);
  assert.equal(hits[0]?.fullName, "mcp__db__query_sql");
});

test("P8 invariant: DashboardServer returns top-20 artifacts with 600-char preview and coalesces snapshot", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p8-inv-"));
  const reviewsDir = path.join(dir, "docs", "superpowers", "reviews");
  try {
    await fs.mkdir(reviewsDir, { recursive: true });
    const longText = "X".repeat(4000);
    for (let i = 0; i < 30; i++) {
      const f = path.join(reviewsDir, `r-${i}.md`);
      await fs.writeFile(f, `${i}:${longText}`, "utf8");
      const mtime = new Date(Date.now() - (30 - i) * 1000);
      await fs.utimes(f, mtime, mtime);
    }
    let refreshCalls = 0;
    const srv = new DashboardServer({
      port: 0,
      collector: { queryRecent: async () => ({ events: [], truncated: false, scannedBytes: 0 }) },
      workflowRuntime: { getCheckpoint: () => null },
      agentLoop: {
        getWorkspaceDir: () => dir,
        getRuntimeRootDir: () => dir,
        getMissionManager: () => ({
          refresh: async () => {
            refreshCalls++;
            await new Promise((r) => setTimeout(r, 30));
          },
          listMissions: () => [],
        }),
        listSessionsDetailed: async () => [],
        getSessionId: () => "inv-s1",
        getPermissionMode: () => "auto",
      },
    });
    const artifacts = await srv.listWorkspaceArtifacts();
    assert.equal(artifacts.length, 20);
    assert.equal(artifacts[0].name, "r-29.md");
    assert.equal(artifacts[0].preview.length, 600);

    // Concurrent getSnapshot calls must coalesce to 1 refresh
    const [s1, s2, s3] = await Promise.all([srv.getSnapshot(), srv.getSnapshot(), srv.getSnapshot()]);
    assert.equal(refreshCalls, 1, "concurrent cold getSnapshot calls must coalesce");
    assert.equal(s1.payload, s2.payload);
    assert.equal(s2.payload, s3.payload);
    const parsed = JSON.parse(s1.payload);
    assert.equal(parsed.revision, s1.snapshot.revision);
    assert.equal(parsed.generatedAt, s1.snapshot.generatedAt);
    assert.equal(parsed.runtime.sessionId, "inv-s1");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
