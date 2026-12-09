import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeWorkspaceFileSafe } from "../../dist/desktop/workspace-service.js";

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-write-"));
  await fs.writeFile(path.join(root, "notes.md"), "# hello\n", "utf8");
  await fs.writeFile(path.join(root, ".env"), "API_KEY=1\n", "utf8");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src", "index.ts"), "export const a = 1;\n", "utf8");
  return root;
}

test("writeWorkspaceFileSafe rewrites an existing text file atomically", async () => {
  const root = await makeWorkspace();
  try {
    const res = await writeWorkspaceFileSafe(root, "notes.md", "# hello\n\nworld\n");
    assert.equal(res.relativePath, "notes.md");
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "# hello\n\nworld\n");
    assert.equal(res.size, Buffer.byteLength("# hello\n\nworld\n", "utf8"));

    // No temp files may survive a successful save.
    const leftovers = (await fs.readdir(root)).filter((name) => name.includes("qling-save"));
    assert.deepEqual(leftovers, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeWorkspaceFileSafe rejects paths outside the workspace", async () => {
  const root = await makeWorkspace();
  try {
    await assert.rejects(
      () => writeWorkspaceFileSafe(root, "../escape.txt", "x"),
      /禁止访问工作区目录之外的路径/
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeWorkspaceFileSafe blocks sensitive credential files", async () => {
  const root = await makeWorkspace();
  try {
    await assert.rejects(
      () => writeWorkspaceFileSafe(root, ".env", "API_KEY=2\n"),
      /敏感凭据文件/
    );
    assert.equal(await fs.readFile(path.join(root, ".env"), "utf8"), "API_KEY=1\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeWorkspaceFileSafe only rewrites existing regular files", async () => {
  const root = await makeWorkspace();
  try {
    await assert.rejects(
      () => writeWorkspaceFileSafe(root, "brand-new.md", "x"),
      /只支持改写已有文件/
    );
    await assert.rejects(() => writeWorkspaceFileSafe(root, "src", "x"), /常规文件/);
    assert.equal(await fs.readFile(path.join(root, "src", "index.ts"), "utf8"), "export const a = 1;\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeWorkspaceFileSafe refuses oversized content", async () => {
  const root = await makeWorkspace();
  try {
    const huge = "x".repeat(2 * 1024 * 1024 + 1);
    await assert.rejects(() => writeWorkspaceFileSafe(root, "notes.md", huge), /超过桌面编辑上限/);
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "# hello\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
