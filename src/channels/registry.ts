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

export class ChannelRegistry {
  private channels = new Map<string, Channel>();

  register(channel: Channel): void {
    this.channels.set(channel.name, channel);
  }

  get(name: string): Channel | undefined {
    return this.channels.get(name);
  }

  getAll(): Channel[] {
    return Array.from(this.channels.values());
  }

  async startAll(): Promise<void> {
    for (const channel of this.channels.values()) {
      await channel.start();
    }
  }

  async stopAll(): Promise<void> {
    for (const channel of this.channels.values()) {
      await channel.stop();
    }
  }
}
