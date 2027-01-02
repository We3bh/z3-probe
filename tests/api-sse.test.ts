import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  Agent as HttpAgent,
  get as httpGet,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { SSEStreamingApi } from "hono/streaming";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/server/api/requestSchemas.ts";
import { createCockpitAppWithHandle } from "../src/server/api/routes.ts";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import {
  COMPACT_TX_STREAMER_DESCRIPTOR,
  ZainoGrpcClient,
} from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { startCockpitServer } from "../src/server/index.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import { Z3Poller } from "../src/server/poller/z3Poller.ts";
import { RingBufferStore } from "../src/server/store/ringBufferStore.ts";
import { STRICT_CSP_HEADER } from "../src/shared/contracts.ts";

function buildTestDeps(opts?: {
  publicReadonlyDemo?: boolean;
  maxSseClients?: number;
  sseHeartbeatMs?: number;
  maxBodyBytes?: number;
  rateLimitWindowMs?: number;
  rateLimitGetMax?: number;
  rateLimitPostMax?: number;
  trustProxy?: boolean;
  staticDir?: string;
  cockpitVersion?: string;
  smokeTestClients?: {
    zebra?: ZebraRpcClient;
    zaino?: ZainoGrpcClient;
    zallet?: ZalletRpcClient;
  };
}) {
  const store = new RingBufferStore(100);
  const zebra = new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" });
  const zaino = new ZainoGrpcClient({ grpcTarget: "" });
  const zallet = new ZalletRpcClient({ rpcUrl: "" });
  const poller = new Z3Poller({
    zebra,
    zaino,
    zallet,
    store,
    demoMode: true,
    publicDemoMode: opts?.publicReadonlyDemo,
  });
  const analyzer = new MigrationAnalyzer();
  const sanitizer = new BundleSanitizer({
    redactNetworkAddresses: true,
    ...(opts?.cockpitVersion ? { cockpitVersion: opts.cockpitVersion } : {}),
  });

  const handle = createCockpitAppWithHandle({
    store,
    poller,
    analyzer,
    sanitizer,
    smokeTestClients: opts?.smokeTestClients,
    config: {
      publicReadonlyDemo: opts?.publicReadonlyDemo,
      maxSseClients: opts?.maxSseClients,
      sseHeartbeatMs: opts?.sseHeartbeatMs,
      maxBodyBytes: opts?.maxBodyBytes,
      rateLimitWindowMs: opts?.rateLimitWindowMs,
      rateLimitGetMax: opts?.rateLimitGetMax,
      rateLimitPostMax: opts?.rateLimitPostMax,
      trustProxy: opts?.trustProxy,
      staticDir: opts?.staticDir ?? "/nonexistent-static-dir-for-test",
    },
  });

  return { store, poller, analyzer, sanitizer, ...handle };
}

function assertSecurityHeaders(res: Response, isApi: boolean): void {
  expect(res.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  if (isApi) {
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  }
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 1500,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`SSE read timeout. Buffer so far:\n${text}`)), remaining),
      ),
    ]);
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
    if (predicate(text)) {
      return text;
    }
  }
  throw new Error(`SSE condition not met within ${timeoutMs}ms. Buffer:\n${text}`);
}

