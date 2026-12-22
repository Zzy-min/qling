// ============================================================
// 轻灵 - 零凭证出站代理网关（Zero-Credential Egress Proxy, core-services 层）
// 沙箱内不持有真实 API Key，由宿主机侧代理校验白名单、SSRF、KillSwitch 后按域名注入凭据。
// ============================================================

import * as http from "node:http";
import * as https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Transform } from "node:stream";
import { resolveSafeHttpUrl, type DnsLookupFn } from "../utils/ssrf-guard.js";
import type { KillSwitchController } from "./kill-switch.js";

export interface EgressCredentialRule {
  hostPattern: string;
  headers: Record<string, string>;
}

export interface EgressAuditRecord {
  timestamp: string;
  method: string;
  host: string;
  path: string;
  status: number;
  credentialInjected: boolean;
  blockedReason?: string;
}

export interface ZeroCredentialEgressProxyOptions {
  allowlistHosts: string[];
  credentials?: EgressCredentialRule[];
  killSwitch?: KillSwitchController;
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  lookupFn?: DnsLookupFn;
  maxAuditEntries?: number;
  maxRequestBodyBytes?: number;
  maxResponseBytes?: number;
  upstreamTimeoutMs?: number;
}

function matchHostPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const pat = pattern.trim().toLowerCase();
  if (!pat) return false;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pat;
}

function createPinnedLookup(pinnedAddress: string, family: 4 | 6): LookupFunction {
  return ((_hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    const opts =
      typeof optionsOrCb === "object" && optionsOrCb !== null
        ? (optionsOrCb as { all?: boolean })
        : {};
    const cb = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as (
      err: NodeJS.ErrnoException | null,
      address: unknown,
      family?: number
    ) => void;
    if (opts.all) cb(null, [{ address: pinnedAddress, family }]);
    else cb(null, pinnedAddress, family);
  }) as LookupFunction;
}

export class ZeroCredentialEgressProxy {
  private server: http.Server | null = null;
  private auditLog: EgressAuditRecord[] = [];
  private readonly maxAuditEntries: number;

  constructor(private readonly options: ZeroCredentialEgressProxyOptions) {
    this.maxAuditEntries = Math.max(10, options.maxAuditEntries ?? 500);
  }

