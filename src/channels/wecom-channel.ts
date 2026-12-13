// ============================================================
// 轻灵 - 企业微信 Webhook 通道适配器（domain 层）
// 实现标准 Channel 接口：支持 Markdown / Template Card、SSRF 校验与审批挂起恢复。
// ============================================================

import { WebhookBase } from "./webhook-base.js";
import type { ApprovalRequest, ApprovalResponse, Channel } from "./types.js";

export interface WeComChannelOptions {
  webhookUrl: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
  approvalTimeoutMs?: number;
}

export function buildWeComMarkdownPayload(markdown: string): Record<string, unknown> {
  return {
    msgtype: "markdown",
    markdown: {
      content: markdown.slice(0, 4096),
    },
  };
}

export function buildWeComTemplateCardPayload(options: {
  title: string;
  description: string;
  url?: string;
  emphasis?: string;
}): Record<string, unknown> {
  return {
    msgtype: "template_card",
    template_card: {
      card_type: "text_notice",
      main_title: {
        title: options.title,
        desc: options.description.slice(0, 512),
      },
      ...(options.emphasis
        ? {
            emphasis_content: {
              title: options.emphasis,
            },
          }
        : {}),
      card_action: {
        type: 1,
        url: options.url ?? "https://work.weixin.qq.com",
      },
    },
  };
}

export class WeComWebhookChannel extends WebhookBase<WeComChannelOptions> implements Channel {
  readonly name = "wecom";
  protected readonly provider = "WeCom";

  async sendText(text: string): Promise<void> {
    await this.postPayload(buildWeComMarkdownPayload(text));
  }

  async sendToolStart(toolName: string, args: Record<string, unknown>): Promise<void> {
    await this.postPayload(
      buildWeComMarkdownPayload(
        `### 工具开始执行：\`${toolName}\`\n\`\`\`json\n${JSON.stringify(args).slice(0, 1200)}\n\`\`\``
      )
    );
  }

  async sendToolResult(toolName: string, output: string, isError: boolean): Promise<void> {
    const icon = isError ? "❌" : "✅";
    await this.postPayload(
      buildWeComMarkdownPayload(
        `### ${icon} 工具结果：\`${toolName}\`\n${output.slice(0, 2000) || "(empty)"}`
      )
    );
  }

  async sendError(text: string): Promise<void> {
    await this.postPayload(
      buildWeComMarkdownPayload(`<font color="warning">Qling 告警</font>\n${text.slice(0, 3000)}`)
    );
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    return this.ask(request.id,
      buildWeComTemplateCardPayload({
        title: `需要审批：${request.toolName}`,
        description: `${request.reason} (ID: ${request.id})`,
        emphasis: request.toolName,
      })
    );
  }
}
