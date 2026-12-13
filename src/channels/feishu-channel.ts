// ============================================================
// 轻灵 - 飞书 Webhook / 交互卡片通道适配器（domain 层）
// 实现标准 Channel 接口：支持 HMAC-SHA256 签名、SSRF 校验、交互审批卡片。
// ============================================================

import { createHmac } from "node:crypto";
import { WebhookBase } from "./webhook-base.js";
import type { ApprovalRequest, ApprovalResponse, Channel } from "./types.js";

export interface FeishuChannelOptions {
  webhookUrl: string;
  signingSecret?: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
  approvalTimeoutMs?: number;
}

export function buildFeishuSignature(timestampSec: string, secret: string): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac("sha256", stringToSign).update("").digest("base64");
}

export function buildFeishuInteractiveCard(options: {
  title: string;
  markdown: string;
  template?: "blue" | "green" | "orange" | "red";
  actions?: Array<{ label: string; value: Record<string, unknown> }>;
}): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "div",
      text: { tag: "lark_md", content: options.markdown },
    },
  ];
  if (options.actions && options.actions.length > 0) {
    elements.push({
      tag: "action",
      actions: options.actions.map((act) => ({
        tag: "button",
        text: { tag: "plain_text", content: act.label },
        type: "primary",
        value: act.value,
      })),
    });
  }
  return {
    msg_type: "interactive",
    card: {
      header: {
        title: { tag: "plain_text", content: options.title },
        template: options.template ?? "blue",
      },
      elements,
    },
  };
}

export class FeishuWebhookChannel extends WebhookBase<FeishuChannelOptions> implements Channel {
  readonly name = "feishu";
  protected readonly provider = "Feishu";
  protected sign(url: string, body: Record<string, unknown>) {
    if (!this.options.signingSecret) return { url, body };
    const timestamp = String(Math.floor(Date.now() / 1000));
    return { url, body: { ...body, timestamp, sign: buildFeishuSignature(timestamp, this.options.signingSecret) } };
  }

  async sendText(text: string): Promise<void> {
    await this.postPayload(
      buildFeishuInteractiveCard({
        title: "Qling 通知",
        markdown: text.slice(0, 4000),
        template: "blue",
      })
    );
  }

  async sendToolStart(toolName: string, args: Record<string, unknown>): Promise<void> {
    await this.postPayload(
      buildFeishuInteractiveCard({
        title: `开始执行工具：${toolName}`,
        markdown: `\`\`\`json\n${JSON.stringify(args).slice(0, 1200)}\n\`\`\``,
        template: "blue",
      })
    );
  }

  async sendToolResult(toolName: string, output: string, isError: boolean): Promise<void> {
    await this.postPayload(
      buildFeishuInteractiveCard({
        title: `${isError ? "❌" : "✅"} 工具结果：${toolName}`,
        markdown: output.slice(0, 2000) || "(empty)",
        template: isError ? "red" : "green",
      })
    );
  }

  async sendError(text: string): Promise<void> {
    await this.postPayload(
      buildFeishuInteractiveCard({
        title: "Qling 错误告警",
        markdown: text.slice(0, 3000),
        template: "red",
      })
    );
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    return this.ask(request.id,
      buildFeishuInteractiveCard({
        title: `⚠️ 需要审批：${request.toolName}`,
        markdown: `**原因**：${request.reason}\n**ID**：\`${request.id}\``,
        template: "orange",
        actions: [
          { label: "允许", value: { requestId: request.id, approved: true } },
          { label: "拒绝", value: { requestId: request.id, approved: false } },
        ],
      })
    );
  }
}
