import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeClientError, summarizeHttpErrorBody } from "../src/server/clients/httpResponse.ts";
import {
  COMPACT_TX_STREAMER_DESCRIPTOR,
  DEFAULT_ZAINO_GRPC_TARGET,
  ZainoGrpcClient,
} from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { parsePrometheusCounters, ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { deriveOverallStatus, Z3Poller } from "../src/server/poller/z3Poller.ts";
import {
  computeIndexerLag,
  computeLatencySummary,
  computePercentile,
  RingBufferStore,
} from "../src/server/store/ringBufferStore.ts";
import {
  assertReadOnlyMethod,
  READ_ONLY_ZAINO_METHODS,
  READ_ONLY_ZAINO_RPC_METHODS,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
  type Z3HealthSnapshot,
} from "../src/shared/contracts.ts";

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures");

async function loadJsonFixture<T>(filename: string): Promise<T> {
  const raw = await readFile(path.join(FIXTURES_DIR, filename), "utf8");
  return JSON.parse(raw) as T;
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

function startStallableHttpMock(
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
        reject(new Error("Failed to bind stallable mock HTTP server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.closeAllConnections?.();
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
            let done = false;
            const finish = (): void => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resClose();
            };
            const timer = setTimeout(() => {
              server.forceShutdown();
              finish();
            }, 150);
            server.tryShutdown((shutdownErr) => {
              if (shutdownErr) server.forceShutdown();
              finish();
            });
          }),
      });
    });
  });
}

