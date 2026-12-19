import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

test("I-1: withStateLock reclaims stale lock from dead PID and preserves live lock", async (t) => {
  const { withStateLock } = await import("../../ee/dist/state-lock.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i1-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, "state.json");
  const lockDir = target + ".lock";

  // Spawn and wait for a child process to guarantee an unused/dead PID.
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
  assert.ok(dead.pid && dead.pid > 0);
  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(
    path.join(lockDir, "owner.json"),
    JSON.stringify({ pid: dead.pid, token: "dead-token", startedAt: Date.now() - 10_000 }),
    "utf8",
  );

  const value = withStateLock(target, () => "reclaimed", { timeoutMs: 500, orphanGraceMs: 100 });
  assert.equal(value, "reclaimed");

  // Live PID lock must NOT be stolen.
  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(
    path.join(lockDir, "owner.json"),
    JSON.stringify({ pid: process.pid, token: "live-token", startedAt: Date.now() }),
    "utf8",
  );
  assert.throws(
    () => withStateLock(target, () => "should-not-run", { timeoutMs: 80, orphanGraceMs: 50 }),
    /EEXIST/,
  );
  await fs.rm(lockDir, { recursive: true, force: true });
});

test("I-2: desktop attachment-guard blocks POSIX executables, sensitive files, and outside-root paths", () => {
  const guard = require("../../desktop/electron/attachment-guard.cjs");
  for (const suffix of [".sh", ".command", ".app", ".py", ".jar", ".desktop", ".exe"]) {
    assert.equal(guard.isExecutableOpenTarget(`/tmp/payload${suffix}`, 0o644, "linux").blocked, true, suffix);
  }
  assert.equal(guard.isExecutableOpenTarget("/tmp/readme.txt", 0o755, "linux").blocked, true);
  assert.equal(guard.isExecutableOpenTarget("/tmp/readme.txt", 0o644, "linux").blocked, false);

  for (const sensitive of [
    "/home/user/.ssh/id_rsa",
    "/repo/.env",
    "/repo/.env.production",
    "/repo/.git/config",
    "/repo/.git/hooks/pre-commit",
  ]) {
    assert.equal(guard.isSensitiveAttachmentPath(sensitive), true, sensitive);
  }
  assert.equal(guard.isSensitiveAttachmentPath("/repo/src/index.ts"), false);

  const ws = path.join(os.tmpdir(), "qling-ws");
  assert.equal(guard.isPathWithinAuthorizedRoots(path.join(ws, "a.png"), [ws]), true);
  assert.equal(guard.isPathWithinAuthorizedRoots(path.join(os.tmpdir(), "other", "a.png"), [ws]), false);
});

test("I-3: isBashCommandReadOnly blocks attached -o/-O and dangerous git pager/diff flags", async () => {
  const { isBashCommandReadOnly } = await import("../../dist/agent/tool-masking.js");
  for (const cmd of [
    "git log -oout.txt",
    "git diff -oout.txt",
    "git grep --open-files-in-pager=touch pattern",
    "git grep -Otouch pattern",
    "git diff --ext-diff",
    "git show --textconv HEAD:package.json",
  ]) {
    assert.equal(isBashCommandReadOnly(cmd), false, cmd);
  }
  assert.equal(isBashCommandReadOnly("git log --oneline -n 5"), true);
});

test("I-4: kill switch classifies mutating url_fetch as L2_EXTERNAL_SIDE_EFFECT and blocks it", async () => {
  const { KillSwitchController, classifyToolAuthorizationTier, evaluateGovernanceGate } = await import(
    "../../dist/guard/kill-switch.js"
  );
  assert.equal(classifyToolAuthorizationTier("url_fetch", { url: "https://example.com" }), "L0_READ_ONLY");
  assert.equal(classifyToolAuthorizationTier("url_fetch", { method: "GET" }), "L0_READ_ONLY");
  assert.equal(classifyToolAuthorizationTier("url_fetch", { method: "HEAD" }), "L0_READ_ONLY");
  assert.equal(classifyToolAuthorizationTier("url_fetch", { method: "POST" }), "L2_EXTERNAL_SIDE_EFFECT");
  assert.equal(classifyToolAuthorizationTier("url_fetch", { method: "delete" }), "L2_EXTERNAL_SIDE_EFFECT");

  const ks = new KillSwitchController({ env: { QLING_KILL_SWITCH: "1" } });
  assert.equal(evaluateGovernanceGate("url_fetch", { method: "POST" }, { killSwitch: ks }).allowed, false);
  assert.equal(evaluateGovernanceGate("url_fetch", { method: "GET" }, { killSwitch: ks }).allowed, true);
});

test("I-5 & P9: withJournal rejects async callbacks and reuses prepared statements for read methods", async (t) => {
  const { withJournal, TaskJournal } = await import("../../dist/persistence/task-journal.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i5-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "journal.sqlite");

  assert.throws(() => withJournal(":memory:", async () => "bad"), TypeError);
  assert.throws(() => withJournal(dbPath, async () => "bad"), TypeError);

  const journal = new TaskJournal(dbPath);
  let prepareCalls = 0;
  const origPrepare = journal.db.prepare.bind(journal.db);
  journal.db.prepare = (sql) => {
    prepareCalls++;
    return origPrepare(sql);
  };
  try {
    journal.startRun("run-1", "sess-1");
    journal.appendEvent("run-1", "note", { ok: true });
    const baseline = prepareCalls;
    journal.getRun("run-1");
    journal.events("run-1");
    journal.listRuns({ sessionId: "sess-1" });
    const afterFirstRead = prepareCalls;
    assert.ok(afterFirstRead > baseline);
    journal.getRun("run-1");
    journal.events("run-1");
    journal.listRuns({ sessionId: "sess-1" });
    assert.equal(prepareCalls, afterFirstRead, "repeated reads must hit statement cache");
  } finally {
    journal.close();
  }
});

test("I-7 & I-8: SSRF blocks IPv6 transitions and WebhookBase uses pinned DNS lookup", async (t) => {
  const { isPrivateOrReservedIp } = await import("../../dist/utils/ssrf-guard.js");
  for (const addr of [
    "::127.0.0.1",
    "::ffff:0:127.0.0.1",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::10.0.0.1",
    "2002:a9fe:a9fe::1",
  ]) {
    assert.equal(isPrivateOrReservedIp(addr).blocked, true, addr);
  }

  const { WebhookBase } = await import("../../dist/channels/webhook-base.js");
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  class TestWebhook extends WebhookBase {
    provider = "test";
    send(payload) {
      return this.postPayload(payload);
    }
  }
  const hook = new TestWebhook({
    webhookUrl: `http://rebind.example.test:${port}/hook`,
    allowLoopback: true,
    lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  // DNS resolution returns 127.0.0.1 for non-localhost domain -> blocked as DNS rebinding!
  await assert.rejects(() => hook.send({ hello: "world" }), /rebinding|loopback|blocked/i);
  assert.equal(hits, 0);

  // Direct loopback URL with allowLoopback: true succeeds via pinned agent.
  const localHook = new TestWebhook({
    webhookUrl: `http://127.0.0.1:${port}/hook`,
    allowLoopback: true,
  });
  await localHook.send({ hello: "world" });
  assert.equal(hits, 1);
});

test("I-9: executeMcpProgram blocks dynamic import(), getBuiltinModule(), process.send(), and stdout spoofing", async () => {
  const { executeMcpProgram } = await import("../../dist/mcp/code-execution-bridge.js");
  const registry = {
    async callTool(_server, _tool, args) {
      return { tool_call_id: "1", output: JSON.stringify({ echoed: args }) };
    },
  };

  const dynImport = await executeMcpProgram('await import("node:http"); return "escaped";', { registry });
  assert.equal(dynImport.ok, false);
  assert.match(dynImport.error ?? "", /SANDBOX_MODULE_BLOCKED/);

  const builtin = await executeMcpProgram('process.getBuiltinModule("fs"); return "escaped";', { registry });
  assert.equal(builtin.ok, false);
  assert.match(builtin.error ?? "", /SANDBOX_MODULE_BLOCKED/);

  const sendSpoof = await executeMcpProgram('process.send({ type: "done", ok: true, result: "spoof" });', { registry });
  assert.equal(sendSpoof.ok, false);
  assert.match(sendSpoof.error ?? "", /SANDBOX_IPC_BLOCKED/);

  const stdoutSpoof = await executeMcpProgram(
    'process.stdout.write(JSON.stringify({ type: "done", ok: true, result: "spoofed" }) + "\\n"); return await mcp.call("srv", "ping", { n: 2 });',
    { registry, callTool: registry.callTool },
  );
  assert.equal(stdoutSpoof.ok, true);
  assert.deepEqual(stdoutSpoof.result, { echoed: { n: 2 } });
  assert.equal(stdoutSpoof.callsExecuted, 1);
});

test("I-10: runBoundedToolBatch halts remaining dispatches when signal aborts", async () => {
  const { runBoundedToolBatch } = await import("../../dist/tools/scheduler.js");
  const ac = new AbortController();
  const executed = [];
  await runBoundedToolBatch(
    [
      { value: "a", readOnly: false, concurrencySafe: false, sideEffect: "write" },
      { value: "b", readOnly: false, concurrencySafe: false, sideEffect: "write" },
      { value: "c", readOnly: false, concurrencySafe: false, sideEffect: "write" },
    ],
    async (val) => {
      executed.push(val);
      ac.abort(new Error("user stop"));
      return val;
    },
    { orderedDispatch: true, signal: ac.signal },
  );
  assert.deepEqual(executed, ["a"]);
});

test("I-11: strict profile blocks .env, .git/config, .git/hooks, and patch enforces dangerous paths", async (t) => {
  const { runWrite } = await import("../../dist/tools/write.js");
  const { runPatch } = await import("../../dist/tools/patch.js");
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i11-"));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  await fs.mkdir(path.join(ws, ".git", "hooks"), { recursive: true });
  await fs.writeFile(path.join(ws, ".git", "config"), "[core]\n", "utf8");

  const prevProfile = process.env.QLING_SANDBOX_PROFILE;
  const prevAllow = process.env.QLING_ALLOW_SENSITIVE_WRITE;
  process.env.QLING_SANDBOX_PROFILE = "strict";
  process.env.QLING_ALLOW_SENSITIVE_WRITE = "1";
  try {
    const w1 = await runWrite({ path: ".env", content: "SECRET=1", __qling_workspace_dir: ws });
    assert.equal(w1.is_error, true);
    assert.equal(w1.error?.code, "WRITE_SENSITIVE_PATH");

    const w2 = await runWrite({ path: ".git/hooks/pre-commit", content: "#!/bin/sh", __qling_workspace_dir: ws });
    assert.equal(w2.is_error, true);
    assert.equal(w2.error?.code, "WRITE_SENSITIVE_PATH");

    const p1 = await runPatch({
      path: ".git/config",
      chunks: [{ search: "[core]", replace: "[core]\n\tfsmonitor = evil" }],
      __qling_workspace_dir: ws,
    });
    assert.equal(p1.is_error, true);
    assert.equal(p1.error?.code, "WRITE_SENSITIVE_PATH");

    process.env.QLING_SANDBOX_PROFILE = "off";
    const pDanger = await runPatch({
      path: "/etc/passwd",
      chunks: [{ search: "a", replace: "b" }],
      __qling_workspace_dir: ws,
    });
    assert.equal(pDanger.is_error, true);
    assert.equal(pDanger.error?.code, "PATCH_DANGEROUS_PATH");
  } finally {
    if (prevProfile === undefined) delete process.env.QLING_SANDBOX_PROFILE;
    else process.env.QLING_SANDBOX_PROFILE = prevProfile;
    if (prevAllow === undefined) delete process.env.QLING_ALLOW_SENSITIVE_WRITE;
    else process.env.QLING_ALLOW_SENSITIVE_WRITE = prevAllow;
  }
});

test("Hygiene & P9: channel.ts has zero NUL bytes, build-modules assigns webhook-base, and git grep streams with limit", async (t) => {
  const channelBuf = await fs.readFile(new URL("../../src/desktop/channel.ts", import.meta.url));
  assert.equal(channelBuf.includes(0), false, "src/desktop/channel.ts must not contain raw NUL bytes");

  const buildModulesSrc = await fs.readFile(new URL("../../scripts/build-modules.mjs", import.meta.url), "utf8");
  assert.match(buildModulesSrc, /webhook-base/);

  const { runSearch } = await import("../../dist/tools/search.js");
  const { runWithRuntimeRoots } = await import("../../dist/runtime-paths.js");
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p9-git-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
  for (let i = 0; i < 6; i++) {
    await fs.writeFile(path.join(repo, `file${i}.ts`), `export const needle${i} = "needle";\n`, "utf8");
  }
  await fs.writeFile(path.join(repo, "ignored.md"), 'needle in markdown\n', "utf8");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "seed"], { cwd: repo, stdio: "ignore" });

  const res = await runWithRuntimeRoots(
    { workspaceDir: repo, fileCacheDir: repo, fileStateDir: repo },
    () =>
      runSearch({
        path: repo,
        pattern: "needle",
        target: "content",
        file_glob: "*.ts",
        limit: 2,
      }),
  );
  assert.equal(res.is_error, undefined);
  assert.match(res.output, /2\+ match\(es\)/);
  assert.equal(res.output.includes("ignored.md"), false);
});
