import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import {
  appendGuardAudit,
  checkUrlFetchPolicy,
  resolveNetworkGuardMode,
  type GuardCategory,
} from "../guard.js";
import { guardConfigFromEnv } from "../config.js";
import {
  createPinnedLookup,
  resolveSafeHttpUrl,
  type DnsLookupFn,
  type PinnedSafeUrl,
} from "../utils/ssrf-guard.js";

export type BrowserProxyRequestKind = "http" | "connect";

export interface BrowserProxyDecision {
  allowed: boolean;
  reason?: string;
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
}

export interface BrowserProxyHandle {
  readonly proxyUrl: string;
  readonly port: number;
  stop(): Promise<void>;
}

export interface PinnedBrowserProxyOptions {
  authorize?: (url: URL, kind: BrowserProxyRequestKind) => Promise<BrowserProxyDecision>;
  lookupFn?: DnsLookupFn;
  connectFn?: (options: { host: string; port: number; family?: number }) => net.Socket;
  upstreamTimeoutMs?: number;
}

function parseConnectTarget(raw: string): URL {
  const authority = String(raw ?? "").trim();
  let hostname = "";
  let portRaw = "";
  if (authority.startsWith("[")) {
    const match = /^\[([0-9A-Fa-f:.]+)\]:(\d+)$/.exec(authority);
    if (match) {
      hostname = match[1];
      portRaw = match[2];
    }
  } else {
    const match = /^([^\s:\/@]+):(\d+)$/.exec(authority);
    if (match) {
      hostname = match[1];
      portRaw = match[2];
    }
  }
  const port = Number(portRaw);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`BROWSER_PROXY_INVALID_CONNECT: invalid authority "${authority}"`);
  }
  const host = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return new URL(`https://${host}:${port}/`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loopback-only HTTP/CONNECT proxy that pins the address validated for every hop.
 * HTTPS remains end-to-end encrypted: CONNECT tunnels TCP after connecting to the
 * validated IP, while Chromium performs TLS with the original hostname/SNI.
 */
export class PinnedBrowserProxy implements BrowserProxyHandle {
  private server: http.Server | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly options: PinnedBrowserProxyOptions = {}) {}

  get port(): number {
    const address = this.server?.address();
    if (!address || typeof address === "string") throw new Error("BROWSER_PROXY_NOT_STARTED");
    return address.port;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<BrowserProxyHandle> {
    if (this.server) return this;
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(502);
          res.end("Bad Gateway");
        } else {
          res.destroy();
        }
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.on("connect", (req, socket, head) => {
      const netSocket = socket as net.Socket;
      void this.handleConnect(req, netSocket, head).catch(() => {
        netSocket.destroy();
      });
    });
    server.on("connection", (socket) => this.track(socket));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = null;
      server.close();
      throw error;
    }
    server.unref();
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private track<T extends net.Socket>(socket: T): T {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    return socket;
  }

  private async resolvePinned(rawUrl: string, kind: BrowserProxyRequestKind): Promise<PinnedSafeUrl> {
    const url = new URL(rawUrl);
    const decision = this.options.authorize
      ? await this.options.authorize(url, kind)
      : { allowed: true };
    if (!decision.allowed) {
      throw new Error(decision.reason ?? "BROWSER_PROXY_DENIED");
    }
    const pinned = await resolveSafeHttpUrl(url.toString(), {
      allowLoopback: decision.allowLoopback === true,
      allowPrivateNetwork: decision.allowPrivateNetwork === true,
      lookupFn: this.options.lookupFn,
    });
    if (!pinned.pinnedAddress) throw new Error("BROWSER_PROXY_PIN_REQUIRED");
    return pinned;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.once("error", () => res.destroy());
    try {
      const rawTarget = req.url ?? "";
      const target = new URL(rawTarget);
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error(`BROWSER_PROXY_INVALID_TARGET: unsupported protocol ${target.protocol}`);
      }
      if (req.headers.upgrade) {
        res.writeHead(501, { connection: "close" });
        res.end();
        return;
      }
      const pinned = await this.resolvePinned(target.toString(), "http");
      const isHttps = pinned.url.protocol === "https:";
      const hostname = pinned.url.hostname.replace(/^\[|\]$/g, "");
      const headers: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (
          value === undefined ||
          lower.startsWith("proxy-") ||
          ["host", "connection", "keep-alive", "transfer-encoding", "upgrade"].includes(lower)
        ) {
          continue;
        }
        headers[lower] = value;
      }
      headers.host = pinned.url.host;

      const upstream = (isHttps ? https : http).request({
        protocol: pinned.url.protocol,
        hostname,
        port: pinned.url.port ? Number(pinned.url.port) : isHttps ? 443 : 80,
        path: `${pinned.url.pathname}${pinned.url.search}`,
        method: req.method,
        headers,
        agent: false,
        lookup: createPinnedLookup(pinned.pinnedAddress!, pinned.family ?? 4),
        ...(isHttps ? { servername: hostname } : {}),
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
        upstreamRes.on("error", () => res.destroy());
      });
      upstream.on("socket", (socket) => this.track(socket));
      upstream.setTimeout(this.options.upstreamTimeoutMs ?? 30_000, () => {
        upstream.destroy(new Error("BROWSER_PROXY_UPSTREAM_TIMEOUT"));
      });
      upstream.on("error", (error) => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        if (!res.writableEnded) res.end(errorMessage(error));
      });
      req.on("aborted", () => upstream.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch (error) {
      if (!res.headersSent) res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      if (!res.writableEnded) res.end(errorMessage(error));
    }
  }

  private async handleConnect(
    req: http.IncomingMessage,
    client: net.Socket,
    head: Buffer,
  ): Promise<void> {
    this.track(client);
    let upstream: net.Socket | null = null;
    let clientUnavailable = false;
    const markUnavailable = () => {
      clientUnavailable = true;
      upstream?.destroy();
    };
    const closeBoth = () => {
      clientUnavailable = true;
      client.destroy();
      upstream?.destroy();
    };
    client.on("error", closeBoth);
    client.once("end", markUnavailable);
    client.once("close", markUnavailable);
    try {
      const target = parseConnectTarget(req.url ?? "");
      const pinned = await this.resolvePinned(target.toString(), "connect");
      if (clientUnavailable || client.destroyed || !client.writable) return;
      const port = pinned.url.port ? Number(pinned.url.port) : 443;
      const connect = this.options.connectFn ?? ((options) => net.connect(options));
      upstream = this.track(connect({
        host: pinned.pinnedAddress!,
        port,
        family: pinned.family,
      }));
      await new Promise<void>((resolve, reject) => {
        const socket = upstream!;
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("BROWSER_PROXY_CONNECT_TIMEOUT"));
        }, this.options.upstreamTimeoutMs ?? 30_000);
        const onConnect = () => {
          cleanup();
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          clearTimeout(timer);
          socket.off("connect", onConnect);
          socket.off("error", onError);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
      if (clientUnavailable || client.destroyed || !client.writable) {
        upstream.destroy();
        return;
      }

      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.on("error", closeBoth);
      upstream.once("close", () => client.destroy());
      client.pipe(upstream).pipe(client);
    } catch (error) {
      upstream?.destroy();
      if (client.writable) {
        client.end(
          "HTTP/1.1 403 Forbidden\r\n" +
          "Connection: close\r\n" +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          `X-Browser-Proxy-Error: ${errorMessage(error).replace(/[\r\n]+/g, " ").slice(0, 300)}\r\n` +
          "Content-Length: 0\r\n\r\n",
        );
      } else {
        client.destroy();
      }
    }
  }
}

