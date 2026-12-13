// ============================================================
// 轻灵 - Discord Webhook 通道适配器（domain 层）
// 实现标准 Channel 接口：支持 Embed 分级卡片、SSRF 校验与审批挂起恢复。
// ============================================================

import { WebhookBase } from "./webhook-base.js";
import type { ApprovalRequest, ApprovalResponse, Channel } from "./types.js";

export interface DiscordChannelOptions {
  webhookUrl: string;
  username?: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
  approvalTimeoutMs?: number;
}

const DISCORD_COLORS: Record<"blue" | "green" | "orange" | "red", number> = {
  blue: 0x3b82f6,
  green: 0x22c55e,
  orange: 0xf97316,
  red: 0xef4444,
};

export function buildDiscordEmbedPayload(options: {
  title: string;
  description: string;
  tone?: "blue" | "green" | "orange" | "red";
  username?: string;
}): Record<string, unknown> {
  return {
    ...(options.username ? { username: options.username } : {}),
    embeds: [
      {
        title: options.title.slice(0, 256),
        description: options.description.slice(0, 4000),
        color: DISCORD_COLORS[options.tone ?? "blue"],
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export class DiscordWebhookChannel extends WebhookBase<DiscordChannelOptions> implements Channel {
  readonly name = "discord";
  protected readonly provider = "Discord";

  async sendText(text: string): Promise<void> {
    await this.postPayload(
      buildDiscordEmbedPayload({
        title: "Qling Notification",
        description: text,
        tone: "blue",
        username: this.options.username,
      })
    );
  }

  async sendToolStart(toolName: string, args: Record<string, unknown>): Promise<void> {
    await this.postPayload(
      buildDiscordEmbedPayload({
        title: `Tool Started: ${toolName}`,
        description: `\`\`\`json\n${JSON.stringify(args).slice(0, 1200)}\n\`\`\``,
        tone: "blue",
        username: this.options.username,
      })
    );
  }

  async sendToolResult(toolName: string, output: string, isError: boolean): Promise<void> {
    await this.postPayload(
      buildDiscordEmbedPayload({
        title: `${isError ? "❌" : "✅"} Tool Result: ${toolName}`,
        description: output || "(empty)",
        tone: isError ? "red" : "green",
        username: this.options.username,
      })
    );
  }

  async sendError(text: string): Promise<void> {
    await this.postPayload(
      buildDiscordEmbedPayload({
        title: "Qling Alert",
        description: text,
        tone: "red",
        username: this.options.username,
      })
    );
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    return this.ask(request.id,
      buildDiscordEmbedPayload({
        title: `⚠️ Approval Required: ${request.toolName}`,
        description: `**Reason**: ${request.reason}\n**Request ID**: \`${request.id}\``,
        tone: "orange",
        username: this.options.username,
      })
    );
  }
}
