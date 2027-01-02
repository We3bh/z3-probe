import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HistoryWindow, RpcMigrationRule } from "../../shared/contracts.ts";
import type { BundleSanitizer } from "../bundle/bundleSanitizer.ts";
import type { MigrationAnalyzer } from "../migration/migrationAnalyzer.ts";
import { RPC_MIGRATION_CATALOG } from "../migration/rpcCatalog.ts";
import type { Z3Poller } from "../poller/z3Poller.ts";
import type { RingBufferStore } from "../store/ringBufferStore.ts";
import { IndexerParityRunner } from "./indexerParityRunner.ts";
import { extractClientIp, SlidingWindowRateLimiter } from "./rateLimiter.ts";
import {
  BundleRequestSchema,
  CatalogQuerySchema,
  type CockpitSecurityConfig,
  DISALLOWED_KEYS,
  decorateSnapshot,
  filterCatalogRules,
  HistoryQuerySchema,
  hasForbiddenTargetOverride,
  IndexerParityBodySchema,
  MigrationCheckBodySchema,
  parseJsonSafe,
  resolveConfig,
  SchemaDiffBodySchema,
} from "./requestSchemas.ts";
import { createSchemaDiffCache, runPinnedSchemaDiff } from "./schemaDiffRunner.ts";
import { applySecurityHeaders } from "./securityHeaders.ts";
import { runPinnedReadOnlySmokeTest, type SmokeTestClients } from "./smokeTestRunner.ts";
import { createSseStreamPool } from "./sseStreamPool.ts";
import { tryServeStaticSpa } from "./staticSpa.ts";

export type { CockpitSecurityConfig } from "./requestSchemas.ts";

export interface CockpitAppDeps {
  store: RingBufferStore;
  poller: Z3Poller;
  analyzer: MigrationAnalyzer;
  sanitizer: BundleSanitizer;
  catalog?: readonly RpcMigrationRule[];
  smokeTestClients?: SmokeTestClients;
  parityRunner?: IndexerParityRunner;
  config?: CockpitSecurityConfig;
}

export interface CockpitAppHandle {
  app: Hono;
  closeAllStreams: (timeoutMs?: number) => Promise<void>;
  getActiveSseClientCount: () => number;
}

