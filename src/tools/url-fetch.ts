import type { ToolResult } from "../types.js";
import { toolError, toolSuccess } from "./error-utils.js";
import { appendGuardAudit, checkUrlFetchPolicy, redactText } from "../guard.js";
import { guardConfigFromEnv, type GuardConfig } from "../config.js";
import * as http from "node:http";
import * as https from "node:https";
import axios from "axios";
import {
  createPinnedLookup,
  resolveSafeHttpUrl,
  type DnsLookupFn,
} from "../utils/ssrf-guard.js";

const MAX_BODY_CHARS = 200_000;
const MAX_BODY_BYTES = MAX_BODY_CHARS * 4;

export { urlFetchTool } from "./manifest.js";

export async function runUrlFetch(args: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_seconds?: number;
  follow_redirects?: boolean;
}, deps: { lookupFn?: DnsLookupFn } = {}): Promise<ToolResult> {
  const rawUrl = String(args.url ?? "").trim();
  if (!rawUrl) {
    return toolError("URL_FETCH_MISSING_URL", "url is required");
  }

  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return toolError("URL_FETCH_INVALID_URL", `invalid url: ${rawUrl}`);
  }

  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return toolError("URL_FETCH_UNSUPPORTED_PROTOCOL", `unsupported protocol: ${target.protocol}`);
  }

  const guard = guardConfigFromEnv();
  const decision = await checkUrlFetchPolicy(target, guard, process.env, deps.lookupFn);
  if (!decision.allowed) {
    await appendGuardAudit(guard, {
      tool: "url_fetch",
      action: "deny",
      category: decision.category,
      target: target.toString(),
      reason: decision.reason,
    });
    return toolError("URL_FETCH_GUARD_BLOCKED", decision.reason ?? "guard denied url_fetch");
  }

  let method = String(args.method ?? "GET").trim().toUpperCase();
  const supportedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
  if (!supportedMethods.has(method)) {
    return toolError("URL_FETCH_UNSUPPORTED_METHOD", `unsupported method: ${method}`);
  }

  const timeoutSeconds = Math.max(1, Math.min(120, Number(args.timeout_seconds ?? 30)));
  // guard 开启跟随时：默认跟随。仅当调用方显式 false 且未触发自动重试时才 manual。
  const guardAllowsFollow = Boolean(guard.network.url_fetch.follow_redirects);
  const followRedirects =
    args.follow_redirects === undefined
      ? guardAllowsFollow
      : Boolean(args.follow_redirects) && guardAllowsFollow;

  let headers = sanitizeHeaders(args.headers ?? {});
  let body = args.body !== undefined ? String(args.body) : undefined;

  let response: Response;
  try {
    const signal = AbortSignal.timeout(timeoutSeconds * 1000);
    let current = target;
    for (let hop = 0; ; hop++) {
      try {
        response = await requestPinned(current, { method, headers, body, signal }, guard, deps.lookupFn);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (hop > 0 && message.includes("SSRF_BLOCKED")) {
          return toolError("URL_FETCH_REDIRECT_BLOCKED", message);
        }
        throw err;
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!followRedirects || !location || hop >= 5) {
        return toolError("URL_FETCH_REDIRECT_BLOCKED", "redirect disabled, missing Location, or redirect limit exceeded");
      }
      const next = new URL(location, current);
      const nextDecision = await checkUrlFetchPolicy(next, guard, process.env, deps.lookupFn);
      if (!nextDecision.allowed) return toolError("URL_FETCH_REDIRECT_BLOCKED", nextDecision.reason ?? "redirect target denied");
      if (response.status === 303 || ([301, 302].includes(response.status) && method === "POST")) {
        method = "GET"; body = undefined;
      }
      if (next.origin !== current.origin) {
        headers = stripRedirectSensitiveHeaders(headers);
      }
      if (method !== "GET" && next.origin !== current.origin) {
        return toolError("URL_FETCH_REDIRECT_BLOCKED", "cross-origin write redirect requires a new explicit request");
      }
      current = next;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendGuardAudit(guard, {
      tool: "url_fetch",
      action: "allow",
      category: "network",
      target: target.toString(),
      reason: message,
    });
    return toolError("URL_FETCH_REQUEST_FAILED", message);
  }

  const contentType = response.headers.get("content-type") ?? "";
  let text = "";
  try {
    const textual = /^text\/|json|xml|javascript|yaml|html/i.test(contentType);
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    if (reader) {
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BODY_BYTES) {
            await reader.cancel();
            return toolError("URL_FETCH_BODY_TOO_LARGE", `response exceeds ${MAX_BODY_BYTES} bytes`);
          }
          if (textual) text += decoder.decode(chunk.value, { stream: true });
        }
      } finally { reader.releaseLock(); }
    }
    if (textual) text += decoder.decode();
    else text = `[binary response omitted] bytes=${bytes} content-type=${contentType}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return toolError("URL_FETCH_READ_FAILED", message);
  }

  if (text.length > MAX_BODY_CHARS) {
    text = text.slice(0, MAX_BODY_CHARS) + `\n... [truncated at ${MAX_BODY_CHARS} chars]`;
  }

  text = redactText(text, guard);

  if (!response.ok) {
    await appendGuardAudit(guard, {
      tool: "url_fetch",
      action: "allow",
      category: "network",
      target: target.toString(),
      status: response.status,
      reason: `http status ${response.status}`,
    });
    return toolError(
      "URL_FETCH_HTTP_ERROR",
      `status=${response.status} ${response.statusText}\n${text}`
    );
  }

  await appendGuardAudit(guard, {
    tool: "url_fetch",
    action: "allow",
    category: "network",
    target: target.toString(),
    status: response.status,
  });

  return toolSuccess(
    [
      `status=${response.status}`,
      `content-type=${contentType || "unknown"}`,
      "",
      text,
    ].join("\n")
  );
}

async function requestPinned(
  current: URL,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
  guard: GuardConfig,
  lookupFn?: DnsLookupFn,
): Promise<Response> {
  const restrictPrivate = guard.enabled && guard.network.url_fetch.deny_private_ips;
  const pinned = await resolveSafeHttpUrl(current.toString(), {
    allowLoopback: !restrictPrivate,
    allowPrivateNetwork: !restrictPrivate,
    lookupFn,
  });
  const lookup = pinned.pinnedAddress
    ? createPinnedLookup(pinned.pinnedAddress, pinned.family ?? 4)
    : undefined;
  const isHttps = pinned.url.protocol === "https:";
  const httpAgent = !isHttps && lookup ? new http.Agent({ lookup }) : undefined;
  const httpsAgent = isHttps && lookup
    ? new https.Agent({ lookup, servername: pinned.url.hostname })
    : undefined;
  try {
    const response = await axios.request({
      url: pinned.url.toString(),
      method: init.method,
      headers: { ...init.headers },
      data: init.body,
      signal: init.signal,
      responseType: "arraybuffer",
      maxRedirects: 0,
      maxContentLength: MAX_BODY_BYTES,
      maxBodyLength: MAX_BODY_BYTES,
      proxy: false,
      validateStatus: () => true,
      ...(httpAgent ? { httpAgent } : {}),
      ...(httpsAgent ? { httpsAgent } : {}),
    });
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value));
    }
    const nullBody = [204, 205, 304].includes(response.status);
    return new Response(nullBody ? null : Buffer.from(response.data ?? ""), {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  } finally {
    httpAgent?.destroy();
    httpsAgent?.destroy();
  }
}

const BASE_SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);
const REDIRECT_SENSITIVE_HEADERS = new Set([
  ...BASE_SENSITIVE_HEADERS,
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-csrf-token",
]);

function filterHeaders(
  input: Record<string, string>,
  forbidden: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    const normalized = key.trim();
    if (!normalized || forbidden.has(normalized.toLowerCase())) continue;
    out[normalized] = String(value);
  }
  return out;
}

function sanitizeHeaders(input: Record<string, string>): Record<string, string> {
  return filterHeaders(input, BASE_SENSITIVE_HEADERS);
}

function stripRedirectSensitiveHeaders(input: Record<string, string>): Record<string, string> {
  return filterHeaders(input, REDIRECT_SENSITIVE_HEADERS);
}
