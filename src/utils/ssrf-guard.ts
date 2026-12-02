// ============================================================
// 轻灵 - SSRF 防护（foundation 层：仅依赖 node:dns 与 node:net）
// 拦截内网 IP、云元数据端点、危险协议及 DNS Rebinding。
// ============================================================

import { promises as dns } from "node:dns";
import { isIP } from "node:net";

export type IpBlockCategory = "loopback" | "link-local" | "private" | "reserved";

export interface IpClassification {
  blocked: boolean;
  category?: IpBlockCategory;
  reason?: string;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export interface SafeHttpUrlOptions {
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  resolveDns?: boolean;
  lookupFn?: DnsLookupFn;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "169.254.169.254",
]);

function normalizeIpLiteral(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx);
  }
  return host;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function classifyIpv4(octets: [number, number, number, number]): IpClassification {
  const [a, b] = octets;
  if (a === 127) {
    return { blocked: true, category: "loopback", reason: "loopback 127.0.0.0/8" };
  }
  if (a === 169 && b === 254) {
    return { blocked: true, category: "link-local", reason: "link-local/metadata 169.254.0.0/16" };
  }
  if (a === 0) {
    return { blocked: true, category: "reserved", reason: "unspecified 0.0.0.0/8" };
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return { blocked: true, category: "reserved", reason: "CGNAT 100.64.0.0/10" };
  }
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  ) {
    return { blocked: true, category: "private", reason: "RFC1918 private network" };
  }
  if (a >= 224) {
    return { blocked: true, category: "reserved", reason: "multicast/reserved IPv4" };
  }
  return { blocked: false };
}

