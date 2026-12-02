// ============================================================
// 轻灵 - 飞书 Webhook / 交互卡片通道适配器（domain 层）
// 实现标准 Channel 接口：支持 HMAC-SHA256 签名、SSRF 校验、交互审批卡片。
// ============================================================

import { createHmac } from "node:crypto";
import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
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

export class FeishuWebhookChannel implements Channel {
  readonly name = "feishu";
  private userMessageHandler: ((msg: string) => Promise<void>) | null = null;
  private pendingApprovals = new Map<string, (resp: ApprovalResponse) => void>();
  private started = false;

  constructor(private readonly options: FeishuChannelOptions) {}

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
    await this.postPayload(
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
    const body: Record<string, unknown> = { ...payload };
    if (this.options.signingSecret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      body.timestamp = timestamp;
      body.sign = buildFeishuSignature(timestamp, this.options.signingSecret);
    }
    const resp = await axios.post(safeUrl.toString(), body, {
      timeout: this.options.timeoutMs ?? 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Feishu webhook HTTP ${resp.status}`);
    }
  }
}
