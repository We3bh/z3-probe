import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PROTO_PATH = `${REPO_ROOT}/proto/service.proto`;

export async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export interface MockZebraOptions {
  chain?: string;
  blocks?: number;
  headers?: number;
  estimatedHeight?: number;
  verificationProgress?: number;
  peerCount?: number;
  mempoolTxCount?: number;
  subversion?: string;
  expectedAuthHeader?: string;
  healthyOk?: boolean;
  readyOk?: boolean;
  metricsBody?: string;
  delayMs?: number;
  rpcStatusOverride?: number;
}

export interface MockZebraHandle {
  port: number;
  rpcUrl: string;
  healthUrl: string;
  readyUrl: string;
  metricsUrl: string;
  recordedMethods: string[];
  recordedAuthHeaders: Array<string | undefined>;
  update: (patch: Partial<MockZebraOptions>) => void;
  close: () => Promise<void>;
}

export async function startMockZebraServer(
  initial: MockZebraOptions = {},
): Promise<MockZebraHandle> {
  const state: MockZebraOptions = {
    chain: "main",
    blocks: 3_620_500,
    headers: 3_620_500,
    estimatedHeight: 3_620_500,
    verificationProgress: 1.0,
    peerCount: 24,
    mempoolTxCount: 7,
    subversion: "/Zebra:7.0.0/",
    healthyOk: true,
    readyOk: true,
    metricsBody: [
      "# HELP zebra_sync_blocks Current synced block height",
      "# TYPE zebra_sync_blocks gauge",
      "zebra_sync_blocks 3620500 1735689600000",
      "zebra_rpc_errors_total 0 1735689600000",
    ].join("\n"),
    ...initial,
  };

  const recordedMethods: string[] = [];
  const recordedAuthHeaders: Array<string | undefined> = [];

  const server: Server = createHttpServer(async (req, res) => {
    if (state.delayMs && state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthy") {
      res.writeHead(state.healthyOk ? 200 : 503, { "Content-Type": "text/plain" });
      res.end(state.healthyOk ? "ok" : "unhealthy");
      return;
    }
    if (req.method === "GET" && url === "/ready") {
      res.writeHead(state.readyOk ? 200 : 503, { "Content-Type": "text/plain" });
      res.end(state.readyOk ? "ready" : "not ready");
      return;
    }
    if (req.method === "GET" && url === "/metrics") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
      res.end(state.metricsBody ?? "");
      return;
    }

    if (req.method === "POST") {
      const auth = req.headers.authorization;
      recordedAuthHeaders.push(auth);

      if (state.expectedAuthHeader && auth !== state.expectedAuthHeader) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (state.rpcStatusOverride && state.rpcStatusOverride !== 200) {
        sendJson(res, state.rpcStatusOverride, { error: "Simulated Zebra HTTP failure" });
        return;
      }

      const raw = await readBody(req);
      let reqPayload: { id?: unknown; method?: string; params?: unknown[] } = {};
      try {
        reqPayload = JSON.parse(raw || "{}") as {
          id?: unknown;
          method?: string;
          params?: unknown[];
        };
      } catch {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      const method = String(reqPayload.method ?? "");
      recordedMethods.push(method);

      switch (method) {
        case "getblockchaininfo":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqPayload.id ?? null,
            result: {
              chain: state.chain,
              blocks: state.blocks,
              headers: state.headers,
              estimatedheight: state.estimatedHeight,
              verificationprogress: state.verificationProgress,
            },
          });
          return;
        case "getnetworkinfo":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqPayload.id ?? null,
            result: {
              subversion: state.subversion,
              connections: state.peerCount,
            },
          });
          return;
        case "getpeerinfo":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqPayload.id ?? null,
            result: [],
          });
          return;
        case "getmempoolinfo":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqPayload.id ?? null,
            result: {
              size: state.mempoolTxCount,
              bytes: (state.mempoolTxCount ?? 0) * 512,
            },
          });
          return;
        case "getblockcount":
          sendJson(res, 200, { jsonrpc: "2.0", id: reqPayload.id ?? null, result: state.blocks });
          return;
        default:
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqPayload.id ?? null,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
          return;
      }
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock Zebra failed to bind");
  }
  const base = `http://127.0.0.1:${addr.port}`;

  return {
    port: addr.port,
    rpcUrl: base,
    healthUrl: `${base}/healthy`,
    readyUrl: `${base}/ready`,
    metricsUrl: `${base}/metrics`,
    recordedMethods,
    recordedAuthHeaders,
    update(patch) {
      Object.assign(state, patch);
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface MockZainoOptions {
  version?: string;
  vendor?: string;
  chainName?: string;
  blockHeight?: number;
  consensusBranchId?: string;
  delayMs?: number;
  grpcErrorCode?: number;
  grpcErrorMessage?: string;
  enableJsonRpc?: boolean;
  rpcStatusOverride?: number;
}

export interface MockZainoHandle {
  grpcPort: number;
  grpcTarget: string;
  rpcUrl?: string;
  recordedGrpcMethods: string[];
  recordedRpcMethods: string[];
  update: (patch: Partial<MockZainoOptions>) => void;
  close: () => Promise<void>;
}

export async function startMockZainoServer(
  initial: MockZainoOptions = {},
): Promise<MockZainoHandle> {
  const state: MockZainoOptions = {
    version: "0.3.0",
    vendor: "Zaino (Testnet)",
    chainName: "main",
    blockHeight: 3_620_498,
    consensusBranchId: "nu6.3",
    enableJsonRpc: false,
    ...initial,
  };

  const recordedGrpcMethods: string[] = [];
  const recordedRpcMethods: string[] = [];

  const packageDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(packageDef) as Record<string, unknown>;
  const cashPkg = loaded.cash as Record<string, unknown>;
  const zPkg = cashPkg.z as Record<string, unknown>;
  const walletPkg = zPkg.wallet as Record<string, unknown>;
  const sdkPkg = walletPkg.sdk as Record<string, unknown>;
  const rpcPkg = sdkPkg.rpc as Record<string, unknown>;
  const streamer = rpcPkg.CompactTxStreamer as grpc.ServiceClientConstructor & {
    service: grpc.ServiceDefinition;
  };

  const grpcServer = new grpc.Server();

  grpcServer.addService(streamer.service, {
    GetLightdInfo: (
      _call: grpc.ServerUnaryCall<unknown, unknown>,
      callback: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      recordedGrpcMethods.push("GetLightdInfo");
      const run = () => {
        if (state.grpcErrorCode !== undefined) {
          callback({
            code: state.grpcErrorCode,
            message: state.grpcErrorMessage ?? "Simulated Zaino gRPC error",
          });
          return;
        }
        callback(null, {
          version: state.version,
          vendor: state.vendor,
          taddrSupport: true,
          chainName: state.chainName,
          saplingActivationHeight: 419200,
          consensusBranchId: state.consensusBranchId,
          blockHeight: state.blockHeight,
          estimatedHeight: state.blockHeight,
          zcashdBuild: "v7.0.0",
          zcashdSubversion: "/Zebra:7.0.0/",
        });
      };
      if (state.delayMs && state.delayMs > 0) {
        setTimeout(run, state.delayMs);
      } else {
        run();
      }
    },
    GetLatestBlock: (
      _call: grpc.ServerUnaryCall<unknown, unknown>,
      callback: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      recordedGrpcMethods.push("GetLatestBlock");
      const run = () => {
        if (state.grpcErrorCode !== undefined) {
          callback({
            code: state.grpcErrorCode,
            message: state.grpcErrorMessage ?? "Simulated Zaino gRPC error",
          });
          return;
        }
        callback(null, {
          height: state.blockHeight,
          hash: Buffer.alloc(32, 0xaa),
        });
      };
      if (state.delayMs && state.delayMs > 0) {
        setTimeout(run, state.delayMs);
      } else {
        run();
      }
    },
  });

  const grpcPort = await new Promise<number>((resolve, reject) => {
    grpcServer.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
      if (err) reject(err);
      else resolve(port);
    });
  });

  let rpcServer: Server | null = null;
  let rpcUrl: string | undefined;

  if (state.enableJsonRpc) {
    rpcServer = createHttpServer(async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (state.rpcStatusOverride && state.rpcStatusOverride !== 200) {
        sendJson(res, state.rpcStatusOverride, { error: "Simulated Zaino RPC error" });
        return;
      }
      const raw = await readBody(req);
      const parsed = JSON.parse(raw || "{}") as { id?: unknown; method?: string };
      const method = String(parsed.method ?? "");
      recordedRpcMethods.push(method);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: parsed.id ?? null,
        result: {
          chain: state.chainName,
          blocks: state.blockHeight,
        },
      });
    });

    await new Promise<void>((resolve, reject) => {
      rpcServer!.once("error", reject);
      rpcServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = rpcServer.address();
    if (addr && typeof addr !== "string") {
      rpcUrl = `http://127.0.0.1:${addr.port}`;
    }
  }

  return {
    grpcPort,
    grpcTarget: `127.0.0.1:${grpcPort}`,
    rpcUrl,
    recordedGrpcMethods,
    recordedRpcMethods,
    update(patch) {
      Object.assign(state, patch);
    },
    async close() {
      await new Promise<void>((resolve) => {
        grpcServer.tryShutdown(() => resolve());
      });
      if (rpcServer) {
        await new Promise<void>((resolve, reject) => {
          rpcServer!.close((err) => (err ? reject(err) : resolve()));
        });
      }
    },
  };
}

