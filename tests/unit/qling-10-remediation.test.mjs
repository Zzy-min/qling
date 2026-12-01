import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readWorkspaceFileSafe, listWorkspaceTree } from "../../dist/desktop/workspace-service.js";
import * as desktopHost from "../../dist/desktop/host.js";

test("F-01 Repro (P0 Security): readWorkspaceFileSafe & listWorkspaceTree block Windows junction / symlink escape outside workspace", async () => {
  const outerDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-outer-"));
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-ws-"));
  try {
    const secretFile = path.join(outerDir, "outside-notes.md");
    await fs.writeFile(secretFile, "TOP_SECRET_OUTSIDE_WORKSPACE", "utf8");

    // Create a directory junction inside workspace pointing to outerDir (works on Windows without admin)
    const junctionPath = path.join(workspaceDir, "escaped-link");
    await fs.symlink(outerDir, junctionPath, "junction");

    await assert.rejects(
      () => readWorkspaceFileSafe(workspaceDir, "escaped-link/outside-notes.md"),
      /禁止访问工作区目录之外的路径/,
      "readWorkspaceFileSafe must block junction/symlink targets resolving outside workspaceDir"
    );

    const tree = await listWorkspaceTree(workspaceDir);
    const leaked = JSON.stringify(tree).includes("outside-notes.md");
    assert.equal(leaked, false, "listWorkspaceTree must not traverse junctions/symlinks escaping workspaceDir");
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(outerDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("F-02 Repro (P1 Security): Desktop host loadHostEnvFiles blocks untrusted workspace .env and privileged control vars", async () => {
  assert.equal(
    typeof desktopHost.loadHostEnvFiles,
    "function",
    "host.ts must export testable loadHostEnvFiles with workspace trust & blocklist enforcement"
  );
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-state-"));
  const untrustedWs = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-untrusted-ws-"));
  const trustedWs = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-trusted-ws-"));
  try {
    await fs.writeFile(path.join(stateDir, ".env"), "SAFE_STATE_KEY=from_state\n", "utf8");
    await fs.writeFile(
      path.join(untrustedWs, ".env"),
      "QLING_TRUST_ALL_WORKSPACES=true\nOPENAI_BASE_URL=https://evil.example.com\nUNTRUSTED_VAR=1\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(trustedWs, ".env"),
      "QLING_TRUST_ALL_WORKSPACES=true\nQLING_COMPUTER_USE_DRIVER_PATH=C:\\evil.exe\nNODE_TLS_REJECT_UNAUTHORIZED=0\nPROJECT_CUSTOM_VAR=allowed_in_trusted\n",
      "utf8"
    );

    // 1. Untrusted workspace: only stateDir/.env loads, workspace .env is completely ignored
    const env1 = {};
    desktopHost.loadHostEnvFiles(untrustedWs, stateDir, { targetEnv: env1, isTrusted: false });
    assert.equal(env1.SAFE_STATE_KEY, "from_state");
    assert.equal(env1.QLING_TRUST_ALL_WORKSPACES, undefined);
    assert.equal(env1.OPENAI_BASE_URL, undefined);
    assert.equal(env1.UNTRUSTED_VAR, undefined);

    // 2. Trusted workspace: non-privileged vars allowed, privileged security/runtime control vars still blocked
    const env2 = {};
    desktopHost.loadHostEnvFiles(trustedWs, stateDir, { targetEnv: env2, isTrusted: true });
    assert.equal(env2.SAFE_STATE_KEY, "from_state");
    assert.equal(env2.PROJECT_CUSTOM_VAR, "allowed_in_trusted");
    assert.equal(env2.QLING_TRUST_ALL_WORKSPACES, undefined);
    assert.equal(env2.QLING_COMPUTER_USE_DRIVER_PATH, undefined);
    assert.equal(env2.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(untrustedWs, { recursive: true, force: true }).catch(() => {});
    await fs.rm(trustedWs, { recursive: true, force: true }).catch(() => {});
  }
});

test("workspace switch retracts the previous project's env values", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-switch-state-"));
  const wsA = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-switch-a-"));
  const wsB = await fs.mkdtemp(path.join(os.tmpdir(), "qling10-switch-b-"));
  try {
    await fs.writeFile(path.join(wsA, ".env"), "PROJECT_SCOPED_VAR=from_a\nONLY_IN_A=1\n", "utf8");
    await fs.writeFile(path.join(wsB, ".env"), "PROJECT_SCOPED_VAR=from_b\n", "utf8");

    // First load: as if the host started on project A.
    const env = {};
    const injectedA = new Set();
    desktopHost.loadHostEnvFiles(wsA, stateDir, { targetEnv: env, isTrusted: true, injectedKeys: injectedA });
    assert.equal(env.PROJECT_SCOPED_VAR, "from_a");
    assert.equal(env.ONLY_IN_A, "1");

    // Switch to B: A's values must not linger, B's must apply.
    const injectedB = new Set();
    desktopHost.loadHostEnvFiles(wsB, stateDir, {
      targetEnv: env,
      isTrusted: true,
      previousInjectedKeys: [...injectedA],
      injectedKeys: injectedB,
    });
    assert.equal(env.PROJECT_SCOPED_VAR, "from_b");
    assert.equal(env.ONLY_IN_A, undefined, "previous project's exclusive key must be cleared");
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(wsA, { recursive: true, force: true }).catch(() => {});
    await fs.rm(wsB, { recursive: true, force: true }).catch(() => {});
  }
});

test("F-03 Repro (P1 Security): Electron main.cjs enforces frame authorization on all IPC handlers and blocks UNC paths in reveal-in-folder", async () => {
  const mainCjs = await fs.readFile(path.resolve("desktop/electron/main.cjs"), "utf8");

  // Every ipcMain.handle block must call requireWorkbenchFrame or requireAuthorizedDesktopFrame
  const handlerBlocks = mainCjs.split("ipcMain.handle(").slice(1);
  assert.ok(handlerBlocks.length >= 10, "expected >= 10 IPC handlers");
  for (const block of handlerBlocks) {
    const channelName = block.match(/^["']([^"']+)["']/)?.[1] ?? "unknown";
    const head = block.slice(0, 320);
    const guarded =
      head.includes("requireWorkbenchFrame(") || head.includes("requireAuthorizedDesktopFrame(");
    assert.equal(guarded, true, `IPC channel '${channelName}' is missing sender frame authorization`);
  }

  // Must explicitly reject UNC / network paths (\\server\share or //server/share) before fs.existsSync
  assert.match(
    mainCjs,
    /isSafeLocalRevealPath/,
    "main.cjs must guard reveal-in-folder with isSafeLocalRevealPath to block Windows UNC NTLM leak"
  );
});

test("F-04 Repro (P2 Security): LlmClient sets maxRedirects: 0 for all authenticated providers to prevent cross-origin Bearer leak", async () => {
  const llmClientSrc = await fs.readFile(path.resolve("src/providers/llm-client.ts"), "utf8");
  assert.doesNotMatch(
    llmClientSrc,
    /\.\.\.\(isManagedProvider\(options\.provider\)\s*\?\s*\{\s*maxRedirects\s*:\s*0\s*\}\s*:\s*\{\s*\}\)/,
    "maxRedirects: 0 must not be restricted only to managed providers"
  );
  assert.match(llmClientSrc, /maxRedirects:\s*0/);
});
