import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildA2AAgentCard,
  signAgentCardJws,
  verifyAgentCardJws,
} from "../../dist/channels/a2a-agent-card.js";
import { buildDaemonAgentCardResponse } from "../../dist/daemon.js";
import {
  buildA2UiApprovalSurface,
  buildA2UiDiffSurface,
  formatAgUiSseFrame,
  mapExecutionEventToAgUi,
} from "../../dist/execution/ag-ui-protocol.js";
import { WeComWebhookChannel } from "../../dist/channels/wecom-channel.js";
import {
  appendDingTalkSignature,
  DingTalkWebhookChannel,
} from "../../dist/channels/dingtalk-channel.js";
import { DiscordWebhookChannel } from "../../dist/channels/discord-channel.js";
import { ChannelRegistry, createWebhookChannel } from "../../dist/channels/registry.js";
import { HttpTransport } from "../../dist/mcp/http-transport.js";
import { MCPRegistry } from "../../dist/mcp/registry.js";
import { DurableEventLog } from "../../dist/session/durable-event-log.js";
import { detectMxcRuntime, buildMxcLaunchSpec } from "../../dist/guard/mxc-sandbox-adapter.js";
import { resolveSandboxDriver } from "../../dist/guard/sandbox-driver.js";

describe("v2.0 Phase 2 Protocol, Channels, MCP Stateless, Durable Log & MXC", () => {
  it("Track A: generates A2A v1.0.0 AgentCard, signs/verifies HS256 & EdDSA JWS, and builds daemon response without leaking secrets", () => {
    const card = buildA2AAgentCard({ url: "http://127.0.0.1:9998" });
    assert.equal(card.protocolVersion, "1.0.0");
    assert.equal(card.capabilities.streaming, true);
    assert.ok(card.skills.length >= 3);

    const hmacJws = signAgentCardJws(card, { alg: "HS256", secret: "a2a-secret-123", kid: "k1" });
    const hmacOk = verifyAgentCardJws(hmacJws, { alg: "HS256", secret: "a2a-secret-123" });
    assert.equal(hmacOk.valid, true);
    assert.equal(hmacOk.header?.kid, "k1");
    assert.equal(hmacOk.card?.name, card.name);

    const [h, p, s] = hmacJws.split(".");
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...card, name: "Evil" })).toString("base64url")}.${s}`;
    assert.equal(verifyAgentCardJws(tampered, { alg: "HS256", secret: "a2a-secret-123" }).valid, false);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const edJws = signAgentCardJws(card, { alg: "EdDSA", privateKeyPem: privPem });
    const edOk = verifyAgentCardJws(edJws, { alg: "EdDSA", publicKeyPem: pubPem });
    assert.equal(edOk.valid, true);
    assert.equal(edOk.card?.url, "http://127.0.0.1:9998");

    const daemonResp = buildDaemonAgentCardResponse({
      host: "0.0.0.0",
      port: 9998,
      authEnabled: true,
      hmacSecret: "daemon-secret",
    });
    assert.equal(daemonResp.card.url, "http://127.0.0.1:9998");
    assert.ok(daemonResp.signature);
    assert.equal(JSON.stringify(daemonResp.card).includes("daemon-secret"), false);
  });

  it("Track B: maps ExecutionEvent to AG-UI 1.0 events, builds A2UI 1.0 surfaces, and redacts absolute paths", () => {
    const started = mapExecutionEventToAgUi({
      eventId: "e1",
      runId: "r1",
      sessionId: "s1",
      type: "run_started",
      timestamp: 1000,
    });
    assert.equal(started.type, "RUN_STARTED");
    assert.equal(started.threadId, "s1");

    const toolDone = mapExecutionEventToAgUi({
      eventId: "e2",
      runId: "r1",
      type: "tool_finished",
      tool: "write",
      toolTarget: "C:\\Users\\Alice\\secret-project\\src\\app.ts",
      durationMs: 42,
      timestamp: 1001,
    });
    assert.equal(toolDone.type, "TOOL_CALL_RESULT");
    assert.equal(toolDone.content.includes("Users"), false);
    assert.equal(toolDone.content.includes("src/app.ts"), true);

    const approval = buildA2UiApprovalSurface({
      requestId: "req-1",
      toolName: "bash",
      reason: "Needs shell execution",
      target: "/home/dev/repo/scripts/deploy.sh",
      timestamp: 1002,
    });
    assert.equal(approval.name, "a2ui.surface_update");
    assert.equal(approval.value.version, "1.0");
    assert.equal(approval.value.actions.length, 2);

    const diff = buildA2UiDiffSurface({
      surfaceId: "diff-1",
      file: "D:\\work\\repo\\src\\index.ts",
      added: 3,
      removed: 1,
      patch: "+console.log('hi');",
      timestamp: 1003,
    });
    const sse = formatAgUiSseFrame(diff);
    assert.ok(sse.startsWith("event: CUSTOM\ndata: "));
    assert.ok(sse.endsWith("\n\n"));
  });

  it("Track C: delivers WeCom, DingTalk (signed), and Discord webhooks with SSRF guards and approval callbacks", async () => {
    const received = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        received.push({ url: req.url, body: JSON.parse(body || "{}") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ errcode: 0, errmsg: "ok" }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      const wecom = createWebhookChannel({
        kind: "wecom",
        webhookUrl: `http://127.0.0.1:${port}/wecom`,
        allowLoopback: true,
        approvalTimeoutMs: 5000,
      });
      const ding = createWebhookChannel({
        kind: "dingtalk",
        webhookUrl: `http://127.0.0.1:${port}/dingtalk`,
        signingSecret: "SEC123",
        allowLoopback: true,
        approvalTimeoutMs: 5000,
      });
      const discord = createWebhookChannel({
        kind: "discord",
        webhookUrl: `http://127.0.0.1:${port}/discord`,
        username: "QlingBot",
        allowLoopback: true,
        approvalTimeoutMs: 5000,
      });

      const registry = new ChannelRegistry();
      registry.register(wecom);
      registry.register(ding);
      registry.register(discord);
      await registry.startAll();

      await wecom.sendText("hello wecom");
      await ding.sendText("hello dingtalk");
      await discord.sendToolResult("bash", "ok", false);

      assert.equal(received[0].body.msgtype, "markdown");
      assert.ok(received[1].url.includes("timestamp=") && received[1].url.includes("sign="));
      assert.equal(received[2].body.username, "QlingBot");
      assert.equal(received[2].body.embeds[0].color, 0x22c55e);

      const signedUrl = appendDingTalkSignature("https://oapi.dingtalk.com/robot/send?access_token=abc", "SEC123", "1700000000000");
      assert.ok(signedUrl.includes("timestamp=1700000000000"));
      assert.ok(signedUrl.includes("sign="));

      const approvalPromise = wecom.requestApproval({
        id: "app-1",
        toolName: "write",
        args: { path: "a.txt" },
        reason: "Confirm file write",
      });
      // Give postPayload a tick to register pending approval
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        wecom.resolveApproval("app-1", { requestId: "app-1", decision: "allow", timestamp: Date.now() }),
        true
      );
      const decision = await approvalPromise;
      assert.equal(decision.decision, "allow");

      const ssrfChannel = new DiscordWebhookChannel({
        webhookUrl: "http://169.254.169.254/latest/meta-data",
        allowLoopback: false,
      });
      await assert.rejects(() => ssrfChannel.sendText("blocked"), /SSRF|private|metadata|blocked/i);

      await registry.stopAll();
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });

  it("Track D: supports MCP 2026-07-28 stateless HTTP mode and ToolCatalog lazy stub hydration", async () => {
    const headersSeen = [];
    const server = createServer((req, res) => {
      headersSeen.push(req.headers);
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "server-issued-session-should-be-ignored",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      const transport = new HttpTransport(`http://127.0.0.1:${port}/mcp`, undefined, 5000, {
        allowLoopback: true,
        stateless: true,
      });
      assert.equal(transport.isStateless(), true);
      await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

      assert.equal(headersSeen[0]["mcp-protocol-version"], "2026-07-28");
      assert.equal(headersSeen[1]["mcp-session-id"], undefined);

      const registry = new MCPRegistry();
      registry.registerServer({ name: "gh", command: "noop", args: [], enabled: true });
      const client = registry.getClient("gh");
      client.connected = true;
      client.tools = [
        {
          serverName: "gh",
          name: "create_issue",
          description: "Create a GitHub issue in a repository with labels and assignees",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
        },
        {
          serverName: "gh",
          name: "list_prs",
          description: "List pull requests",
          inputSchema: { type: "object", properties: { state: { type: "string" } } },
        },
      ];
      const stubs = registry.listDeferredToolStubs(40);
      assert.equal(stubs.length, 2);
      assert.equal("inputSchema" in stubs[0], false);

      const { hydrated } = registry.hydrateToolsByQuery("create_issue", 2);
      assert.equal(hydrated[0].fullName, "mcp__gh__create_issue");
      assert.ok(hydrated[0].inputSchema.properties.title);
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });

  it("Track E: persists durable execution events, deduplicates idempotency keys, and resumes across DB reopen", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-durable-"));
    const dbPath = path.join(tmpDir, "durable.sqlite");

    let log = new DurableEventLog(dbPath);
    try {
      const run = log.startRun("run-1", "sess-1", { step: "init" });
      assert.equal(run.status, "running");

      const first = log.appendEvent("run-1", "tool_called", { tool: "read" }, { idempotencyKey: "k1" });
      assert.equal(first.deduplicated, false);
      assert.equal(first.event.seq, 1);

      const dup = log.appendEvent("run-1", "tool_called", { tool: "read" }, { idempotencyKey: "k1" });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.event.seq, 1);

      log.appendEvent("run-1", "tool_finished", { ok: true });
      const suspended = log.suspendRun("run-1", { step: "awaiting_user", cursor: 2 });
      assert.equal(suspended.status, "suspended");
      log.close();

      // Reopen fresh instance simulating daemon/process restart
      log = new DurableEventLog(dbPath);
      const resumed = log.resumeRun("run-1", 1);
      assert.equal(resumed.run.status, "running");
      assert.equal(resumed.checkpoint?.step, "awaiting_user");
      assert.equal(resumed.events.length, 1);
      assert.equal(resumed.events[0].seq, 2);
      assert.equal(resumed.events[0].eventType, "tool_finished");

      const completed = log.completeRun("run-1", "succeeded", { step: "done" });
      assert.equal(completed.status, "succeeded");
    } finally {
      log.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track F: detects MXC runtime, builds secret-stripped proxy-wired launch spec, and resolves SandboxDriver", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-mxc-"));
    const fakeMxc = path.join(tmpDir, process.platform === "win32" ? "mxc.exe" : "mxc");
    try {
      await fs.writeFile(fakeMxc, "mock-mxc", "utf8");

      const missing = resolveSandboxDriver("mxc-process", { PATH: "" });
      assert.equal(missing.fallbackApplied, true);
      assert.equal(missing.driver.kind, "soft-path");

      const detected = detectMxcRuntime({ QLING_MXC_BIN: fakeMxc });
      assert.equal(detected.available, true);

      const resolved = resolveSandboxDriver("mxc-session", { QLING_MXC_BIN: fakeMxc });
      assert.equal(resolved.fallbackApplied, false);
      assert.equal(resolved.driver.kind, "mxc-session");
      assert.equal(resolved.driver.capabilities().osIsolated, true);
      assert.equal(resolved.driver.capabilities().sessionIsolated, true);

      const spec = buildMxcLaunchSpec({
        mode: "mxc-session",
        workspaceDir: tmpDir,
        command: "node",
        args: ["script.js"],
        binaryPath: fakeMxc,
        egressProxyUrl: "http://127.0.0.1:41234",
        env: {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "sk-ant-real-secret",
          GITHUB_TOKEN: "ghp_real",
          SAFE_VAR: "ok",
        },
      });
      assert.equal(spec.binaryPath, fakeMxc);
      assert.ok(spec.args.includes("session"));
      assert.equal(spec.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(spec.env.GITHUB_TOKEN, undefined);
      assert.equal(spec.env.SAFE_VAR, "ok");
      assert.equal(spec.env.HTTP_PROXY, "http://127.0.0.1:41234");
      assert.equal(spec.env.HTTPS_PROXY, "http://127.0.0.1:41234");
      assert.ok(spec.strippedEnvKeys.includes("ANTHROPIC_API_KEY"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
