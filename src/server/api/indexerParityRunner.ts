/**
 * Read-only ZIP-307 gRPC parity probe runner for lightwalletd -> Zaino cutover.
 * Enforces READ_ONLY_ZAINO_METHODS before every unary gRPC invocation and never
 * registers or invokes SendTransaction.
 * Dual-licensed under MIT OR Apache-2.0.
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { assertReadOnlyMethod, READ_ONLY_ZAINO_METHODS } from "../../shared/contracts.ts";
import {
  type AllowedZainoParityMethod,
  compareIndexerSnapshots,
  type IndexerCompactBlockSnapshot,
  type IndexerLightdInfoSnapshot,
  type IndexerParityReport,
  type IndexerProbeSnapshot,
  type IndexerTreeStateSnapshot,
  READ_ONLY_ZAINO_PARITY_METHODS,
} from "../../shared/migration/indexerParity.ts";

export const DEFAULT_PARITY_TIMEOUT_MS = 3500;
export const DEFAULT_DEMO_PARITY_CACHE_TTL_MS = 15_000;

/**
 * Deterministic 32-byte all-zero sentinel txid used to verify ZIP-307 `GetTransaction`
 * unindexed transaction error-code conformance (`5 NOT_FOUND` vs `2 UNKNOWN` / `13 INTERNAL`).
 */
export const UNINDEXED_PROBE_TX_HASH: Buffer = Buffer.alloc(32, 0);

/**
 * Read-only subset of ZIP-307 `CompactTxStreamer` required for cutover parity audits.
 * Write methods (`SendTransaction`) are intentionally excluded from this descriptor.
 */