export interface MockZalletOptions {
  version?: string;
  scannedHeight?: number;
  expectedAuthHeader?: string;
  httpStatusOverride?: number;
  delayMs?: number;
}

export interface MockZalletHandle {
  port: number;
  rpcUrl: string;
  recordedMethods: string[];
  recordedAuthHeaders: Array<string | undefined>;
  update: (patch: Partial<MockZalletOptions>) => void;
  close: () => Promise<void>;
}

export async function startMockZalletServer(
  initial: MockZalletOptions = {},
): Promise<MockZalletHandle> {
  const state: MockZalletOptions = {
    version: "0.1.0-beta.3",
    scannedHeight: 3_620_490,
    ...initial,
  };

  const recordedMethods: string[] = [];
  const recordedAuthHeaders: Array<string | undefined> = [];

  const server: Server = createHttpServer(async (req, res) => {
    if (state.delayMs && state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }

    const auth = req.headers.authorization;
    recordedAuthHeaders.push(auth);

    if (state.httpStatusOverride && state.httpStatusOverride !== 200) {
      sendJson(res, state.httpStatusOverride, {
        error: "Simulated Zallet HTTP status",
      });
      return;
    }

    if (state.expectedAuthHeader && auth !== state.expectedAuthHeader) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Basic realm="Zallet"',
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const raw = await readBody(req);
    const reqPayload = JSON.parse(raw || "{}") as { id?: unknown; method?: string };
    const method = String(reqPayload.method ?? "");
    recordedMethods.push(method);

    if (method === "getwalletstatus") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: reqPayload.id ?? null,
        result: {
          version: state.version,
          scanned_height: state.scannedHeight,
          blocks: state.scannedHeight,
          syncing: false,
        },
      });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: reqPayload.id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock Zallet failed to bind");
  }

  return {
    port: addr.port,
    rpcUrl: `http://127.0.0.1:${addr.port}`,
    recordedMethods,
    recordedAuthHeaders,
    update(patch) {
      Object.assign(state, patch);
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
