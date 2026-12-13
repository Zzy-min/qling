// ============================================================
// Channel Registry 单元测试
// ============================================================

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChannelRegistry } from "../../dist/channels/registry.js";

for (const provider of ["feishu", "discord", "dingtalk", "wecom"]) {
  it(provider + " registers approval before delivery and denies outstanding requests on stop", async () => {
    const mod = await import("../../dist/channels/" + provider + "-channel.js");
    const Webhook = Object.values(mod).find(value => value.name?.endsWith("WebhookChannel"));
    const channel = new Webhook({ webhookUrl: "https://example.invalid" });
    await channel.start();
    channel.postPayload = async () => {};
    const request = { id: "req", reason: "test", toolName: "read" };
    const pending = channel.requestApproval(request);
    const allow = { requestId: "req", decision: "allow", timestamp: Date.now() };
    assert.equal(channel.resolveApproval("req", { ...allow, requestId: "other" }), false);
    assert.equal(channel.resolveApproval("req", allow), true);
    assert.deepEqual(await pending, allow);
    const next = channel.requestApproval({ ...request, id: "second" });
    await channel.stop();
    assert.equal((await next).decision, "deny");
    channel.postPayload = async () => { throw new Error("offline"); };
    await channel.start();
    await assert.rejects(channel.requestApproval(request), /offline/);
    assert.equal(channel.resolveApproval("req", allow), false);
  });
}

class MockChannel {
  name;
  started = false;
  stopped = false;
  constructor(name) { this.name = name; }
  started = false;
  stopped = false;
  async start() { this.started = true; }
  async stop() { this.stopped = true; }
  async sendText() {}
  async sendToolStart() {}
  async sendToolResult() {}
  async sendError() {}
  onUserMessage() {}
  async requestApproval() { return { requestId: "1", decision: "allow", timestamp: Date.now() }; }
}

describe("ChannelRegistry", () => {
  it("should register and get channels", () => {
    const reg = new ChannelRegistry();
    const ch = new MockChannel("console");
    reg.register(ch);

    assert.equal(reg.get("console"), ch);
    assert.equal(reg.get("missing"), undefined);
  });

  it("should list all channels", () => {
    const reg = new ChannelRegistry();
    reg.register(new MockChannel("console"));
    reg.register(new MockChannel("telegram"));

    assert.equal(reg.getAll().length, 2);
  });

  it("should start and stop all", async () => {
    const reg = new ChannelRegistry();
    const ch1 = new MockChannel("console");
    const ch2 = new MockChannel("telegram");
    reg.register(ch1);
    reg.register(ch2);

    await reg.startAll();
    assert.ok(ch1.started);
    assert.ok(ch2.started);

    await reg.stopAll();
    assert.ok(ch1.stopped);
    assert.ok(ch2.stopped);
  });
});