function expandIpv6Hextets(ip: string): number[] | null {
  const mappedIdx = ip.lastIndexOf(":");
  let working = ip;
  if (ip.includes(".") && mappedIdx >= 0) {
    const tail = ip.slice(mappedIdx + 1);
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${ip.slice(0, mappedIdx)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const full = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return null;
  const nums = full.map((h) => (/^[0-9a-f]{1,4}$/i.test(h) ? Number.parseInt(h, 16) : -1));
  if (nums.some((n) => n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isPrivateOrReservedIp(rawIp: string): IpClassification {
  const ip = normalizeIpLiteral(rawIp);
  const family = isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    return octets ? classifyIpv4(octets) : { blocked: true, category: "reserved", reason: "invalid IPv4" };
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(ip);
    if (!hextets) {
      return { blocked: true, category: "reserved", reason: "invalid IPv6" };
    }
    const isAllZeroPrefix =
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0;
    // :: and ::1
    if (isAllZeroPrefix && hextets[5] === 0 && hextets[6] === 0) {
      if (hextets[7] === 0) {
        return { blocked: true, category: "reserved", reason: "unspecified IPv6 ::" };
      }
      if (hextets[7] === 1) {
        return { blocked: true, category: "loopback", reason: "loopback ::1" };
      }
    }
    // IPv4-mapped IPv6 ::ffff:a.b.c.d (including hex ::ffff:7f00:1 / ::ffff:a9fe:a9fe)
    if (isAllZeroPrefix && hextets[5] === 0xffff) {
      const octets: [number, number, number, number] = [
        (hextets[6] >> 8) & 0xff,
        hextets[6] & 0xff,
        (hextets[7] >> 8) & 0xff,
        hextets[7] & 0xff,
      ];
      return classifyIpv4(octets);
    }
    // Link-local fe80::/10
    if ((hextets[0] & 0xffc0) === 0xfe80) {
      return { blocked: true, category: "link-local", reason: "IPv6 link-local fe80::/10" };
    }
    // AWS IPv6 metadata fd00:ec2::254
    if (
      hextets[0] === 0xfd00 &&
      hextets[1] === 0x0ec2 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0 &&
      hextets[6] === 0 &&
      hextets[7] === 0x0254
    ) {
      return { blocked: true, category: "link-local", reason: "cloud metadata fd00:ec2::254" };
    }
    // Unique local fc00::/7
    if ((hextets[0] & 0xfe00) === 0xfc00) {
      return { blocked: true, category: "private", reason: "IPv6 ULA fc00::/7" };
    }
    // Multicast ff00::/8
    if ((hextets[0] & 0xff00) === 0xff00) {
      return { blocked: true, category: "reserved", reason: "IPv6 multicast ff00::/8" };
    }
    return { blocked: false };
  }
  return { blocked: true, category: "reserved", reason: "unrecognized IP" };
}

function isAllowedByPolicy(
  classification: IpClassification,
  options: { allowLoopback: boolean; allowPrivateNetwork: boolean; isDnsResolved: boolean }
): boolean {
  if (!classification.blocked) return true;
  if (classification.category === "loopback") {
    // Non-localhost domains resolving to 127.0.0.1 / ::1 are DNS rebinding attempts.
    return !options.isDnsResolved && options.allowLoopback;
  }
  if (classification.category === "private") {
    return options.allowPrivateNetwork;
  }
  return false;
}

export interface PinnedSafeUrl {
  url: URL;
  pinnedAddress?: string;
  family?: 4 | 6;
}

export async function resolveSafeHttpUrl(
  rawUrl: string,
  options: SafeHttpUrlOptions = {}
): Promise<PinnedSafeUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`SSRF_BLOCKED: invalid URL "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`SSRF_BLOCKED: disallowed URL scheme "${parsed.protocol}"`);
  }

  const host = normalizeIpLiteral(parsed.hostname);
  if (!host) {
    throw new Error("SSRF_BLOCKED: empty URL host");
  }

  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`SSRF_BLOCKED: cloud metadata host "${host}" is forbidden`);
  }

  const allowLoopback = options.allowLoopback === true;
  const allowPrivateNetwork = options.allowPrivateNetwork === true;

  if (host === "localhost" || host.endsWith(".localhost")) {
    if (!allowLoopback) {
      throw new Error(`SSRF_BLOCKED: loopback host "${host}" is forbidden`);
    }
    return { url: parsed, pinnedAddress: "127.0.0.1", family: 4 };
  }

  const ipFamily = isIP(host);
  if (ipFamily !== 0) {
    const classification = isPrivateOrReservedIp(host);
    if (!isAllowedByPolicy(classification, { allowLoopback, allowPrivateNetwork, isDnsResolved: false })) {
      throw new Error(`SSRF_BLOCKED: target IP "${host}" blocked (${classification.reason ?? classification.category})`);
    }
    return { url: parsed, pinnedAddress: host, family: ipFamily === 6 ? 6 : 4 };
  }

  if (options.resolveDns !== false) {
    const lookup: DnsLookupFn = options.lookupFn ?? ((h, opts) => dns.lookup(h, opts));
    let resolved: Array<{ address: string; family: number }>;
    try {
      resolved = await lookup(host, { all: true });
    } catch (err) {
      throw new Error(`SSRF_BLOCKED: DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new Error(`SSRF_BLOCKED: DNS lookup returned no addresses for "${host}"`);
    }
    for (const entry of resolved) {
      const classification = isPrivateOrReservedIp(entry.address);
      if (!isAllowedByPolicy(classification, { allowLoopback, allowPrivateNetwork, isDnsResolved: true })) {
        throw new Error(
          `SSRF_BLOCKED: host "${host}" resolved to blocked address ${entry.address} (${classification.reason ?? classification.category})`
        );
      }
    }
    const first = resolved[0];
    return {
      url: parsed,
      pinnedAddress: first.address,
      family: first.family === 6 ? 6 : 4,
    };
  }

  return { url: parsed };
}

export async function assertSafeHttpUrl(
  rawUrl: string,
  options: SafeHttpUrlOptions = {}
): Promise<URL> {
  const resolved = await resolveSafeHttpUrl(rawUrl, options);
  return resolved.url;
}
