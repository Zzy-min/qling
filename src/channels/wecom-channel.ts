// ============================================================
// 轻灵 - 企业微信 Webhook 通道适配器（domain 层）
// 实现标准 Channel 接口：支持 Markdown / Template Card、SSRF 校验与审批挂起恢复。
// ============================================================

import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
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

export class WeComWebhookChannel implements Channel {
  readonly name = "wecom";
  private userMessageHandler: ((msg: string) => Promise<void>) | null = null;
  private pendingApprovals = new Map<string, (resp: ApprovalResponse) => void>();
  private started = false;

  constructor(private readonly options: WeComChannelOptions) {}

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
    await this.postPayload(
      buildWeComTemplateCardPayload({
        title: `需要审批：${request.toolName}`,
        description: `${request.reason} (ID: ${request.id})`,
        emphasis: request.toolName,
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
      throw new Error(`WeCom webhook HTTP ${resp.status}`);
    }
  }
}
