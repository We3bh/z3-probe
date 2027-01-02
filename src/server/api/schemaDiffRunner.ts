import type { Z3CatalogEntry } from "../../shared/catalog/z3RpcCatalog.ts";
import {
  assertReadOnlyMethod,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
  type SchemaDiffNodeStatus,
  type SchemaDiffTarget,
} from "../../shared/contracts.ts";
import {
  diffOpenRpcAgainstCatalog,
  type OpenRpcDiffReport,
  type OpenRpcTargetService,
} from "../../shared/migration/openRpcDiff.ts";
import type { ZalletRpcClient } from "../clients/zalletClient.ts";
import type { ZebraRpcClient } from "../clients/zebraClient.ts";

export const PUBLIC_DEMO_SCHEMA_DIFF_CACHE_TTL_MS = 15_000;

export interface SchemaDiffClients {
  readonly zebra?: ZebraRpcClient;
  readonly zallet?: ZalletRpcClient;
}

export interface SchemaDiffNodeResult {
  readonly service: OpenRpcTargetService;
  readonly method: "rpc.discover";
  readonly status: SchemaDiffNodeStatus;
  readonly latencyMs?: number;
  readonly errorMessage?: string;
  readonly report?: OpenRpcDiffReport;
}

export interface SchemaDiffResult {
  readonly pinnedTargets: true;
  readonly readOnlyEnforced: true;
  readonly cached: boolean;
  readonly generatedAtIso: string;
  readonly nodes: readonly SchemaDiffNodeResult[];
}

export interface SchemaDiffCache {
  get: (key: SchemaDiffTarget, nowMs: number) => SchemaDiffResult | null;
  set: (key: SchemaDiffTarget, value: SchemaDiffResult, nowMs: number) => void;
  getInFlight: (key: SchemaDiffTarget) => Promise<SchemaDiffResult> | null;
  setInFlight: (key: SchemaDiffTarget, promise: Promise<SchemaDiffResult> | null) => void;
  clear: () => void;
}

export interface SchemaDiffRunnerDeps {
  readonly smokeTestClients?: SchemaDiffClients;
  readonly target?: SchemaDiffTarget;
  readonly publicReadonlyDemo?: boolean;
  readonly cache?: SchemaDiffCache;
  readonly catalog?: readonly Z3CatalogEntry[];
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
}

export function createSchemaDiffCache(
  ttlMs = PUBLIC_DEMO_SCHEMA_DIFF_CACHE_TTL_MS,
): SchemaDiffCache {
  const entries = new Map<SchemaDiffTarget, { expiresAtMs: number; value: SchemaDiffResult }>();
  const inFlight = new Map<SchemaDiffTarget, Promise<SchemaDiffResult>>();

  return {
    get(key, nowMs) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (nowMs >= hit.expiresAtMs) {
        entries.delete(key);
        return null;
      }
      return { ...hit.value, cached: true };
    },
    set(key, value, nowMs) {
      entries.set(key, {
        expiresAtMs: nowMs + ttlMs,
        value: { ...value, cached: false },
      });
    },
    getInFlight(key) {
      return inFlight.get(key) ?? null;
    },
    setInFlight(key, promise) {
      if (promise === null) {
        inFlight.delete(key);
      } else {
        inFlight.set(key, promise);
      }
    },
    clear() {
      entries.clear();
      inFlight.clear();
    },
  };
}

export function sanitizeSchemaDiffError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const scrubbed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED_CREDENTIALS]@")
    .replace(
      /(Authorization\s*[:=]\s*(?:Basic|Bearer)\s+)[A-Za-z0-9+/=._-]+/gi,
      "$1[REDACTED_AUTH]",
    )
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/gi, "$1 [REDACTED_AUTH]")
    .replace(/__cookie__:[A-Za-z0-9+/=_-]+/g, "__cookie__:[REDACTED_COOKIE]")
    .replace(/AGE-SECRET-KEY-1[A-Za-z0-9]+/gi, "[REDACTED_AGE_KEY]")
    .replace(
      /\b(rpcpassword|password|pwhash|secret|token)(["']?\s*[:=]\s*["']?)[^\s,;'"&]+/gi,
      "$1$2[REDACTED_SECRET]",
    )
    .trim();

  return scrubbed.length > 240 ? `${scrubbed.slice(0, 237)}...` : scrubbed;
}

function extractHttpAuthStatus(error: unknown): 401 | 403 | null {
  if (typeof error === "object" && error !== null && "status" in error) {
    const st = (error as { status?: unknown }).status;
    if (st === 401 || st === 403) return st;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/\bHTTP\s+401\b/i.test(msg)) return 401;
  if (/\bHTTP\s+403\b/i.test(msg)) return 403;
  return null;
}

function isUnsupportedRpcMethodError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === -32601) return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /(?:^|\s|:)-32601(?:\b|:)|method not found/i.test(msg);
}

