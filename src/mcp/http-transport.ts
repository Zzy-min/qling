// ============================================================
// 轻灵 - MCP Streamable HTTP transport
// JSON-RPC 2.0 over HTTP POST with SSE support
// ============================================================

import type { MCPMessage } from "./types.js";
import { assertSafeHttpUrl, type SafeHttpUrlOptions } from "../utils/ssrf-guard.js";

export type MessageHandler = (msg: MCPMessage) => void;
export type ErrorHandler = (err: Error) => void;
export type CloseHandler = () => void;

export interface HttpTransportSecurityOptions {
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  resolveDns?: boolean;
}

export class HttpTransport {
  private url: string;
  private headers: Record<string, string>;
  private timeout: number;
  private securityOptions: HttpTransportSecurityOptions;
  private sessionId: string | null = null;
  private messageHandler: MessageHandler | null = null;
  private errorHandler: ErrorHandler | null = null;
  private closeHandler: CloseHandler | null = null;

  constructor(
    url: string,
    headers?: Record<string, string>,
    timeout?: number,
    securityOptions?: HttpTransportSecurityOptions,
  ) {
    this.url = url;
    this.headers = { ...headers };
    this.timeout = timeout ?? 30_000;
    this.securityOptions = securityOptions ?? {};
  }

  async send(msg: MCPMessage, signal?: AbortSignal): Promise<void> {
    const safeUrlOptions: SafeHttpUrlOptions = {
      allowLoopback:
        this.securityOptions.allowLoopback ??
        (process.env.QLING_MCP_BLOCK_LOOPBACK !== "1"),
      allowPrivateNetwork:
        this.securityOptions.allowPrivateNetwork ??
        (process.env.QLING_MCP_ALLOW_PRIVATE_NETWORK === "1"),
      resolveDns: this.securityOptions.resolveDns,
    };
    await assertSafeHttpUrl(this.url, safeUrlOptions);

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.headers,
    };

    if (this.sessionId) {
      reqHeaders["mcp-session-id"] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    let externalAborted = false;
    const onExternalAbort = () => {
      externalAborted = true;
      controller.abort();
    };
    if (signal?.aborted) onExternalAbort();
    else signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(msg),
        signal: controller.signal,
        redirect: "error",
      });

      if (!res.ok) {
        const detail = await readLimitedErrorBody(res, 4 * 1024);
        throw new Error(`MCP HTTP ${res.status}${detail ? `: ${sanitizeErrorDetail(detail)}` : ""}`);
      }

      // Capture Mcp-Session-Id from initialize response
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      const contentType = res.headers.get("content-type") ?? "";

      if (contentType.includes("text/event-stream")) {
        await this.handleSSE(res);
      } else if (contentType.includes("application/json")) {
        const text = await res.text();
        if (text.length > 0) {
          const body = JSON.parse(text);
          if (this.messageHandler) this.messageHandler(body as MCPMessage);
        }
      } else {
        // Empty response (e.g., 202 Accepted for notifications)
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        if (externalAborted) throw new Error("MCP request aborted");
        throw new Error("MCP HTTP request timeout");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  onError(handler: ErrorHandler): void {
    this.errorHandler = handler;
  }

  onClose(handler: CloseHandler): void {
    this.closeHandler = handler;
  }

  async close(): Promise<void> {
    // HTTP transport is stateless, nothing to close
    if (this.closeHandler) this.closeHandler();
  }

  // --- Private ---

  private async handleSSE(res: Response): Promise<void> {
    const reader = res.body?.getReader();
    if (!reader) return;

    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(":")) continue; // skip empty lines and comments

          if (trimmed.startsWith("data: ")) {
            const data = trimmed.slice(6);
            if (data === "[DONE]") return;
            try {
              const msg = JSON.parse(data) as MCPMessage;
              if (this.messageHandler) this.messageHandler(msg);
            } catch {
              // skip malformed JSON
            }
          }
        }
      }
    } catch (err) {
      if (this.errorHandler) this.errorHandler(err as Error);
    } finally {
      reader.releaseLock();
    }
  }
}

async function readLimitedErrorBody(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (value.byteLength > remaining) break;
    }
    if (total >= maxBytes) await reader.cancel().catch(() => undefined);
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function sanitizeErrorDetail(value: string): string {
  return value
    .replace(/bearer\s+[a-z0-9._~+\/-]+/gi, "Bearer [REDACTED]")
    .replace(/(["']?(?:api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1[REDACTED]");
}
