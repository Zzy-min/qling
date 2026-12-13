import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { atomicWriteJson, enqueueFileOperation, readJsonWithBackup } from "../../dist/persistence/atomic-json.js";

test("the per-file queue returns typed values and survives a failed predecessor", async () => {
  const trace = [];
  const failed = enqueueFileOperation("queue-test", async () => {
    await new Promise(resolve => setImmediate(resolve));
    trace.push("failed");
    throw Error("interrupted");
  });
  const next = enqueueFileOperation("./queue-test", () => trace.push("recovered"));
  await assert.rejects(failed, /interrupted/);
  assert.equal(await next, 2);
  assert.deepEqual(trace, ["failed", "recovered"]);
});

test("sync and async state writes preserve the target and remove temporary files on rename failure", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-state-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { atomicWriteTextSync, atomicWriteText } = await import("../../dist/persistence/atomic-json.js");
  const target = path.join(dir, "existing");
  await fs.mkdir(target);
  assert.throws(() => atomicWriteTextSync(target, "test"), /EISDIR|EPERM|EACCES|ENOTEMPTY/);
  await assert.rejects(atomicWriteText(target, "test"), /EISDIR|EPERM|EACCES|ENOTEMPTY/);
  assert.deepEqual(await fs.readdir(dir), ["existing"]);
  const file = path.join(target, "state");
  atomicWriteTextSync(file, "第一版");
  await atomicWriteText(file, "第二版");
  assert.equal(await fs.readFile(file, "utf8"), "第二版");
});

test("atomic JSON writes are serialized per path and leave no temp files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-atomic-json-"));
  const file = path.join(dir, "state.json");
  try {
    await Promise.all(Array.from({ length: 100 }, (_, index) =>
      atomicWriteJson(file, { index, payload: "x".repeat(index) }, { backup: true })
    ));
    const primary = JSON.parse(await fs.readFile(file, "utf8"));
    const backup = JSON.parse(await fs.readFile(`${file}.bak`, "utf8"));
    assert.equal(primary.index, 99);
    assert.equal(backup.index, 98);
    assert.equal((await fs.readdir(dir)).some((name) => name.endsWith(".tmp")), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("missing primary recovers backup; updating backup never mutates old inode", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-backup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "state");
  const original = path.join(root, "snapshot");
  await fs.writeFile(original, "1");
  await fs.link(original, file + ".bak");
  assert.equal((await readJsonWithBackup(file))?.value, 1);
  await atomicWriteJson(file, 2);
  await atomicWriteJson(file, 3, { backup: true });
  assert.equal(await fs.readFile(original, "utf8"), "1");
  assert.equal(await fs.readFile(file + ".bak", "utf8"), "2");
});

test("JSON reads fall back to a complete backup after primary corruption", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-atomic-backup-"));
  const file = path.join(dir, "state.json");
  try {
    await atomicWriteJson(file, { version: 1 });
    await atomicWriteJson(file, { version: 2 }, { backup: true });
    await fs.writeFile(file, "{broken", "utf8");
    const restored = await readJsonWithBackup(file);
    assert.equal(restored?.source, "backup");
    assert.equal(restored?.value.version, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
