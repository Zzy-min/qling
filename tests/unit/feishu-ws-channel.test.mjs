import test from "node:test";
import assert from "node:assert/strict";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { FeishuWsChannel, parseFeishuCardActionEvent } = await import(
  pathToFileURL(resolve(root, "dist/sdk/channels.js")).href
);

test("parseFeishuCardActionEvent parses approve/deny and malformed inputs", () => {
  assert.equal(parseFeishuCardActionEvent(null), null);
  assert.equal(parseFeishuCardActionEvent("bad"), null);
  assert.equal(parseFeishuCardActionEvent({ action: {} }), null);

  const approved = parseFeishuCardActionEvent({
    action: {
      value: {
        requestId: "req-1",
        approved: true,
        actionKey: "approve",
        proposalId: "prop-1",
        tenantId: "t-1",
      },
    },
    operator: { open_id: "ou_123" },
    context: { open_message_id: "om_456" },
  });
  assert.equal(approved.requestId, "req-1");
  assert.equal(approved.decision, "allow");
  assert.equal(approved.proposalId, "prop-1");
  assert.equal(approved.tenantId, "t-1");
  assert.equal(approved.operatorId, "ou_123");
  assert.equal(approved.messageId, "om_456");

  const rejected = parseFeishuCardActionEvent({
    event: {
      action: { value: { requestId: "req-2", decision: "reject" } },
      open_id: "ou_789",
      message_id: "om_999",
    },
  });
  assert.equal(rejected.requestId, "req-2");
  assert.equal(rejected.decision, "deny");
  assert.equal(rejected.operatorId, "ou_789");
  assert.equal(rejected.messageId, "om_999");
});

test("FeishuWsChannel lifecycle, approval resolution, timeout, stop, and adapter transport", async () => {
  const sentCards = [];
  const updatedCards = [];
  const callbackPayloads = [];
  let wsHandler = null;
  let startedCount = 0;
  let closedCount = 0;

  const channel = new FeishuWsChannel({
    sendCard: async (card) => {
      sentCards.push(card);
      return { messageId: "om_sent_1" };
    },
    updateCard: async (messageId, card) => {
      updatedCards.push({ messageId, card });
    },
    wsClientFactory: ({ onCardAction }) => {
      wsHandler = onCardAction;
      return {
        start: async () => {
          startedCount++;
        },
        close: async () => {
          closedCount++;
        },
      };
    },
    onCardAction: async (payload) => {
      callbackPayloads.push(payload);
    },
    allowedOperatorIds: ["ou_boss"],
    approvalTimeoutMs: 50,
  });

  await channel.start();
  await channel.start(); // idempotent
  assert.equal(startedCount, 1);

  const transport = channel.asAdapterTransport();
  const sendRes = await transport.send({ msg_type: "interactive" });
  assert.equal(sendRes.messageId, "om_sent_1");
  await transport.update("om_sent_1", { msg_type: "interactive", updated: true });
  assert.equal(updatedCards.length, 1);
  assert.equal(updatedCards[0].messageId, "om_sent_1");

  const approvalPromise = channel.requestApproval({
    id: "req-ws-1",
    toolName: "restock_submit",
    args: { sku: "SKU-1" },
    reason: "Exceeds budget",
  });
  await new Promise((r) => setTimeout(r, 5));
  await wsHandler({
    action: { value: { requestId: "req-ws-1", approved: true } },
    operator: { open_id: "ou_boss" },
  });
  const resp = await approvalPromise;
  assert.equal(resp.requestId, "req-ws-1");
  assert.equal(resp.decision, "allow");
  assert.equal(callbackPayloads.length, 1);

  // Timeout denies automatically
  const timedOut = await channel.requestApproval({
    id: "req-ws-timeout",
    toolName: "restock_submit",
    args: {},
    reason: "timeout test",
  });
  assert.equal(timedOut.decision, "deny");

  // Stop denies pending approvals and closes client
  const pendingOnStop = channel.requestApproval({
    id: "req-ws-stop",
    toolName: "restock_submit",
    args: {},
    reason: "stop test",
  });
  await channel.stop();
  const stoppedResp = await pendingOnStop;
  assert.equal(stoppedResp.decision, "deny");
  assert.equal(closedCount, 1);
  assert.ok(sentCards.length >= 4);
});

test("FeishuWsChannel approvals fail closed without an allowlist and ignore unauthorized operators", async () => {
  const defaultChannel = new FeishuWsChannel({ sendCard: async () => {} });
  const denied = await defaultChannel.requestApproval({
    id: "req-default-deny",
    toolName: "bash",
    arguments: {},
    reason: "no operator allowlist",
    timestamp: Date.now(),
  });
  assert.equal(denied.decision, "deny");

  const channel = new FeishuWsChannel({
    sendCard: async () => {},
    allowedOperatorIds: ["ou_boss"],
    approvalTimeoutMs: 1000,
  });
  const pending = channel.requestApproval({
    id: "req-operator-check",
    toolName: "bash",
    arguments: {},
    reason: "operator check",
    timestamp: Date.now(),
  });
  await channel.handleCardActionEvent({
    action: { value: { requestId: "req-operator-check", approved: true } },
    operator: { open_id: "ou_attacker" },
  });
  assert.equal(channel.pendingApprovals.has("req-operator-check"), true);
  await channel.handleCardActionEvent({
    action: { value: { requestId: "req-operator-check", approved: true } },
    operator: { open_id: "ou_boss" },
  });
  const approved = await pending;
  assert.equal(approved.decision, "allow");
  assert.equal(approved.operatorId, "ou_boss");
  await channel.stop();
});