export function createCockpitAppWithHandle(deps: CockpitAppDeps): CockpitAppHandle {
  const config = resolveConfig(deps.config);
  const catalog = deps.catalog ?? RPC_MIGRATION_CATALOG;
  const parityRunner =
    deps.parityRunner ?? new IndexerParityRunner({ publicReadonlyDemo: config.publicReadonlyDemo });
  const app = new Hono();
  const rateLimiter = config.publicReadonlyDemo
    ? new SlidingWindowRateLimiter(config.rateLimitWindowMs)
    : null;
  const schemaDiffCache = createSchemaDiffCache();
  const ssePool = createSseStreamPool({
    store: deps.store,
    poller: deps.poller,
    maxSseClients: config.maxSseClients,
    sseHeartbeatMs: config.sseHeartbeatMs,
    publicReadonlyDemo: config.publicReadonlyDemo,
  });

  // 1. Universal Security Headers Middleware (applies to API, SSE, static, 4xx, 5xx)
  app.use("*", async (c, next) => {
    await next();
    applySecurityHeaders(c);
  });

  // 2. PUBLIC_READONLY_DEMO per-IP sliding-window rate limiting on /api/*
  if (rateLimiter) {
    app.use("/api/*", async (c, next) => {
      const isWrite = c.req.method === "POST" || c.req.method === "PUT" || c.req.method === "PATCH";
      const bucket = isWrite ? "post" : "get";
      const limit = isWrite ? config.rateLimitPostMax : config.rateLimitGetMax;
      const clientIp = extractClientIp(c, config.trustProxy, {
        trustedProxies: config.trustedProxies,
        trustedProxyHops: config.trustedProxyHops,
      });
      const result = rateLimiter.consume(`${bucket}:${clientIp}`, limit);

      c.header("X-RateLimit-Limit", String(limit));
      c.header("X-RateLimit-Remaining", String(result.remaining));

      if (!result.allowed) {
        c.header("Retry-After", String(result.retryAfterSec));
        return c.json(
          {
            error: "Rate limit exceeded",
            code: "RATE_LIMIT_EXCEEDED",
            retryAfterSec: result.retryAfterSec,
          },
          429,
        );
      }
      return next();
    });
  }

  // 3. Body size limit on JSON POST endpoints
  const jsonBodyLimit = bodyLimit({
    maxSize: config.maxBodyBytes,
    onError: (c) =>
      c.json({ error: "Payload exceeds maximum size limit", code: "PAYLOAD_TOO_LARGE" }, 413),
  });
  app.use("/api/v1/migration/check", jsonBodyLimit);
  app.use("/api/v1/migration/schema-diff", jsonBodyLimit);
  app.use("/api/v1/indexer/parity", jsonBodyLimit);
  app.use("/api/v1/diagnostics/bundle", jsonBodyLimit);
  app.use("/api/v1/bundle", jsonBodyLimit);

  // 4. Declarative API Routes
  app.get("/api/v1/health", async (c) => {
    const latest = deps.store.latest() ?? (await deps.poller.pollOnce());
    return c.json(decorateSnapshot(latest, config.publicReadonlyDemo), 200);
  });

  app.get("/api/v1/history", (c) => {
    const parsed = HistoryQuerySchema.safeParse({ window: c.req.query("window") });
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid history window; expected 15m | 1h | 6h | 24h",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        },
        400,
      );
    }
    const window: HistoryWindow = parsed.data.window;
    return c.json(deps.store.queryHistory(window), 200);
  });

  app.get("/api/v1/stream", (c) => ssePool.handleStream(c));

  app.get("/api/v1/migration/catalog", (c) => {
    const parsed = CatalogQuerySchema.safeParse({
      q: c.req.query("q"),
      status: c.req.query("status"),
      owner: c.req.query("owner"),
      category: c.req.query("category"),
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid catalog query", code: "VALIDATION_ERROR", issues: parsed.error.issues },
        400,
      );
    }
    return c.json(filterCatalogRules(catalog, parsed.data), 200);
  });

  app.post("/api/v1/migration/check", async (c) => {
    const jsonRes = await parseJsonSafe(c);
    if (!jsonRes.ok) return jsonRes.response;

    const forbiddenField = hasForbiddenTargetOverride(c, jsonRes.data);
    if (forbiddenField) {
      const status = config.publicReadonlyDemo ? 403 : 400;
      return c.json(
        {
          error: `User-supplied target field "${forbiddenField}" is forbidden (configured daemon endpoints only)`,
          code: "SSRF_TARGET_FORBIDDEN",
        },
        status,
      );
    }

    const parsed = MigrationCheckBodySchema.safeParse(jsonRes.data);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid migration check payload",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        },
        400,
      );
    }

    const sourceInput = parsed.data.sourceText ?? parsed.data.source ?? "";
    const report = deps.analyzer.analyzeLegacyInput(
      sourceInput,
      parsed.data.fileName ? { fileName: parsed.data.fileName } : undefined,
    );

    if (!parsed.data.smokeTest) {
      return c.json(report, 200);
    }

    const smokeTest = await runPinnedReadOnlySmokeTest(deps);
    return c.json({ ...report, smokeTest }, 200);
  });

  app.post("/api/v1/migration/schema-diff", async (c) => {
    const jsonRes = await parseJsonSafe(c);
    if (!jsonRes.ok) return jsonRes.response;

    const forbiddenField = hasForbiddenTargetOverride(c, jsonRes.data);
    if (forbiddenField) {
      const status = config.publicReadonlyDemo ? 403 : 400;
      return c.json(
        {
          error: `User-supplied target field "${forbiddenField}" is forbidden (zero-SSRF pinned targets only)`,
          code: "SSRF_TARGET_FORBIDDEN",
        },
        status,
      );
    }

    const parsed = SchemaDiffBodySchema.safeParse(jsonRes.data);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid schema diff payload",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        },
        400,
      );
    }

    const result = await runPinnedSchemaDiff({
      smokeTestClients: deps.smokeTestClients,
      target: parsed.data.service,
      publicReadonlyDemo: config.publicReadonlyDemo,
      cache: schemaDiffCache,
    });
    return c.json(result, 200);
  });

  app.post("/api/v1/indexer/parity", async (c) => {
    const jsonRes = await parseJsonSafe(c);
    if (!jsonRes.ok) return jsonRes.response;

    const forbiddenField = hasForbiddenTargetOverride(c, jsonRes.data);
    if (forbiddenField) {
      const status = config.publicReadonlyDemo ? 403 : 400;
      return c.json(
        {
          error: `User-supplied target field "${forbiddenField}" is forbidden (zero-SSRF pinned targets only)`,
          code: "SSRF_TARGET_FORBIDDEN",
        },
        status,
      );
    }

    const parsed = IndexerParityBodySchema.safeParse(jsonRes.data);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid indexer parity payload",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        },
        400,
      );
    }

    const result = await parityRunner.runPinnedParityCheck(parsed.data);
    return c.json(result, 200);
  });

  const handleBundleRequest = async (c: Context): Promise<Response> => {
    const jsonRes = await parseJsonSafe(c);
    if (!jsonRes.ok) return jsonRes.response;

    const forbiddenField = hasForbiddenTargetOverride(c, jsonRes.data);
    if (forbiddenField) {
      const status = config.publicReadonlyDemo ? 403 : 400;
      return c.json(
        {
          error: `User-supplied target field "${forbiddenField}" is forbidden (configured daemon endpoints only)`,
          code: "SSRF_TARGET_FORBIDDEN",
        },
        status,
      );
    }

    const parsed = BundleRequestSchema.safeParse(jsonRes.data);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid bundle payload",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        },
        400,
      );
    }

    const rawConfigs: Record<string, string> = {};
    if (parsed.data.configs) {
      for (const [name, content] of Object.entries(parsed.data.configs)) {
        if (!DISALLOWED_KEYS.has(name)) {
          rawConfigs[name] = content;
        }
      }
    }
    if (parsed.data.configFiles) {
      for (const entry of parsed.data.configFiles) {
        if (!DISALLOWED_KEYS.has(entry.name)) {
          rawConfigs[entry.name] = entry.content;
        }
      }
    }

    const effectiveRedactNetwork = parsed.data.redactNetworkAddresses ?? parsed.data.redactIps;

    const bundle = deps.sanitizer.generateSupportBundle(
      deps.store,
      rawConfigs,
      effectiveRedactNetwork === undefined
        ? undefined
        : { redactNetworkAddresses: effectiveRedactNetwork },
    );

    return c.json(bundle, 200);
  };

  app.post("/api/v1/diagnostics/bundle", handleBundleRequest);
  app.post("/api/v1/bundle", handleBundleRequest);

  // 5. Static dist/web + SPA fallback (non-/api/ GET/HEAD only)
  app.get("*", async (c, next) => {
    if (c.req.path === "/api" || c.req.path.startsWith("/api/")) {
      return next();
    }
    const staticRes = await tryServeStaticSpa(c, config.staticDir);
    if (staticRes) return staticRes;
    return next();
  });

  // 6. Guaranteed 404 & Error Handlers with Security Headers
  app.notFound((c) => {
    const res = c.json({ error: "Not Found", code: "NOT_FOUND" }, 404);
    c.res = res;
    applySecurityHeaders(c);
    return c.res;
  });

  app.onError((err, c) => {
    if (err instanceof Error && err.message.includes("SECURITY_READ_ONLY_VIOLATION")) {
      c.res = c.json({ error: err.message, code: "SECURITY_READ_ONLY_VIOLATION" }, 403);
    } else {
      c.res = c.json({ error: "Internal Server Error", code: "INTERNAL_ERROR" }, 500);
    }
    applySecurityHeaders(c);
    return c.res;
  });

  return {
    app,
    closeAllStreams: ssePool.closeAllStreams,
    getActiveSseClientCount: ssePool.getActiveSseClientCount,
  };
}

export function createCockpitApp(deps: CockpitAppDeps): Hono {
  return createCockpitAppWithHandle(deps).app;
}
