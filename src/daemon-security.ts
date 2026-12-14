import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isIP } from "node:net";
import type * as http from "node:http";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_BODY_LIMIT = 1024 * 1024;
export const DAEMON_TOKEN_FILE = "daemon.token";

export class DaemonHttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = "DaemonHttpError";
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" ||
    (isIP(normalized) === 4 && normalized.split(".")[0] === "127");
}

export function resolveDaemonBinding(env: NodeJS.ProcessEnv = process.env): {
  host: string;
  authEnabled: boolean;
} {
  const host = env.QLING_DAEMON_HOST?.trim() || DEFAULT_DAEMON_HOST;
  const loopback = isLoopbackHost(host);
  const authEnabled = String(env.QLING_DAEMON_AUTH ?? "on").trim().toLowerCase() !== "off";
  if (!loopback && env.QLING_DAEMON_ALLOW_REMOTE !== "1") {
    throw new Error("remote daemon binding requires QLING_DAEMON_ALLOW_REMOTE=1");
  }
  if (!loopback && !authEnabled) {
    throw new Error("remote daemon binding requires bearer authentication");
  }
  return { host, authEnabled };
}

export function resolveDaemonBodyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.QLING_DAEMON_MAX_BODY_BYTES);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_DAEMON_BODY_LIMIT;
}

export function daemonTokenPath(stateDir = process.env.QLING_FILE_STATE_DIR || path.join(os.homedir(), ".qling")): string {
  return path.join(stateDir, DAEMON_TOKEN_FILE);
}

export async function getOrCreateDaemonToken(stateDir: string): Promise<string> {
  await fsp.mkdir(stateDir, { recursive: true });
  const tokenPath = daemonTokenPath(stateDir);
  const existing = await readValidToken(tokenPath);
  if (existing) {
    await fsp.chmod(tokenPath, 0o600).catch(() => undefined);
    return existing;
  }

  const token = randomBytes(32).toString("hex");
  const tmpPath = `${tokenPath}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o600);
    await handle.writeFile(`${token}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle?.close();
  }
  try {
    await fsp.link(tmpPath, tokenPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    // Existing file: if corrupt/0-byte, atomically replace it via rename so daemon doesn't deadlock.
    const check = await readValidToken(tokenPath);
    if (!check) {
      await fsp.rename(tmpPath, tokenPath);
    }
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
  }
  const persisted = await readValidToken(tokenPath);
  if (!persisted) throw new Error("daemon bearer token could not be initialized");
  await fsp.chmod(tokenPath, 0o600).catch(() => undefined);
  return persisted;
}

export function readDaemonTokenSync(stateDir?: string): string | null {
  try {
    const token = fs.readFileSync(daemonTokenPath(stateDir), "utf8").trim();
    return /^[a-f0-9]{64}$/i.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function daemonAuthHeaders(stateDir?: string): Record<string, string> {
  const token = readDaemonTokenSync(stateDir);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function isDaemonRequestAuthorized(req: http.IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken || !expectedToken.trim()) return false;
  const header = req.headers.authorization ?? "";
  const supplied = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? "";
  const expectedHash = createHash("sha256").update(expectedToken).digest();
  const suppliedHash = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash) && supplied.length === expectedToken.length;
}

export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = DEFAULT_DAEMON_BODY_LIMIT
): Promise<any> {
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.resume();
    throw new DaemonHttpError("request body too large", 413, "DAEMON_BODY_TOO_LARGE");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.byteLength;
    if (total > maxBytes) {
      req.resume();
      throw new DaemonHttpError("request body too large", 413, "DAEMON_BODY_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be a JSON object");
    }
    return parsed;
  } catch (error) {
    throw new DaemonHttpError(
      error instanceof Error ? `invalid JSON: ${error.message}` : "invalid JSON",
      400,
      "DAEMON_INVALID_JSON"
    );
  }
}

