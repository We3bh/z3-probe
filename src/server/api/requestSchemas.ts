import path from "node:path";
import type { Context } from "hono";
import { z } from "zod";
import type { RpcMigrationRule, Z3HealthSnapshot } from "../../shared/contracts.ts";
import { resolveTrustProxyMode, type TrustProxyMode } from "./rateLimiter.ts";

export interface CockpitSecurityConfig {
  /** Enables per-IP rate limiting, SSE caps, and strict pinned-target demo markers */
  publicReadonlyDemo?: boolean;
  /** Maximum concurrent SSE streams on GET /api/v1/stream (default: 50) */
  maxSseClients?: number;
  /** SSE heartbeat interval in ms (default: 15_000) */
  sseHeartbeatMs?: number;
  /** Maximum JSON POST body size in bytes (default: 262_144 = 256 KB) */
  maxBodyBytes?: number;
  /** Sliding-window rate limit window in ms when enabled (default: 60_000) */
  rateLimitWindowMs?: number;
  /** Max GET API requests per IP per window in demo mode (default: 120) */
  rateLimitGetMax?: number;
  /** Max POST API requests per IP per window in demo mode (default: 20) */
  rateLimitPostMax?: number;
  /** Trust X-Forwarded-For / X-Real-IP when true or loopback-proxied unless explicitly false */
  trustProxy?: boolean;
  /** Optional list of trusted proxy IPs or CIDRs (TRUSTED_PROXIES env, comma-separated) */
  trustedProxies?: string[];
  /** Number of trailing X-Forwarded-For proxy hops to skip (TRUSTED_PROXY_HOPS env, positive int) */
  trustedProxyHops?: number;
  /** Directory containing built frontend assets (default: path.resolve(process.cwd(), "dist/web")) */
  staticDir?: string;
}

export interface ResolvedCockpitConfig {
  publicReadonlyDemo: boolean;
  maxSseClients: number;
  sseHeartbeatMs: number;
  maxBodyBytes: number;
  rateLimitWindowMs: number;
  rateLimitGetMax: number;
  rateLimitPostMax: number;
  trustProxy: TrustProxyMode;
  trustedProxies?: string[];
  trustedProxyHops?: number;
  staticDir: string;
}

const DEFAULT_MAX_BODY_BYTES = 262_144;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_SSE_CLIENTS = 50;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_GET_MAX = 120;
const DEFAULT_RATE_POST_MAX = 20;

const SSRF_FORBIDDEN_FIELDS = [
  "zebraUrl",
  "zainoUrl",
  "zainoTarget",
  "zalletUrl",
  "targetUrl",
  "rpcUrl",
  "url",
  "endpoint",
  "host",
  "targets",
  "smokeTestTarget",
  "smokeTestUrls",
  "legacyTarget",
  "legacyGrpcTarget",
  "targetGrpcTarget",
  "lightwalletdTarget",
] as const;

export const DISALLOWED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const HistoryQuerySchema = z.object({
  window: z.enum(["15m", "1h", "6h", "24h"]).default("1h"),
});

export const CatalogQuerySchema = z.object({
  q: z.string().max(128).optional(),
  status: z.string().max(64).optional(),
  owner: z.string().max(64).optional(),
  category: z.string().max(64).optional(),
});

export const MigrationCheckBodySchema = z
  .object({
    sourceText: z.string().max(250_000).optional(),
    source: z.string().max(250_000).optional(),
    fileName: z.string().max(256).optional(),
    smokeTest: z.boolean().optional().default(false),
  })
  .strict()
  .refine((v) => typeof v.sourceText === "string" || typeof v.source === "string", {
    message: "Either 'sourceText' or 'source' string is required",
  });

export const SchemaDiffBodySchema = z
  .object({
    service: z.enum(["zebra", "zallet", "all"]).optional().default("all"),
  })
  .strict();

export const IndexerParityBodySchema = z
  .object({
    checkHeight: z.number().int().nonnegative().max(50_000_000).optional(),
    maxAllowedLagBlocks: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

const ConfigFileEntrySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(128)
      .refine((n) => !n.includes("..") && !n.includes("\0") && !DISALLOWED_KEYS.has(n), {
        message: "Invalid config file name",
      }),
    content: z.string().max(200_000),
  })
  .strict();

export const BundleRequestSchema = z
  .object({
    configFiles: z.array(ConfigFileEntrySchema).max(32).optional(),
    configs: z.record(z.string().min(1).max(128), z.string().max(200_000)).optional(),
    redactNetworkAddresses: z.boolean().optional(),
    redactIps: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      !v.configs ||
      Object.keys(v.configs).every(
        (k) => !k.includes("..") && !k.includes("\0") && !DISALLOWED_KEYS.has(k),
      ),
    { message: "Invalid config key in 'configs'" },
  );

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseTrustedProxiesList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return entries.length > 0 ? entries : undefined;
}

