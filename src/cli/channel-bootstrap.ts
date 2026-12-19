import { ConsoleChannel } from "../channels/console-channel.js";
import { SlackChannel } from "../channels/slack-channel.js";
import { TelegramChannel } from "../channels/telegram-channel.js";
import { FeishuWsChannel } from "../channels/feishu-ws-channel.js";
import type { Channel } from "../channels/types.js";

export type CliModeForChannel = "help" | "run" | "chat" | "repl";

export interface ChannelConfigView {
  default: string;
  telegram: {
    token: string;
    poll_interval_ms: number;
    allowed_chat_ids: string[];
    allowed_user_ids: string[];
  };
  slack: {
    bot_token: string;
    app_token: string;
    channel_ids: string[];
    allowed_user_ids: string[];
    poll_interval_ms: number;
  };
  feishu_ws: {
    app_id: string;
    app_secret: string;
    domain?: string;
    allowed_operator_ids: string[];
  };
}

import { CliChannelBootstrapError } from "./channel-error.js";
export { CliChannelBootstrapError, type CliChannelBootstrapErrorCode } from "./channel-error.js";

export function resolveRunModeChannel(
  mode: CliModeForChannel,
  channels: ChannelConfigView,
  options: { headless?: boolean } = {}
): Channel | null {
  if (mode !== "run") {
    return null;
  }

  const channelDefault = String(channels.default ?? "").trim().toLowerCase();
  switch (channelDefault) {
    case "console":
      return new ConsoleChannel({ headless: options.headless });
    case "telegram": {
      const token = String(channels.telegram.token ?? "").trim();
      if (!token) {
        throw new CliChannelBootstrapError(
          "CLI_CHANNEL_MISSING_CREDENTIALS",
          "channels.telegram.token is required when channels.default=telegram"
        );
      }
      return new TelegramChannel({
        token,
        pollIntervalMs: channels.telegram.poll_interval_ms,
        allowedChatIds: channels.telegram.allowed_chat_ids,
        allowedUserIds: channels.telegram.allowed_user_ids ?? [],
      });
    }
    case "slack": {
      const botToken = String(channels.slack.bot_token ?? "").trim();
      if (!botToken) {
        throw new CliChannelBootstrapError(
          "CLI_CHANNEL_MISSING_CREDENTIALS",
          "channels.slack.bot_token is required when channels.default=slack"
        );
      }
      return new SlackChannel({
        botToken,
        appToken: channels.slack.app_token,
        channelIds: channels.slack.channel_ids,
        allowedUserIds: channels.slack.allowed_user_ids ?? [],
        pollIntervalMs: channels.slack.poll_interval_ms,
      });
    }
    case "feishu-ws": {
      const appId = String(channels.feishu_ws?.app_id ?? "").trim();
      const appSecret = String(channels.feishu_ws?.app_secret ?? "").trim();
      if (!appId || !appSecret) {
        throw new CliChannelBootstrapError(
          "CLI_CHANNEL_MISSING_CREDENTIALS",
          "channels.feishu_ws.app_id and app_secret are required when channels.default=feishu-ws"
        );
      }
      return new FeishuWsChannel({
        appId,
        appSecret,
        domain: channels.feishu_ws?.domain,
        allowedOperatorIds: channels.feishu_ws?.allowed_operator_ids ?? [],
      });
    }
    default:
      throw new CliChannelBootstrapError(
        "CLI_INVALID_CHANNEL_DEFAULT",
        `unsupported channels.default: ${channels.default}`
      );
  }
}
