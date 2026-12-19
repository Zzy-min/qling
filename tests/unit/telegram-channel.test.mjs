import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import { TelegramChannel } from "../../dist/channels/telegram-channel.js";

test("telegram channel: requestApproval without target chat auto-denies", async () => {
  const channel = new TelegramChannel({
    token: "fake-token",
    allowedChatIds: [],
    pollIntervalMs: 1000,
  });

  const response = await channel.requestApproval({
    id: "req-1",
    toolName: "bash",
    arguments: { command: "rm -rf /tmp" },
    reason: "dangerous command",
    timestamp: Date.now(),
  });

  assert.equal(response.requestId, "req-1");
  assert.equal(response.decision, "deny");
});

test("telegram channel: sendText without target chat is no-op", async () => {
  const channel = new TelegramChannel({
    token: "fake-token",
    allowedChatIds: [],
    pollIntervalMs: 1000,
  });

  await assert.doesNotReject(async () => {
    await channel.sendText("hello");
  });
});

test("telegram channel: callbacks require an allowed user and chat", async () => {
  const previousPost = axios.post;
  axios.post = async () => ({ data: {} });
  try {
    const channel = new TelegramChannel({
      token: "fake-token",
      allowedChatIds: ["100"],
      allowedUserIds: ["42"],
      approvalTimeoutMs: 1000,
    });
    const pending = channel.requestApproval({
      id: "req-secure",
      toolName: "bash",
      arguments: {},
      reason: "operator check",
      timestamp: Date.now(),
    });
    channel.handleCallbackQuery("req-secure:allow", "cb-1", { userId: 999, chatId: 100 });
    assert.equal(channel.pendingApprovals.has("req-secure"), true);
    channel.handleCallbackQuery("req-secure:allow", "cb-2", { userId: 42, chatId: 100 });
    const approved = await pending;
    assert.equal(approved.decision, "allow");
    assert.equal(approved.operatorId, "42");

    const noAllowlist = new TelegramChannel({ token: "fake-token", allowedChatIds: ["100"] });
    const denied = await noAllowlist.requestApproval({
      id: "req-no-allowlist",
      toolName: "bash",
      arguments: {},
      reason: "missing user allowlist",
      timestamp: Date.now(),
    });
    assert.equal(denied.decision, "deny");
  } finally {
    axios.post = previousPost;
  }
});

test("telegram channel: approval timeout and stop auto-deny", async () => {
  const previousPost = axios.post;
  axios.post = async () => ({ data: {} });
  try {
    const channel = new TelegramChannel({
      token: "fake-token",
      allowedChatIds: ["100"],
      allowedUserIds: ["42"],
      approvalTimeoutMs: 10,
    });
    const timedOut = await channel.requestApproval({
      id: "req-timeout",
      toolName: "bash",
      arguments: {},
      reason: "timeout",
      timestamp: Date.now(),
    });
    assert.equal(timedOut.decision, "deny");

    const pending = channel.requestApproval({
      id: "req-stop",
      toolName: "bash",
      arguments: {},
      reason: "stop",
      timestamp: Date.now(),
    });
    await channel.stop();
    assert.equal((await pending).decision, "deny");
  } finally {
    axios.post = previousPost;
  }
});