  async start(): Promise<{ host: "127.0.0.1"; port: number; proxyUrl: string }> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === "object") {
        return {
          host: "127.0.0.1",
          port: addr.port,
          proxyUrl: `http://127.0.0.1:${addr.port}`,
        };
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJsonError(
            res,
            500,
            "INTERNAL_ERROR",
            err instanceof Error ? err.message : "Proxy request failed",
          );
        } else {
          res.destroy();
        }
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();

    const addr = server.address();
    if (!addr || typeof addr !== "object") {
      throw new Error("Failed to resolve egress proxy listening port");
    }
    return {
      host: "127.0.0.1",
      port: addr.port,
      proxyUrl: `http://127.0.0.1:${addr.port}`,
    };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getAuditLog(): EgressAuditRecord[] {
    return [...this.auditLog];
  }

  private recordAudit(entry: EgressAuditRecord): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries);
    }
  }

  private sendJsonError(res: http.ServerResponse, status: number, code: string, message: string): void {
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: code, message }));
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const rawTarget = req.url ?? "";
    const timestamp = new Date().toISOString();

    if (this.options.killSwitch?.isActive()) {
      this.recordAudit({
        timestamp,
        method,
        host: "",
        path: rawTarget,
        status: 503,
        credentialInjected: false,
        blockedReason: "KILL_SWITCH_ACTIVE",
      });
      this.sendJsonError(res, 503, "KILL_SWITCH_ACTIVE", "Egress blocked: kill switch engaged");
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawTarget);
    } catch {
      this.recordAudit({
        timestamp,
        method,
        host: "",
        path: rawTarget,
        status: 400,
        credentialInjected: false,
        blockedReason: "INVALID_PROXY_TARGET",
      });
      this.sendJsonError(res, 400, "INVALID_PROXY_TARGET", "Proxy target must be an absolute http(s) URL");
      return;
    }

    const hostname = parsedUrl.hostname.toLowerCase();
    const allowlisted = this.options.allowlistHosts.some((p) => matchHostPattern(hostname, p));
    if (!allowlisted) {
      this.recordAudit({
        timestamp,
        method,
        host: hostname,
        path: parsedUrl.pathname,
        status: 403,
        credentialInjected: false,
        blockedReason: "EGRESS_HOST_BLOCKED",
      });
      this.sendJsonError(res, 403, "EGRESS_HOST_BLOCKED", `Host "${hostname}" is not in egress allowlist`);
      return;
    }

    let pinned;
    try {
      pinned = await resolveSafeHttpUrl(parsedUrl.toString(), {
        allowLoopback: this.options.allowLoopback,
        allowPrivateNetwork: this.options.allowPrivateNetwork,
        lookupFn: this.options.lookupFn,
      });
    } catch (err) {
      this.recordAudit({
        timestamp,
        method,
        host: hostname,
        path: parsedUrl.pathname,
        status: 403,
        credentialInjected: false,
        blockedReason: "SSRF_BLOCKED",
      });
      this.sendJsonError(res, 403, "SSRF_BLOCKED", err instanceof Error ? err.message : String(err));
      return;
    }

    const maxBodyBytes = this.options.maxRequestBodyBytes ?? 10 * 1024 * 1024;
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      req.resume();
      this.sendJsonError(res, 413, "BODY_TOO_LARGE", `Request body exceeds ${maxBodyBytes} bytes`);
      return;
    }

    const bodyChunks: Buffer[] = [];
    let bodyBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
      bodyBytes += buf.byteLength;
      if (bodyBytes > maxBodyBytes) {
        req.resume();
        this.sendJsonError(res, 413, "BODY_TOO_LARGE", `Request body exceeds ${maxBodyBytes} bytes`);
        return;
      }
      bodyChunks.push(buf);
    }
    const reqBody = Buffer.concat(bodyChunks);

    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower.startsWith("proxy-") || lower === "host" || lower === "connection") continue;
      if (typeof v === "string") outHeaders[lower] = v;
      else if (Array.isArray(v)) outHeaders[lower] = v.join(", ");
    }

    let credentialInjected = false;
    for (const rule of this.options.credentials ?? []) {
      if (matchHostPattern(hostname, rule.hostPattern)) {
        for (const [hk, hv] of Object.entries(rule.headers)) {
          outHeaders[hk.toLowerCase()] = hv;
        }
        credentialInjected = true;
      }
    }
    outHeaders["content-length"] = String(reqBody.byteLength);

    const isHttps = pinned.url.protocol === "https:";
    const cleanHost = pinned.url.hostname.replace(/^\[|\]$/g, "");
    if (!pinned.pinnedAddress && isIP(cleanHost) === 0) {
      this.recordAudit({
        timestamp,
        method,
        host: hostname,
        path: parsedUrl.pathname,
        status: 403,
        credentialInjected,
        blockedReason: "DNS_PIN_REQUIRED",
      });
      this.sendJsonError(res, 403, "DNS_PIN_REQUIRED", "Failed to pin upstream DNS address");
      return;
    }
    const port = pinned.url.port ? Number(pinned.url.port) : isHttps ? 443 : 80;
    const lookup = pinned.pinnedAddress
      ? createPinnedLookup(pinned.pinnedAddress, pinned.family ?? 4)
      : undefined;
    const upstreamTimeoutMs = this.options.upstreamTimeoutMs ?? 30_000;
    const maxResponseBytes = Math.max(1024, this.options.maxResponseBytes ?? 16 * 1024 * 1024);

    await new Promise<void>((resolve) => {
      const upstreamReq = (isHttps ? https : http).request(
        {
          protocol: pinned.url.protocol,
          hostname: cleanHost,
          port,
          path: `${pinned.url.pathname}${pinned.url.search}`,
          method,
          headers: outHeaders,
          ...(lookup ? { lookup } : {}),
          ...(isHttps ? { servername: cleanHost } : {}),
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            upstreamRes.destroy();
            this.recordAudit({
              timestamp,
              method,
              host: hostname,
              path: parsedUrl.pathname,
              status: 502,
              credentialInjected,
              blockedReason: "REDIRECT_BLOCKED",
            });
            this.sendJsonError(res, 502, "REDIRECT_BLOCKED", `Upstream redirect (${status}) blocked`);
            resolve();
            return;
          }
          this.recordAudit({
            timestamp,
            method,
            host: hostname,
            path: parsedUrl.pathname,
            status,
            credentialInjected,
          });
          res.writeHead(status, upstreamRes.headers);
          let streamedBytes = 0;
          const limiter = new Transform({
            transform(chunk, _encoding, callback) {
              streamedBytes += chunk.length;
              if (streamedBytes > maxResponseBytes) {
                callback(new Error(`Response exceeded ${maxResponseBytes} bytes`));
                return;
              }
              callback(null, chunk);
            },
          });
          limiter.on("error", () => {
            upstreamRes.destroy();
            res.destroy();
            resolve();
          });
          upstreamRes.pipe(limiter).pipe(res);
          upstreamRes.on("end", () => resolve());
          upstreamRes.on("error", () => {
            res.destroy();
            resolve();
          });
        }
      );

      upstreamReq.setTimeout(upstreamTimeoutMs, () => {
        upstreamReq.destroy(new Error(`Upstream request timed out after ${upstreamTimeoutMs}ms`));
      });

      upstreamReq.on("error", (err) => {
        this.recordAudit({
          timestamp,
          method,
          host: hostname,
          path: parsedUrl.pathname,
          status: 502,
          credentialInjected,
          blockedReason: err.message,
        });
        this.sendJsonError(res, 502, "UPSTREAM_ERROR", err.message);
        resolve();
      });

      if (reqBody.byteLength > 0) upstreamReq.write(reqBody);
      upstreamReq.end();
    });
  }
}