function startHttpMock(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        handler(req, res, Buffer.concat(chunks).toString("utf8"));
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mock HTTP server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

function startMockZainoGrpcServer(handlers: {
  GetLightdInfo: (
    call: grpc.ServerUnaryCall<Record<string, never>, Record<string, unknown>>,
    cb: grpc.sendUnaryData<Record<string, unknown>>,
  ) => void;
  GetLatestBlock: (
    call: grpc.ServerUnaryCall<Record<string, never>, Record<string, unknown>>,
    cb: grpc.sendUnaryData<Record<string, unknown>>,
  ) => void;
}): Promise<{ target: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const packageDef = protoLoader.fromJSON(COMPACT_TX_STREAMER_DESCRIPTOR, {
      longs: Number,
      defaults: true,
      oneofs: true,
    });
    const root = grpc.loadPackageDefinition(packageDef);
    const rpcNs = (((root.cash as grpc.GrpcObject).z as grpc.GrpcObject).wallet as grpc.GrpcObject)
      .sdk as grpc.GrpcObject;
    const svc = (rpcNs.rpc as grpc.GrpcObject).CompactTxStreamer as grpc.ServiceClientConstructor;

    const server = new grpc.Server();
    server.addService(svc.service, handlers);
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({
        target: `127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.tryShutdown((shutdownErr) => {
              if (shutdownErr) server.forceShutdown();
              resClose();
            });
          }),
      });
    });
  });
}

describe("Hono API Routes, Security Headers, Target Pinning & Rate Limiting", () => {
  let tempDir: string | null = null;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("enforces STRICT_CSP_HEADER & security headers across 200, 400, 403, 404, 413, and 500 responses", async () => {
    const { app, poller } = buildTestDeps({
      publicReadonlyDemo: true,
      maxBodyBytes: 128,
    });

    const healthRes = await app.request("/api/v1/health");
    expect(healthRes.status).toBe(200);
    assertSecurityHeaders(healthRes, true);
    const healthJson = (await healthRes.json()) as {
      timestampSec: number;
      publicDemoMode: boolean;
      overallStatus: string;
    };
    expect(typeof healthJson.timestampSec).toBe("number");
    expect(healthJson.publicDemoMode).toBe(true);
    expect(healthJson.overallStatus).toBe("online");

    const badJsonRes = await app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    expect(badJsonRes.status).toBe(400);
    assertSecurityHeaders(badJsonRes, true);

    const ssrfRes = await app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: "getblockchaininfo",
        targetUrl: "http://169.254.169.254/latest/meta-data",
      }),
    });
    expect(ssrfRes.status).toBe(403);
    assertSecurityHeaders(ssrfRes, true);
    const ssrfBody = (await ssrfRes.json()) as { code: string };
    expect(ssrfBody.code).toBe("SSRF_TARGET_FORBIDDEN");

    const ssrfQueryRes = await app.request(
      "/api/v1/migration/check?targetUrl=http://169.254.169.254/latest/meta-data",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      },
    );
    expect(ssrfQueryRes.status).toBe(403);
    assertSecurityHeaders(ssrfQueryRes, true);
    expect(((await ssrfQueryRes.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");

    const tooLargeRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configs: { a: "x".repeat(512) } }),
    });
    expect(tooLargeRes.status).toBe(413);
    assertSecurityHeaders(tooLargeRes, true);

    const diagTooLargeRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configs: { a: "x".repeat(512) } }),
    });
    expect(diagTooLargeRes.status).toBe(413);
    assertSecurityHeaders(diagTooLargeRes, true);

    const diagSsrfRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configs: { a: "x" },
        targetUrl: "http://169.254.169.254",
      }),
    });
    expect(diagSsrfRes.status).toBe(403);
    assertSecurityHeaders(diagSsrfRes, true);
    expect(((await diagSsrfRes.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");

    const diagZainoUrlRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configs: { a: "x" },
        zainoUrl: "http://169.254.169.254",
      }),
    });
    expect(diagZainoUrlRes.status).toBe(403);
    assertSecurityHeaders(diagZainoUrlRes, true);
    expect(((await diagZainoUrlRes.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");

    const diagZainoQueryRes = await app.request(
      "/api/v1/diagnostics/bundle?zainoUrl=http://169.254.169.254",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configs: { a: "x" } }),
      },
    );
    expect(diagZainoQueryRes.status).toBe(403);
    assertSecurityHeaders(diagZainoQueryRes, true);
    expect(((await diagZainoQueryRes.json()) as { code: string }).code).toBe(
      "SSRF_TARGET_FORBIDDEN",
    );

    const notFoundRes = await app.request("/api/v1/does-not-exist");
    expect(notFoundRes.status).toBe(404);
    assertSecurityHeaders(notFoundRes, true);

    vi.spyOn(poller, "pollOnce").mockRejectedValueOnce(new Error("boom"));
    const emptyCtx = buildTestDeps({ publicReadonlyDemo: false });

    const nonDemoSsrfBodyRes = await emptyCtx.app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: "getblockchaininfo",
        targetUrl: "http://127.0.0.1:8232",
      }),
    });
    expect(nonDemoSsrfBodyRes.status).toBe(400);
    assertSecurityHeaders(nonDemoSsrfBodyRes, true);
    expect(((await nonDemoSsrfBodyRes.json()) as { code: string }).code).toBe(
      "SSRF_TARGET_FORBIDDEN",
    );

    const nonDemoSsrfQueryRes = await emptyCtx.app.request(
      "/api/v1/migration/check?targetUrl=http://169.254.169.254",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      },
    );
    expect(nonDemoSsrfQueryRes.status).toBe(400);
    assertSecurityHeaders(nonDemoSsrfQueryRes, true);
    expect(((await nonDemoSsrfQueryRes.json()) as { code: string }).code).toBe(
      "SSRF_TARGET_FORBIDDEN",
    );

    vi.spyOn(emptyCtx.poller, "pollOnce").mockRejectedValueOnce(new Error("boom"));
    const errRes = await emptyCtx.app.request("/api/v1/health");
    expect(errRes.status).toBe(500);
    assertSecurityHeaders(errRes, true);
  });

  it("serves /api/v1/history, /api/v1/migration/catalog, /api/v1/migration/check smokeTest, and non-mutating /api/v1/bundle", async () => {
    const zebraMock = {
      pollStatus: vi.fn(async () => ({
        connectivity: "online" as const,
        chain: "main",
        blocks: 120,
        headers: 120,
        estimatedHeight: 120,
        verificationProgress: 1,
        peerCount: 4,
        mempoolTxCount: 2,
        subversion: "/Zebra:7.0.0/",
        rpcLatencyMs: 5,
      })),
    } as unknown as ZebraRpcClient;

    const { app, store, poller } = buildTestDeps({
      smokeTestClients: { zebra: zebraMock },
    });

    await poller.pollOnce();
    await poller.pollOnce();

    const invalidWin = await app.request("/api/v1/history?window=invalid");
    expect(invalidWin.status).toBe(400);

    const histRes = await app.request("/api/v1/history?window=15m");
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as {
      window: string;
      timestamps: number[];
      zebraHeight: number[];
    };
    expect(histJson.window).toBe("15m");
    expect(histJson.timestamps).toHaveLength(2);
    expect(histJson.zebraHeight).toHaveLength(2);

    const catRes = await app.request("/api/v1/migration/catalog?owner=zebra&q=getblockchaininfo");
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      total: number;
      rules: Array<{ legacyMethod: string }>;
      countsByUpstreamStatus: Record<string, number>;
    };
    expect(catJson.total).toBeGreaterThanOrEqual(1);
    expect(catJson.rules.some((r) => r.legacyMethod === "getblockchaininfo")).toBe(true);

    const checkRes = await app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: "zcash-cli getblockchaininfo\nzcash-cli z_sendmany",
        smokeTest: true,
      }),
    });
    expect(checkRes.status).toBe(200);
    const checkJson = (await checkRes.json()) as {
      totalFindings: number;
      smokeTest: {
        pinnedTargets: boolean;
        readOnlyEnforced: boolean;
        checks: Array<{ service: string; method: string; status: string }>;
      };
    };
    expect(checkJson.totalFindings).toBe(2);
    expect(checkJson.smokeTest.pinnedTargets).toBe(true);
    expect(checkJson.smokeTest.readOnlyEnforced).toBe(true);
    expect(checkJson.smokeTest.checks[0]).toMatchObject({
      service: "zebra",
      method: "getblockchaininfo",
      status: "ok",
    });

    const latestBefore = JSON.stringify(store.latest());
    const bundleRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [
          { name: "zebrad.toml", content: "rpcpassword=secret123\npeer=198.51.100.7:8233" },
        ],
        redactNetworkAddresses: false,
      }),
    });
    expect(bundleRes.status).toBe(200);
    const bundleJson = (await bundleRes.json()) as {
      ipAddressesRedacted: boolean;
      sanitizedConfigs: Record<string, string>;
    };
    expect(bundleJson.ipAddressesRedacted).toBe(false);
    expect(bundleJson.sanitizedConfigs["zebrad.toml"]).not.toContain("secret123");
    expect(bundleJson.sanitizedConfigs["zebrad.toml"]).toContain("198.51.100.7");
    expect(JSON.stringify(store.latest())).toBe(latestBefore);

    // Reject path traversal in bundle config name
    const badBundleRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "../etc/passwd", content: "x" }],
      }),
    });
    expect(badBundleRes.status).toBe(400);

    // Identical behavior on documented /api/v1/diagnostics/bundle route
    const diagRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [
          { name: "zebrad.toml", content: "rpcpassword=secret123\npeer=198.51.100.7:8233" },
        ],
        redactNetworkAddresses: false,
      }),
    });
    expect(diagRes.status).toBe(200);
    assertSecurityHeaders(diagRes, true);
    const diagJson = (await diagRes.json()) as {
      ipAddressesRedacted: boolean;
      sanitizedConfigs: Record<string, string>;
    };
    expect(diagJson.ipAddressesRedacted).toBe(false);
    expect(diagJson.sanitizedConfigs["zebrad.toml"]).not.toContain("secret123");
    expect(diagJson.sanitizedConfigs["zebrad.toml"]).toContain("198.51.100.7");
    expect(JSON.stringify(store.latest())).toBe(latestBefore);

    const badDiagRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "../etc/passwd", content: "x" }],
      }),
    });
    expect(badDiagRes.status).toBe(400);

    const extraConfigFieldRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "zebrad.toml", content: "x=1", targetUrl: "http://169.254.169.254" }],
      }),
    });
    expect(extraConfigFieldRes.status).toBe(400);
    assertSecurityHeaders(extraConfigFieldRes, true);
    expect(((await extraConfigFieldRes.json()) as { code: string }).code).toBe("VALIDATION_ERROR");

    const extraAliasFieldRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "zebrad.toml", content: "x=1", extraKey: "unexpected" }],
      }),
    });
    expect(extraAliasFieldRes.status).toBe(400);
    expect(((await extraAliasFieldRes.json()) as { code: string }).code).toBe("VALIDATION_ERROR");
  });

  it("preserves deps.sanitizer cockpitVersion when redactNetworkAddresses overrides default", async () => {
    const { app } = buildTestDeps({ cockpitVersion: "0.5.0-custom" });

    const overrideRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [
          { name: "zebrad.toml", content: "rpcpassword=secret123\npeer=198.51.100.7:8233" },
        ],
        redactNetworkAddresses: false,
      }),
    });
    expect(overrideRes.status).toBe(200);
    const overrideJson = (await overrideRes.json()) as {
      cockpitVersion: string;
      ipAddressesRedacted: boolean;
      sanitizedConfigs: Record<string, string>;
    };
    expect(overrideJson.cockpitVersion).toBe("0.5.0-custom");
    expect(overrideJson.ipAddressesRedacted).toBe(false);
    expect(overrideJson.sanitizedConfigs["zebrad.toml"]).toContain("198.51.100.7");
    expect(overrideJson.sanitizedConfigs["zebrad.toml"]).not.toContain("secret123");

    const defaultRes = await app.request("/api/v1/diagnostics/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "zebrad.toml", content: "peer=198.51.100.7:8233" }],
      }),
    });
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as {
      cockpitVersion: string;
      ipAddressesRedacted: boolean;
      sanitizedConfigs: Record<string, string>;
    };
    expect(defaultJson.cockpitVersion).toBe("0.5.0-custom");
    expect(defaultJson.ipAddressesRedacted).toBe(true);
    expect(defaultJson.sanitizedConfigs["zebrad.toml"]).not.toContain("198.51.100.7");
  });

  it("streams SSE initial snapshot, live snapshots, heartbeats, enforces maxSseClients cap, and releases slots on abort", async () => {
    const { app, poller, closeAllStreams, getActiveSseClientCount } = buildTestDeps({
      maxSseClients: 2,
      sseHeartbeatMs: 35,
    });

    const ctrl1 = new AbortController();
    const res1 = await app.request("/api/v1/stream", { signal: ctrl1.signal });
    expect(res1.status).toBe(200);
    assertSecurityHeaders(res1, true);
    expect(res1.headers.get("Content-Type")).toContain("text/event-stream");
    expect(getActiveSseClientCount()).toBe(1);

    const reader1 = res1.body!.getReader();
    const firstChunk = await readUntil(reader1, (txt) => txt.includes("event: snapshot"));
    expect(firstChunk).toContain("event: snapshot");

    // Emit live snapshot and verify heartbeat fires
    await poller.pollOnce();
    const withHeartbeat = await readUntil(reader1, (txt) => txt.includes("event: heartbeat"));
    expect(withHeartbeat).toContain("event: heartbeat");

    // Open 2nd SSE client (hits cap = 2)
    const ctrl2 = new AbortController();
    const res2 = await app.request("/api/v1/stream", { signal: ctrl2.signal });
    expect(res2.status).toBe(200);
    expect(getActiveSseClientCount()).toBe(2);

    // 3rd concurrent SSE client must receive 429
    const res3 = await app.request("/api/v1/stream");
    expect(res3.status).toBe(429);
    assertSecurityHeaders(res3, true);
    expect(res3.headers.get("Retry-After")).toBe("15");

    // Abort client 1 -> slot freed -> 3rd client now succeeds
    ctrl1.abort();
    await reader1.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(getActiveSseClientCount()).toBe(1);

    const ctrl4 = new AbortController();
    const res4 = await app.request("/api/v1/stream", { signal: ctrl4.signal });
    expect(res4.status).toBe(200);
    expect(getActiveSseClientCount()).toBe(2);

    await closeAllStreams();
    await res2.body?.cancel().catch(() => {});
    await res4.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(getActiveSseClientCount()).toBe(0);
  });

  it("enforces PUBLIC_READONLY_DEMO per-IP sliding-window rate limits", async () => {
    const { app } = buildTestDeps({
      publicReadonlyDemo: true,
      rateLimitWindowMs: 60_000,
      rateLimitGetMax: 2,
      rateLimitPostMax: 1,
      trustProxy: true,
    });

    const g1 = await app.request("/api/v1/health", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(g1.status).toBe(200);
    expect(g1.headers.get("X-RateLimit-Remaining")).toBe("1");

    const g2 = await app.request("/api/v1/health", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(g2.status).toBe(200);
    expect(g2.headers.get("X-RateLimit-Remaining")).toBe("0");

    const g3 = await app.request("/api/v1/health", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(g3.status).toBe(429);
    expect(g3.headers.get("Retry-After")).toBeTruthy();
    assertSecurityHeaders(g3, true);

    // Different IP still allowed
    const otherIp = await app.request("/api/v1/health", {
      headers: { "x-forwarded-for": "203.0.113.11" },
    });
    expect(otherIp.status).toBe(200);

    // POST limit = 1
    const p1 = await app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({ sourceText: "getblockchaininfo" }),
    });
    expect(p1.status).toBe(200);

    const p2 = await app.request("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({ sourceText: "getblockchaininfo" }),
    });
    expect(p2.status).toBe(429);

    // Spoofing a new leftmost IP in X-Forwarded-For must NOT bypass the 203.0.113.10 rate limit
    const spoofedGet = await app.request("/api/v1/health", {
      headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.10" },
    });
    expect(spoofedGet.status).toBe(429);
  });

  it("serves static dist/web with SPA fallback and blocks path traversal", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "z3-static-"));
    await mkdir(path.join(tempDir, "assets"), { recursive: true });
    await mkdir(path.join(tempDir, ".git"), { recursive: true });
    await writeFile(path.join(tempDir, "index.html"), "<html><body>z3-probe</body></html>", "utf8");
    await writeFile(path.join(tempDir, "assets/app.js"), "console.log('ok');", "utf8");
    await writeFile(path.join(tempDir, "assets/app-AbCd1234.js"), "console.log('hashed');", "utf8");
    await writeFile(path.join(tempDir, ".env"), "DOTFILE_GUARD_CHECK=1\n", "utf8");
    await writeFile(path.join(tempDir, ".git/config"), "[core]\n\tbare = false\n", "utf8");
    await writeFile(path.join(tempDir, "assets/.hidden"), "hidden=1\n", "utf8");

    const { app } = buildTestDeps({ staticDir: tempDir });

    const rootRes = await app.request("/");
    expect(rootRes.status).toBe(200);
    assertSecurityHeaders(rootRes, false);
    expect(rootRes.headers.get("Cache-Control")).toBe("no-cache");
    const rootEtag = rootRes.headers.get("ETag");
    expect(rootEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(await rootRes.text()).toContain("z3-probe");

    const root304 = await app.request("/", {
      headers: { "If-None-Match": rootEtag! },
    });
    expect(root304.status).toBe(304);
    expect(root304.headers.get("Content-Length")).toBeNull();
    expect(root304.headers.get("Cache-Control")).toBe("no-cache");
    expect(root304.headers.get("ETag")).toBe(rootEtag);
    assertSecurityHeaders(root304, false);
    expect(await root304.text()).toBe("");

    const assetRes = await app.request("/assets/app.js");
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("Content-Type")).toContain("javascript");
    expect(assetRes.headers.get("Cache-Control")).toBe("no-cache");

    const hashedAssetRes = await app.request("/assets/app-AbCd1234.js");
    expect(hashedAssetRes.status).toBe(200);
    expect(hashedAssetRes.headers.get("Content-Type")).toContain("javascript");
    expect(hashedAssetRes.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    const hashedEtag = hashedAssetRes.headers.get("ETag");
    expect(hashedEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

    const hashed304Wildcard = await app.request("/assets/app-AbCd1234.js", {
      headers: { "If-None-Match": "*" },
    });
    expect(hashed304Wildcard.status).toBe(304);
    expect(hashed304Wildcard.headers.get("Content-Length")).toBeNull();

    const spaRes = await app.request("/migration/verifier");
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("Cache-Control")).toBe("no-cache");
    expect(await spaRes.text()).toContain("z3-probe");

    const missingAssetRes = await app.request("/assets/missing.js");
    expect(missingAssetRes.status).toBe(404);

    // Dotfiles and dot-prefixed segments must return 404 (never served directly or via SPA fallback)
    for (const dotPath of [
      "/.env",
      "/.git/config",
      "/assets/.hidden",
      "/missing/.env",
      "/.well-known/security.txt",
    ]) {
      const dotGet = await app.request(dotPath);
      expect(dotGet.status).toBe(404);
      assertSecurityHeaders(dotGet, false);
      const dotBody = await dotGet.text();
      expect(dotBody).not.toContain("DOTFILE_GUARD_CHECK");
      expect(dotBody).not.toContain("z3-probe");
      const dotHead = await app.request(dotPath, { method: "HEAD" });
      expect(dotHead.status).toBe(404);
      assertSecurityHeaders(dotHead, false);
      expect(await dotHead.text()).toBe("");
    }
    const encodedDotRes = await app.request("/%2eenv");
    expect(encodedDotRes.status).toBe(400);

    // HEAD requests on hashed assets (200 & 304) and SPA fallback routes (200 & 304)
    const headHashedRes = await app.request("/assets/app-AbCd1234.js", { method: "HEAD" });
    expect(headHashedRes.status).toBe(200);
    expect(headHashedRes.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(headHashedRes.headers.get("Content-Type")).toContain("javascript");
    expect(headHashedRes.headers.get("Content-Length")).toBe(
      String(Buffer.byteLength("console.log('hashed');")),
    );
    expect(await headHashedRes.text()).toBe("");

    const headHashed304 = await app.request("/assets/app-AbCd1234.js", {
      method: "HEAD",
      headers: { "If-None-Match": hashedEtag! },
    });
    expect(headHashed304.status).toBe(304);
    expect(headHashed304.headers.get("Content-Length")).toBeNull();
    expect(await headHashed304.text()).toBe("");

    const headSpaRes = await app.request("/migration/verifier", { method: "HEAD" });
    expect(headSpaRes.status).toBe(200);
    expect(headSpaRes.headers.get("Cache-Control")).toBe("no-cache");
    expect(headSpaRes.headers.get("Content-Type")).toContain("text/html");
    expect(await headSpaRes.text()).toBe("");

    const exactApi404 = await app.request("/api");
    expect(exactApi404.status).toBe(404);
    assertSecurityHeaders(exactApi404, true);

    const headRootRes = await app.request("/", { method: "HEAD" });
    expect(headRootRes.status).toBe(200);
    expect(headRootRes.headers.get("Content-Length")).toBe(
      String(Buffer.byteLength("<html><body>z3-probe</body></html>")),
    );
    expect(await headRootRes.text()).toBe("");

    const headMissingJs = await app.request("/missing.js", { method: "HEAD" });
    expect(headMissingJs.status).toBe(404);
    expect(await headMissingJs.text()).toBe("");

    const spa304Res = await app.request("/migration/verifier", {
      headers: { "If-None-Match": rootEtag! },
    });
    expect(spa304Res.status).toBe(304);
    expect(spa304Res.headers.get("Content-Length")).toBeNull();

    const traversalRes = await app.request("/assets/..%5cpackage.json");
    expect(traversalRes.status).toBe(400);
    assertSecurityHeaders(traversalRes, false);

    // Also verify raw %2e%2e traversal directly over TCP (bypassing WHATWG URL client normalization)
    const { serve } = await import("@hono/node-server");
    const { request: httpRequest } = await import("node:http");
    const rawServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (rawServer.listening) resolve();
      else rawServer.once("listening", () => resolve());
    });
    try {
      const addr = rawServer.address() as { port: number };
      const rawStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: addr.port, path: "/%2e%2e/package.json", method: "GET" },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(rawStatus).toBe(400);
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });

  it("starts live HTTP/SSE server via startCockpitServer() and shuts down cleanly on SIGTERM", async () => {
    const prevEnv = {
      COCKPIT_HOST: process.env.COCKPIT_HOST,
      COCKPIT_PORT: process.env.COCKPIT_PORT,
      DEMO_MODE: process.env.DEMO_MODE,
      PUBLIC_READONLY_DEMO: process.env.PUBLIC_READONLY_DEMO,
    };

    process.env.COCKPIT_HOST = "127.0.0.1";
    process.env.COCKPIT_PORT = "0";
    process.env.DEMO_MODE = "true";
    process.env.PUBLIC_READONLY_DEMO = "true";

    const started = startCockpitServer({ registerSignalHandlers: false });
    try {
      await new Promise<void>((resolve) => {
        if (started.server.listening) {
          resolve();
        } else {
          started.server.once("listening", () => resolve());
        }
      });

      const addr = started.server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected numeric listening port");
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const res = await fetch(`${baseUrl}/api/v1/health`);
      expect(res.status).toBe(200);
      assertSecurityHeaders(res, true);
      const snap = (await res.json()) as { demoMode: boolean; publicDemoMode: boolean };
      expect(snap.demoMode).toBe(true);
      expect(snap.publicDemoMode).toBe(true);

      const sseRes = await fetch(`${baseUrl}/api/v1/stream`);
      expect(sseRes.status).toBe(200);
      assertSecurityHeaders(sseRes, true);
      expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const chunk = await readUntil(reader, (txt) => txt.includes("event: snapshot"));
      expect(chunk).toContain("event: snapshot");

      const drainDone = (async () => {
        while (true) {
          const { done } = await reader.read();
          if (done) return true;
        }
      })();

      const shutdownStart = performance.now();
      await started.shutdown("SIGTERM");
      expect(performance.now() - shutdownStart).toBeLessThan(1000);
      await expect(drainDone).resolves.toBe(true);
    } finally {
      await started.shutdown("SIGTERM");
      process.env.COCKPIT_HOST = prevEnv.COCKPIT_HOST;
      process.env.COCKPIT_PORT = prevEnv.COCKPIT_PORT;
      process.env.DEMO_MODE = prevEnv.DEMO_MODE;
      process.env.PUBLIC_READONLY_DEMO = prevEnv.PUBLIC_READONLY_DEMO;
    }
  });

  it("honors RATE_LIMIT_RPM, PUBLIC_DEMO_POST_LIMIT, and PUBLIC_DEMO_MAX_SSE_CLIENTS env fallbacks", async () => {
    const keys = [
      "PUBLIC_READONLY_DEMO",
      "RATE_LIMIT_GET_MAX",
      "RATE_LIMIT_POST_MAX",
      "RATE_LIMIT_MAX_REQUESTS",
      "RATE_LIMIT_RPM",
      "PUBLIC_DEMO_POST_LIMIT",
      "MAX_SSE_CLIENTS",
      "PUBLIC_DEMO_MAX_SSE_CLIENTS",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]])) as Record<
      (typeof keys)[number],
      string | undefined
    >;

    try {
      for (const k of keys) delete process.env[k];
      process.env.PUBLIC_READONLY_DEMO = "true";
      process.env.RATE_LIMIT_RPM = "2";

      const ctxA = buildTestDeps();
      const g1 = await ctxA.app.request("/api/v1/health");
      const g2 = await ctxA.app.request("/api/v1/health");
      const g3 = await ctxA.app.request("/api/v1/health");
      expect(g1.status).toBe(200);
      expect(g1.headers.get("X-RateLimit-Limit")).toBe("2");
      expect(g2.status).toBe(200);
      expect(g3.status).toBe(429);

      const p1 = await ctxA.app.request("/api/v1/migration/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      const p2 = await ctxA.app.request("/api/v1/migration/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      const p3 = await ctxA.app.request("/api/v1/migration/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      expect(p1.status).toBe(200);
      expect(p1.headers.get("X-RateLimit-Limit")).toBe("2");
      expect(p2.status).toBe(200);
      expect(p3.status).toBe(429);

      process.env.PUBLIC_DEMO_POST_LIMIT = "1";
      process.env.RATE_LIMIT_RPM = "4";
      process.env.PUBLIC_DEMO_MAX_SSE_CLIENTS = "1";

      const ctxB = buildTestDeps();
      const bp1 = await ctxB.app.request("/api/v1/migration/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      const bp2 = await ctxB.app.request("/api/v1/migration/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      expect(bp1.status).toBe(200);
      expect(bp1.headers.get("X-RateLimit-Limit")).toBe("1");
      expect(bp2.status).toBe(429);

      const ctrl1 = new AbortController();
      const s1 = await ctxB.app.request("/api/v1/stream", { signal: ctrl1.signal });
      expect(s1.status).toBe(200);

      const s2 = await ctxB.app.request("/api/v1/stream");
      expect(s2.status).toBe(429);
      expect(((await s2.json()) as { code: string }).code).toBe("SSE_CAPACITY_EXCEEDED");

      await ctxB.closeAllStreams();
      await s1.body?.cancel().catch(() => {});
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("parses TRUSTED_PROXIES and TRUSTED_PROXY_HOPS in resolveConfig()", () => {
    const prevProxies = process.env.TRUSTED_PROXIES;
    const prevHops = process.env.TRUSTED_PROXY_HOPS;
    try {
      process.env.TRUSTED_PROXIES = " 10.0.0.0/8 , , 172.18.0.0/16 ";
      process.env.TRUSTED_PROXY_HOPS = "2";
      const validCfg = resolveConfig();
      expect(validCfg.trustedProxies).toEqual(["10.0.0.0/8", "172.18.0.0/16"]);
      expect(validCfg.trustedProxyHops).toBe(2);

      process.env.TRUSTED_PROXIES = " , ";
      for (const badHops of ["0", "-1", "1.5", "abc"]) {
        process.env.TRUSTED_PROXY_HOPS = badHops;
        const invalidCfg = resolveConfig();
        expect(invalidCfg.trustedProxies).toBeUndefined();
        expect(invalidCfg.trustedProxyHops).toBeUndefined();
      }

      const explicitCfg = resolveConfig({
        trustedProxies: [" 192.168.1.1 ", ""],
        trustedProxyHops: 3,
      });
      expect(explicitCfg.trustedProxies).toEqual(["192.168.1.1"]);
      expect(explicitCfg.trustedProxyHops).toBe(3);

      process.env.TRUSTED_PROXY_HOPS = "4";
      const invalidExplicitHops = resolveConfig({ trustedProxyHops: 0 });
      expect(invalidExplicitHops.trustedProxyHops).toBe(4);
    } finally {
      if (prevProxies === undefined) delete process.env.TRUSTED_PROXIES;
      else process.env.TRUSTED_PROXIES = prevProxies;
      if (prevHops === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = prevHops;
    }
  });

  it("releases SSE slot immediately when request signal is pre-aborted", async () => {
    const { app, closeAllStreams, getActiveSseClientCount } = buildTestDeps({
      maxSseClients: 1,
    });

    const preAborted = new AbortController();
    preAborted.abort();

    const abortedRes = await app.request("/api/v1/stream", { signal: preAborted.signal });
    await abortedRes.body?.cancel().catch(() => {});
    expect(getActiveSseClientCount()).toBe(0);

    const ctrl = new AbortController();
    const okRes = await app.request("/api/v1/stream", { signal: ctrl.signal });
    expect(okRes.status).toBe(200);
    expect(getActiveSseClientCount()).toBe(1);

    await closeAllStreams();
    await okRes.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(getActiveSseClientCount()).toBe(0);
  });

  it("falls back to stream.abort() on backpressured unread SSE streams in closeAllStreams(timeoutMs) and releases the slot", async () => {
    const abortSpy = vi.spyOn(SSEStreamingApi.prototype, "abort");
    const { app, poller, closeAllStreams, getActiveSseClientCount } = buildTestDeps({
      maxSseClients: 1,
      sseHeartbeatMs: 60_000,
    });

    await poller.pollOnce();
    const res = await app.request("/api/v1/stream");
    try {
      expect(res.status).toBe(200);
      expect(getActiveSseClientCount()).toBe(1);

      // Leave res.body unread and push enough SSE events to backpressure TransformStream.writer.close()
      for (let i = 0; i < 6; i += 1) {
        await poller.pollOnce();
      }
      await new Promise((r) => setTimeout(r, 15));
      expect(abortSpy).not.toHaveBeenCalled();

      const t0 = performance.now();
      await closeAllStreams(40);
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(500);
      expect(abortSpy).toHaveBeenCalledTimes(1);
      expect(getActiveSseClientCount()).toBe(0);

      // Verify slot was genuinely freed for subsequent SSE connections
      const ctrl2 = new AbortController();
      const res2 = await app.request("/api/v1/stream", { signal: ctrl2.signal });
      expect(res2.status).toBe(200);
      expect(getActiveSseClientCount()).toBe(1);

      ctrl2.abort();
      await res2.body?.cancel().catch(() => {});
      await closeAllStreams(20);
      expect(getActiveSseClientCount()).toBe(0);
    } finally {
      abortSpy.mockRestore();
      await res.body?.cancel().catch(() => {});
    }
  });

  it("wires ZAINO_JSON_RPC_URL, PUBLIC_DEMO_MAX_SSE_CLIENTS, PUBLIC_DEMO_POST_LIMIT, and closes idle keep-alive sockets promptly in startCockpitServer()", async () => {
    const zainoFixture = JSON.parse(
      await readFile(path.resolve(process.cwd(), "tests/fixtures/z3-zaino-grpc.json"), "utf8"),
    ) as {
      grpc: {
        GetLightdInfo: Record<string, unknown>;
        GetLatestBlock: Record<string, unknown>;
      };
      rpc: {
        getblockchaininfo: Record<string, unknown>;
      };
    };

    const grpcServer = await startMockZainoGrpcServer({
      GetLightdInfo: (_call, cb) => cb(null, zainoFixture.grpc.GetLightdInfo),
      GetLatestBlock: (_call, cb) => cb(null, zainoFixture.grpc.GetLatestBlock),
    });

    let rpcHits = 0;
    const rpcServer = await startHttpMock((_req, res) => {
      rpcHits += 1;
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(zainoFixture.rpc.getblockchaininfo));
    });

    const keys = [
      "COCKPIT_HOST",
      "COCKPIT_PORT",
      "DEMO_MODE",
      "PUBLIC_READONLY_DEMO",
      "ZEBRA_RPC_URL",
      "ZALLET_RPC_URL",
      "ZAINO_GRPC_TARGET",
      "ZAINO_RPC_URL",
      "ZAINO_JSON_RPC_URL",
      "MAX_SSE_CLIENTS",
      "PUBLIC_DEMO_MAX_SSE_CLIENTS",
      "PUBLIC_DEMO_POST_LIMIT",
      "RATE_LIMIT_POST_MAX",
      "RATE_LIMIT_MAX_REQUESTS",
      "RATE_LIMIT_RPM",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]])) as Record<
      (typeof keys)[number],
      string | undefined
    >;

    for (const k of keys) delete process.env[k];
    process.env.COCKPIT_HOST = "127.0.0.1";
    process.env.COCKPIT_PORT = "0";
    process.env.DEMO_MODE = "false";
    process.env.PUBLIC_READONLY_DEMO = "true";
    process.env.ZEBRA_RPC_URL = "";
    process.env.ZALLET_RPC_URL = "";
    process.env.ZAINO_GRPC_TARGET = grpcServer.target;
    process.env.ZAINO_JSON_RPC_URL = rpcServer.url;
    process.env.PUBLIC_DEMO_MAX_SSE_CLIENTS = "1";
    process.env.PUBLIC_DEMO_POST_LIMIT = "1";

    const started = startCockpitServer({ registerSignalHandlers: false });
    try {
      await new Promise<void>((resolve) => {
        if (started.server.listening) resolve();
        else started.server.once("listening", () => resolve());
      });

      const addr = started.server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected numeric listening port");
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      expect(healthRes.status).toBe(200);
      const snap = (await healthRes.json()) as {
        zaino: { rpcReachable?: boolean };
      };
      expect(snap.zaino.rpcReachable).toBe(true);
      expect(rpcHits).toBeGreaterThanOrEqual(1);

      const post1 = await fetch(`${baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      expect(post1.status).toBe(200);
      await post1.body?.cancel().catch(() => {});

      const post2 = await fetch(`${baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      expect(post2.status).toBe(429);
      await post2.body?.cancel().catch(() => {});

      const sse1 = await fetch(`${baseUrl}/api/v1/stream`);
      expect(sse1.status).toBe(200);
      assertSecurityHeaders(sse1, true);
      const reader = sse1.body!.getReader();
      const chunk = await readUntil(reader, (txt) => txt.includes("event: snapshot"));
      expect(chunk).toContain("event: snapshot");

      const sse2 = await fetch(`${baseUrl}/api/v1/stream`);
      expect(sse2.status).toBe(429);
      expect(((await sse2.json()) as { code: string }).code).toBe("SSE_CAPACITY_EXCEEDED");

      const drainDone = (async () => {
        while (true) {
          const { done } = await reader.read();
          if (done) return true;
        }
      })();

      const shutdownStart = performance.now();
      await started.shutdown("SIGTERM");
      expect(performance.now() - shutdownStart).toBeLessThan(1000);
      await expect(drainDone).resolves.toBe(true);
    } finally {
      await started.shutdown("SIGTERM");
      await Promise.all([grpcServer.close(), rpcServer.close()]);
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("wires ZAINO_USE_TLS=true into ZainoGrpcClient inside startCockpitServer()", async () => {
    const zainoFixture = JSON.parse(
      await readFile(path.resolve(process.cwd(), "tests/fixtures/z3-zaino-grpc.json"), "utf8"),
    ) as {
      grpc: {
        GetLightdInfo: Record<string, unknown>;
        GetLatestBlock: Record<string, unknown>;
      };
    };

    const grpcServer = await startMockZainoGrpcServer({
      GetLightdInfo: (_call, cb) => cb(null, zainoFixture.grpc.GetLightdInfo),
      GetLatestBlock: (_call, cb) => cb(null, zainoFixture.grpc.GetLatestBlock),
    });

    const keys = [
      "COCKPIT_HOST",
      "COCKPIT_PORT",
      "DEMO_MODE",
      "PUBLIC_READONLY_DEMO",
      "ZEBRA_RPC_URL",
      "ZALLET_RPC_URL",
      "ZAINO_GRPC_TARGET",
      "ZAINO_USE_TLS",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]])) as Record<
      (typeof keys)[number],
      string | undefined
    >;

    for (const k of keys) delete process.env[k];
    process.env.COCKPIT_HOST = "127.0.0.1";
    process.env.COCKPIT_PORT = "0";
    process.env.DEMO_MODE = "false";
    process.env.PUBLIC_READONLY_DEMO = "false";
    process.env.ZEBRA_RPC_URL = "";
    process.env.ZALLET_RPC_URL = "";
    process.env.ZAINO_GRPC_TARGET = grpcServer.target;
    process.env.ZAINO_USE_TLS = "true";

    const started = startCockpitServer({ registerSignalHandlers: false });
    try {
      await new Promise<void>((resolve) => {
        if (started.server.listening) resolve();
        else started.server.once("listening", () => resolve());
      });

      const addr = started.server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected numeric listening port");
      }
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/health`);
      expect(res.status).toBe(200);
      const snap = (await res.json()) as {
        zaino: { connectivity: string; errorMessage?: string };
      };
      // Against an insecure mock gRPC server, TLS mode must fail handshake -> offline
      expect(snap.zaino.connectivity).toBe("offline");
      expect(snap.zaino.errorMessage).toBeTruthy();
    } finally {
      await started.shutdown("SIGTERM");
      await grpcServer.close();
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

interface SpawnedCockpit {
  child: ChildProcess;
  port: number;
  baseUrl: string;
}

async function spawnCockpitSubprocess(
  envOverrides: Record<string, string> = {},
): Promise<SpawnedCockpit> {
  const entrypoint = path.resolve(process.cwd(), "src/server/index.ts");
  const child = spawn(process.execPath, ["--experimental-strip-types", entrypoint], {
    env: {
      ...process.env,
      COCKPIT_HOST: "127.0.0.1",
      COCKPIT_PORT: "0",
      DEMO_MODE: "true",
      POLL_INTERVAL_MS: "50",
      ZEBRA_RPC_URL: "",
      ZEBRA_METRICS_URL: "",
      ZEBRA_HEALTH_URL: "",
      ZAINO_GRPC_TARGET: "",
      ZAINO_RPC_URL: "",
      ZAINO_JSON_RPC_URL: "",
      ZALLET_RPC_URL: "",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let logs = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for spawned server to listen. Logs:\n${logs}`));
    }, 5000);
    timer.unref?.();

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString("utf8");
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(logs);
      if (match?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.stderr?.off("data", onData);
        resolve(Number(match[1]));
      }
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(`Spawned server exited early (code=${code}, signal=${signal}). Logs:\n${logs}`),
        );
      }
    });
  });

  return {
    child,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
  };
}

async function sendSigtermAndWait(
  child: ChildProcess,
): Promise<{ ms: number; code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { ms: 0, code: child.exitCode, signal: child.signalCode };
  }
  const t0 = performance.now();
  return new Promise((resolve) => {
    child.once("close", (code, signal) => {
      resolve({ ms: performance.now() - t0, code, signal });
    });
    child.kill("SIGTERM");
  });
}

function startBlackholeHttpServer(onFirstHit?: () => void): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    let hitNotified = false;
    const server = createServer((_req, _res) => {
      if (!hitNotified) {
        hitNotified = true;
        onFirstHit?.();
      }
      // Intentionally never send a response to simulate a stalled/blackholed upstream.
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind blackhole HTTP server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.closeAllConnections?.();
            for (const s of sockets) s.destroy();
            server.close(() => resClose());
          }),
      });
    });
  });
}

function startBlackholeZainoGrpcServer(onFirstHit?: () => void): Promise<{
  target: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const packageDef = protoLoader.fromJSON(COMPACT_TX_STREAMER_DESCRIPTOR, {
      longs: Number,
      defaults: true,
      oneofs: true,
    });
    const root = grpc.loadPackageDefinition(packageDef);
    const rpcNs = (((root.cash as grpc.GrpcObject).z as grpc.GrpcObject).wallet as grpc.GrpcObject)
      .sdk as grpc.GrpcObject;
    const svc = (rpcNs.rpc as grpc.GrpcObject).CompactTxStreamer as grpc.ServiceClientConstructor;

    let hitNotified = false;
    const notifyHit = (): void => {
      if (!hitNotified) {
        hitNotified = true;
        onFirstHit?.();
      }
    };

    const server = new grpc.Server();
    server.addService(svc.service, {
      GetLightdInfo: () => {
        notifyHit();
        // Intentionally never invoke callback to simulate stalled upstream gRPC.
      },
      GetLatestBlock: () => {
        notifyHit();
      },
    });
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({
        target: `127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.forceShutdown();
            resClose();
          }),
      });
    });
  });
}

