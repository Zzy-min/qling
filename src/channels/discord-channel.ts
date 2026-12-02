// ============================================================
// 轻灵 - Discord Webhook 通道适配器（domain 层）
// 实现标准 Channel 接口：支持 Embed 分级卡片、SSRF 校验与审批挂起恢复。
// ============================================================

import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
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

export class DiscordWebhookChannel implements Channel {
  readonly name = "discord";
  private userMessageHandler: ((msg: string) => Promise<void>) | null = null;
  private pendingApprovals = new Map<string, (resp: ApprovalResponse) => void>();
  private started = false;

  constructor(private readonly options: DiscordChannelOptions) {}

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const [requestId, resolve] of this.pendingApprovals) {
      resolve({ requestId, decision: "deny", timestamp: Date.now() });
    }
    this.pendingApprovals.clear();
  }

  isStarted(): boolean {
    return this.started;
  }

  onUserMessage(handler: (msg: string) => Promise<void>): void {
    this.userMessageHandler = handler;
  }

  async receiveUserMessage(msg: string): Promise<void> {
    if (this.userMessageHandler) {
      await this.userMessageHandler(msg);
    }
  }

  resolveApproval(requestId: string, response: ApprovalResponse): boolean {
    const resolver = this.pendingApprovals.get(requestId);
    if (!resolver) return false;
    this.pendingApprovals.delete(requestId);
    resolver(response);
    return true;
  }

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
    await this.postPayload(
      buildDiscordEmbedPayload({
        title: `⚠️ Approval Required: ${request.toolName}`,
        description: `**Reason**: ${request.reason}\n**Request ID**: \`${request.id}\``,
        tone: "orange",
        username: this.options.username,
      })
    );

    const timeoutMs = this.options.approvalTimeoutMs ?? 60_000;
    return new Promise<ApprovalResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(request.id)) {
          resolve({ requestId: request.id, decision: "deny", timestamp: Date.now() });
        }
      }, timeoutMs);
      timer.unref();
      this.pendingApprovals.set(request.id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
    });
  }

  private async postPayload(payload: Record<string, unknown>): Promise<void> {
    const safeUrl = await assertSafeHttpUrl(this.options.webhookUrl, {
      allowLoopback: this.options.allowLoopback === true,
    });
    const resp = await axios.post(safeUrl.toString(), payload, {
      timeout: this.options.timeoutMs ?? 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Discord webhook HTTP ${resp.status}`);
    }
  }
}
