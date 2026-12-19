// ============================================================
// 轻灵 - SSRF 防护（foundation 层：仅依赖 node:dns 与 node:net）
// 拦截内网 IP、云元数据端点、危险协议及 DNS Rebinding。
// ============================================================

import { promises as dns } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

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

/** Force Node http/https agents to use the address validated by resolveSafeHttpUrl. */
export function createPinnedLookup(pinnedAddress: string, family: 4 | 6): LookupFunction {
  return ((_hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    const options = typeof optionsOrCb === "object" && optionsOrCb !== null
      ? optionsOrCb as { all?: boolean }
      : {};
    const callback = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as (
      err: NodeJS.ErrnoException | null,
      address: unknown,
      family?: number,
    ) => void;
    if (options.all) callback(null, [{ address: pinnedAddress, family }]);
    else callback(null, pinnedAddress, family);
  }) as LookupFunction;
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
  return host.replace(/\.+$/, "");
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
  if (a === 198 && (b === 18 || b === 19)) {
    return { blocked: true, category: "reserved", reason: "benchmarking 198.18.0.0/15" };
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

function hextetsToIpv4(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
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
      return classifyIpv4(hextetsToIpv4(hextets[6], hextets[7]));
    }
    // Deprecated IPv4-compatible IPv6 ::/96 (e.g. ::127.0.0.1)
    if (isAllZeroPrefix && hextets[5] === 0) {
      const embedded = classifyIpv4(hextetsToIpv4(hextets[6], hextets[7]));
      return embedded.blocked
        ? embedded
        : { blocked: true, category: "reserved", reason: "deprecated IPv4-compatible IPv6 ::/96" };
    }
    // IPv4-translated IPv6 ::ffff:0:0:0/96 (RFC 2765)
    if (
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0xffff && hextets[5] === 0
    ) {
      return classifyIpv4(hextetsToIpv4(hextets[6], hextets[7]));
    }
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
    if (
      hextets[0] === 0x0064 && hextets[1] === 0xff9b &&
      hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0
    ) {
      return classifyIpv4(hextetsToIpv4(hextets[6], hextets[7]));
    }
    // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
    if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) {
      const embedded = classifyIpv4(hextetsToIpv4(hextets[6], hextets[7]));
      return embedded.blocked
        ? embedded
        : { blocked: true, category: "private", reason: "IPv6 NAT64 local-use 64:ff9b:1::/48" };
    }
    // 6to4 2002::/16 (RFC 3056) embeds IPv4 in hextets[1..2]
    if (hextets[0] === 0x2002) {
      const embedded = classifyIpv4(hextetsToIpv4(hextets[1], hextets[2]));
      if (embedded.blocked) return embedded;
    }
    // Teredo 2001:0000::/32 (RFC 4380) embeds server IPv4 in hextets[2..3] and XOR-obfuscated client IPv4 in hextets[6..7]
    if (hextets[0] === 0x2001 && hextets[1] === 0x0000) {
      const server = classifyIpv4(hextetsToIpv4(hextets[2], hextets[3]));
      if (server.blocked) return server;
      const client = classifyIpv4(hextetsToIpv4(hextets[6] ^ 0xffff, hextets[7] ^ 0xffff));
      if (client.blocked) return client;
    }
    // Deprecated site-local fec0::/10
    if ((hextets[0] & 0xffc0) === 0xfec0) {
      return { blocked: true, category: "private", reason: "IPv6 site-local fec0::/10" };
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
