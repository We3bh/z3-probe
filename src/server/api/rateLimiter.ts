import { isIP, isIPv4 } from "node:net";
import type { Context } from "hono";

const MAX_TRACKED_RATE_KEYS = 10_000;

export type TrustProxyMode = boolean | "loopback";

export interface TrustedProxyOptions {
  readonly trustedProxies?: readonly string[];
  readonly trustedProxyHops?: number;
}

const LOOPBACK_SOCKET_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackSocketAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  if (LOOPBACK_SOCKET_ADDRESSES.has(remoteAddress)) return true;
  const normalized = normalizeIpToken(remoteAddress);
  return normalized !== undefined && isLoopbackIp(normalized);
}

function isLoopbackIp(normalizedIp: string): boolean {
  return normalizedIp === "::1" || normalizedIp.startsWith("127.");
}

export function normalizeIpToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let token = raw.trim();
  if (!token) return undefined;

  if (token.startsWith("[")) {
    const closeIdx = token.indexOf("]");
    if (closeIdx <= 1) return undefined;
    const inner = token.slice(1, closeIdx);
    const rest = token.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return undefined;
    token = inner;
  } else {
    const firstColon = token.indexOf(":");
    const lastColon = token.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      const hostPart = token.slice(0, lastColon);
      const portPart = token.slice(lastColon + 1);
      if (isIPv4(hostPart) && /^\d+$/.test(portPart)) {
        token = hostPart;
      }
    }
  }

  if (token.toLowerCase().startsWith("::ffff:")) {
    const mapped = token.slice(7);
    if (isIPv4(mapped)) {
      token = mapped;
    } else {
      const colonIdx = mapped.indexOf(":");
      if (colonIdx > 0) {
        const hostPart = mapped.slice(0, colonIdx);
        const portPart = mapped.slice(colonIdx + 1);
        if (isIPv4(hostPart) && /^\d+$/.test(portPart)) {
          token = hostPart;
        }
      }
    }
  }

  const family = isIP(token);
  if (family === 4) return token;
  if (family === 6) return token.toLowerCase();
  return undefined;
}

function ipv4ToUint32(ip: string): number | null {
  if (!isIPv4(ip)) return null;
  const octets = ip.split(".");
  if (octets.length !== 4) return null;
  let value = 0;
  for (const octet of octets) {
    const num = Number(octet);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value * 256 + num) >>> 0;
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  const lower = ip.toLowerCase();
  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const rawParts = segment.split(":");
    const out: number[] = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part.includes(".")) {
        if (i !== rawParts.length - 1) return null;
        const v4 = ipv4ToUint32(part);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        out.push(Number.parseInt(part, 16));
      }
    }
    return out;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]!);
    const right = parseGroups(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(lower);
    if (parsed?.length !== 8) return null;
    groups = parsed;
  }

  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g);
  }
  return acc;
}

type IpMatcher =
  { family: 4; network: number; mask: number } | { family: 6; network: bigint; mask: bigint };

function parseTrustedProxyEntry(rawEntry: string): IpMatcher | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  const ipPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const prefixPart = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : undefined;
  if (prefixPart !== undefined && !/^\d+$/.test(prefixPart)) return null;

  const normalized = normalizeIpToken(ipPart);
  if (!normalized) return null;

  const family = isIP(normalized);
  if (family === 4) {
    const prefix = prefixPart === undefined ? 32 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const addr = ipv4ToUint32(normalized);
    if (addr === null) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return { family: 4, network: (addr & mask) >>> 0, mask };
  }

  if (family === 6) {
    const prefix = prefixPart === undefined ? 128 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const addr = ipv6ToBigInt(normalized);
    if (addr === null) return null;
    const allOnes = (1n << 128n) - 1n;
    const mask = prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes;
    return { family: 6, network: addr & mask, mask };
  }

  return null;
}

function buildTrustedProxyMatchers(entries?: readonly string[]): IpMatcher[] {
  if (!entries || entries.length === 0) return [];
  const matchers: IpMatcher[] = [];
  for (const entry of entries) {
    const parsed = parseTrustedProxyEntry(entry);
    if (parsed) matchers.push(parsed);
  }
  return matchers;
}