export const PARITY_COMPACT_TX_STREAMER_DESCRIPTOR: Parameters<typeof protoLoader.fromJSON>[0] = {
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
                        TxFilter: {
                          fields: {
                            block: { type: "BlockID", id: 1 },
                            index: { type: "uint64", id: 2 },
                            hash: { type: "bytes", id: 3 },
                          },
                        },
                        RawTransaction: {
                          fields: {
                            data: { type: "bytes", id: 1 },
                            height: { type: "uint64", id: 2 },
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
                            pqTransparentSupport: { type: "bool", id: 19 },
                            pqCompactSupport: { type: "bool", id: 20 },
                          },
                        },
                        CompactSaplingSpend: {
                          fields: {
                            nf: { type: "bytes", id: 1 },
                          },
                        },
                        CompactSaplingOutput: {
                          fields: {
                            cmu: { type: "bytes", id: 1 },
                            ephemeralKey: { type: "bytes", id: 2 },
                            ciphertext: { type: "bytes", id: 3 },
                          },
                        },
                        CompactOrchardAction: {
                          fields: {
                            nullifier: { type: "bytes", id: 1 },
                            cmx: { type: "bytes", id: 2 },
                            ephemeralKey: { type: "bytes", id: 3 },
                            ciphertext: { type: "bytes", id: 4 },
                          },
                        },
                        CompactTxIn: {
                          fields: {
                            prevoutTxid: { type: "bytes", id: 1 },
                            prevoutIndex: { type: "uint32", id: 2 },
                          },
                        },
                        TxOut: {
                          fields: {
                            value: { type: "uint64", id: 1 },
                            scriptPubKey: { type: "bytes", id: 2 },
                          },
                        },
                        CompactPqTxOut: {
                          fields: {
                            value: { type: "uint64", id: 1 },
                            format: { type: "uint32", id: 2 },
                            scheme: { type: "uint32", id: 3 },
                            commitment: { type: "bytes", id: 4 },
                            index: { type: "uint32", id: 5 },
                          },
                        },
                        CompactTx: {
                          fields: {
                            index: { type: "uint64", id: 1 },
                            txid: { type: "bytes", id: 2 },
                            fee: { type: "uint32", id: 3 },
                            spends: { rule: "repeated", type: "CompactSaplingSpend", id: 4 },
                            outputs: { rule: "repeated", type: "CompactSaplingOutput", id: 5 },
                            actions: { rule: "repeated", type: "CompactOrchardAction", id: 6 },
                            vin: { rule: "repeated", type: "CompactTxIn", id: 7 },
                            vout: { rule: "repeated", type: "TxOut", id: 8 },
                            ironwoodActions: {
                              rule: "repeated",
                              type: "CompactOrchardAction",
                              id: 9,
                            },
                            pqVin: { rule: "repeated", type: "CompactTxIn", id: 10 },
                            pqVout: { rule: "repeated", type: "CompactPqTxOut", id: 11 },
                          },
                        },
                        ChainMetadata: {
                          fields: {
                            saplingCommitmentTreeSize: { type: "uint32", id: 1 },
                            orchardCommitmentTreeSize: { type: "uint32", id: 2 },
                            ironwoodCommitmentTreeSize: { type: "uint32", id: 3 },
                          },
                        },
                        CompactBlock: {
                          fields: {
                            height: { type: "uint64", id: 2 },
                            hash: { type: "bytes", id: 3 },
                            prevHash: { type: "bytes", id: 4 },
                            time: { type: "uint32", id: 5 },
                            header: { type: "bytes", id: 6 },
                            vtx: { rule: "repeated", type: "CompactTx", id: 7 },
                            chainMetadata: { type: "ChainMetadata", id: 8 },
                          },
                        },
                        TreeState: {
                          fields: {
                            network: { type: "string", id: 1 },
                            height: { type: "uint64", id: 2 },
                            hash: { type: "string", id: 3 },
                            time: { type: "uint32", id: 4 },
                            saplingTree: { type: "string", id: 5 },
                            orchardTree: { type: "string", id: 6 },
                            ironwoodTree: { type: "string", id: 7 },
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
                              comment: "Read-only lightwalletd/Zaino server metadata",
                            },
                            GetBlock: {
                              requestType: "BlockID",
                              responseType: "CompactBlock",
                              comment: "Read-only compact block at height",
                            },
                            GetTreeState: {
                              requestType: "BlockID",
                              responseType: "TreeState",
                              comment: "Read-only Sapling & Orchard commitment tree frontiers",
                            },
                            GetTransaction: {
                              requestType: "TxFilter",
                              responseType: "RawTransaction",
                              comment: "Read-only raw transaction lookup & NOT_FOUND probe",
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

export function assertReadOnlyParityMethod(
  method: string,
): asserts method is AllowedZainoParityMethod {
  assertReadOnlyMethod(method, READ_ONLY_ZAINO_METHODS, "Zaino");
}

export function sanitizeParityGrpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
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
}

type ParityServiceClient = InstanceType<grpc.ServiceClientConstructor>;

type GrpcTreeNode =
  grpc.GrpcObject | grpc.ServiceClientConstructor | grpc.ProtobufTypeDefinition | undefined;

function isGrpcObject(value: GrpcTreeNode): value is grpc.GrpcObject {
  return typeof value === "object" && value !== null && !("format" in value);
}

function isServiceClientConstructor(value: GrpcTreeNode): value is grpc.ServiceClientConstructor {
  return typeof value === "function" && "serviceName" in value;
}

let cachedParityServiceCtor: grpc.ServiceClientConstructor | null = null;

export function getParityCompactTxStreamerConstructor(): grpc.ServiceClientConstructor {
  if (cachedParityServiceCtor) return cachedParityServiceCtor;

  const packageDef = protoLoader.fromJSON(PARITY_COMPACT_TX_STREAMER_DESCRIPTOR, {
    longs: Number,
    defaults: true,
    oneofs: true,
  });
  const grpcRoot = grpc.loadPackageDefinition(packageDef);

  let current: grpc.GrpcObject = grpcRoot;
  for (const segment of ["cash", "z", "wallet", "sdk", "rpc"] as const) {
    const next = current[segment];
    if (!isGrpcObject(next)) {
      throw new Error(`Embedded ZIP-307 parity descriptor missing namespace "${segment}"`);
    }
    current = next;
  }

  const ctor = current.CompactTxStreamer;
  if (!isServiceClientConstructor(ctor)) {
    throw new Error("Embedded ZIP-307 parity descriptor missing CompactTxStreamer service");
  }
  cachedParityServiceCtor = ctor;
  return ctor;
}

type UnaryRpcFn = (
  request: Record<string, unknown>,
  options: grpc.CallOptions,
  callback: (err: grpc.ServiceError | null, response?: Record<string, unknown>) => void,
) => grpc.ClientUnaryCall;

function invokeUnaryReadOnly(
  client: ParityServiceClient,
  method: AllowedZainoParityMethod,
  request: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertReadOnlyParityMethod(method);

  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError"),
    );
  }

  const rpcMethod = client[method];
  if (typeof rpcMethod !== "function") {
    return Promise.reject(new Error(`CompactTxStreamer method "${method}" is unavailable`));
  }

  const deadline = new Date(Date.now() + timeoutMs);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let call: grpc.ClientUnaryCall | null = null;
    const onAbort = (): void => {
      call?.cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    call = (rpcMethod as UnaryRpcFn).call(client, request, { deadline }, (err, response) => {
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        reject(err);
        return;
      }
      resolve(response ?? {});
    });
  });
}