function startBlackholeZainoGrpcServer(onFirstCall?: () => void): Promise<{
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

    let notified = false;
    const notify = (): void => {
      if (!notified) {
        notified = true;
        onFirstCall?.();
      }
    };

    const server = new grpc.Server();
    server.addService(svc.service, {
      GetLightdInfo: () => notify(),
      GetLatestBlock: () => notify(),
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

describe("Read-Only Contracts & Security Guards", () => {
  it("enforces strict read-only allowlists across Zebra, Zaino gRPC, Zaino JSON-RPC, and Zallet", () => {
    expect(READ_ONLY_ZALLET_METHODS).toEqual(["getwalletstatus", "rpc.discover"]);

    expect(() =>
      assertReadOnlyMethod("getblockchaininfo", READ_ONLY_ZEBRA_METHODS, "Zebra"),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyMethod("GetLightdInfo", READ_ONLY_ZAINO_METHODS, "Zaino"),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyMethod("getblockchaininfo", READ_ONLY_ZAINO_RPC_METHODS, "Zaino RPC"),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyMethod("getwalletstatus", READ_ONLY_ZALLET_METHODS, "Zallet"),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyMethod("sendrawtransaction", READ_ONLY_ZEBRA_METHODS, "Zebra"),
    ).toThrow(/SECURITY_READ_ONLY_VIOLATION/);
    expect(() => assertReadOnlyMethod("SendTransaction", READ_ONLY_ZAINO_METHODS, "Zaino")).toThrow(
      /SECURITY_READ_ONLY_VIOLATION/,
    );
    expect(() =>
      assertReadOnlyMethod("z_sendmany", READ_ONLY_ZAINO_RPC_METHODS, "Zaino RPC"),
    ).toThrow(/SECURITY_READ_ONLY_VIOLATION/);
    expect(() => assertReadOnlyMethod("getinfo", READ_ONLY_ZALLET_METHODS, "Zallet")).toThrow(
      /SECURITY_READ_ONLY_VIOLATION/,
    );
  });

  it("blocks mutating client calls before sending any network request", async () => {
    let called = false;
    const mockHttp = await startHttpMock((_req, res) => {
      called = true;
      res.writeHead(200).end("{}");
    });

    try {
      const zebra = new ZebraRpcClient({ rpcUrl: mockHttp.url });
      const zaino = new ZainoGrpcClient({ grpcTarget: "127.0.0.1:8137", rpcUrl: mockHttp.url });
      const zallet = new ZalletRpcClient({ rpcUrl: mockHttp.url });

      await expect(zebra.callReadOnly("z_sendmany" as never)).rejects.toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      await expect(zaino.invokeReadOnly("SendTransaction" as never)).rejects.toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      await expect(zaino.callReadOnlyRpc("z_sendmany" as never)).rejects.toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      await expect(zallet.callReadOnly("z_sendmany" as never)).rejects.toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      expect(called).toBe(false);
    } finally {
      await mockHttp.close();
    }
  });
});

describe("ZebraRpcClient, Auth, Health Probes & Prometheus Parser", () => {
  let tempDir: string | null = null;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("parses Prometheus counters accurately with trailing timestamps and quoted labels", async () => {
    const promText = await readFile(path.join(FIXTURES_DIR, "z3-zebra-metrics.prom"), "utf8");
    const parsed = parsePrometheusCounters(promText);

    expect(parsed.zebra_state_tip_height).toBe(120);
    expect(parsed.zebra_sync_percent).toBe(100);
    expect(parsed.zebra_network_peers_connected).toBe(4);
    expect(parsed.zebra_mempool_transactions).toBe(2);
    expect(parsed['zebra_state_pool_value_zat{pool="transparent"}']).toBe(75000000000);
    expect(parsed['zebra_state_pool_value_zat{pool="orchard"}']).toBe(0);
    expect(parsed['zebra_rpc_requests_total{method="getblockchaininfo",status="ok"}']).toBe(42);
    expect(parsed.zebra_rpc_errors_total).toBe(0);

    const edgeProm = [
      'metric_with_spaces{label="a b {c} \\"d\\""}\t99.5\t1734740000000',
      "metric_nan NaN 1734740000000",
      "metric_inf +Inf",
      'unclosed_brace{a="1" 12',
      "valid_sci 1.5e3 1734740000000",
    ].join("\n");
    const edgeParsed = parsePrometheusCounters(edgeProm);
    expect(edgeParsed['metric_with_spaces{label="a b {c} \\"d\\""}']).toBe(99.5);
    expect(edgeParsed.valid_sci).toBe(1500);
    expect(edgeParsed.metric_nan).toBeUndefined();
    expect(edgeParsed.metric_inf).toBeUndefined();
    expect(Object.keys(edgeParsed)).toHaveLength(2);
  });

  it("authenticates via .cookie, reloads once on HTTP 401 rotation, probes /healthy & /ready, and integrates metrics", async () => {
    const zebraFixture = await loadJsonFixture<{
      rpc: Record<string, unknown>;
    }>("z3-zebra-rpc.json");
    const promText = await readFile(path.join(FIXTURES_DIR, "z3-zebra-metrics.prom"), "utf8");

    tempDir = await mkdtemp(path.join(os.tmpdir(), "z3-zebra-cookie-"));
    const cookiePath = path.join(tempDir, ".cookie");
    await writeFile(cookiePath, "__cookie__:initialTokenValue", "utf8");

    let expectedToken = "__cookie__:initialTokenValue";
    let readyStatus = 200;
    let healthyStatus = 200;
    const authSeen: string[] = [];

    const mockServer = await startHttpMock((req, res, body) => {
      if (req.url === "/metrics") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end(promText);
        return;
      }
      if (req.url === "/healthy") {
        res.writeHead(healthyStatus).end(healthyStatus === 200 ? "ok" : "unhealthy");
        return;
      }
      if (req.url === "/ready") {
        res.writeHead(readyStatus).end(readyStatus === 200 ? "ok" : "not ready");
        return;
      }

      const authHeader = req.headers.authorization ?? "";
      authSeen.push(authHeader);
      const expectedHeader = `Basic ${Buffer.from(expectedToken, "utf8").toString("base64")}`;
      if (authHeader !== expectedHeader) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="zebra"' }).end("Unauthorized");
        return;
      }

      const parsed = JSON.parse(body) as { method: string };
      const payload = zebraFixture.rpc[parsed.method];
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    });

    try {
      const client = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        metricsUrl: `${mockServer.url}/metrics`,
        healthUrl: mockServer.url,
        cookiePath,
      });

      const online = await client.pollStatus();
      expect(online.connectivity).toBe("online");
      expect(online.chain).toBe("Regtest");
      expect(online.blocks).toBe(120);
      expect(online.peerCount).toBe(4);
      expect(online.mempoolTxCount).toBe(2);
      expect(online.healthy).toBe(true);
      expect(online.ready).toBe(true);
      expect(online.metrics?.zebra_state_tip_height).toBe(120);

      // Simulate Zebra cookie rotation while client holds cached cookie
      expectedToken = "__cookie__:rotatedTokenValue";
      await writeFile(cookiePath, expectedToken, "utf8");
      readyStatus = 503;

      const syncing = await client.pollStatus();
      expect(syncing.connectivity).toBe("syncing");
      expect(syncing.healthy).toBe(true);
      expect(syncing.ready).toBe(false);

      // Unhealthy probe => degraded even if RPC responds
      healthyStatus = 503;
      const degradedHealth = await client.pollStatus();
      expect(degradedHealth.connectivity).toBe("degraded");
      expect(degradedHealth.healthy).toBe(false);

      // Wrong credentials + missing cookie => HTTP 401 => degraded
      expectedToken = "__cookie__:differentSecret";
      const unauthClient = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        rpcUser: "rpcuser",
        rpcPassword: "wrongpassword",
      });
      const unauthStatus = await unauthClient.pollStatus();
      expect(unauthStatus.connectivity).toBe("degraded");
      expect(unauthStatus.errorMessage).toContain("HTTP 401");
      expect(unauthStatus.errorMessage).not.toContain("wrongpassword");
      expect(authSeen.length).toBeGreaterThan(0);
    } finally {
      await mockServer.close();
    }
  });

  it("supports HTTP Basic Auth when rpcUser & rpcPassword are provided", async () => {
    const zebraFixture = await loadJsonFixture<{ rpc: Record<string, unknown> }>(
      "z3-zebra-rpc.json",
    );
    const mockServer = await startHttpMock((req, res, body) => {
      const expected = `Basic ${Buffer.from("z3user:z3pass", "utf8").toString("base64")}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      const parsed = JSON.parse(body) as { method: string };
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(zebraFixture.rpc[parsed.method]));
    });

    try {
      const client = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        rpcUser: "z3user",
        rpcPassword: "z3pass",
      });
      const status = await client.pollStatus();
      expect(status.connectivity).toBe("online");
      expect(status.blocks).toBe(120);
    } finally {
      await mockServer.close();
    }
  });

  it("isolates primary Zebra rpcLatencyMs from slow /healthy, /ready, and /metrics probes on both online and HTTP 403 degraded paths", async () => {
    const zebraFixture = await loadJsonFixture<{ rpc: Record<string, unknown> }>(
      "z3-zebra-rpc.json",
    );
    const promText = await readFile(path.join(FIXTURES_DIR, "z3-zebra-metrics.prom"), "utf8");
    let mode: "ok" | "forbidden" = "ok";

    const mockServer = await startHttpMock((req, res, body) => {
      if (req.url === "/metrics" || req.url === "/healthy" || req.url === "/ready") {
        setTimeout(() => {
          if (req.url === "/metrics") {
            res.writeHead(200, { "Content-Type": "text/plain" }).end(promText);
          } else {
            res.writeHead(200).end("ok");
          }
        }, 180);
        return;
      }

      if (mode === "forbidden") {
        res.writeHead(403).end("Forbidden");
        return;
      }

      const parsed = JSON.parse(body) as { method: string };
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(zebraFixture.rpc[parsed.method]));
    });

    try {
      const client = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        metricsUrl: `${mockServer.url}/metrics`,
        healthUrl: mockServer.url,
        rpcUser: "z3user",
        rpcPassword: "supersecretpassword",
      });

      const online = await client.pollStatus();
      expect(online.connectivity).toBe("online");
      expect(online.healthy).toBe(true);
      expect(online.ready).toBe(true);
      expect(online.metrics?.zebra_state_tip_height).toBe(120);
      expect(online.rpcLatencyMs).toBeLessThan(100);

      mode = "forbidden";
      const forbidden = await client.pollStatus();
      expect(forbidden.connectivity).toBe("degraded");
      expect(forbidden.errorMessage).toMatch(/HTTP 403/);
      expect(forbidden.errorMessage).not.toContain("supersecretpassword");
      expect(forbidden.rpcLatencyMs).toBeLessThan(100);
    } finally {
      await mockServer.close();
    }
  });

  it("defensively coerces malformed or stringified Zebra numeric RPC fields without emitting NaN", async () => {
    const mockServer = await startHttpMock((_req, res, body) => {
      const parsed = JSON.parse(body) as { method: string };
      if (parsed.method === "getblockchaininfo") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "z3-probe",
            result: {
              chain: "main",
              blocks: "125",
              headers: "130",
              estimatedheight: null,
              verificationprogress: "not-a-number",
            },
          }),
        );
        return;
      }
      if (parsed.method === "getnetworkinfo") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "z3-probe",
            result: {
              subversion: 12345,
              connections: "  8 ",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "z3-probe",
          result: {
            size: "",
          },
        }),
      );
    });

    try {
      const client = new ZebraRpcClient({ rpcUrl: mockServer.url });
      const status = await client.pollStatus();
      expect(status.connectivity).toBe("online");
      expect(status.blocks).toBe(125);
      expect(status.headers).toBe(130);
      expect(status.estimatedHeight).toBe(130);
      expect(status.verificationProgress).toBe(0);
      expect(status.peerCount).toBe(8);
      expect(status.mempoolTxCount).toBe(0);
      expect(status.subversion).toBe("");
      expect(Number.isFinite(status.blocks)).toBe(true);
      expect(Number.isFinite(status.estimatedHeight)).toBe(true);
      expect(Number.isFinite(status.verificationProgress)).toBe(true);
      expect(Number.isFinite(status.peerCount)).toBe(true);
      expect(Number.isFinite(status.mempoolTxCount)).toBe(true);
    } finally {
      await mockServer.close();
    }
  });

  it("surfaces AbortError / TimeoutError / offline when aborted or timed out during HTTP 401 .cookie retry and preserves missing-cookie 401 fallback", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "z3-zebra-abort-401-"));
    const cookiePath = path.join(tempDir, ".cookie");
    await writeFile(cookiePath, "__cookie__:staleCookieToken", "utf8");

    const attemptsByMethod = new Map<string, number>();
    let notifyRetryHit: (() => void) | null = null;
    const resetAttempts = (): void => {
      attemptsByMethod.clear();
    };

    const mockServer = await startStallableHttpMock((_req, res, body) => {
      const parsed = JSON.parse(body) as { method: string };
      const attempt = (attemptsByMethod.get(parsed.method) ?? 0) + 1;
      attemptsByMethod.set(parsed.method, attempt);

      if (attempt === 1) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="zebra"' }).end("Unauthorized");
        return;
      }

      // Attempt 2 (.cookie retry): notify test and intentionally stall until aborted/timed out
      notifyRetryHit?.();
      notifyRetryHit = null;
    });

    try {
      const client = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        cookiePath,
        timeoutMs: 5000,
      });

      // 1. Abort during callReadOnly() 401 .cookie retry -> rejects with AbortError, not HTTP 401
      const retryArrived1 = new Promise<void>((resolve) => {
        notifyRetryHit = resolve;
      });
      const ctrl1 = new AbortController();
      const rpcPromise = client.callReadOnly("getblockchaininfo", [], ctrl1.signal);
      await retryArrived1;
      ctrl1.abort();

      await expect(rpcPromise).rejects.toMatchObject({ name: "AbortError" });
      expect(attemptsByMethod.get("getblockchaininfo")).toBe(2);

      // 2. Abort during pollStatus() 401 .cookie retry -> offline (not degraded / HTTP 401)
      resetAttempts();
      const retryArrived2 = new Promise<void>((resolve) => {
        notifyRetryHit = resolve;
      });
      const ctrl2 = new AbortController();
      const pollPromise = client.pollStatus({ signal: ctrl2.signal });
      await retryArrived2;
      ctrl2.abort();

      const status = await pollPromise;
      expect(status.connectivity).toBe("offline");
      expect(status.errorMessage).not.toContain("HTTP 401");
      expect(status.errorMessage).toMatch(/abort/i);

      // 3. Abort right as 401 arrives -> !signal?.aborted guard prevents issuing a 2nd request and still throws ZebraHttpError(401)
      const ctrl3 = new AbortController();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        ctrl3.abort();
        return new Response("Unauthorized", { status: 401 });
      });
      try {
        await expect(client.callReadOnly("getblockchaininfo", [], ctrl3.signal)).rejects.toThrow(
          "Zebra HTTP 401",
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }

      // 4. Internal timeoutMs expiry during stalled 401 .cookie retry (no external signal) -> TimeoutError / offline
      resetAttempts();
      const shortTimeoutClient = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        cookiePath,
        timeoutMs: 60,
      });
      await expect(shortTimeoutClient.callReadOnly("getblockchaininfo", [])).rejects.toMatchObject({
        name: "TimeoutError",
      });
      resetAttempts();
      const timedOutStatus = await shortTimeoutClient.pollStatus();
      expect(timedOutStatus.connectivity).toBe("offline");
      expect(timedOutStatus.errorMessage).not.toContain("HTTP 401");
      expect(timedOutStatus.errorMessage).toMatch(/timeout|timed out/i);

      // 5. Missing .cookie fallback without abort -> still surfaces HTTP 401 / degraded
      resetAttempts();
      const missingCookieClient = new ZebraRpcClient({
        rpcUrl: mockServer.url,
        cookiePath: path.join(tempDir, "missing.cookie"),
        timeoutMs: 5000,
      });
      await expect(missingCookieClient.callReadOnly("getblockchaininfo", [])).rejects.toThrow(
        "Zebra HTTP 401",
      );
      resetAttempts();
      const degradedStatus = await missingCookieClient.pollStatus();
      expect(degradedStatus.connectivity).toBe("degraded");
      expect(degradedStatus.errorMessage).toContain("HTTP 401");
    } finally {
      await mockServer.close();
    }
  });
});

describe("ZainoGrpcClient & ZalletRpcClient", () => {
  let tempDir: string | null = null;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("defaults Zaino grpcTarget to zaino:8137 and connects over real gRPC using embedded ZIP-307 descriptor + optional JSON-RPC", async () => {
    expect(DEFAULT_ZAINO_GRPC_TARGET).toBe("zaino:8137");
    const zainoFixture = await loadJsonFixture<{
      grpc: {
        GetLightdInfo: Record<string, unknown>;
        GetLatestBlock: Record<string, unknown>;
        GetLatestBlockZeroHeight: Record<string, unknown>;
      };
      rpc: {
        getblockchaininfo: Record<string, unknown>;
      };
    }>("z3-zaino-grpc.json");

    let returnZeroHeight = false;
    const grpcServer = await startMockZainoGrpcServer({
      GetLightdInfo: (_call, cb) => cb(null, zainoFixture.grpc.GetLightdInfo),
      GetLatestBlock: (_call, cb) =>
        cb(
          null,
          returnZeroHeight
            ? zainoFixture.grpc.GetLatestBlockZeroHeight
            : zainoFixture.grpc.GetLatestBlock,
        ),
    });

    const rpcServer = await startHttpMock((_req, res) => {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(zainoFixture.rpc.getblockchaininfo));
    });

    const client = new ZainoGrpcClient({
      grpcTarget: grpcServer.target,
      rpcUrl: rpcServer.url,
    });

    try {
      const status = await client.pollStatus();
      expect(status.connectivity).toBe("online");
      expect(typeof status.indexedHeight).toBe("number");
      expect(status.indexedHeight).toBe(120);
      expect(status.vendor).toBe("Zaino (Zingolabs)");
      expect(status.chainName).toBe("regtest");
      expect(status.rpcReachable).toBe(true);
      expect(status.rpcLatencyMs).toBeGreaterThanOrEqual(0);

      // Zero height with positive estimatedHeight => syncing
      returnZeroHeight = true;
      const syncing = await client.pollStatus();
      expect(syncing.connectivity).toBe("syncing");
      expect(syncing.indexedHeight).toBe(0);
    } finally {
      client.close();
      await Promise.all([grpcServer.close(), rpcServer.close()]);
    }
  });

  it("isolates primary Zaino grpcLatencyMs from slow optional JSON-RPC probe", async () => {
    const zainoFixture = await loadJsonFixture<{
      grpc: {
        GetLightdInfo: Record<string, unknown>;
        GetLatestBlock: Record<string, unknown>;
      };
      rpc: {
        getblockchaininfo: Record<string, unknown>;
      };
    }>("z3-zaino-grpc.json");

    const grpcServer = await startMockZainoGrpcServer({
      GetLightdInfo: (_call, cb) => cb(null, zainoFixture.grpc.GetLightdInfo),
      GetLatestBlock: (_call, cb) => cb(null, zainoFixture.grpc.GetLatestBlock),
    });

    const rpcServer = await startHttpMock((_req, res) => {
      setTimeout(() => {
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(zainoFixture.rpc.getblockchaininfo));
      }, 180);
    });

    const client = new ZainoGrpcClient({
      grpcTarget: grpcServer.target,
      rpcUrl: rpcServer.url,
    });

    try {
      const status = await client.pollStatus();
      expect(status.connectivity).toBe("online");
      expect(status.rpcReachable).toBe(true);
      expect(status.grpcLatencyMs).toBeLessThan(100);
      expect(status.rpcLatencyMs).toBeGreaterThanOrEqual(150);
    } finally {
      client.close();
      await Promise.all([grpcServer.close(), rpcServer.close()]);
    }
  });

  it("cancels an in-flight ZainoGrpcClient.pollStatus({ signal }) call immediately on signal.abort() without calling close()", async () => {
    let notifyInFlight!: () => void;
    const inFlightArrived = new Promise<void>((resolve) => {
      notifyInFlight = resolve;
    });
    const grpcServer = await startBlackholeZainoGrpcServer(() => notifyInFlight());

    const client = new ZainoGrpcClient({
      grpcTarget: grpcServer.target,
      timeoutMs: 5000,
    });
    const closeSpy = vi.spyOn(client, "close");

    try {
      const controller = new AbortController();
      const pollPromise = client.pollStatus({ signal: controller.signal });
      await inFlightArrived;

      const abortAt = performance.now();
      controller.abort();
      const status = await pollPromise;
      const elapsedMs = performance.now() - abortAt;

      expect(closeSpy).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(500);
      expect(status.connectivity).toBe("offline");
      expect(status.errorMessage).toMatch(/cancel/i);
    } finally {
      closeSpy.mockRestore();
      client.close();
      await grpcServer.close();
    }
  });

  it("handles Zallet getwalletstatus, .cookie/Basic auth, syncing state, and HTTP 401/403 -> degraded", async () => {
    const zalletFixture = await loadJsonFixture<{
      rpc: {
        getwalletstatus: Record<string, unknown>;
        getwalletstatusSyncing: Record<string, unknown>;
      };
    }>("z3-zallet-status.json");

    tempDir = await mkdtemp(path.join(os.tmpdir(), "z3-zallet-cookie-"));
    const cookiePath = path.join(tempDir, ".cookie");
    await writeFile(cookiePath, "__cookie__:zalletSecret123", "utf8");

    let mode: "online" | "syncing" | "unauth" | "forbidden" = "online";
    let methodSeen = "";

    const zalletMock = await startHttpMock((req, res, body) => {
      const parsed = JSON.parse(body) as { method: string };
      methodSeen = parsed.method;
      if (mode === "unauth") {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="zallet"' }).end("Unauthorized");
        return;
      }
      if (mode === "forbidden") {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const expectedCookie = `Basic ${Buffer.from("__cookie__:zalletSecret123", "utf8").toString("base64")}`;
      const expectedBasic = `Basic ${Buffer.from("walletuser:walletpass", "utf8").toString("base64")}`;
      if (
        req.headers.authorization !== expectedCookie &&
        req.headers.authorization !== expectedBasic
      ) {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(
          JSON.stringify(
            mode === "syncing"
              ? zalletFixture.rpc.getwalletstatusSyncing
              : zalletFixture.rpc.getwalletstatus,
          ),
        );
    });

    try {
      const cookieClient = new ZalletRpcClient({ rpcUrl: zalletMock.url, cookiePath });
      const online = await cookieClient.pollStatus();
      expect(methodSeen).toBe("getwalletstatus");
      expect(online.connectivity).toBe("online");
      expect(online.scannedHeight).toBe(120);
      expect(online.version).toBe("0.1.0-beta.3");

      mode = "syncing";
      const basicClient = new ZalletRpcClient({
        rpcUrl: zalletMock.url,
        rpcUser: "walletuser",
        rpcPassword: "walletpass",
      });
      const syncing = await basicClient.pollStatus();
      expect(syncing.connectivity).toBe("syncing");
      expect(syncing.scannedHeight).toBe(85);

      mode = "unauth";
      const degraded = await basicClient.pollStatus();
      expect(degraded.connectivity).toBe("degraded");
      expect(degraded.errorMessage).toContain("HTTP 401");

      mode = "forbidden";
      const forbidden = await basicClient.pollStatus();
      expect(forbidden.connectivity).toBe("degraded");
      expect(forbidden.errorMessage).toContain("HTTP 403");
    } finally {
      await zalletMock.close();
    }
  });

  it("surfaces AbortError / TimeoutError / offline when ZalletRpcClient aborts or times out during HTTP 401 .cookie retry and preserves missing-cookie 401 fallback", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "z3-zallet-abort-401-"));
    const cookiePath = path.join(tempDir, ".cookie");
    await writeFile(cookiePath, "__cookie__:staleZalletToken", "utf8");

    let attemptCount = 0;
    let notifyRetryHit: (() => void) | null = null;

    const zalletMock = await startStallableHttpMock((_req, res) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="zallet"' }).end("Unauthorized");
        return;
      }

      // Retry request: notify test and intentionally stall until aborted/timed out
      notifyRetryHit?.();
      notifyRetryHit = null;
    });

    try {
      const client = new ZalletRpcClient({
        rpcUrl: zalletMock.url,
        cookiePath,
        timeoutMs: 5000,
      });

      // 1. Abort during callReadOnly() 401 .cookie retry -> rejects with AbortError, not HTTP 401
      attemptCount = 0;
      const retryArrived1 = new Promise<void>((resolve) => {
        notifyRetryHit = resolve;
      });
      const ctrl1 = new AbortController();
      const rpcPromise = client.callReadOnly("getwalletstatus", [], ctrl1.signal);
      await retryArrived1;
      ctrl1.abort();

      await expect(rpcPromise).rejects.toMatchObject({ name: "AbortError" });
      expect(attemptCount).toBe(2);

      // 2. Abort during pollStatus() 401 .cookie retry -> offline (not degraded / HTTP 401)
      attemptCount = 0;
      const retryArrived2 = new Promise<void>((resolve) => {
        notifyRetryHit = resolve;
      });
      const ctrl2 = new AbortController();
      const pollPromise = client.pollStatus({ signal: ctrl2.signal });
      await retryArrived2;
      ctrl2.abort();

      const status = await pollPromise;
      expect(status.connectivity).toBe("offline");
      expect(status.errorMessage).not.toContain("HTTP 401");
      expect(status.errorMessage).toMatch(/abort/i);
      expect(attemptCount).toBe(2);

      // 3. Abort right as 401 arrives -> !signal?.aborted guard prevents issuing a 2nd request and still throws ZalletHttpError(401)
      const ctrl3 = new AbortController();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        ctrl3.abort();
        return new Response("Unauthorized", { status: 401 });
      });
      try {
        await expect(client.callReadOnly("getwalletstatus", [], ctrl3.signal)).rejects.toThrow(
          "Zallet HTTP 401",
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }

      // 4. Internal timeoutMs expiry during stalled 401 .cookie retry (no external signal) -> TimeoutError / offline
      const shortTimeoutClient = new ZalletRpcClient({
        rpcUrl: zalletMock.url,
        cookiePath,
        timeoutMs: 60,
      });
      attemptCount = 0;
      await expect(shortTimeoutClient.callReadOnly("getwalletstatus", [])).rejects.toMatchObject({
        name: "TimeoutError",
      });
      attemptCount = 0;
      const timedOutStatus = await shortTimeoutClient.pollStatus();
      expect(timedOutStatus.connectivity).toBe("offline");
      expect(timedOutStatus.errorMessage).not.toContain("HTTP 401");
      expect(timedOutStatus.errorMessage).toMatch(/timeout|timed out/i);

      // 5. Missing .cookie fallback without abort -> still surfaces HTTP 401 / degraded
      const missingCookieClient = new ZalletRpcClient({
        rpcUrl: zalletMock.url,
        cookiePath: path.join(tempDir, "missing.cookie"),
        timeoutMs: 5000,
      });
      attemptCount = 0;
      await expect(missingCookieClient.callReadOnly("getwalletstatus", [])).rejects.toThrow(
        "Zallet HTTP 401",
      );
      attemptCount = 0;
      const degradedStatus = await missingCookieClient.pollStatus();
      expect(degradedStatus.connectivity).toBe("degraded");
      expect(degradedStatus.errorMessage).toContain("HTTP 401");
    } finally {
      await zalletMock.close();
    }
  });

  it("bounds oversized RPC and /metrics payloads, handles HTML/non-JSON and null/array JSON-RPC cleanly, and wires TLS in ZainoGrpcClient", async () => {
    // 1. Oversized Content-Length and streaming body rejection across Zebra, Zaino RPC, and Zallet
    const zebraOversizedHeaders = new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" });
    const zainoOversized = new ZainoGrpcClient({
      grpcTarget: "127.0.0.1:8137",
      rpcUrl: "http://127.0.0.1:18233",
    });
    const zalletOversized = new ZalletRpcClient({ rpcUrl: "http://127.0.0.1:18234" });

    let streamCancelled = false;
    const makeOversizedStream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          streamCancelled = true;
        },
      });

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: {
            "Content-Length": String(5 * 1024 * 1024),
            "Content-Type": "application/json",
          },
        }),
      );
      await expect(zebraOversizedHeaders.callReadOnly("getblockchaininfo")).rejects.toThrow(
        "byte limit",
      );

      streamCancelled = false;
      fetchSpy.mockResolvedValueOnce(
        new Response(makeOversizedStream(), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await expect(zainoOversized.callReadOnlyRpc("getblockchaininfo")).rejects.toThrow(
        "byte limit",
      );
      expect(streamCancelled).toBe(true);

      fetchSpy.mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: {
            "Content-Length": String(5 * 1024 * 1024),
            "Content-Type": "application/json",
          },
        }),
      );
      await expect(zalletOversized.callReadOnly("getwalletstatus")).rejects.toThrow("byte limit");

      // 2. Oversized /metrics Prometheus payload safely returns {} without crashing pollStatus
      const zebraMetricsClient = new ZebraRpcClient({
        rpcUrl: "http://127.0.0.1:18232",
        metricsUrl: "http://127.0.0.1:19999/metrics",
      });
      fetchSpy.mockResolvedValueOnce(
        new Response("# HELP huge\nzebra_blocks 1\n", {
          status: 200,
          headers: { "Content-Length": String(3 * 1024 * 1024) },
        }),
      );
      await expect(zebraMetricsClient.scrapePrometheusMetrics()).resolves.toEqual({});

      // 3. HTTP 502 HTML error page -> clean non-JSON HTML summary without raw markup
      fetchSpy.mockResolvedValueOnce(
        new Response("<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>", {
          status: 502,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      );
      await expect(zebraOversizedHeaders.callReadOnly("getblockchaininfo")).rejects.toThrow(
        "Zebra HTTP 502: non-JSON HTML response (502 Bad Gateway)",
      );

      // 4. HTTP 200 returning HTML/non-JSON -> clean error without raw HTML or SyntaxError
      fetchSpy.mockResolvedValueOnce(
        new Response("<!DOCTYPE html><html><body>Login Portal</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      );
      await expect(zalletOversized.callReadOnly("getwalletstatus")).rejects.toThrow(
        "non-JSON HTML response",
      );

      // 5. HTTP 200 returning JSON null or JSON array -> clean invalid JSON-RPC object error
      fetchSpy.mockResolvedValueOnce(
        new Response("null", { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      await expect(zebraOversizedHeaders.callReadOnly("getblockchaininfo")).rejects.toThrow(
        "invalid JSON-RPC object",
      );

      fetchSpy.mockResolvedValueOnce(
        new Response("[1,2,3]", { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      await expect(zainoOversized.callReadOnlyRpc("getblockchaininfo")).rejects.toThrow(
        "invalid JSON-RPC object",
      );
    } finally {
      fetchSpy.mockRestore();
    }

    // 6. ZainoGrpcClient({ useTls: true }) fails TLS handshake against an insecure server (while useTls: false succeeds)
    const zainoFixture = await loadJsonFixture<{
      grpc: {
        GetLightdInfo: Record<string, unknown>;
        GetLatestBlock: Record<string, unknown>;
      };
    }>("z3-zaino-grpc.json");
    const insecureGrpcSrv = await startMockZainoGrpcServer({
      GetLightdInfo: (_call, cb) => cb(null, zainoFixture.grpc.GetLightdInfo),
      GetLatestBlock: (_call, cb) => cb(null, zainoFixture.grpc.GetLatestBlock),
    });

    const plainClient = new ZainoGrpcClient({
      grpcTarget: insecureGrpcSrv.target,
      useTls: false,
      timeoutMs: 1000,
    });
    const tlsClient = new ZainoGrpcClient({
      grpcTarget: insecureGrpcSrv.target,
      useTls: true,
      timeoutMs: 1000,
    });
    try {
      const plainRes = await plainClient.pollStatus();
      expect(plainRes.connectivity).toBe("online");

      const tlsRes = await tlsClient.pollStatus();
      expect(tlsRes.connectivity).toBe("offline");
      expect(tlsRes.errorMessage).toBeTruthy();
    } finally {
      plainClient.close();
      tlsClient.close();
      await insecureGrpcSrv.close();
    }
  });
});

describe("RingBufferStore & Serialized Z3Poller", () => {
  it("fixes zero-height lag and exports windowed columnar uPlot history with nearest-rank p50/p95", () => {
    expect(computeIndexerLag(105, 0)).toBe(105);
    expect(computeIndexerLag(0, 0)).toBe(0);
    expect(computeIndexerLag(105, 100)).toBe(5);
    expect(computeIndexerLag(100, 120)).toBe(0);
    expect(computeIndexerLag(Number.NaN, 10)).toBe(0);

    expect(computePercentile([10, 20, 30, 40, 50], 0.5)).toBe(30);
    expect(computePercentile([10, 20, 30, 40, 50], 0.95)).toBe(50);
    expect(computePercentile([], 0.5)).toBeNull();

    const store = new RingBufferStore(20);
    const baseSec = 1_734_740_000;
    const mkSnap = (
      offsetSec: number,
      zebraBlocks: number,
      zainoHeight: number,
      zainoConn: "online" | "syncing" | "offline",
      zMs: number,
      iMs: number,
    ): Z3HealthSnapshot => ({
      timestampSec: baseSec + offsetSec,
      timestampMs: (baseSec + offsetSec) * 1000,
      demoMode: false,
      overallStatus: zainoConn === "offline" ? "degraded" : "online",
      zebra: {
        connectivity: "online",
        chain: "main",
        blocks: zebraBlocks,
        headers: zebraBlocks,
        estimatedHeight: zebraBlocks,
        verificationProgress: 1,
        peerCount: 12,
        mempoolTxCount: 3,
        subversion: "/Zebra:7.0.0/",
        rpcLatencyMs: zMs,
      },
      zaino: {
        connectivity: zainoConn,
        version: "0.3.0",
        vendor: "Zaino",
        chainName: "main",
        indexedHeight: zainoHeight,
        consensusBranchId: "nu6.3",
        grpcLatencyMs: iMs,
      },
      zallet: { connectivity: "not_configured" },
      indexerLagBlocks: zainoConn === "offline" ? 0 : computeIndexerLag(zebraBlocks, zainoHeight),
    });

    // Outside 15m window (20m ago)
    store.push(mkSnap(-1200, 90, 90, "online", 50, 40));
    // Inside 15m window
    store.push(mkSnap(-600, 100, 0, "syncing", 10, 5));
    store.push(mkSnap(-300, 105, 100, "online", 20, 15));
    store.push(mkSnap(0, 110, 0, "offline", 30, 999));

    const h15m = store.queryHistory("15m");
    expect(h15m.timestamps).toEqual([baseSec - 600, baseSec - 300, baseSec]);
    expect(h15m.zebraHeight).toEqual([100, 105, 110]);
    expect(h15m.zainoHeight).toEqual([0, 100, null]);
    expect(h15m.lagBlocks).toEqual([100, 5, null]);
    expect(h15m.zainoGrpcMs).toEqual([5, 15, null]);
    // 999ms from offline zaino sample must be excluded from latencies
    expect(h15m.latencies.zebra).toEqual({ p50: 20, p95: 30 });
    expect(h15m.latencies.zaino).toEqual({ p50: 5, p95: 15 });
    expect(h15m.latencies.zallet).toEqual({ p50: null, p95: null });

    const h1h = store.queryHistory("1h");
    expect(h1h.timestamps).toHaveLength(4);
    expect(computeLatencySummary(store.recent(4)).zebra.p95).toBe(50);
  });

  it("serializes async polling (no overlap), enforces monotonic timestamps, normalizes zero-height lag, and closes zaino on stop", async () => {
    let activeCalls = 0;
    let maxConcurrency = 0;
    let zainoClosed = false;

    const fakeZebra = {
      pollStatus: vi.fn(async () => {
        activeCalls += 1;
        maxConcurrency = Math.max(maxConcurrency, activeCalls);
        await new Promise((r) => setTimeout(r, 30));
        activeCalls -= 1;
        return {
          connectivity: "online" as const,
          chain: "regtest",
          blocks: 120,
          headers: 120,
          estimatedHeight: 120,
          verificationProgress: 1,
          peerCount: 4,
          mempoolTxCount: 1,
          subversion: "/Zebra:7.0.0/",
          rpcLatencyMs: 10,
        };
      }),
    } as unknown as ZebraRpcClient;

    const fakeZaino = {
      pollStatus: vi.fn(async () => ({
        connectivity: "online" as const,
        version: "0.3.0",
        vendor: "Zaino",
        chainName: "regtest",
        indexedHeight: 0,
        consensusBranchId: "c8e71055",
        grpcLatencyMs: 6,
      })),
      close: vi.fn(() => {
        zainoClosed = true;
      }),
    } as unknown as ZainoGrpcClient;

    const fakeZallet = {
      pollStatus: vi.fn(async () => ({ connectivity: "not_configured" as const })),
    } as unknown as ZalletRpcClient;

    const store = new RingBufferStore(20);
    const poller = new Z3Poller({
      zebra: fakeZebra,
      zaino: fakeZaino,
      zallet: fakeZallet,
      store,
      demoMode: false,
      intervalMs: 10,
    });

    // Zero-height lag & syncing normalization + coalesced pollOnce
    const [s1, s2] = await Promise.all([poller.pollOnce(), poller.pollOnce()]);
    expect(s1).toBe(s2);
    expect(s1.zaino.connectivity).toBe("syncing");
    expect(s1.indexerLagBlocks).toBe(120);
    expect(s1.overallStatus).toBe("syncing");
    expect(maxConcurrency).toBe(1);

    // Back-to-back monotonic timestamps even if Date.now() moves backwards
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValueOnce(1_700_000_000_000);
    const back1 = await poller.pollOnce();
    nowSpy.mockReturnValueOnce(1_699_999_000_000);
    const back2 = await poller.pollOnce();
    expect(back2.timestampSec!).toBeGreaterThan(back1.timestampSec!);
    expect(back2.timestampMs).toBeGreaterThan(back1.timestampMs);
    nowSpy.mockRestore();

    // Start serialized loop and ensure maxConcurrency stays 1 across ticks
    poller.start();
    await new Promise((r) => setTimeout(r, 90));
    await poller.close();
    expect(maxConcurrency).toBe(1);
    expect(zainoClosed).toBe(true);
    expect(poller.isRunning()).toBe(false);
  });

  it("preserves genesis lagBlocks=0 in RingBufferStore.queryHistory and derives not_configured overallStatus cleanly", () => {
    const store = new RingBufferStore(10);
    const ts = 1_734_740_100;
    store.push({
      timestampSec: ts,
      timestampMs: ts * 1000,
      demoMode: false,
      overallStatus: "online",
      zebra: {
        connectivity: "online",
        chain: "regtest",
        blocks: 0,
        headers: 0,
        estimatedHeight: 0,
        verificationProgress: 1,
        peerCount: 0,
        mempoolTxCount: 0,
        subversion: "/Zebra:7.0.0/",
        rpcLatencyMs: 3,
      },
      zaino: {
        connectivity: "online",
        version: "0.3.0",
        vendor: "Zaino",
        chainName: "regtest",
        indexedHeight: 0,
        consensusBranchId: "c8e71055",
        grpcLatencyMs: 2,
      },
      zallet: { connectivity: "not_configured" },
      indexerLagBlocks: 0,
    });

    const hist = store.queryHistory("15m");
    expect(hist.zebraHeight).toEqual([0]);
    expect(hist.zainoHeight).toEqual([0]);
    expect(hist.lagBlocks).toEqual([0]);

    const unconfiguredZebra = {
      connectivity: "not_configured" as const,
      chain: "unknown",
      blocks: 0,
      headers: 0,
      estimatedHeight: 0,
      verificationProgress: 0,
      peerCount: 0,
      mempoolTxCount: 0,
      subversion: "",
      rpcLatencyMs: 0,
    };
    const unconfiguredZaino = {
      connectivity: "not_configured" as const,
      version: "",
      vendor: "Zaino",
      chainName: "",
      indexedHeight: 0,
      consensusBranchId: "",
      grpcLatencyMs: 0,
    };
    const onlineZaino = {
      ...unconfiguredZaino,
      connectivity: "online" as const,
    };
    const offlineZaino = {
      ...unconfiguredZaino,
      connectivity: "offline" as const,
    };

    expect(
      deriveOverallStatus(
        unconfiguredZebra,
        unconfiguredZaino,
        { connectivity: "not_configured" },
        0,
      ),
    ).toBe("not_configured");
    expect(
      deriveOverallStatus(unconfiguredZebra, onlineZaino, { connectivity: "not_configured" }, 0),
    ).toBe("not_configured");
    expect(
      deriveOverallStatus(unconfiguredZebra, offlineZaino, { connectivity: "not_configured" }, 0),
    ).toBe("degraded");
  });

  it("prevents duplicate polling timer chains on rapid stop/start while a poll is in-flight", async () => {
    let activeCalls = 0;
    let maxConcurrency = 0;
    let totalCalls = 0;

    const fakeZebra = {
      pollStatus: vi.fn(async () => {
        activeCalls += 1;
        totalCalls += 1;
        maxConcurrency = Math.max(maxConcurrency, activeCalls);
        await new Promise((r) => setTimeout(r, 40));
        activeCalls -= 1;
        return {
          connectivity: "online" as const,
          chain: "regtest",
          blocks: 10,
          headers: 10,
          estimatedHeight: 10,
          verificationProgress: 1,
          peerCount: 1,
          mempoolTxCount: 0,
          subversion: "/Zebra:7.0.0/",
          rpcLatencyMs: 5,
        };
      }),
    } as unknown as ZebraRpcClient;

    const fakeZaino = {
      pollStatus: vi.fn(async () => ({
        connectivity: "online" as const,
        version: "0.3.0",
        vendor: "Zaino",
        chainName: "regtest",
        indexedHeight: 10,
        consensusBranchId: "c8e71055",
        grpcLatencyMs: 4,
      })),
    } as unknown as ZainoGrpcClient;

    const fakeZallet = {
      pollStatus: vi.fn(async () => ({ connectivity: "not_configured" as const })),
    } as unknown as ZalletRpcClient;

    const store = new RingBufferStore(20);
    const poller = new Z3Poller({
      zebra: fakeZebra,
      zaino: fakeZaino,
      zallet: fakeZallet,
      store,
      demoMode: false,
      intervalMs: 25,
    });

    poller.start();
    // Wait until the initial poll is actively in-flight
    await new Promise((r) => setTimeout(r, 10));
    void poller.stop();
    poller.start();

    await new Promise((r) => setTimeout(r, 140));
    await poller.stop();
    const countAtStop = totalCalls;

    await new Promise((r) => setTimeout(r, 80));
    expect(maxConcurrency).toBe(1);
    expect(totalCalls).toBe(countAtStop);
    expect(poller.isRunning()).toBe(false);
  });

  it.each([30, 0])(
    "stop({ abortInFlight: true, timeoutMs: %i }) aborts in-flight poll and skips store.push / emit('snapshot') even if slow client settles later",
    async (timeoutMs) => {
      let capturedSignal: AbortSignal | undefined;
      let notifyStarted!: () => void;
      const pollStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      let resolveSlowZebra!: (status: Awaited<ReturnType<ZebraRpcClient["pollStatus"]>>) => void;
      const slowZebraPromise = new Promise<Awaited<ReturnType<ZebraRpcClient["pollStatus"]>>>(
        (resolve) => {
          resolveSlowZebra = resolve;
        },
      );

      const fakeZebra = {
        pollStatus: vi.fn((opts?: { signal?: AbortSignal }) => {
          capturedSignal = opts?.signal;
          notifyStarted();
          return slowZebraPromise;
        }),
      } as unknown as ZebraRpcClient;

      const fakeZaino = {
        pollStatus: vi.fn(async () => ({
          connectivity: "online" as const,
          version: "0.3.0",
          vendor: "Zaino",
          chainName: "regtest",
          indexedHeight: 10,
          consensusBranchId: "c8e71055",
          grpcLatencyMs: 3,
        })),
      } as unknown as ZainoGrpcClient;

      const fakeZallet = {
        pollStatus: vi.fn(async () => ({ connectivity: "not_configured" as const })),
      } as unknown as ZalletRpcClient;

      const store = new RingBufferStore(20);
      const pushSpy = vi.spyOn(store, "push");
      const poller = new Z3Poller({
        zebra: fakeZebra,
        zaino: fakeZaino,
        zallet: fakeZallet,
        store,
        demoMode: false,
      });
      const onSnapshot = vi.fn();
      poller.on("snapshot", onSnapshot);

      const inFlight = poller.pollOnce();
      await pollStarted;

      const t0 = performance.now();
      await poller.stop({ abortInFlight: true, timeoutMs });
      const stopElapsedMs = performance.now() - t0;

      expect(stopElapsedMs).toBeLessThan(timeoutMs === 0 ? 50 : 250);
      expect(capturedSignal?.aborted).toBe(true);
      expect(pushSpy).not.toHaveBeenCalled();
      expect(onSnapshot).not.toHaveBeenCalled();
      expect(store.size()).toBe(0);

      // Slow client settles after stop() already returned
      resolveSlowZebra({
        connectivity: "online",
        chain: "regtest",
        blocks: 10,
        headers: 10,
        estimatedHeight: 10,
        verificationProgress: 1,
        peerCount: 2,
        mempoolTxCount: 0,
        subversion: "/Zebra:7.0.0/",
        rpcLatencyMs: 500,
      });
      await inFlight;

      expect(pushSpy).not.toHaveBeenCalled();
      expect(onSnapshot).not.toHaveBeenCalled();
      expect(store.size()).toBe(0);
      expect(store.latest()).toBeNull();
    },
  );

  it("scrubs newlines, AGE keys, quoted/unquoted secrets, and standalone Bearer tokens in sanitizeClientError and summarizeHttpErrorBody", async () => {
    const raw =
      'line1\nline2\tAGE-SECRET-KEY-1QQQQQQQQQQQQQQ rpcpassword=rpcPass1 secret=sec2 token=tok3 Bearer standAloneTok456 {"password": "quotedPass5"}';
    const scrubbed = sanitizeClientError(new Error(raw));
    expect(scrubbed).not.toMatch(/[\r\n\t]/);
    for (const leaked of [
      "QQQQQQQQ",
      "rpcPass1",
      "sec2",
      "tok3",
      "standAloneTok456",
      "quotedPass5",
    ]) {
      expect(scrubbed).not.toContain(leaked);
    }

    const errResp = new Response(JSON.stringify({ error: { code: -32000, message: raw } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
    const summary = await summarizeHttpErrorBody(errResp, "Zebra");
    expect(summary).toContain("RPC -32000:");
    expect(summary).not.toMatch(/[\r\n\t]/);
    expect(summary).not.toContain("rpcPass1");
    expect(summary).not.toContain("QQQQQQQQ");
  });
});