/**
 * Authorize a browser URL with the current workspace guard. CONNECT intentionally
 * checks only network mode/origin-independent controls: full HTTPS paths are
 * authorized by CDP/route/webRequest before Chromium continues the request.
 */
export async function authorizeBrowserUrl(
  rawUrl: string,
  toolName: string,
  kind: BrowserProxyRequestKind = "http",
  lookupFn?: DnsLookupFn,
): Promise<BrowserProxyDecision> {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? "").trim());
  } catch {
    return { allowed: false, reason: "BROWSER_PROXY_INVALID_URL" };
  }

  const deny = async (reason: string, category: GuardCategory = "network"): Promise<BrowserProxyDecision> => {
    const guard = guardConfigFromEnv();
    await appendGuardAudit(guard, {
      tool: toolName,
      action: "deny",
      category,
      target: url.toString(),
      reason,
    });
    return { allowed: false, reason };
  };

  if (kind === "http" && ["about:", "data:", "blob:"].includes(url.protocol)) {
    return { allowed: true, allowLoopback: true, allowPrivateNetwork: true };
  }
  if (kind === "connect" ? url.protocol !== "https:" : !["http:", "https:"].includes(url.protocol)) {
    return deny(`BROWSER_PROXY_UNSUPPORTED_PROTOCOL: ${url.protocol}`);
  }

  const guard = guardConfigFromEnv();
  const restrictPrivate = guard.enabled && guard.network.url_fetch.deny_private_ips;
  if (kind === "connect") {
    if (guard.enabled && resolveNetworkGuardMode() === "deny") {
      return deny("network mode=deny: all outbound browser connections blocked");
    }
  } else {
    const decision = await checkUrlFetchPolicy(url, guard, process.env, lookupFn);
    if (!decision.allowed) return deny(decision.reason ?? "browser URL denied", decision.category);
  }

  return {
    allowed: true,
    allowLoopback: !restrictPrivate,
    allowPrivateNetwork: !restrictPrivate,
  };
}

export async function startGuardedBrowserProxy(
  toolName: string,
  deps: { lookupFn?: DnsLookupFn; upstreamTimeoutMs?: number } = {},
): Promise<PinnedBrowserProxy> {
  const proxy = new PinnedBrowserProxy({
    lookupFn: deps.lookupFn,
    upstreamTimeoutMs: deps.upstreamTimeoutMs,
    authorize: (url, kind) => authorizeBrowserUrl(url.toString(), toolName, kind, deps.lookupFn),
  });
  await proxy.start();
  return proxy;
}