function bytesToHex(value: unknown): string {
  if (Buffer.isBuffer(value)) {
    return value.toString("hex");
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  if (typeof value === "string") {
    return value;
  }
  return "";
}

function toFiniteNonNegativeInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

interface InitialTipProbe {
  readonly label: string;
  readonly client: ParityServiceClient | null;
  readonly configured: boolean;
  readonly reachable: boolean;
  readonly connectivity: "online" | "syncing" | "offline" | "not_configured";
  readonly latencyMs: number;
  readonly lightdInfo?: IndexerLightdInfoSnapshot;
  readonly errorMessage?: string;
}

async function probeInitialTip(
  label: string,
  target: string,
  useTls: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<InitialTipProbe> {
  const trimmedTarget = target.trim();
  if (!trimmedTarget) {
    return {
      label,
      client: null,
      configured: false,
      reachable: false,
      connectivity: "not_configured",
      latencyMs: 0,
      errorMessage: `${label} gRPC target is not configured.`,
    };
  }

  const ServiceCtor = getParityCompactTxStreamerConstructor();
  const creds = useTls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
  const client = new ServiceCtor(trimmedTarget, creds);
  const startedAt = performance.now();

  try {
    const [rawInfo, rawLatest] = await Promise.all([
      invokeUnaryReadOnly(client, "GetLightdInfo", {}, timeoutMs, signal),
      invokeUnaryReadOnly(client, "GetLatestBlock", {}, timeoutMs, signal),
    ]);
    const latencyMs = Math.round(performance.now() - startedAt);
    const blockHeight = toFiniteNonNegativeInt(rawLatest.height ?? rawInfo.blockHeight, 0);
    const estimatedHeight = toFiniteNonNegativeInt(rawInfo.estimatedHeight, 0);
    const upgradeName = String(rawInfo.upgradeName ?? "").trim();
    const upgradeHeight = toFiniteNonNegativeInt(rawInfo.upgradeHeight, 0);
    const lightwalletProtocolVersion = String(rawInfo.lightwalletProtocolVersion ?? "").trim();
    const zcashdSubversion = String(rawInfo.zcashdSubversion ?? "").trim();
    const pqTransparentSupport = Boolean(rawInfo.pqTransparentSupport);
    const pqCompactSupport = Boolean(rawInfo.pqCompactSupport);
    const connectivity = blockHeight === 0 && estimatedHeight > 0 ? "syncing" : "online";

    const lightdInfo: IndexerLightdInfoSnapshot = {
      chainName: String(rawInfo.chainName ?? ""),
      consensusBranchId: String(rawInfo.consensusBranchId ?? ""),
      blockHeight,
      saplingActivationHeight: toFiniteNonNegativeInt(rawInfo.saplingActivationHeight, 0),
      taddrSupport: Boolean(rawInfo.taddrSupport),
      vendor: String(rawInfo.vendor ?? label),
      version: String(rawInfo.version ?? ""),
      ...(estimatedHeight > 0 ? { estimatedHeight } : {}),
      ...(upgradeName ? { upgradeName } : {}),
      ...(upgradeHeight > 0 ? { upgradeHeight } : {}),
      ...(lightwalletProtocolVersion ? { lightwalletProtocolVersion } : {}),
      ...(zcashdSubversion ? { zcashdSubversion } : {}),
      ...(pqTransparentSupport ? { pqTransparentSupport } : {}),
      ...(pqCompactSupport ? { pqCompactSupport } : {}),
    };

    return {
      label: trimmedTarget,
      client,
      configured: true,
      reachable: true,
      connectivity,
      latencyMs,
      lightdInfo,
    };
  } catch (error) {
    try {
      client.close();
    } catch {
      // Ignore channel close errors on failed handshake
    }
    return {
      label: trimmedTarget,
      client: null,
      configured: true,
      reachable: false,
      connectivity: "offline",
      latencyMs: Math.round(performance.now() - startedAt),
      errorMessage: sanitizeParityGrpcError(error),
    };
  }
}

async function probeReferenceHeightDetails(
  initial: InitialTipProbe,
  referenceHeight: number | null,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<IndexerProbeSnapshot> {
  if (!initial.reachable || !initial.client || !initial.lightdInfo) {
    return {
      label: initial.label,
      connectivity: initial.connectivity,
      latencyMs: initial.latencyMs,
      ...(initial.errorMessage ? { errorMessage: initial.errorMessage } : {}),
    };
  }

  const client = initial.client;
  let compactBlock: IndexerCompactBlockSnapshot | undefined;
  let treeState: IndexerTreeStateSnapshot | undefined;
  let unindexedTxGrpcCode: number | null = null;
  let unindexedTxGrpcDetail: string | undefined;
  const detailErrors: string[] = [];

  if (referenceHeight !== null && referenceHeight >= 0) {
    const [blockOutcome, treeOutcome, txOutcome] = await Promise.all([
      invokeUnaryReadOnly(client, "GetBlock", { height: referenceHeight }, timeoutMs, signal)
        .then((res) => ({ ok: true as const, res }))
        .catch((err: unknown) => ({ ok: false as const, err })),
      invokeUnaryReadOnly(client, "GetTreeState", { height: referenceHeight }, timeoutMs, signal)
        .then((res) => ({ ok: true as const, res }))
        .catch((err: unknown) => ({ ok: false as const, err })),
      invokeUnaryReadOnly(
        client,
        "GetTransaction",
        { hash: UNINDEXED_PROBE_TX_HASH },
        timeoutMs,
        signal,
      )
        .then(() => ({ code: 0, detail: "OK" }))
        .catch((err: unknown) => {
          const code =
            err &&
            typeof err === "object" &&
            "code" in err &&
            typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : grpc.status.UNKNOWN;
          const rawDetail =
            err &&
            typeof err === "object" &&
            "details" in err &&
            typeof (err as { details?: unknown }).details === "string"
              ? (err as { details: string }).details
              : sanitizeParityGrpcError(err);
          return { code, detail: sanitizeParityGrpcError(rawDetail) };
        }),
    ]);

    if (blockOutcome.ok) {
      const rawBlock = blockOutcome.res;
      const vtx = Array.isArray(rawBlock.vtx)
        ? (rawBlock.vtx as Array<Record<string, unknown>>)
        : [];
      let saplingOutputs = 0;
      let orchardActions = 0;
      let ironwoodActions = 0;
      let pqVinCount = 0;
      let pqVoutCount = 0;
      let shieldedTxCount = 0;
      let transparentOnlyTxCount = 0;
      for (const tx of vtx) {
        const sp = Array.isArray(tx.spends) ? tx.spends.length : 0;
        const out = Array.isArray(tx.outputs) ? tx.outputs.length : 0;
        const orc = Array.isArray(tx.actions) ? tx.actions.length : 0;
        const irw = Array.isArray(tx.ironwoodActions) ? tx.ironwoodActions.length : 0;
        const pqIn = Array.isArray(tx.pqVin) ? tx.pqVin.length : 0;
        const pqOut = Array.isArray(tx.pqVout) ? tx.pqVout.length : 0;
        saplingOutputs += out;
        orchardActions += orc;
        ironwoodActions += irw;
        pqVinCount += pqIn;
        pqVoutCount += pqOut;
        if (sp + out + orc + irw > 0) {
          shieldedTxCount += 1;
        } else {
          transparentOnlyTxCount += 1;
        }
      }
      const rawMeta =
        rawBlock.chainMetadata && typeof rawBlock.chainMetadata === "object"
          ? (rawBlock.chainMetadata as Record<string, unknown>)
          : undefined;
      const saplingTreeSize = rawMeta
        ? toFiniteNonNegativeInt(rawMeta.saplingCommitmentTreeSize, 0)
        : 0;
      const orchardTreeSize = rawMeta
        ? toFiniteNonNegativeInt(rawMeta.orchardCommitmentTreeSize, 0)
        : 0;
      const ironwoodTreeSize = rawMeta
        ? toFiniteNonNegativeInt(rawMeta.ironwoodCommitmentTreeSize, 0)
        : 0;

      compactBlock = {
        height: toFiniteNonNegativeInt(rawBlock.height, referenceHeight),
        hashHex: bytesToHex(rawBlock.hash),
        txCount: vtx.length,
        saplingOutputs,
        orchardActions,
        ...(ironwoodActions > 0 || ironwoodTreeSize > 0 ? { ironwoodActions } : {}),
        shieldedTxCount,
        transparentOnlyTxCount,
        ...(pqVinCount > 0 || pqVoutCount > 0 ? { pqVinCount, pqVoutCount } : {}),
        ...(saplingTreeSize > 0 ? { saplingTreeSize } : {}),
        ...(orchardTreeSize > 0 ? { orchardTreeSize } : {}),
        ...(ironwoodTreeSize > 0 ? { ironwoodTreeSize } : {}),
      };
    } else {
      detailErrors.push(
        `GetBlock(${referenceHeight}): ${sanitizeParityGrpcError(blockOutcome.err)}`,
      );
    }

    if (treeOutcome.ok) {
      const rawTree = treeOutcome.res;
      const ironwoodTreeRoot = String(rawTree.ironwoodTree ?? "");
      treeState = {
        network: String(rawTree.network ?? ""),
        height: toFiniteNonNegativeInt(rawTree.height, referenceHeight),
        hashHex: String(rawTree.hash ?? ""),
        time: toFiniteNonNegativeInt(rawTree.time, 0),
        saplingTreeRoot: String(rawTree.saplingTree ?? ""),
        orchardTreeRoot: String(rawTree.orchardTree ?? ""),
        ...(ironwoodTreeRoot ? { ironwoodTreeRoot } : {}),
      };
    } else {
      detailErrors.push(
        `GetTreeState(${referenceHeight}): ${sanitizeParityGrpcError(treeOutcome.err)}`,
      );
    }

    unindexedTxGrpcCode = txOutcome.code;
    unindexedTxGrpcDetail = txOutcome.detail;
  }

  return {
    label: initial.label,
    connectivity: initial.connectivity,
    latencyMs: initial.latencyMs,
    lightdInfo: initial.lightdInfo,
    ...(referenceHeight !== null ? { referenceHeight } : {}),
    ...(compactBlock ? { compactBlock } : {}),
    ...(treeState ? { treeState } : {}),
    unindexedTxGrpcCode,
    ...(unindexedTxGrpcDetail ? { unindexedTxGrpcDetail } : {}),
    ...(detailErrors.length > 0 ? { errorMessage: detailErrors.join("; ") } : {}),
  };
}

export interface IndexerParityRunnerConfig {
  readonly legacyGrpcTarget?: string;
  readonly targetGrpcTarget?: string;
  readonly legacyUseTls?: boolean;
  readonly targetUseTls?: boolean;
  readonly timeoutMs?: number;
  readonly maxAllowedLagBlocks?: number;
  readonly publicReadonlyDemo?: boolean;
  readonly demoCacheTtlMs?: number;
  readonly nowFn?: () => number;
}

export interface IndexerParityRunOptions {
  readonly checkHeight?: number;
  readonly maxAllowedLagBlocks?: number;
  readonly signal?: AbortSignal;
}

export interface IndexerParityApiResponse {
  readonly pinnedTargets: true;
  readonly readOnlyEnforced: true;
  readonly configured: boolean;
  readonly cached: boolean;
  readonly checkedAtIso: string;
  readonly report: IndexerParityReport;
}

interface CachedParityEntry {
  readonly expiresAtMs: number;
  readonly checkedAtIso: string;
  readonly configured: boolean;
  readonly report: IndexerParityReport;
}

async function executePairComparison(params: {
  readonly legacyTarget: string;
  readonly targetTarget: string;
  readonly legacyUseTls: boolean;
  readonly targetUseTls: boolean;
  readonly timeoutMs: number;
  readonly maxAllowedLagBlocks: number;
  readonly checkHeight?: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly configured: boolean; readonly report: IndexerParityReport }> {
  // Enforce read-only allowlist upfront before opening any gRPC channels
  for (const method of READ_ONLY_ZAINO_PARITY_METHODS) {
    assertReadOnlyParityMethod(method);
  }

  const [legacyTip, targetTip] = await Promise.all([
    probeInitialTip(
      "lightwalletd",
      params.legacyTarget,
      params.legacyUseTls,
      params.timeoutMs,
      params.signal,
    ),
    probeInitialTip(
      "zaino",
      params.targetTarget,
      params.targetUseTls,
      params.timeoutMs,
      params.signal,
    ),
  ]);

  try {
    let referenceHeight: number | null = null;
    if (
      params.checkHeight !== undefined &&
      Number.isInteger(params.checkHeight) &&
      params.checkHeight >= 0
    ) {
      referenceHeight = params.checkHeight;
    } else if (legacyTip.lightdInfo && targetTip.lightdInfo) {
      referenceHeight = Math.min(
        legacyTip.lightdInfo.blockHeight,
        targetTip.lightdInfo.blockHeight,
      );
    } else if (targetTip.lightdInfo) {
      referenceHeight = targetTip.lightdInfo.blockHeight;
    } else if (legacyTip.lightdInfo) {
      referenceHeight = legacyTip.lightdInfo.blockHeight;
    }

    const [legacySnap, targetSnap] = await Promise.all([
      probeReferenceHeightDetails(legacyTip, referenceHeight, params.timeoutMs, params.signal),
      probeReferenceHeightDetails(targetTip, referenceHeight, params.timeoutMs, params.signal),
    ]);

    const report = compareIndexerSnapshots(legacySnap, targetSnap, {
      maxAllowedLagBlocks: params.maxAllowedLagBlocks,
    });

    return {
      configured: legacyTip.configured && targetTip.configured,
      report,
    };
  } finally {
    try {
      legacyTip.client?.close();
    } catch {
      // Ignore already-closed channel
    }
    try {
      targetTip.client?.close();
    } catch {
      // Ignore already-closed channel
    }
  }
}

/**
 * Server-pinned read-only ZIP-307 parity runner for `POST /api/v1/indexer/parity`.
 * Never accepts user-supplied host/URL targets (zero-SSRF).
 */
export class IndexerParityRunner {
  private readonly legacyGrpcTarget: string;
  private readonly targetGrpcTarget: string;
  private readonly legacyUseTls: boolean;
  private readonly targetUseTls: boolean;
  private readonly timeoutMs: number;
  private readonly maxAllowedLagBlocks: number;
  private readonly publicReadonlyDemo: boolean;
  private readonly demoCacheTtlMs: number;
  private readonly nowFn: () => number;
  private demoCache: CachedParityEntry | null = null;
  private inFlightDemoProbe: Promise<IndexerParityApiResponse> | null = null;

  constructor(config: IndexerParityRunnerConfig = {}) {
    this.legacyGrpcTarget = (
      config.legacyGrpcTarget ??
      process.env.LEGACY_LIGHTWALLETD_GRPC_TARGET ??
      ""
    ).trim();
    this.targetGrpcTarget = (
      config.targetGrpcTarget ??
      process.env.ZAINO_GRPC_TARGET ??
      "127.0.0.1:8137"
    ).trim();
    this.legacyUseTls = config.legacyUseTls ?? process.env.LEGACY_LIGHTWALLETD_USE_TLS === "true";
    this.targetUseTls = config.targetUseTls ?? process.env.ZAINO_USE_TLS === "true";
    this.timeoutMs =
      config.timeoutMs !== undefined && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_PARITY_TIMEOUT_MS;
    this.maxAllowedLagBlocks =
      config.maxAllowedLagBlocks !== undefined && config.maxAllowedLagBlocks >= 0
        ? Math.floor(config.maxAllowedLagBlocks)
        : 2;
    this.publicReadonlyDemo =
      config.publicReadonlyDemo ?? process.env.PUBLIC_READONLY_DEMO === "true";
    this.demoCacheTtlMs =
      config.demoCacheTtlMs !== undefined && config.demoCacheTtlMs > 0
        ? config.demoCacheTtlMs
        : DEFAULT_DEMO_PARITY_CACHE_TTL_MS;
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  public isLegacyConfigured(): boolean {
    return this.legacyGrpcTarget.length > 0;
  }

  public clearCache(): void {
    this.demoCache = null;
  }

  public async runPinnedParityCheck(
    options?: IndexerParityRunOptions,
  ): Promise<IndexerParityApiResponse> {
    if (this.publicReadonlyDemo) {
      const nowMs = this.nowFn();
      if (this.demoCache && nowMs < this.demoCache.expiresAtMs) {
        return {
          pinnedTargets: true,
          readOnlyEnforced: true,
          configured: this.demoCache.configured,
          cached: true,
          checkedAtIso: this.demoCache.checkedAtIso,
          report: this.demoCache.report,
        };
      }
      if (this.inFlightDemoProbe) {
        return this.inFlightDemoProbe;
      }

      const probePromise = this.executePinned(undefined, this.maxAllowedLagBlocks, options?.signal)
        .then((fresh) => {
          const completedMs = this.nowFn();
          this.demoCache = {
            expiresAtMs: completedMs + this.demoCacheTtlMs,
            checkedAtIso: fresh.checkedAtIso,
            configured: fresh.configured,
            report: fresh.report,
          };
          return fresh;
        })
        .finally(() => {
          this.inFlightDemoProbe = null;
        });

      this.inFlightDemoProbe = probePromise;
      return probePromise;
    }

    const effectiveLag =
      options?.maxAllowedLagBlocks !== undefined && options.maxAllowedLagBlocks >= 0
        ? Math.floor(options.maxAllowedLagBlocks)
        : this.maxAllowedLagBlocks;

    return this.executePinned(options?.checkHeight, effectiveLag, options?.signal);
  }

  private async executePinned(
    checkHeight: number | undefined,
    maxAllowedLagBlocks: number,
    signal?: AbortSignal,
  ): Promise<IndexerParityApiResponse> {
    const checkedAtIso = new Date(this.nowFn()).toISOString();
    const { configured, report } = await executePairComparison({
      legacyTarget: this.legacyGrpcTarget,
      targetTarget: this.targetGrpcTarget,
      legacyUseTls: this.legacyUseTls,
      targetUseTls: this.targetUseTls,
      timeoutMs: this.timeoutMs,
      maxAllowedLagBlocks,
      checkHeight,
      signal,
    });

    return {
      pinnedTargets: true,
      readOnlyEnforced: true,
      configured,
      cached: false,
      checkedAtIso,
      report,
    };
  }
}

export interface CliIndexerComparisonOptions {
  readonly legacyTarget: string;
  readonly zainoTarget: string;
  readonly checkHeight?: number;
  readonly timeoutMs?: number;
  readonly maxAllowedLagBlocks?: number;
  readonly legacyUseTls?: boolean;
  readonly zainoUseTls?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Standalone CLI helper for `z3-probe compare-indexer --legacy <host:port> --zaino <host:port>`.
 */
export async function runCliIndexerComparison(
  options: CliIndexerComparisonOptions,
): Promise<IndexerParityReport> {
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PARITY_TIMEOUT_MS;
  const maxAllowedLagBlocks =
    options.maxAllowedLagBlocks !== undefined && options.maxAllowedLagBlocks >= 0
      ? Math.floor(options.maxAllowedLagBlocks)
      : 2;

  const { report } = await executePairComparison({
    legacyTarget: options.legacyTarget,
    targetTarget: options.zainoTarget,
    legacyUseTls: options.legacyUseTls ?? false,
    targetUseTls: options.zainoUseTls ?? false,
    timeoutMs,
    maxAllowedLagBlocks,
    checkHeight: options.checkHeight,
    signal: options.signal,
  });

  return report;
}
