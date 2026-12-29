import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  type AllowedZainoMethod,
  type AllowedZainoRpcMethod,
  assertReadOnlyMethod,
  READ_ONLY_ZAINO_METHODS,
  READ_ONLY_ZAINO_RPC_METHODS,
  type ZainoIndexerStatus,
} from "../../shared/contracts.ts";

export const DEFAULT_ZAINO_GRPC_TARGET = "zaino:8137";

export const COMPACT_TX_STREAMER_DESCRIPTOR: Parameters<typeof protoLoader.fromJSON>[0] = {
  nested: {
    cash: {
      nested: {
        z: {
          nested: {
            wallet: {
              nested: {
                sdk: {
                  nested: {
                    rpc: {
                      nested: {
                        Empty: { fields: {} },
                        ChainSpec: { fields: {} },
                        BlockID: {
                          fields: {
                            height: { type: "uint64", id: 1 },
                            hash: { type: "bytes", id: 2 },
                          },
                        },
                        LightdInfo: {
                          fields: {
                            version: { type: "string", id: 1 },
                            vendor: { type: "string", id: 2 },
                            taddrSupport: { type: "bool", id: 3 },
                            chainName: { type: "string", id: 4 },
                            saplingActivationHeight: { type: "uint64", id: 5 },
                            consensusBranchId: { type: "string", id: 6 },
                            blockHeight: { type: "uint64", id: 7 },
                            gitCommit: { type: "string", id: 8 },
                            branch: { type: "string", id: 9 },
                            buildDate: { type: "string", id: 10 },
                            buildUser: { type: "string", id: 11 },
                            estimatedHeight: { type: "uint64", id: 12 },
                            zcashdBuild: { type: "string", id: 13 },
                            zcashdSubversion: { type: "string", id: 14 },
                            donationAddress: { type: "string", id: 15 },
                            upgradeName: { type: "string", id: 16 },
                            upgradeHeight: { type: "uint64", id: 17 },
                            lightwalletProtocolVersion: { type: "string", id: 18 },
                          },
                        },
                        CompactTxStreamer: {
                          methods: {
                            GetLatestBlock: {
                              requestType: "ChainSpec",
                              responseType: "BlockID",
                              comment: "Read-only latest indexed block height",
                            },
                            GetLightdInfo: {
                              requestType: "Empty",
                              responseType: "LightdInfo",
                              comment: "Read-only lightwalletd/Zaino server info",
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export interface ZainoClientConfig {
  grpcTarget?: string;
  rpcUrl?: string;
  protoPath?: string;
  timeoutMs?: number;
  useTls?: boolean;
}

export interface CompactTxStreamerTransport {
  invoke(method: AllowedZainoMethod, deadlineMs: number): Promise<Record<string, unknown>>;
  close?(): void;
}

type ZainoServiceClient = InstanceType<grpc.ServiceClientConstructor>;

type GrpcTreeNode =
  grpc.GrpcObject | grpc.ServiceClientConstructor | grpc.ProtobufTypeDefinition | undefined;

function isGrpcObject(value: GrpcTreeNode): value is grpc.GrpcObject {
  return typeof value === "object" && value !== null && !("format" in value);
}

function isServiceClientConstructor(value: GrpcTreeNode): value is grpc.ServiceClientConstructor {
  return typeof value === "function" && "serviceName" in value;
}

let cachedServiceConstructor: grpc.ServiceClientConstructor | null = null;

function getCompactTxStreamerConstructor(): grpc.ServiceClientConstructor {
  if (cachedServiceConstructor) return cachedServiceConstructor;

  const packageDef = protoLoader.fromJSON(COMPACT_TX_STREAMER_DESCRIPTOR, {
    longs: Number,
    defaults: true,
    oneofs: true,
  });
  const grpcRoot = grpc.loadPackageDefinition(packageDef);

  let current: grpc.GrpcObject = grpcRoot;
  for (const segment of ["cash", "z", "wallet", "sdk", "rpc"] as const) {
    const next = current[segment];
    if (!isGrpcObject(next)) {
      throw new Error(`Embedded ZIP-307 descriptor missing namespace "${segment}"`);
    }
    current = next;
  }

  const ctor = current.CompactTxStreamer;
  if (!isServiceClientConstructor(ctor)) {
    throw new Error("Embedded ZIP-307 descriptor missing CompactTxStreamer service");
  }
  cachedServiceConstructor = ctor;
  return ctor;
}

function sanitizeClientError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED_CREDENTIALS]@")
    .replace(
      /(Authorization\s*[:=]\s*(?:Basic|Bearer)\s+)[A-Za-z0-9+/=._-]+/gi,
      "$1[REDACTED_AUTH]",
    )
    .replace(/__cookie__:[A-Za-z0-9+/=_-]+/g, "__cookie__:[REDACTED_COOKIE]");
}

type UnaryFn = (
  request: Record<string, never>,
  options: grpc.CallOptions,
  callback: (err: grpc.ServiceError | null, response?: Record<string, unknown>) => void,
) => grpc.ClientUnaryCall;

function buildRequestSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
}

export class ZainoGrpcClient {
  private readonly grpcTarget: string;
  private readonly rpcUrl: string;
  private readonly timeoutMs: number;
  private readonly useTls: boolean;
  private readonly transport?: CompactTxStreamerTransport;
  private grpcClient: ZainoServiceClient | null = null;

  constructor(config: ZainoClientConfig = {}, transport?: CompactTxStreamerTransport) {
    this.grpcTarget = (config.grpcTarget ?? DEFAULT_ZAINO_GRPC_TARGET).trim();
    this.rpcUrl = (config.rpcUrl ?? "").trim();
    this.timeoutMs = config.timeoutMs ?? 3500;
    this.useTls = config.useTls ?? false;
    this.transport = transport;
  }

  private getOrCreateGrpcClient(): ZainoServiceClient {
    if (this.grpcClient) return this.grpcClient;
    const ServiceCtor = getCompactTxStreamerConstructor();
    const creds = this.useTls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
    this.grpcClient = new ServiceCtor(this.grpcTarget, creds);
    return this.grpcClient;
  }

  public async invokeReadOnly(
    method: AllowedZainoMethod,
    options?: { signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    assertReadOnlyMethod(method, READ_ONLY_ZAINO_METHODS, "Zaino");

    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError");
    }

    if (this.transport) {
      if (!signal) {
        return this.transport.invoke(method, this.timeoutMs);
      }
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const onAbort = (): void => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("The operation was aborted", "AbortError"),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.transport!.invoke(method, this.timeoutMs).then(
          (res) => {
            signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    }
    if (!this.grpcTarget) {
      throw new Error("Zaino gRPC target is not configured");
    }

    const client = this.getOrCreateGrpcClient();
    const rpcMethod = client[method];
    if (typeof rpcMethod !== "function") {
      throw new Error(`CompactTxStreamer method "${method}" is unavailable`);
    }

    const deadline = new Date(Date.now() + this.timeoutMs);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let call: grpc.ClientUnaryCall | null = null;
      const onAbort = (): void => {
        call?.cancel();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      call = (rpcMethod as UnaryFn).call(client, {}, { deadline }, (err, response) => {
        signal?.removeEventListener("abort", onAbort);
        if (err) {
          reject(err);
          return;
        }
        resolve(response ?? {});
      });
    });
  }

  public async callReadOnlyRpc<T>(
    method: AllowedZainoRpcMethod,
    params: unknown[] = [],
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    assertReadOnlyMethod(method, READ_ONLY_ZAINO_RPC_METHODS, "Zaino RPC");
    if (!this.rpcUrl) {
      throw new Error("Zaino JSON-RPC URL is not configured");
    }

    const response = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "z3-probe", method, params }),
      signal: buildRequestSignal(this.timeoutMs, options?.signal),
    });

    if (!response.ok) {
      throw new Error(`Zaino RPC HTTP ${response.status}`);
    }

    const payload = (await response.json()) as {
      result?: T;
      error?: { code: number; message: string } | null;
    };
    if (payload.error) {
      throw new Error(`Zaino RPC ${payload.error.code}: ${payload.error.message}`);
    }
    if (payload.result === undefined) {
      throw new Error(`Zaino RPC empty result for ${method}`);
    }
    return payload.result;
  }

  private async probeOptionalJsonRpc(signal?: AbortSignal): Promise<{
    rpcReachable: boolean;
    rpcLatencyMs: number;
  }> {
    const rpcStart = performance.now();
    try {
      await this.callReadOnlyRpc<Record<string, unknown>>("getblockchaininfo", [], { signal });
      return {
        rpcReachable: true,
        rpcLatencyMs: Math.round(performance.now() - rpcStart),
      };
    } catch {
      return {
        rpcReachable: false,
        rpcLatencyMs: Math.round(performance.now() - rpcStart),
      };
    }
  }

  public async pollStatus(options?: { signal?: AbortSignal }): Promise<ZainoIndexerStatus> {
    if (!this.grpcTarget) {
      return {
        connectivity: "not_configured",
        version: "",
        vendor: "Zaino",
        chainName: "",
        indexedHeight: 0,
        consensusBranchId: "",
        grpcLatencyMs: 0,
      };
    }

    const signal = options?.signal;
    const startedAt = performance.now();
    try {
      const grpcPromise = Promise.all([
        this.invokeReadOnly("GetLightdInfo", { signal }),
        this.invokeReadOnly("GetLatestBlock", { signal }),
      ]).then((result) => ({
        result,
        grpcLatencyMs: Math.round(performance.now() - startedAt),
      }));
      const rpcPromise = this.rpcUrl
        ? this.probeOptionalJsonRpc(signal)
        : Promise.resolve(undefined);

      const [
        {
          result: [lightdInfo, latestBlock],
          grpcLatencyMs,
        },
        rpcProbe,
      ] = await Promise.all([grpcPromise, rpcPromise]);
      const rawHeight = latestBlock.height ?? lightdInfo.blockHeight ?? 0;
      const indexedHeight = Number.isFinite(Number(rawHeight)) ? Number(rawHeight) : 0;
      const estimatedHeight = Number(lightdInfo.estimatedHeight ?? 0);
      const connectivity =
        indexedHeight === 0 && Number.isFinite(estimatedHeight) && estimatedHeight > 0
          ? "syncing"
          : "online";

      return {
        connectivity,
        version: String(lightdInfo.version ?? ""),
        vendor: String(lightdInfo.vendor ?? "Zaino"),
        chainName: String(lightdInfo.chainName ?? ""),
        indexedHeight,
        consensusBranchId: String(lightdInfo.consensusBranchId ?? ""),
        grpcLatencyMs,
        ...(rpcProbe
          ? {
              rpcReachable: rpcProbe.rpcReachable,
              rpcLatencyMs: rpcProbe.rpcLatencyMs,
            }
          : {}),
      };
    } catch (error) {
      return {
        connectivity: "offline",
        version: "",
        vendor: "Zaino",
        chainName: "",
        indexedHeight: 0,
        consensusBranchId: "",
        grpcLatencyMs: Math.round(performance.now() - startedAt),
        errorMessage: sanitizeClientError(error),
      };
    }
  }

  public close(): void {
    if (this.grpcClient) {
      this.grpcClient.close();
      this.grpcClient = null;
    }
    this.transport?.close?.();
  }
}
