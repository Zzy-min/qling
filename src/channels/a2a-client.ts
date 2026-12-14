// ============================================================
// 轻灵 - A2A v1.0.0 远端对等端发现与任务客户端（domain 层）
// 基于 resolveSafeHttpUrl() DNS 固定与 3xx 重定向阻断，支持 AgentCard JWS 验签与 tasks/send 联邦派发。
// ============================================================

import * as http from "node:http";
import * as https from "node:https";
import type { LookupFunction } from "node:net";
import {
  resolveSafeHttpUrl,
  type DnsLookupFn,
  type PinnedSafeUrl,
} from "../utils/ssrf-guard.js";
import {
  verifyAgentCardJws,
  type A2AAgentCard,
  type VerifyA2AJwsOptions,
} from "./a2a-agent-card.js";

export interface A2AClientSecurityOptions {
  signal?: AbortSignal;
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  resolveDns?: boolean;
  lookupFn?: DnsLookupFn;
  timeoutMs?: number;
  bearerToken?: string;
  verifyJws?: VerifyA2AJwsOptions;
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
    if (opts.all) {
      cb(null, [{ address: pinnedAddress, family }]);
    } else {
      cb(null, pinnedAddress, family);
    }
  }) as LookupFunction;
}

async function performPinnedHttpRequest(
  pinned: PinnedSafeUrl,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const isHttps = pinned.url.protocol === "https:";
  const transport = isHttps ? https : http;
  const port = pinned.url.port ? Number(pinned.url.port) : isHttps ? 443 : 80;
  const reqPath = `${pinned.url.pathname}${pinned.url.search}` || "/";
  const lookup = pinned.pinnedAddress
    ? createPinnedLookup(pinned.pinnedAddress, pinned.family ?? 4)
    : undefined;

  const cleanHostname = pinned.url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: cleanHostname,
        port,
        path: reqPath,
        method,
        headers,
        ...(lookup ? { lookup } : {}),
        timeout: timeoutMs,
        signal,
        ...(isHttps ? { servername: cleanHostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 1024 * 1024;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error("A2A response exceeded 1MB limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`A2A HTTP timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function joinUrlPath(baseUrl: string, suffix: string): string {
  const parsed = new URL(baseUrl);
  const cleanBase = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${cleanBase}${suffix}`;
  parsed.search = "";
  return parsed.toString();
}

export async function discoverA2APeer(
  baseUrl: string,
  options: A2AClientSecurityOptions = {}
): Promise<{ card: A2AAgentCard; signature?: string; verified: boolean }> {
  const targetUrl = joinUrlPath(baseUrl, "/.well-known/agent-card.json");
  const pinned = await resolveSafeHttpUrl(targetUrl, {
    allowLoopback: options.allowLoopback === true,
    allowPrivateNetwork: options.allowPrivateNetwork === true,
    resolveDns: options.resolveDns,
    lookupFn: options.lookupFn,
  });

  const res = await performPinnedHttpRequest(
    pinned,
    "GET",
    { accept: "application/json" },
    undefined,
    options.timeoutMs ?? 10_000, options.signal
  );

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`A2A HTTP redirect blocked (${res.status})`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`A2A discovery HTTP ${res.status}`);
  }

  const card = JSON.parse(res.text) as A2AAgentCard;
  const sigHeader = res.headers["x-a2a-signature"];
  const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

  if (options.verifyJws) {
    if (!signature) {
      throw new Error("A2A AgentCard JWS verification failed: missing X-A2A-Signature header");
    }
    const verdict = verifyAgentCardJws(signature, options.verifyJws);
    if (!verdict.valid || !verdict.card) {
      throw new Error(`A2A AgentCard JWS verification failed: ${verdict.reason ?? "invalid"}`);
    }
    return { card: verdict.card, signature, verified: true };
  }

  return { card, ...(signature ? { signature } : {}), verified: false };
}

export async function sendA2ATask(
  baseUrl: string,
  input: { text: string; sessionId?: string; rpcId?: string | number },
  options: A2AClientSecurityOptions = {}
): Promise<{ id: string; sessionId?: string; status: { state: string; timestamp?: string } }> {
  const targetUrl = joinUrlPath(baseUrl, "/a2a/tasks/send");
  const pinned = await resolveSafeHttpUrl(targetUrl, {
    allowLoopback: options.allowLoopback === true,
    allowPrivateNetwork: options.allowPrivateNetwork === true,
    resolveDns: options.resolveDns,
    lookupFn: options.lookupFn,
  });

  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: input.rpcId ?? `a2a-${Date.now()}`,
    method: "tasks/send",
    params: {
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      message: {
        role: "user",
        parts: [{ type: "text", text: input.text }],
      },
    },
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...(options.bearerToken ? { authorization: `Bearer ${options.bearerToken}` } : {}),
  };

  const res = await performPinnedHttpRequest(
    pinned,
    "POST",
    headers,
    payload,
    options.timeoutMs ?? 15_000, options.signal
  );

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`A2A HTTP redirect blocked (${res.status})`);
  }

  let parsed: {
    result?: { id: string; sessionId?: string; status: { state: string; timestamp?: string } };
    error?: { code?: number; message?: string };
  } = {};
  try {
    parsed = JSON.parse(res.text || "{}");
  } catch {
    // ignore json parse failure on non-2xx
  }

  if (res.status < 200 || res.status >= 300 || parsed.error || !parsed.result) {
    const errMsg = parsed.error?.message || `HTTP ${res.status}`;
    throw new Error(`A2A tasks/send failed (${res.status}): ${errMsg}`);
  }

  return parsed.result;
}
