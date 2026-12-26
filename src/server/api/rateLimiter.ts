import type { Context } from "hono";

const MAX_TRACKED_RATE_KEYS = 10_000;

export type TrustProxyMode = boolean | "loopback";

const LOOPBACK_SOCKET_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackSocketAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress !== undefined && LOOPBACK_SOCKET_ADDRESSES.has(remoteAddress);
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

export function extractClientIp(c: Context, trustProxy: TrustProxyMode): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const socketRemoteAddress = env?.incoming?.socket?.remoteAddress;

  const shouldTrustForwardedHeaders =
    trustProxy === true ||
    (trustProxy === "loopback" && isLoopbackSocketAddress(socketRemoteAddress));

  if (shouldTrustForwardedHeaders) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const first = xff.split(",")[0]?.trim();
      if (first) return first;
    }
    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }

  return socketRemoteAddress || "127.0.0.1";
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