function matchesTrustedList(normalizedIp: string, matchers: readonly IpMatcher[]): boolean {
  if (matchers.length === 0) return false;
  const family = isIP(normalizedIp);
  if (family === 4) {
    const addr = ipv4ToUint32(normalizedIp);
    if (addr === null) return false;
    return matchers.some((m) => m.family === 4 && (addr & m.mask) >>> 0 === m.network);
  }
  if (family === 6) {
    const addr = ipv6ToBigInt(normalizedIp);
    if (addr === null) return false;
    return matchers.some((m) => m.family === 6 && (addr & m.mask) === m.network);
  }
  return false;
}

function isTrustedProxyIp(normalizedIp: string, matchers: readonly IpMatcher[]): boolean {
  return isLoopbackIp(normalizedIp) || matchesTrustedList(normalizedIp, matchers);
}

/**
 * Resolves proxy header trust policy:
 * - `true`: explicitly trust `X-Forwarded-For` / `X-Real-IP` (e.g. Docker network reverse proxy).
 * - `false`: never trust proxy headers, even from loopback (`TRUST_PROXY=false`).
 * - `"loopback"`: trust proxy headers only when the TCP peer socket is strictly local loopback.
 */
export function resolveTrustProxyMode(explicit?: boolean): TrustProxyMode {
  if (explicit === true) return true;
  if (explicit === false) return false;
  if (process.env.TRUST_PROXY === "true") return true;
  if (process.env.TRUST_PROXY === "false") return false;
  return "loopback";
}

export function extractClientIp(
  c: Context,
  trustProxy: TrustProxyMode,
  options?: TrustedProxyOptions,
): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const socketRemoteAddress = env?.incoming?.socket?.remoteAddress;
  const normalizedSocket = normalizeIpToken(socketRemoteAddress);
  const hasConfiguredTrustedProxies = (options?.trustedProxies?.length ?? 0) > 0;
  const matchers = buildTrustedProxyMatchers(options?.trustedProxies);

  let shouldTrustForwardedHeaders = false;
  if (trustProxy === true) {
    if (hasConfiguredTrustedProxies) {
      shouldTrustForwardedHeaders =
        matchers.length > 0 &&
        normalizedSocket !== undefined &&
        isTrustedProxyIp(normalizedSocket, matchers);
    } else {
      shouldTrustForwardedHeaders = true;
    }
  } else if (trustProxy === "loopback") {
    shouldTrustForwardedHeaders = isLoopbackSocketAddress(socketRemoteAddress);
  }

  const requiredHops =
    options?.trustedProxyHops !== undefined &&
    Number.isInteger(options.trustedProxyHops) &&
    options.trustedProxyHops > 0
      ? options.trustedProxyHops
      : 1;

  if (shouldTrustForwardedHeaders) {
    const xff = c.req.header("x-forwarded-for");
    let haltedOnMalformedXff = false;
    if (xff !== undefined) {
      const parts = xff.split(",");
      if (parts.length < requiredHops) {
        haltedOnMalformedXff = true;
      } else {
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          const ip = normalizeIpToken(parts[i]);
          if (!ip) {
            // Stop on malformed right-hand entry to prevent falling back to spoofed left tokens or X-Real-IP
            haltedOnMalformedXff = true;
            break;
          }
          const hopIndex = parts.length - 1 - i;
          if (hopIndex < requiredHops - 1) {
            if (!isTrustedProxyIp(ip, matchers)) {
              haltedOnMalformedXff = true;
            }
            continue;
          }
          if (isTrustedProxyIp(ip, matchers)) {
            continue;
          }
          return ip;
        }
      }
    }

    if (!haltedOnMalformedXff) {
      const realIp = normalizeIpToken(c.req.header("x-real-ip"));
      if (realIp && !isTrustedProxyIp(realIp, matchers)) {
        return realIp;
      }
    }
  }

  return normalizedSocket || socketRemoteAddress || "127.0.0.1";
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;

  constructor(windowMs: number) {
    this.windowMs = windowMs;
  }

  public consume(
    key: string,
    limit: number,
    now = Date.now(),
  ): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (active.length >= limit) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    active.push(now);
    this.buckets.set(key, active);

    if (this.buckets.size > MAX_TRACKED_RATE_KEYS) {
      this.prune(cutoff);
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterSec: 0,
    };
  }

  private prune(cutoff: number): void {
    for (const [k, timestamps] of this.buckets) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, kept);
      }
    }
    while (this.buckets.size > MAX_TRACKED_RATE_KEYS) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey === undefined) break;
      this.buckets.delete(firstKey);
    }
  }
}
