// ============================================================
// 轻灵 - MCP Streamable HTTP transport (DNS-pinned SSRF-safe)
// JSON-RPC 2.0 over HTTP POST with SSE support
// ============================================================

import * as http from "node:http";
import * as https from "node:https";
import type { LookupFunction } from "node:net";
import type { MCPMessage } from "./types.js";
import {
  resolveSafeHttpUrl,
  type DnsLookupFn,
  type PinnedSafeUrl,
  type SafeHttpUrlOptions,
} from "../utils/ssrf-guard.js";

export type MessageHandler = (msg: MCPMessage) => void;
export type ErrorHandler = (err: Error) => void;
export type CloseHandler = () => void;

export interface HttpTransportSecurityOptions {
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  resolveDns?: boolean;
  lookupFn?: DnsLookupFn;
  /** MCP 2026-07-28 stateless mode: never store or echo mcp-session-id. */
  stateless?: boolean;
  /** Explicit MCP protocol version header (defaults to 2026-07-28 when stateless). */
  protocolVersion?: string;
}

function createPinnedLookup(pinnedAddress: string, family: 4 | 6): LookupFunction {
  return ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown
  ) => {
    const opts = typeof optionsOrCb === "object" && optionsOrCb !== null
      ? (optionsOrCb as { all?: boolean })
      : {};
    const cb = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as (
      err: NodeJS.ErrnoException | null,
      address: unknown,
      family?: number
    ) => void;
    if (opts.all) {
      cb(null, [{ address: pinnedAddress, family }]);
    } else {
      cb(null, pinnedAddress, family);
    }
  }) as LookupFunction;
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

  isStateless(): boolean {
    return this.securityOptions.stateless === true;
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
      lookupFn: this.securityOptions.lookupFn,
    };
    const pinned = await resolveSafeHttpUrl(this.url, safeUrlOptions);

    const stateless = this.isStateless();
    const protocolVersion =
      this.securityOptions.protocolVersion ?? (stateless ? "2026-07-28" : undefined);

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      ...this.headers,
    };
    if (!stateless && this.sessionId) {
      reqHeaders["mcp-session-id"] = this.sessionId;
    }

    const res = await this.performPinnedRequest(pinned, reqHeaders, JSON.stringify(msg), signal);

    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.destroy();
      throw new Error(`MCP HTTP redirect blocked (${status})`);
    }
    if (status < 200 || status >= 300) {
      const detail = await readLimitedStreamBody(res, 4 * 1024);
      throw new Error(`MCP HTTP ${status}${detail ? `: ${sanitizeErrorDetail(detail)}` : ""}`);
    }

    if (!stateless) {
      const sidHeader = res.headers["mcp-session-id"];
      const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader;
      if (sid) this.sessionId = sid;
    }

    const ctHeader = res.headers["content-type"];
    const contentType = Array.isArray(ctHeader) ? (ctHeader[0] ?? "") : (ctHeader ?? "");

    if (contentType.includes("text/event-stream")) {
      await this.handleSSEStream(res);
    } else if (contentType.includes("application/json")) {
      const text = await readFullStreamText(res);
      if (text.length > 0) {
        const body = JSON.parse(text);
        if (this.messageHandler) this.messageHandler(body as MCPMessage);
      }
    } else {
      res.resume();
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
    if (this.closeHandler) this.closeHandler();
  }

  // --- Private ---

  private performPinnedRequest(
    pinned: PinnedSafeUrl,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal
  ): Promise<http.IncomingMessage> {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("MCP request aborted"));
        return;
      }

      const target = pinned.url;
      const isHttps = target.protocol === "https:";
      const defaultPort = isHttps ? 443 : 80;
      const port = target.port ? Number(target.port) : defaultPort;
      const lookup = pinned.pinnedAddress
        ? createPinnedLookup(pinned.pinnedAddress, pinned.family ?? 4)
        : undefined;

      let settled = false;
      let externalAborted = false;
      let timedOut = false;

      const reqOptions: https.RequestOptions = {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        headers: {
          ...headers,
          "content-length": String(Buffer.byteLength(body, "utf8")),
        },
        ...(lookup ? { lookup } : {}),
        ...(isHttps ? { servername: target.hostname.replace(/^\[|\]$/g, "") } : {}),
      };

      const req = isHttps
        ? https.request(reqOptions, onResponse)
        : http.request(reqOptions, onResponse);

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onExternalAbort);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      function onResponse(res: http.IncomingMessage) {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolve(res);
      }

      const timer = setTimeout(() => {
        timedOut = true;
        req.destroy();
        fail(new Error("MCP HTTP request timeout"));
      }, this.timeout);

      const onExternalAbort = () => {
        externalAborted = true;
        req.destroy();
        fail(new Error("MCP request aborted"));
      };
      signal?.addEventListener("abort", onExternalAbort, { once: true });

      req.on("error", (err) => {
        if (externalAborted) return fail(new Error("MCP request aborted"));
        if (timedOut) return fail(new Error("MCP HTTP request timeout"));
        fail(err);
      });

      req.write(body);
      req.end();
    });
  }

  private async handleSSEStream(res: http.IncomingMessage): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      for await (const chunk of res) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Uint8Array);
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(":")) continue;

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
    }
  }
}

async function readFullStreamText(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readLimitedStreamBody(res: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        res.destroy();
        break;
      }
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      total += slice.byteLength;
      if (buf.byteLength > remaining) {
        res.destroy();
        break;
      }
    }
  } catch {
    // ignore truncated stream errors
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sanitizeErrorDetail(value: string): string {
  return value
    .replace(/bearer\s+[a-z0-9._~+\/-]+/gi, "Bearer [REDACTED]")
    .replace(/(["']?(?:api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1[REDACTED]");
}
