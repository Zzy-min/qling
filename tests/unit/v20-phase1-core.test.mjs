import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { LlmHttpClient } from "../../dist/providers/llm-client.js";
import {
  buildAnthropicMessagesPayload,
  shouldUseAnthropicMessagesWire,
} from "../../dist/providers/anthropic-messages.js";
import {
  classifyToolAuthorizationTier,
  evaluateGovernanceGate,
  KillSwitchController,
} from "../../dist/guard/kill-switch.js";
import { HookManager, ToolPipeline } from "../../dist/pipeline/hooks.js";
import { ZeroCredentialEgressProxy } from "../../dist/guard/egress-proxy.js";
import {
  computeAxTreeDiff,
  formatCompactAxDiff,
  projectCompactAxTree,
} from "../../dist/computer-use/ax-projection.js";
import { ComputerUseController } from "../../dist/computer-use/controller.js";
import {
  buildFeishuSignature,
  FeishuWebhookChannel,
} from "../../dist/channels/feishu-channel.js";
import { HeartbeatRunner } from "../../dist/session/heartbeat-runner.js";

const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("v2.0 Phase 1 Core Tracks", () => {
  it("Track 1: builds native Anthropic /v1/messages payload and streams tool_use + cache usage", async () => {
    assert.equal(shouldUseAnthropicMessagesWire("anthropic", "https://api.anthropic.com/v1"), true);
    assert.equal(shouldUseAnthropicMessagesWire("openai", "https://api.openai.com/v1"), false);

    const payload = buildAnthropicMessagesPayload({
      model: "claude-3-7-sonnet",
      systemPrompt: "sys",
      promptCache: { stablePrefix: "stable sys", dynamicSuffix: "dyn", stableHash: "h1" },
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "toolu_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }],
        },
        { role: "tool", tool_call_id: "toolu_1", content: "file content" },
      ],
      tools: [{ name: "read", description: "read file", parameters: { type: "object", properties: {} } }],
    });

    assert.equal(payload.system[0].text, "stable sys");
    assert.deepEqual(payload.system[0].cache_control, { type: "ephemeral" });
    assert.equal(payload.tools[0].input_schema.type, "object");
    assert.deepEqual(payload.tools[0].cache_control, { type: "ephemeral" });
    assert.equal(payload.messages[2].role, "user");
    assert.equal(payload.messages[2].content[0].type, "tool_result");
    assert.deepEqual(payload.messages[2].content[0].cache_control, { type: "ephemeral" });

    let seenPath = "";
    let seenKey = "";
    const server = createServer((req, res) => {
      seenPath = req.url ?? "";
      seenKey = String(req.headers["x-api-key"] ?? "");
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw);
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: { usage: { input_tokens: 100, cache_read_input_tokens: 400 } },
            })}\n\n`
          );
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello " },
            })}\n\n`
          );
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 1,
              content_block: { type: "tool_use", id: "toolu_abc", name: "read", input: {} },
            })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 1,
              delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' },
            })}\n\n`
          );
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
              usage: { output_tokens: 25 },
            })}\n\n`
          );
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            content: [{ type: "text", text: "non-stream ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 200 },
          })
        );
      });
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new LlmHttpClient({
        provider: "anthropic",
        endpoint: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: "ant-secret",
        timeoutMs: 5000,
      });

      const nonStream = await client.chatCompletions({
        model: "claude-3-7-sonnet",
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      });
      assert.equal(seenPath, "/v1/messages");
      assert.equal(seenKey, "ant-secret");
      assert.equal(nonStream.content, "non-stream ok");
      assert.equal(nonStream.usage?.cacheReadTokens, 200);

      let deltaText = "";
      const streamed = await client.chatCompletions({
        model: "claude-3-7-sonnet",
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
        stream: true,
        onTextDelta: (d) => { deltaText += d; },
      });
      assert.equal(deltaText, "Hello ");
      assert.equal(streamed.tool_calls?.[0]?.function.name, "read");
      assert.equal(streamed.tool_calls?.[0]?.function.arguments, '{"path":"README.md"}');
      assert.equal(streamed.usage?.cacheReadTokens, 400);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("Track 2: enforces Kill Switch & 4-tier authorization in ToolPipeline", async () => {
    assert.equal(classifyToolAuthorizationTier("read"), "L0_READ_ONLY");
    assert.equal(classifyToolAuthorizationTier("write"), "L1_WORKSPACE_WRITE");
    assert.equal(classifyToolAuthorizationTier("browser_act"), "L2_EXTERNAL_SIDE_EFFECT");
    assert.equal(classifyToolAuthorizationTier("bash"), "L3_PRIVILEGED_EXEC");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-killswitch-"));
    const prevState = process.env.QLING_STATE_DIR;
    const prevTier = process.env.QLING_MAX_AUTH_TIER;
    process.env.QLING_STATE_DIR = tmpDir;

    try {
      const ks = new KillSwitchController({ stateDir: tmpDir });
      await ks.engage("incident-42", "secops");

      const toolDefs = [
        { name: "read", description: "r", parameters: { type: "object", properties: {} }, readOnly: true },
        { name: "write", description: "w", parameters: { type: "object", properties: {} }, readOnly: false },
      ];
      const pipeline = new ToolPipeline(toolDefs, new HookManager(toolDefs));
      const writeBlocked = await pipeline.execute(
        { id: "1", name: "write", arguments: { path: "a.txt", content: "x" } },
        async () => ({ tool_call_id: "1", output: "should not run" })
      );
      assert.equal(writeBlocked.is_error, true);
      assert.equal(writeBlocked.error?.code, "KILL_SWITCH_ACTIVE");

      // L0 read-only remains allowed even under kill switch
      const readAllowed = await pipeline.execute(
        { id: "2", name: "read", arguments: { path: "a.txt" } },
        async () => ({ tool_call_id: "2", output: "ok" })
      );
      assert.equal(Boolean(readAllowed.is_error), false);

      await ks.reset();
      process.env.QLING_MAX_AUTH_TIER = "L1_WORKSPACE_WRITE";
      const gateL3 = evaluateGovernanceGate("bash", { command: "ls" });
      assert.equal(gateL3.allowed, false);
      assert.equal(gateL3.code, "AUTH_TIER_EXCEEDED");
    } finally {
      if (prevState === undefined) delete process.env.QLING_STATE_DIR;
      else process.env.QLING_STATE_DIR = prevState;
      if (prevTier === undefined) delete process.env.QLING_MAX_AUTH_TIER;
      else process.env.QLING_MAX_AUTH_TIER = prevTier;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track 3: ZeroCredentialEgressProxy injects host credentials, blocks non-allowlisted/SSRF hosts, and honors KillSwitch", async () => {
    let upstreamAuth = "";
    const upstream = createServer((req, res) => {
      upstreamAuth = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = upstream.address().port;

    const ks = new KillSwitchController();
    const proxy = new ZeroCredentialEgressProxy({
      allowlistHosts: ["127.0.0.1"],
      credentials: [
        { hostPattern: "127.0.0.1", headers: { Authorization: "Bearer HOST-SECRET-XYZ" } },
      ],
      allowLoopback: true,
      killSwitch: ks,
    });

    try {
      const { proxyUrl } = await proxy.start();
      const httpMod = await import("node:http");

      const proxyGet = (targetUrl) =>
        new Promise((resolve, reject) => {
          const p = new URL(proxyUrl);
          const req = httpMod.request(
            { host: p.hostname, port: p.port, path: targetUrl, method: "GET" },
            (res) => {
              let data = "";
              res.on("data", (c) => { data += c; });
              res.on("end", () => resolve({ status: res.statusCode, body: data }));
            }
          );
          req.on("error", reject);
          req.end();
        });

      const okRes = await proxyGet(`http://127.0.0.1:${upstreamPort}/v1/data`);
      assert.equal(okRes.status, 200);
      assert.equal(upstreamAuth, "Bearer HOST-SECRET-XYZ");

      const blockedHost = await proxyGet("http://evil.example/steal");
      assert.equal(blockedHost.status, 403);

      await ks.engage("panic");
      const killedRes = await proxyGet(`http://127.0.0.1:${upstreamPort}/v1/data`);
      assert.equal(killedRes.status, 503);

      const audit = proxy.getAuditLog();
      assert.equal(audit.length, 3);
      assert.equal(JSON.stringify(audit).includes("HOST-SECRET-XYZ"), false);
    } finally {
      await proxy.stop();
      await new Promise((r) => upstream.close(r));
    }
  });

  it("Track 4: HCU compact AX projection and structural diff work inside ComputerUseController", async () => {
    const compact = projectCompactAxTree([
      { index: 1, role: "button", label: "Save", enabled: true, center: { x: 100, y: 200 } },
    ]);
    assert.equal(compact, '[#1 button "Save" @100,200]');

    const diff = computeAxTreeDiff(
      [{ index: 1, role: "textbox", label: "Name", enabled: true, value: "old" }],
      [
        { index: 1, role: "textbox", label: "Name", enabled: true, value: "new" },
        { index: 2, role: "button", label: "OK", enabled: true },
      ]
    );
    const diffText = formatCompactAxDiff(diff);
    assert.match(diffText, /\+ \[#2 button "OK"\]/);
    assert.match(diffText, /~ \[#1 textbox "Name"\] \(value:old->new\)/);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-hcu-ax-"));
    let frame = 0;
    const driver = {
      generation: 1,
      async connect() {},
      async close() {},
      async call(name) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              ok: true,
              windows: [
                {
                  pid: 9,
                  window_id: 1,
                  title: "Editor",
                  is_on_screen: true,
                  minimized: false,
                  focused: true,
                  bounds: { x: 0, y: 0, width: 800, height: 600 },
                },
              ],
            },
          };
        }
        frame += 1;
        return {
          structuredContent: {
            ok: true,
            pid: 9,
            window_id: 1,
            snapshot_id: `s-${frame}`,
            screenshot_width: 1,
            screenshot_height: 1,
            screenshot_png_b64: ONE_BY_ONE_PNG_B64,
            elements:
              frame === 1
                ? [{ element_index: 1, role: "button", label: "Run", enabled: true }]
                : [
                    { element_index: 1, role: "button", label: "Run", enabled: true },
                    { element_index: 2, role: "status", label: "Done", enabled: true },
                  ],
          },
        };
      },
    };

    try {
      const controller = new ComputerUseController({ enabled: true, driver, stateDir: tmpDir });
      const c1 = JSON.parse((await controller.execute({ action: "capture", pid: 9, window_id: 1 })).output);
      assert.match(c1.data.compact_ax, /\[#1 button "Run"\]/);
      assert.equal(c1.data.ax_diff, undefined);

      const c2 = JSON.parse((await controller.execute({ action: "capture", pid: 9, window_id: 1 })).output);
      assert.match(c2.data.ax_diff, /\+ \[#2 status "Done"\]/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Track 5: FeishuWebhookChannel signs cards & handles approval; HeartbeatRunner respects idle & KillSwitch", async () => {
    const sig = buildFeishuSignature("1700000000", "secret-1");
    assert.ok(sig.length > 10);

    const posted = [];
    const hookServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        posted.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0 }));
      });
    });
    await new Promise((r) => hookServer.listen(0, "127.0.0.1", r));
    const port = hookServer.address().port;

    try {
      const feishu = new FeishuWebhookChannel({
        webhookUrl: `http://127.0.0.1:${port}/open-apis/bot/v2/hook/test`,
        signingSecret: "secret-1",
        allowLoopback: true,
        approvalTimeoutMs: 5000,
      });
      await feishu.start();
      await feishu.sendText("Heartbeat alert: disk 92%");
      assert.equal(posted.length, 1);
      assert.equal(posted[0].msg_type, "interactive");
      assert.ok(posted[0].sign);

      const pending = feishu.requestApproval({
        id: "req-1",
        toolName: "bash",
        arguments: { command: "df -h" },
        reason: "Check disk",
        timestamp: Date.now(),
      });
      setTimeout(() => {
        feishu.resolveApproval("req-1", { requestId: "req-1", decision: "allow", timestamp: Date.now() });
      }, 20);
      const decision = await pending;
      assert.equal(decision.decision, "allow");
      await feishu.stop();
    } finally {
      await new Promise((r) => hookServer.close(r));
    }

    // HeartbeatRunner: idle -> acted -> killed
    const ks = new KillSwitchController();
    let reasonCalled = 0;
    let actCalled = 0;
    let hasWork = false;
    const runner = new HeartbeatRunner({
      intervalMs: 60_000,
      killSwitch: ks,
      observe: async () => ({ hasWork, context: { queue: 1 } }),
      reason: async () => {
        reasonCalled += 1;
        return { shouldAct: true, plan: "run" };
      },
      act: async () => {
        actCalled += 1;
        return { ok: true, summary: "processed" };
      },
    });

    const timer = runner.start();
    assert.equal(typeof timer.hasRef === "function" ? timer.hasRef() : false, false);
    const idleReport = await runner.runOnce();
    assert.equal(idleReport.status, "idle");
    assert.equal(reasonCalled, 0);

    hasWork = true;
    const actedReport = await runner.runOnce();
    assert.equal(actedReport.status, "acted");
    assert.equal(reasonCalled, 1);
    assert.equal(actCalled, 1);

    await ks.engage("maintenance");
    const killedReport = await runner.runOnce();
    assert.equal(killedReport.status, "killed");
    assert.equal(actCalled, 1);
    runner.stop();
  });
});