function isClientConfigured(client: ZebraRpcClient | ZalletRpcClient | undefined): boolean {
  if (!client) return false;
  if ("isConfigured" in client && typeof client.isConfigured === "function") {
    return client.isConfigured();
  }
  return true;
}

async function probeSingleDaemonSchema(
  service: OpenRpcTargetService,
  client: ZebraRpcClient | ZalletRpcClient | undefined,
  options: {
    readonly catalog?: readonly Z3CatalogEntry[];
    readonly nowIso: string;
    readonly signal?: AbortSignal;
  },
): Promise<SchemaDiffNodeResult> {
  if (service === "zebra") {
    assertReadOnlyMethod("rpc.discover", READ_ONLY_ZEBRA_METHODS, "Zebra");
  } else {
    assertReadOnlyMethod("rpc.discover", READ_ONLY_ZALLET_METHODS, "Zallet");
  }

  if (!client || !isClientConfigured(client)) {
    return {
      service,
      method: "rpc.discover",
      status: "not_configured",
    };
  }

  const label = service === "zebra" ? "Zebra" : "Zallet";
  const startedAt = performance.now();

  try {
    const rawDoc =
      service === "zebra"
        ? await (client as ZebraRpcClient).callReadOnly<unknown>("rpc.discover", [], options.signal)
        : await (client as ZalletRpcClient).callReadOnly<unknown>(
            "rpc.discover",
            [],
            options.signal,
          );
    const latencyMs = Math.round(performance.now() - startedAt);
    const report = diffOpenRpcAgainstCatalog(rawDoc, service, {
      ...(options.catalog ? { catalog: options.catalog } : {}),
      nowIso: options.nowIso,
    });

    return {
      service,
      method: "rpc.discover",
      status: "ok",
      latencyMs,
      report,
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt);
    const authStatus = extractHttpAuthStatus(error);
    if (authStatus !== null) {
      return {
        service,
        method: "rpc.discover",
        status: "degraded",
        latencyMs,
        errorMessage:
          authStatus === 403
            ? `${label} RPC reachable, authorization forbidden (HTTP 403)`
            : `${label} RPC reachable, authentication required (HTTP 401)`,
      };
    }

    if (isUnsupportedRpcMethodError(error)) {
      return {
        service,
        method: "rpc.discover",
        status: "unsupported_method",
        latencyMs,
        errorMessage: sanitizeSchemaDiffError(error),
      };
    }

    if (/not configured/i.test(error instanceof Error ? error.message : "")) {
      return {
        service,
        method: "rpc.discover",
        status: "not_configured",
      };
    }

    return {
      service,
      method: "rpc.discover",
      status: "offline",
      latencyMs,
      errorMessage: sanitizeSchemaDiffError(error),
    };
  }
}

/**
 * Executes zero-SSRF pinned `rpc.discover` OpenRPC schema probes against configured
 * Zebra and Zallet daemons. Enforces `assertReadOnlyMethod` before any cache hit or network I/O.
 */
export async function runPinnedSchemaDiff(deps: SchemaDiffRunnerDeps): Promise<SchemaDiffResult> {
  const target: SchemaDiffTarget = deps.target ?? "all";
  const services: readonly OpenRpcTargetService[] =
    target === "zebra" ? ["zebra"] : target === "zallet" ? ["zallet"] : ["zebra", "zallet"];

  if (services.includes("zebra")) {
    assertReadOnlyMethod("rpc.discover", READ_ONLY_ZEBRA_METHODS, "Zebra");
  }
  if (services.includes("zallet")) {
    assertReadOnlyMethod("rpc.discover", READ_ONLY_ZALLET_METHODS, "Zallet");
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const useDemoCache = Boolean(deps.publicReadonlyDemo && deps.cache);

  if (useDemoCache && deps.cache) {
    const cached = deps.cache.get(target, nowMs);
    if (cached) {
      return cached;
    }
    const existingFlight = deps.cache.getInFlight(target);
    if (existingFlight) {
      const shared = await existingFlight;
      return { ...shared, cached: true };
    }
  }

  const execute = async (): Promise<SchemaDiffResult> => {
    const generatedAtIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
    const clients = deps.smokeTestClients;
    const nodes = await Promise.all(
      services.map((service) =>
        probeSingleDaemonSchema(service, service === "zebra" ? clients?.zebra : clients?.zallet, {
          ...(deps.catalog ? { catalog: deps.catalog } : {}),
          nowIso: generatedAtIso,
          ...(deps.signal ? { signal: deps.signal } : {}),
        }),
      ),
    );

    return {
      pinnedTargets: true,
      readOnlyEnforced: true,
      cached: false,
      generatedAtIso,
      nodes,
    };
  };

  if (!useDemoCache || !deps.cache) {
    return execute();
  }

  const cache = deps.cache;
  const flight = execute();
  cache.setInFlight(target, flight);
  try {
    const fresh = await flight;
    const storeAtMs = deps.nowMs ? deps.nowMs() : Date.now();
    cache.set(target, fresh, storeAtMs);
    return fresh;
  } finally {
    cache.setInFlight(target, null);
  }
}
