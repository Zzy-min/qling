// ============================================================
// 轻灵 - 钉钉 Webhook 通道适配器（domain 层）
// 实现标准 Channel 接口：支持 HMAC-SHA256 timestamp+secret URL 签名、ActionCard 与 SSRF 校验。
// ============================================================

import { createHmac } from "node:crypto";
import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
import type { ApprovalRequest, ApprovalResponse, Channel } from "./types.js";

export interface DingTalkChannelOptions {
  webhookUrl: string;
  signingSecret?: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
  approvalTimeoutMs?: number;
}

export function buildDingTalkSignature(timestampMs: string, secret: string): string {
  const stringToSign = `${timestampMs}\n${secret}`;
  const digest = createHmac("sha256", secret).update(stringToSign, "utf8").digest("base64");
  return encodeURIComponent(digest);
}

export function appendDingTalkSignature(
  webhookUrl: string,
  secret: string,
  timestampMs = String(Date.now())
): string {
  const parsed = new URL(webhookUrl);
  parsed.searchParams.set("timestamp", timestampMs);
  parsed.searchParams.set("sign", buildDingTalkSignature(timestampMs, secret));
  return parsed.toString();
}

export function buildDingTalkActionCardPayload(options: {
  title: string;
  markdown: string;
  btns?: Array<{ title: string; actionURL: string }>;
}): Record<string, unknown> {
  return {
    msgtype: "actionCard",
    actionCard: {
      title: options.title,
      text: options.markdown.slice(0, 4000),
      btnOrientation: "1",
      btns:
        options.btns && options.btns.length > 0
          ? options.btns
          : [{ title: "查看详情", actionURL: "https://open.dingtalk.com" }],
    },
  };
}

export class DingTalkWebhookChannel implements Channel {
  readonly name = "dingtalk";
  private userMessageHandler: ((msg: string) => Promise<void>) | null = null;
  private pendingApprovals = new Map<string, (resp: ApprovalResponse) => void>();
  private started = false;

  constructor(private readonly options: DingTalkChannelOptions) {}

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
    await this.postPayload({
      msgtype: "markdown",
      markdown: {
        title: "Qling 通知",
        text: text.slice(0, 4000),
      },
    });
  }

  async sendToolStart(toolName: string, args: Record<string, unknown>): Promise<void> {
    await this.postPayload({
      msgtype: "markdown",
      markdown: {
        title: `开始执行：${toolName}`,
        text: `#### 开始执行：\`${toolName}\`\n\`\`\`json\n${JSON.stringify(args).slice(0, 1200)}\n\`\`\``,
      },
    });
  }

  async sendToolResult(toolName: string, output: string, isError: boolean): Promise<void> {
    await this.postPayload({
      msgtype: "markdown",
      markdown: {
        title: `${isError ? "❌" : "✅"} 工具结果：${toolName}`,
        text: `#### ${isError ? "❌" : "✅"} 工具结果：\`${toolName}\`\n${output.slice(0, 2000) || "(empty)"}`,
      },
    });
  }

  async sendError(text: string): Promise<void> {
    await this.postPayload({
      msgtype: "markdown",
      markdown: {
        title: "Qling 告警",
        text: `#### ⚠️ Qling 告警\n${text.slice(0, 3000)}`,
      },
    });
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    await this.postPayload(
      buildDingTalkActionCardPayload({
        title: `需要审批：${request.toolName}`,
        markdown: `### ⚠️ 需要审批：${request.toolName}\n\n- **原因**：${request.reason}\n- **ID**：\`${request.id}\``,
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
    const targetUrl = this.options.signingSecret
      ? appendDingTalkSignature(safeUrl.toString(), this.options.signingSecret)
      : safeUrl.toString();

    const resp = await axios.post(targetUrl, payload, {
      timeout: this.options.timeoutMs ?? 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`DingTalk webhook HTTP ${resp.status}`);
    }
  }
}