export function resolveConfig(input?: CockpitSecurityConfig): ResolvedCockpitConfig {
  const trustedProxies = input?.trustedProxies
    ? input.trustedProxies.map((entry) => entry.trim()).filter((entry) => entry.length > 0)
    : parseTrustedProxiesList(process.env.TRUSTED_PROXIES);
  const trustedProxyHops =
    input?.trustedProxyHops !== undefined &&
    Number.isInteger(input.trustedProxyHops) &&
    input.trustedProxyHops > 0
      ? input.trustedProxyHops
      : parseOptionalPositiveInt(process.env.TRUSTED_PROXY_HOPS);

  return {
    publicReadonlyDemo: input?.publicReadonlyDemo ?? process.env.PUBLIC_READONLY_DEMO === "true",
    maxSseClients:
      input?.maxSseClients ??
      parsePositiveInt(
        process.env.MAX_SSE_CLIENTS || process.env.PUBLIC_DEMO_MAX_SSE_CLIENTS,
        DEFAULT_MAX_SSE_CLIENTS,
      ),
    sseHeartbeatMs:
      input?.sseHeartbeatMs ?? parsePositiveInt(process.env.SSE_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS),
    maxBodyBytes: input?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    rateLimitWindowMs:
      input?.rateLimitWindowMs ??
      parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_WINDOW_MS),
    rateLimitGetMax:
      input?.rateLimitGetMax ??
      parsePositiveInt(
        process.env.RATE_LIMIT_GET_MAX ||
          process.env.RATE_LIMIT_MAX_REQUESTS ||
          process.env.RATE_LIMIT_RPM,
        DEFAULT_RATE_GET_MAX,
      ),
    rateLimitPostMax:
      input?.rateLimitPostMax ??
      parsePositiveInt(
        process.env.RATE_LIMIT_POST_MAX ||
          process.env.PUBLIC_DEMO_POST_LIMIT ||
          process.env.RATE_LIMIT_MAX_REQUESTS ||
          process.env.RATE_LIMIT_RPM,
        DEFAULT_RATE_POST_MAX,
      ),
    trustProxy: resolveTrustProxyMode(input?.trustProxy),
    ...(trustedProxies && trustedProxies.length > 0 ? { trustedProxies } : {}),
    ...(trustedProxyHops !== undefined ? { trustedProxyHops } : {}),
    staticDir:
      input?.staticDir ?? (process.env.STATIC_DIR || path.resolve(process.cwd(), "dist/web")),
  };
}

export function decorateSnapshot(
  snapshot: Z3HealthSnapshot,
  publicDemoMode: boolean,
): Z3HealthSnapshot {
  if (!publicDemoMode || snapshot.publicDemoMode === true) {
    return snapshot;
  }
  return { ...snapshot, publicDemoMode: true };
}

export async function parseJsonSafe(
  c: Context,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return {
      ok: false,
      response: c.json({ error: "Failed to read request body", code: "INVALID_BODY" }, 400),
    };
  }

  if (rawText.trim().length === 0) {
    return {
      ok: false,
      response: c.json({ error: "Malformed or empty JSON body", code: "INVALID_JSON" }, 400),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: c.json({ error: "Malformed JSON body", code: "INVALID_JSON" }, 400),
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: c.json({ error: "JSON body must be an object", code: "VALIDATION_ERROR" }, 400),
    };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

export function hasForbiddenTargetOverride(
  c: Context,
  body: Record<string, unknown>,
): string | null {
  for (const field of SSRF_FORBIDDEN_FIELDS) {
    if (Object.hasOwn(body, field) && body[field] !== undefined) {
      return field;
    }
    if (c.req.query(field) !== undefined) {
      return field;
    }
  }
  return null;
}

export function filterCatalogRules(
  catalog: readonly RpcMigrationRule[],
  query: z.infer<typeof CatalogQuerySchema>,
): {
  total: number;
  catalogTotal: number;
  rules: RpcMigrationRule[];
  countsByUpstreamStatus: Record<string, number>;
} {
  const qLower = query.q?.trim().toLowerCase();
  const statusLower = query.status?.trim().toLowerCase();
  const ownerLower = query.owner?.trim().toLowerCase();
  const rawCategoryLower = query.category?.trim().toLowerCase();
  const categoryLower = rawCategoryLower === "address_index" ? "addressindex" : rawCategoryLower;

  const filtered = catalog.filter((rule) => {
    const ruleOwner = (rule.owner ?? rule.targetService).toLowerCase();
    const ruleUpstream = (rule.upstreamStatus ?? rule.status).toLowerCase();
    if (statusLower && rule.status.toLowerCase() !== statusLower && ruleUpstream !== statusLower) {
      return false;
    }
    if (ownerLower) {
      if (rule.owner) {
        if (ruleOwner !== ownerLower) return false;
      } else if (rule.targetService.toLowerCase() !== ownerLower) {
        return false;
      }
    }
    if (categoryLower && rule.category.toLowerCase() !== categoryLower) {
      return false;
    }
    if (qLower) {
      const hay =
        `${rule.id ?? ""} ${rule.legacyMethod} ${rule.summary} ${rule.replacementExample} ${rule.category}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const countsByUpstreamStatus: Record<string, number> = {};
  for (const rule of filtered) {
    const key = rule.upstreamStatus ?? rule.status;
    countsByUpstreamStatus[key] = (countsByUpstreamStatus[key] ?? 0) + 1;
  }

  return {
    total: filtered.length,
    catalogTotal: catalog.length,
    rules: filtered,
    countsByUpstreamStatus,
  };
}
