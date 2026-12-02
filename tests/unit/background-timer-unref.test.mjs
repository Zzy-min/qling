import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WriteAheadLog } from "../../dist/memory/wal.js";
import { ProjectionWorker } from "../../dist/memory/projection-worker.js";
import { MetricsCollector } from "../../dist/metrics/collector.js";
import { DurableSessionSupervisor } from "../../dist/agent/durable-session-supervisor.js";
import { SessionScheduler } from "../../dist/session/session-scheduler.js";

function interceptIntervals(t) {
  const original = globalThis.setInterval;
  const created = [];
  globalThis.setInterval = ((...args) => {
    const handle = original(...args);
    created.push(handle);
    return handle;
  });
  t.after(() => {
    globalThis.setInterval = original;
    for (const handle of created) {
      clearInterval(handle);
    }
  });
  return created;
}

test("ProjectionWorker.start unrefs its background interval timer", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-unref-proj-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const wal = new WriteAheadLog({ walDir: dir });
  await wal.init();

  const created = interceptIntervals(t);
  const worker = new ProjectionWorker(
    wal,
    { applyEntry: () => {}, getEntries: () => [] },
    { intervalMs: 60_000 }
  );
  worker.start();
  t.after(() => worker.stop());

  assert.equal(created.length, 1);
  assert.equal(typeof created[0].hasRef, "function");
  assert.equal(created[0].hasRef(), false);
});

test("MetricsCollector.startAutoFlush unrefs its background interval timer", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-unref-metrics-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const collector = new MetricsCollector(dir, "session-unref-test", 60_000);
  await collector.init();

  const created = interceptIntervals(t);
  const timer = collector.startAutoFlush();
  t.after(() => collector.stopAutoFlush(timer));

  assert.equal(created.length, 1);
  assert.equal(timer, created[0]);
  assert.equal(timer.hasRef(), false);
});

test("DurableSessionSupervisor.start unrefs its background interval timer", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-unref-sup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const supervisor = new DurableSessionSupervisor({ stateDir: dir, tickIntervalMs: 60_000 });

  const created = interceptIntervals(t);
  supervisor.start();
  t.after(() => supervisor.stop());

  assert.equal(created.length, 1);
  assert.equal(created[0].hasRef(), false);
});

test("SessionScheduler.start unrefs its background interval timer", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-unref-sched-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const scheduler = new SessionScheduler({
    stateDir: dir,
    sessionId: "unref-test-session",
    pollIntervalMs: 60_000,
  });
  await scheduler.init();

  const created = interceptIntervals(t);
  scheduler.start();
  t.after(() => scheduler.stop());

  assert.equal(created.length, 1);
  assert.equal(created[0].hasRef(), false);
});
