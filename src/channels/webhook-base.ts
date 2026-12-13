import axios from "axios";
import { assertSafeHttpUrl } from "../utils/ssrf-guard.js";
import type { ApprovalResponse } from "./types.js";

interface Options {
  webhookUrl: string;
  allowLoopback?: boolean;
  approvalTimeoutMs?: number;
  timeoutMs?: number;
}

export abstract class WebhookBase<T extends Options> {
  private handler?: (msg: string) => Promise<void>;
  private pending = new Map<string, (response: ApprovalResponse) => void>();
  private started = false;
  private stopped = false;

  constructor(protected readonly options: T) {}

  async start() { this.started = true; this.stopped = false; }
  isStarted() { return this.started; }
  async stop() {
    this.started = false;
    this.stopped = true;
    for (const id of this.pending.keys()) this.deny(id);
  }

  onUserMessage(handler: (msg: string) => Promise<void>) { this.handler = handler; }
  async receiveUserMessage(msg: string) { await this.handler?.(msg); }

  private deny(requestId: string) {
    this.resolveApproval(requestId, { requestId, decision: "deny", timestamp: Date.now() });
  }

  resolveApproval(id: string, response: ApprovalResponse): boolean {
    const settle = this.pending.get(id);
    if (!settle || response.requestId !== id) return false;
    this.pending.delete(id);
    settle(response);
    return true;
  }

  protected async ask(id: string, payload: Record<string, unknown>): Promise<ApprovalResponse> {
    if (this.stopped || this.pending.has(id)) throw new Error("Unavailable or duplicate approval");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.deny(id), this.options.approvalTimeoutMs ?? 60_000);
      timer.unref();
      const settle = (response: ApprovalResponse) => { clearTimeout(timer); resolve(response); };
      this.pending.set(id, settle);
      this.postPayload(payload).catch(error => {
        if (this.pending.get(id) !== settle) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  protected abstract readonly provider: string;
  protected sign(url: string, body: Record<string, unknown>) { return { url, body }; }
  protected async postPayload(payload: Record<string, unknown>) {
    const safe = await assertSafeHttpUrl(this.options.webhookUrl, { allowLoopback: this.options.allowLoopback === true });
    const { url, body } = this.sign(safe.toString(), payload);
    const resp = await axios.post(url, body, {
      timeout: this.options.timeoutMs ?? 10_000, maxRedirects: 0, validateStatus: () => true,
    });
    if (resp.status < 200 || resp.status >= 300) throw new Error(`${this.provider} webhook HTTP ${resp.status}`);
  }
}
