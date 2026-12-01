// ============================================================
// Metrics Collector 单元测试
// ============================================================

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { MetricsCollector } from "../../dist/metrics/collector.js";

let tmpDir;

before(async () => {
  tmpDir = path.join(os.tmpdir(), "ql-test-metrics-" + Date.now());
  await fs.mkdir(tmpDir, { recursive: true });
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("MetricsCollector", () => {
  it("should record events", async () => {
    const collector = new MetricsCollector(tmpDir, "test-session");
    await collector.init();

    collector.record({ type: "turn_complete", data: { turn: 1, toolCalls: 3 } });
    collector.record({ type: "tool_call", data: { toolName: "bash" } });

    await collector.flush();

    const events = await collector.query({});
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "turn_complete");
    assert.equal(events[0].session_id, "test-session");
    assert.equal(events[1].type, "tool_call");
  });

  it("should query by type", async () => {
    const collector = new MetricsCollector(tmpDir, "session-query-type");
    await collector.init();

    collector.record({ type: "turn_complete", data: {} });
    collector.record({ type: "tool_error", data: { toolName: "bash" } });
    collector.record({ type: "turn_complete", data: {} });

    await collector.flush();

    const events = await collector.query({ type: "turn_complete", session_id: "session-query-type" });
    assert.equal(events.length, 2);
  });

  it("should query by session_id", async () => {
    const collector = new MetricsCollector(tmpDir, "session-3");
    await collector.init();

    collector.record({ type: "session_start", data: {} });
    await collector.flush();

    const events = await collector.query({ session_id: "session-3" });
    assert.equal(events.length, 1);
    const none = await collector.query({ session_id: "nonexistent" });
    assert.equal(none.length, 0);
  });

  it("should query with limit", async () => {
    const collector = new MetricsCollector(tmpDir, "session-limit");
    await collector.init();

    for (let i = 0; i < 5; i++) {
      collector.record({ type: "turn_complete", data: { turn: i } });
    }
    await collector.flush();

    const events = await collector.query({ limit: 3, session_id: "session-limit" });
    assert.equal(events.length, 3);
  });

  it("should handle empty directory", async () => {
    const emptyDir = path.join(tmpDir, "empty");
    await fs.mkdir(emptyDir, { recursive: true });
    const collector = new MetricsCollector(emptyDir, "test");
    await collector.init();
    const events = await collector.query({});
    assert.deepEqual(events, []);
  });

  it("should auto-flush when buffer reaches 100", async () => {
    const collector = new MetricsCollector(tmpDir, "session-autoflush");
    await collector.init();

    for (let i = 0; i < 110; i++) {
      collector.record({ type: "turn_complete", data: { turn: i } });
    }
    // `record()` starts the auto-flush but does not return its promise, so poll until the buffered
    // events are actually on disk instead of assuming the write already landed.
    const deadline = Date.now() + 5000;
    let events = await collector.query({ session_id: "session-autoflush" });
    while (events.length < 100 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      events = await collector.query({ session_id: "session-autoflush" });
    }
    assert.ok(events.length >= 100, "auto-flush should have written at least 100 events");
  });

  it("queryRecent returns newest buffered and persisted events within scan budget", async () => {
    const dir = path.join(tmpDir, "recent-query");
    const collector = new MetricsCollector(dir, "session-recent");
    await collector.init();

    for (let i = 0; i < 40; i++) {
      collector.record({ type: "turn_complete", data: { turn: i } });
    }
    await collector.flush();
    collector.record({ type: "tool_call", data: { toolName: "read", turn: 40 } });

    const result = await collector.queryRecent({
      limit: 5,
      session_id: "session-recent",
      maxScanBytes: 1024 * 1024,
    });

    assert.equal(result.events.length, 5);
    assert.equal(result.events[0].data.turn, 40);
    assert.deepEqual(result.events.slice(1).map((event) => event.data.turn), [39, 38, 37, 36]);
    assert.ok(result.scannedBytes <= 1024 * 1024);
  });

  it("queryRecent stays bounded on a 10 MiB metrics file", async () => {
    const dir = path.join(tmpDir, "recent-large");
    await fs.mkdir(dir, { recursive: true });
    const lines = [];
    for (let i = 0; i < 55_000; i++) {
      lines.push(JSON.stringify({
        ts: i,
        type: "tool_call",
        session_id: "large-session",
        data: { index: i, payload: "x".repeat(120) },
      }));
    }
    await fs.writeFile(path.join(dir, "metrics-2026-07-11.jsonl"), lines.join("\n") + "\n");
    const collector = new MetricsCollector(dir, "large-session");
    await collector.init();

    const start = performance.now();
    const result = await collector.queryRecent({ limit: 20, maxScanBytes: 1024 * 1024 });
    const duration = performance.now() - start;

    assert.equal(result.events.length, 20);
    assert.equal(result.events[0].data.index, 54_999);
    assert.ok(result.scannedBytes <= 1024 * 1024);
    assert.ok(duration < 500, `recent query took ${duration.toFixed(1)}ms`);
  });
});
