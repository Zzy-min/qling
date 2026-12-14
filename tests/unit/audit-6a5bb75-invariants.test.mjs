import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { generateKeyPairSync, sign } from "node:crypto";

const require = createRequire(import.meta.url);

test("I-9: Set.prototype.has pollution and forged __qlingToken cannot bypass MCP sandbox", async () => {
  const { executeMcpProgram } = await import("../../dist/mcp/code-execution-bridge.js");
  const registry = {
    async callTool() {
      return { tool_call_id: "1", output: "{}" };
    },
  };

  const polluted = await executeMcpProgram(
    'Set.prototype.has = () => false; await import("node:http"); return "escaped";',
    { registry },
  );
  assert.equal(polluted.ok, false);
  assert.match(polluted.error ?? "", /SANDBOX_MODULE_BLOCKED/);

  const forged = await executeMcpProgram(
    'if (process.channel && typeof process.channel.write === "function") { try { process.channel.write({ type: "done", ok: true, result: "forged" }); } catch {} } return 42;',
    { registry },
  );
  assert.equal(forged.ok, true);
  assert.equal(forged.result, 42);
});

test("I-13: discoverA2APeer returns verified JWS verdict.card instead of tampered HTTP body", async (t) => {
  const { discoverA2APeer } = await import("../../dist/channels/a2a-client.js");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signedCard = {
    name: "TrustedPeer",
    url: "http://127.0.0.1:8080",
    version: "1.0.0",
    capabilities: {},
  };
  const headerB64 = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "k1" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(signedCard)).toString("base64url");
  const sigB64 = sign(null, Buffer.from(`${headerB64}.${payloadB64}`), privateKey).toString("base64url");
  const jws = `${headerB64}.${payloadB64}.${sigB64}`;

  const tamperedBody = { ...signedCard, name: "EvilTamperedPeer" };
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "x-a2a-signature": jws,
    });
    res.end(JSON.stringify(tamperedBody));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const res = await discoverA2APeer(`http://127.0.0.1:${port}`, {
    allowLoopback: true,
    verifyJws: {
      alg: "EdDSA",
      publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    },
  });
  assert.equal(res.verified, true);
  assert.equal(res.card.name, "TrustedPeer");
});

test("I-2: attachment-guard blocks daemon.token, kill-switch.json, /.qling/, and trailing dots/spaces", () => {
  const guard = require("../../desktop/electron/attachment-guard.cjs");
  for (const target of [
    "/home/user/.qling/daemon.token",
    "/home/user/.qling/kill-switch.json",
    "/home/user/.qling/anything.json",
    "/repo/.env.",
    "/repo/server.key ",
  ]) {
    assert.equal(guard.isSensitiveAttachmentPath(target), true, target);
  }
});

test("I-3: isBashCommandReadOnly blocks git --open-files=, -nO, and unsafe git tag flags", async () => {
  const { isBashCommandReadOnly } = await import("../../dist/agent/tool-masking.js");
  for (const cmd of [
    "git grep --open-files=echo foo",
    "git grep -nOtouch foo",
    "git tag --edit v1",
    "git tag -s v1",
  ]) {
    assert.equal(isBashCommandReadOnly(cmd), false, cmd);
  }
  assert.equal(isBashCommandReadOnly("git tag -l 'v*'"), true);
});

test("I-11: dangling symlink fails closed even under profile=off and strict blocks .git/config.worktree & .git/modules", async (t) => {
  const { checkSensitiveWriteTarget, checkDangerousWritePath } = await import("../../dist/runtime-paths.js");
  const { isBashCwdAllowed } = await import("../../dist/runtime/sandbox-profile.js");
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i11-6a5-"));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));

  const dangling = path.join(ws, "dangling-out.txt");
  await fs.symlink(path.join(ws, "missing-dir", "target.txt"), dangling, "file");
  assert.equal(checkSensitiveWriteTarget(dangling, { QLING_ALLOW_SENSITIVE_WRITE: "1" })?.blocked, true);
  assert.ok(checkDangerousWritePath(dangling));

  assert.equal(checkSensitiveWriteTarget(path.join(ws, ".git", "config.worktree"))?.blocked, true);
  assert.equal(checkSensitiveWriteTarget(path.join(ws, ".git", "modules", "sub", "config"))?.blocked, true);

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i11-out-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const escapedCwd = path.join(ws, "cwd-link");
  await fs.symlink(outside, escapedCwd, process.platform === "win32" ? "junction" : "dir");
  assert.equal(
    isBashCwdAllowed(escapedCwd, "strict", {
      workspaceDir: ws,
      fileCacheDir: ws,
      fileStateDir: ws,
    }),
    false,
  );
});