describe("SIGTERM Bounded Shutdown Regression Suite", () => {
  it("exits code 0 in <1000ms with active un-aborted draining SSE stream on SIGTERM", async () => {
    const { child, baseUrl } = await spawnCockpitSubprocess();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const sseRes = await fetch(`${baseUrl}/api/v1/stream`);
      expect(sseRes.status).toBe(200);
      reader = sseRes.body!.getReader();
      await readUntil(reader, (txt) => txt.includes("event: snapshot"));

      const drainDone = (async () => {
        while (true) {
          const { done } = await reader!.read();
          if (done) return true;
        }
      })();

      const { ms, code, signal } = await sendSigtermAndWait(child);
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(ms).toBeLessThan(1000);
      await expect(drainDone).resolves.toBe(true);
    } finally {
      await reader?.cancel().catch(() => {});
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 10_000);

  it("exits code 0 in <1000ms with undici unread SSE + POST preconnect on SIGTERM", async () => {
    const { child, baseUrl } = await spawnCockpitSubprocess({
      PUBLIC_READONLY_DEMO: "true",
    });
    let sseRes: Response | null = null;
    try {
      sseRes = await fetch(`${baseUrl}/api/v1/stream`);
      expect(sseRes.status).toBe(200);

      const postRes = await fetch(`${baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "zcash-cli getblockchaininfo" }),
      });
      expect(postRes.status).toBe(200);
      await postRes.arrayBuffer();

      const { ms, code, signal } = await sendSigtermAndWait(child);
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(ms).toBeLessThan(1000);
    } finally {
      await sseRes?.body?.cancel().catch(() => {});
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 10_000);

  it("exits code 0 in <1000ms with zero-byte preconnected TCP socket on SIGTERM", async () => {
    const { child, port } = await spawnCockpitSubprocess();
    const sock = net.connect({ host: "127.0.0.1", port });
    try {
      await new Promise<void>((resolve, reject) => {
        sock.once("connect", () => resolve());
        sock.once("error", reject);
      });

      const { ms, code, signal } = await sendSigtermAndWait(child);
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(ms).toBeLessThan(1000);
    } finally {
      sock.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 10_000);

  it("exits code 0 in <1000ms with http.Agent keepAlive active SSE and delivers clean EOF", async () => {
    const { child, port } = await spawnCockpitSubprocess();
    const agent = new HttpAgent({ keepAlive: true });
    try {
      let gotEnd = false;
      await new Promise<void>((resolve, reject) => {
        const req = httpGet(
          {
            host: "127.0.0.1",
            port,
            path: "/api/v1/stream",
            agent,
          },
          (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`Expected status 200, got ${res.statusCode}`));
              return;
            }
            let buf = "";
            let resolved = false;
            res.on("data", (chunk: Buffer) => {
              buf += chunk.toString("utf8");
              if (!resolved && buf.includes("event: snapshot")) {
                resolved = true;
                resolve();
              }
            });
            res.on("end", () => {
              gotEnd = true;
            });
            res.on("error", (err) => {
              if (!resolved) reject(err);
            });
          },
        );
        req.on("error", reject);
      });

      const { ms, code, signal } = await sendSigtermAndWait(child);
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(ms).toBeLessThan(1000);
      expect(gotEnd).toBe(true);
    } finally {
      agent.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 10_000);

  it("exits code 0 in <1000ms even when upstream Z3 HTTP and gRPC probes are blackholed during SIGTERM", async () => {
    let resolveZebraHit!: () => void;
    const zebraHit = new Promise<void>((resolve) => {
      resolveZebraHit = resolve;
    });
    let resolveZainoHit!: () => void;
    const zainoHit = new Promise<void>((resolve) => {
      resolveZainoHit = resolve;
    });

    const zebraBlackhole = await startBlackholeHttpServer(() => resolveZebraHit());
    const zalletBlackhole = await startBlackholeHttpServer();
    const zainoBlackhole = await startBlackholeZainoGrpcServer(() => resolveZainoHit());

    let child: ChildProcess | null = null;
    try {
      const spawned = await spawnCockpitSubprocess({
        DEMO_MODE: "false",
        POLL_INTERVAL_MS: "25",
        ZEBRA_RPC_URL: zebraBlackhole.url,
        ZAINO_GRPC_TARGET: zainoBlackhole.target,
        ZALLET_RPC_URL: zalletBlackhole.url,
      });
      child = spawned.child;

      await Promise.all([zebraHit, zainoHit]);

      const { ms, code, signal } = await sendSigtermAndWait(child);
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(ms).toBeLessThan(1000);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await Promise.all([zebraBlackhole.close(), zalletBlackhole.close(), zainoBlackhole.close()]);
    }
  }, 10_000);
});
