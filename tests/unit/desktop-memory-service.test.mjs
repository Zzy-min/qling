import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  addDesktopMemoryEntry,
  deleteDesktopMemoryEntry,
  listDesktopMemoryEntries,
  updateDesktopMemoryEntry,
} from "../../dist/desktop/memory-service.js";

async function makeRoots() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-memory-edit-"));
  const stateDir = path.join(root, "state");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  return { root, stateDir, workspaceDir };
}

test("desktop memory service adds, lists, updates and deletes workspace entries", async () => {
  const { root, stateDir, workspaceDir } = await makeRoots();
  try {
    const created = await addDesktopMemoryEntry(stateDir, workspaceDir, {
      content: "项目使用 pnpm 而不是 npm",
    });
    assert.equal(created.content, "项目使用 pnpm 而不是 npm");
    assert.equal(created.scope, "workspace");
    assert.ok(created.id);

    const listed = await listDesktopMemoryEntries(stateDir, workspaceDir);
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].id, created.id);
    assert.ok(listed.workspaceMemoryDir.startsWith(stateDir));

    const updated = await updateDesktopMemoryEntry(stateDir, workspaceDir, {
      id: created.id,
      content: "项目使用 pnpm，测试命令为 pnpm test",
    });
    assert.equal(updated.content, "项目使用 pnpm，测试命令为 pnpm test");
    assert.equal((await listDesktopMemoryEntries(stateDir, workspaceDir)).entries[0].content, updated.content);

    const removed = await deleteDesktopMemoryEntry(stateDir, workspaceDir, { id: created.id });
    assert.deepEqual(removed, { id: created.id, scope: "workspace" });
    assert.equal((await listDesktopMemoryEntries(stateDir, workspaceDir)).entries.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("desktop memory service keeps global scope separate from workspace scope", async () => {
  const { root, stateDir, workspaceDir } = await makeRoots();
  try {
    await addDesktopMemoryEntry(stateDir, workspaceDir, { content: "workspace fact" });
    const global = await addDesktopMemoryEntry(stateDir, workspaceDir, {
      content: "global fact",
      scope: "global",
    });
    assert.equal(global.scope, "global");

    const listed = await listDesktopMemoryEntries(stateDir, workspaceDir);
    const scopes = listed.entries.map((entry) => `${entry.scope}:${entry.content}`).sort();
    assert.deepEqual(scopes, ["global:global fact", "workspace:workspace fact"]);

    // Global entries live outside the workspace directory, so another workspace still sees them.
    const otherWorkspace = path.join(root, "workspace-2");
    await fs.mkdir(otherWorkspace, { recursive: true });
    const otherList = await listDesktopMemoryEntries(stateDir, otherWorkspace);
    assert.deepEqual(otherList.entries.map((entry) => entry.content), ["global fact"]);

    await deleteDesktopMemoryEntry(stateDir, workspaceDir, { id: global.id });
    assert.equal((await listDesktopMemoryEntries(stateDir, otherWorkspace)).entries.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("desktop memory service rejects empty, oversized and unknown ids", async () => {
  const { root, stateDir, workspaceDir } = await makeRoots();
  try {
    await assert.rejects(() => addDesktopMemoryEntry(stateDir, workspaceDir, { content: "   " }), /不能为空/);
    await assert.rejects(
      () => addDesktopMemoryEntry(stateDir, workspaceDir, { content: "x".repeat(4001) }),
      /上限/
    );
    await assert.rejects(
      () => updateDesktopMemoryEntry(stateDir, workspaceDir, { id: "nope", content: "a" }),
      /未找到记忆 ID/
    );
    await assert.rejects(() => deleteDesktopMemoryEntry(stateDir, workspaceDir, { id: "nope" }), /未找到记忆 ID/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
