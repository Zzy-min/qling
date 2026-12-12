// ============================================================
// 轻灵 - Channel Registry（通道注册表）
// ============================================================

import type { Channel } from "./types.js";
import { FeishuWebhookChannel, type FeishuChannelOptions } from "./feishu-channel.js";
import { WeComWebhookChannel, type WeComChannelOptions } from "./wecom-channel.js";
import { DingTalkWebhookChannel, type DingTalkChannelOptions } from "./dingtalk-channel.js";
import { DiscordWebhookChannel, type DiscordChannelOptions } from "./discord-channel.js";

export type WebhookChannelConfig =
  | ({ kind: "feishu" } & FeishuChannelOptions)
  | ({ kind: "wecom" } & WeComChannelOptions)
  | ({ kind: "dingtalk" } & DingTalkChannelOptions)
  | ({ kind: "discord" } & DiscordChannelOptions);

export function createWebhookChannel(config: WebhookChannelConfig): Channel {
  switch (config.kind) {
    case "feishu":
      return new FeishuWebhookChannel(config);
    case "wecom":
      return new WeComWebhookChannel(config);
    case "dingtalk":
      return new DingTalkWebhookChannel(config);
    case "discord":
      return new DiscordWebhookChannel(config);
  }
}

export { ChannelRegistry } from "./channel-store.js";
