import test from "node:test";
import assert from "node:assert/strict";

import {
  CliChannelBootstrapError,
  resolveRunModeChannel,
} from "../../dist/cli/channel-bootstrap.js";

function makeChannels(patch = {}) {
  return {
    default: "console",
    telegram: {
      token: "",
      poll_interval_ms: 3000,
      allowed_chat_ids: [],
      allowed_user_ids: [],
    },
    slack: {
      bot_token: "",
      app_token: "",
      channel_ids: [],
      allowed_user_ids: [],
      poll_interval_ms: 3000,
    },
    feishu_ws: {
      app_id: "",
      app_secret: "",
      domain: "",
      allowed_operator_ids: [],
    },
    ...patch,
  };
}

test("channel bootstrap matrix: run mode mounts configured channel", () => {
  const consoleChannel = resolveRunModeChannel("run", makeChannels({ default: "console" }));
  const telegramChannel = resolveRunModeChannel(
    "run",
    makeChannels({
      default: "telegram",
      telegram: {
        token: "t",
        poll_interval_ms: 1000,
        allowed_chat_ids: ["1"],
      },
    })
  );
  const slackChannel = resolveRunModeChannel(
    "run",
    makeChannels({
      default: "slack",
      slack: {
        bot_token: "xoxb-token",
        app_token: "",
        channel_ids: ["C001"],
        poll_interval_ms: 2000,
      },
    })
  );

  const feishuChannel = resolveRunModeChannel(
    "run",
    makeChannels({
      default: "feishu-ws",
      feishu_ws: {
        app_id: "app",
        app_secret: "secret",
        domain: "",
        allowed_operator_ids: ["ou_boss"],
      },
    })
  );

  assert.equal(consoleChannel?.name, "console");
  assert.equal(telegramChannel?.name, "telegram");
  assert.equal(slackChannel?.name, "slack");
  assert.equal(feishuChannel?.name, "feishu-ws");
});

test("channel bootstrap matrix: non-run modes do not mount channels", () => {
  const channels = makeChannels({ default: "telegram" });
  assert.equal(resolveRunModeChannel("chat", channels), null);
  assert.equal(resolveRunModeChannel("repl", channels), null);
  assert.equal(resolveRunModeChannel("help", channels), null);
});

test("channel bootstrap: headless console auto-denies approval without prompting", async () => {
  const channel = resolveRunModeChannel("run", makeChannels(), { headless: true });
  assert.ok(channel);
  await channel.start();
  const response = await channel.requestApproval({
    id: "approval-1",
    toolName: "bash",
    arguments: { command: "echo ok" },
    reason: "tool requires confirmation",
    timestamp: Date.now(),
  });
  assert.equal(response.requestId, "approval-1");
  assert.equal(response.decision, "deny");
  await channel.stop();
});

test("channel bootstrap: missing telegram token throws coded error", () => {
  assert.throws(
    () => resolveRunModeChannel("run", makeChannels({ default: "telegram" })),
    (err) => {
      assert.ok(err instanceof CliChannelBootstrapError);
      assert.equal(err.code, "CLI_CHANNEL_MISSING_CREDENTIALS");
      return true;
    }
  );
});

test("channel bootstrap: missing slack bot token throws coded error", () => {
  assert.throws(
    () => resolveRunModeChannel("run", makeChannels({ default: "slack" })),
    (err) => {
      assert.ok(err instanceof CliChannelBootstrapError);
      assert.equal(err.code, "CLI_CHANNEL_MISSING_CREDENTIALS");
      return true;
    }
  );
});

test("channel bootstrap: invalid default throws coded error", () => {
  assert.throws(
    () => resolveRunModeChannel("run", makeChannels({ default: "unknown-channel" })),
    (err) => {
      assert.ok(err instanceof CliChannelBootstrapError);
      assert.equal(err.code, "CLI_INVALID_CHANNEL_DEFAULT");
      return true;
    }
  );
});