async function readValidToken(tokenPath: string): Promise<string | null> {
  try {
    const token = (await fsp.readFile(tokenPath, "utf8")).trim();
    return /^[a-f0-9]{64}$/i.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function isAllowedLoopbackOrigin(
  origin: string | undefined,
  expectedPort?: number
): boolean {
  if (!origin) return true;
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!isLoopbackHost(parsed.hostname)) return false;
  if (expectedPort !== undefined) {
    const portNum = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return portNum === expectedPort;
  }
  return true;
}

export function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  if (/[\s/?#@\\]/.test(hostHeader)) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  return isLoopbackHost(parsed.hostname);
}

export function hasUntrustedProxyHeaders(headers: http.IncomingHttpHeaders): boolean {
  const proxyKeys = ["x-forwarded-host", "x-forwarded-for", "x-forwarded-proto", "forwarded"] as const;
  return proxyKeys.some((key) => {
    const val = headers[key];
    if (Array.isArray(val)) return val.some((item) => String(item).trim().length > 0);
    return typeof val === "string" && val.trim().length > 0;
  });
}

export interface GatewayChallengeNonce {
  nonce: string;
  expiresAt: number;
}

export interface GatewayChallenge extends GatewayChallengeNonce {
  signature: string;
}

/** 客户端使用共享 bearerToken 对服务端颁发的 nonce 签名 */
export function signGatewayChallenge(
  challenge: GatewayChallengeNonce,
  secret: string
): GatewayChallenge {
  const signature = createHmac("sha256", secret)
    .update(`${challenge.nonce}:${challenge.expiresAt}`, "utf8")
    .digest("hex");
  return { ...challenge, signature };
}

/** 服务端安全颁发未签名 nonce（严禁在响应中携带 signature） */
export function issueGatewayChallenge(ttlMs = 60_000, nowMs = Date.now()): GatewayChallengeNonce {
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = nowMs + Math.max(1000, Math.floor(ttlMs));
  return { nonce, expiresAt };
}

/** 向后兼容测试/本地客户端一步生成签名挑战的辅助函数 */
export function createGatewayChallenge(secret: string, ttlMs = 60_000): GatewayChallenge {
  return signGatewayChallenge(issueGatewayChallenge(ttlMs), secret);
}

/** 服务端单次消费挑战台账，彻底封堵 ttlMs 内的重放攻击 */
export class GatewayChallengeStore {
  private readonly issued = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
  }

  private prune(nowMs: number): void {
    for (const [nonce, expiresAt] of this.issued.entries()) {
      if (expiresAt < nowMs) this.issued.delete(nonce);
    }
    while (this.issued.size > this.maxEntries) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
  }

  issue(ttlMs = 60_000, nowMs = Date.now()): GatewayChallengeNonce {
    this.prune(nowMs);
    const challenge = issueGatewayChallenge(ttlMs, nowMs);
    this.issued.set(challenge.nonce, challenge.expiresAt);
    return challenge;
  }

  consumeAndVerify(
    input: { nonce: string; expiresAt: number; signature: string },
    secret: string,
    nowMs = Date.now()
  ): boolean {
    this.prune(nowMs);
    const recordedExpiry = this.issued.get(input.nonce);
    if (recordedExpiry === undefined || recordedExpiry !== input.expiresAt) {
      return false;
    }
    this.issued.delete(input.nonce);
    return verifyGatewayChallengeResponse(input, secret, nowMs);
  }
}

export function verifyGatewayChallengeResponse(
  input: { nonce: string; expiresAt: number; signature: string },
  secret: string,
  nowMs = Date.now()
): boolean {
  if (!input.nonce || !Number.isFinite(input.expiresAt) || input.expiresAt < nowMs) {
    return false;
  }
  const sig = String(input.signature ?? "");
  if (!/^[0-9a-f]{64}$/i.test(sig)) {
    return false;
  }
  const expected = createHmac("sha256", secret)
    .update(`${input.nonce}:${input.expiresAt}`, "utf8")
    .digest();
  const provided = Buffer.from(sig, "hex");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