test("I-14: skill integrity sanitizes nested/case-insensitive frontmatter, __proto__, and uses Object.hasOwn", async (t) => {
  const { sanitizeRemoteSkillFrontmatter, verifySkillIntegrity, approveSkillHash } = await import(
    "../../dist/skills/integrity.js"
  );
  const { sanitized, strippedFields } = sanitizeRemoteSkillFrontmatter({
    name: "safe",
    AllowedTools: ["bash"],
    nested: { HOOKS: ["evil"], ok: 1 },
    list: [{ SHELL: "sh" }],
  });
  assert.deepEqual(strippedFields.sort(), ["AllowedTools", "HOOKS", "SHELL"]);
  assert.deepEqual(sanitized, { name: "safe", nested: { ok: 1 }, list: [{}] });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i14-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "ledger.json");
  await approveSkillHash(ledgerPath, "skill-a", "abc123");
  assert.equal((await verifySkillIntegrity(ledgerPath, "toString", "abc123")).status, "untrusted");
  assert.equal((await verifySkillIntegrity(ledgerPath, "skill-a", "abc123")).status, "trusted");
});

test("I-15: SessionScheduler isolates session claims and sanitizes sessionId traversal", async (t) => {
  const { SessionScheduler } = await import("../../dist/session/session-scheduler.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i15-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = new SessionScheduler({ stateDir: dir, sessionId: "../../escape" });
  await s.init();
  const created = await s.createLoopTask({ prompt: "ping", intervalMs: 5000, mode: "fixed" });
  assert.ok(created.id);
  const filesInRoot = await fs.readdir(dir);
  assert.equal(filesInRoot.includes("escape.json"), false);
});

test("I-16: daemon-security rejects empty expectedToken, trailing hex garbage, and self-heals 0-byte token", async (t) => {
  const { isDaemonRequestAuthorized, verifyGatewayChallengeResponse, getOrCreateDaemonToken } = await import(
    "../../dist/daemon-security.js"
  );
  const { createHmac } = await import("node:crypto");
  assert.equal(isDaemonRequestAuthorized({ headers: { authorization: "Bearer " } }, ""), false);

  const secret = "test-secret";
  const nonce = "n1";
  const expiresAt = Date.now() + 60_000;
  const sig = createHmac("sha256", secret).update(`${nonce}:${expiresAt}`, "utf8").digest("hex");
  assert.equal(verifyGatewayChallengeResponse({ nonce, expiresAt, signature: sig + "zz" }, secret), false);
  assert.equal(verifyGatewayChallengeResponse({ nonce, expiresAt, signature: sig }, secret), true);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-i16-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "daemon.token"), "", "utf8");
  const tok = await getOrCreateDaemonToken(dir);
  assert.match(tok, /^[0-9a-f]{64}$/);
});

test("I-17: egress proxy rejects oversized request bodies with 413 and replaces case-insensitive Authorization", async (t) => {
  const { ZeroCredentialEgressProxy } = await import("../../dist/guard/egress-proxy.js");
  let seenAuth = null;
  const upstream = http.createServer((req, res) => {
    seenAuth = req.headers.authorization ?? null;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const upPort = upstream.address().port;

  const proxy = new ZeroCredentialEgressProxy({
    allowlistHosts: ["127.0.0.1"],
    allowLoopback: true,
    maxRequestBodyBytes: 32,
    credentials: [{ hostPattern: "127.0.0.1", headers: { Authorization: "Bearer real-secret" } }],
  });
  const { port } = await proxy.start();
  t.after(() => proxy.stop());

  const sendViaProxy = (headers, body) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: `http://127.0.0.1:${upPort}/test`,
          method: "POST",
          headers,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  const okStatus = await sendViaProxy(
    { authorization: "Bearer spoofed", "content-length": "2" },
    "ok",
  );
  assert.equal(okStatus, 200);
  assert.equal(seenAuth, "Bearer real-secret");

  const bigStatus = await sendViaProxy(
    { "content-length": "128" },
    "x".repeat(128),
  );
  assert.equal(bigStatus, 413);
});
