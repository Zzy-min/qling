import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "../../dist/memory.js";
import {
  MEMORY_OPERATION_LIMITS,
  parseMemoryOperations,
} from "../../dist/memory/operations.js";

test("batch4: memory operation schema drops malformed actions and fields", () => {
  const ops = parseMemoryOperations([
    null,
    [],
    { action: "DROP", fact: "bad" },
    { action: "ADD" },
    { action: "ADD", fact: "   " },
    { action: "ADD", fact: 42 },
    { action: "UPDATE", targetId: 42, fact: "bad" },
    { action: "UPDATE", targetId: "mem_1" },
    { action: "DELETE" },
    { action: "DELETE", targetId: "mem_2", reason: 42 },
    { action: "ADD", fact: "  valid add  " },
    { action: "UPDATE", targetId: " mem_1 ", fact: " valid update " },
    { action: "DELETE", targetId: "mem_2", reason: " obsolete " },
    { action: "NOOP" },
  ]);

  assert.deepEqual(ops, [
    { action: "ADD", fact: "valid add" },
    { action: "UPDATE", fact: "valid update", targetId: "mem_1" },
    { action: "DELETE", targetId: "mem_2", reason: "obsolete" },
    { action: "NOOP" },
  ]);
  assert.deepEqual(parseMemoryOperations({ action: "ADD", fact: "not an array" }), []);
});

test("batch4: memory operation count and content limits are enforced", () => {
  const adds = Array.from({ length: 10_000 }, (_, index) => ({ action: "ADD", fact: `fact ${index}` }));
  assert.equal(parseMemoryOperations(adds).length, MEMORY_OPERATION_LIMITS.maxOperations);

  const mutations = Array.from({ length: 80 }, (_, index) => ({
    action: index % 2 === 0 ? "UPDATE" : "DELETE",
    targetId: `mem_${index}`,
    fact: index % 2 === 0 ? `updated ${index}` : undefined,
  }));
  const cappedMutations = parseMemoryOperations(mutations);
  assert.equal(cappedMutations.length, MEMORY_OPERATION_LIMITS.maxUpdatesAndDeletes);
  assert.ok(cappedMutations.every((op) => op.action === "UPDATE" || op.action === "DELETE"));

  assert.deepEqual(parseMemoryOperations([
    { action: "ADD", fact: "x".repeat(MEMORY_OPERATION_LIMITS.maxFactLength + 1) },
    { action: "DELETE", targetId: "x".repeat(MEMORY_OPERATION_LIMITS.maxTargetIdLength + 1) },
    { action: "NOOP", reason: "x".repeat(MEMORY_OPERATION_LIMITS.maxReasonLength + 1) },
    { action: "ADD", fact: "x".repeat(MEMORY_OPERATION_LIMITS.maxFactLength) },
  ]), [
    { action: "ADD", fact: "x".repeat(MEMORY_OPERATION_LIMITS.maxFactLength) },
  ]);
});

test("batch4: applyOperations validates input and returns only actual changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qling-memory-ops-"));
  try {
    const store = new MemoryStore(dir, { workspaceDir: dir });
    await store.init();
    store.add("old fact", "test", 0.5);
    const targetId = store.exportPersisted()[0].id;

    const changed = store.applyOperations([
      null,
      { action: "DELETE", targetId: 42 },
      { action: "UPDATE", targetId, fact: "" },
      { action: "ADD", fact: "x".repeat(MEMORY_OPERATION_LIMITS.maxFactLength + 1) },
      { action: "UPDATE", targetId, fact: "new fact" },
      { action: "DELETE", targetId: "mem_missing" },
      { action: "ADD", fact: "added fact" },
      { action: "NOOP" },
    ]);
    assert.equal(changed, 2);
    assert.deepEqual(
      store.exportPersisted().map((entry) => entry.content).sort(),
      ["added fact", "new fact"],
    );

    assert.equal(store.applyOperations("not an array"), 0);
    assert.equal(store.exportPersisted().length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
