import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import * as grpc from "@grpc/grpc-js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_VERSION, runCli } from "../src/cli/index.ts";
import {
  assertReadOnlyParityMethod,
  getParityCompactTxStreamerConstructor,
  IndexerParityRunner,
  PARITY_COMPACT_TX_STREAMER_DESCRIPTOR,
  runCliIndexerComparison,
  sanitizeParityGrpcError,
} from "../src/server/api/indexerParityRunner.ts";
import { createCockpitAppWithHandle } from "../src/server/api/routes.ts";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import { ZainoGrpcClient } from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import {
  AlertDispatcher,
  type AlertmanagerV2Alert,
  resolveAlertmanagerEndpoint,
} from "../src/server/poller/alertDispatcher.ts";
import { Z3Poller } from "../src/server/poller/z3Poller.ts";
import { RingBufferStore } from "../src/server/store/ringBufferStore.ts";
import {
  READ_ONLY_ZAINO_METHODS,
  STRICT_CSP_HEADER,
  type Z3HealthSnapshot,
} from "../src/shared/contracts.ts";
import {
  buildSampleIndexerSnapshots,
  compareIndexerSnapshots,
  formatIndexerParityJson,
  formatIndexerParityMarkdown,
  type IndexerProbeSnapshot,
  isTorSwiftNotFoundMessage,
  migrateLightwalletdToZainoToml,
  SAMPLE_LIGHTWALLETD_CONFIG,
  TOR_SWIFT_NOT_FOUND_SUBSTRINGS,
} from "../src/shared/migration/indexerParity.ts";
import { IndexerCutoverPanel } from "../src/web/features/migration/IndexerCutoverPanel.tsx";
import { formatCockpitHash, parseCockpitHash } from "../src/web/lib/urlHashState.ts";
import { MigrationVerifierScreen } from "../src/web/screens/MigrationVerifierScreen.tsx";

interface DeterministicPrng {
  nextFloat(): number;
  nextInt(minInclusive: number, maxInclusive: number): number;
  nextBool(): boolean;
  pick<T>(items: readonly T[]): T;
  nextHex(byteLength: number, uppercaseProb?: number): string;
}

function createSeededPrng(seed: number): DeterministicPrng {
  let state = seed >>> 0;
  const nextFloat = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const nextInt = (minInclusive: number, maxInclusive: number): number =>
    minInclusive + Math.floor(nextFloat() * (maxInclusive - minInclusive + 1));
  const nextBool = (): boolean => nextFloat() < 0.5;
  const pick = <T>(items: readonly T[]): T => items[nextInt(0, items.length - 1)]!;
  const nextHex = (byteLength: number, uppercaseProb = 0.35): string => {
    const alphabet = "0123456789abcdef";
    let out = "";
    for (let i = 0; i < byteLength * 2; i += 1) {
      const ch = alphabet[nextInt(0, 15)]!;
      out += nextFloat() < uppercaseProb ? ch.toUpperCase() : ch;
    }
    return out;
  };
  return { nextFloat, nextInt, nextBool, pick, nextHex };
}

function generateValidOnlineSnapshot(rng: DeterministicPrng, index: number): IndexerProbeSnapshot {
  const chainName = rng.pick(["main", "test", "regtest"] as const);
  const consensusBranchId = rng.pick(["c8e71055", "f519a198", "e9ff75a6", "nu6.1"] as const);
  const height = rng.nextInt(1, 4_500_000);
  const saplingActivation = chainName === "main" ? 419_200 : chainName === "test" ? 280_000 : 1;
  const blockHash = rng.nextHex(32);
  const saplingRoot = rng.nextHex(rng.nextInt(32, 64));
  const orchardRoot = rng.nextHex(rng.nextInt(32, 64));
  const withPrefix = (hex: string): string => (rng.nextBool() ? `0x${hex}` : hex);

  return {
    label: `indexer-${index}:8137`,
    connectivity: "online",
    latencyMs: rng.nextInt(1, 45),
    lightdInfo: {
      chainName,
      consensusBranchId: rng.nextBool() ? consensusBranchId.toUpperCase() : consensusBranchId,
      blockHeight: height,
      saplingActivationHeight: saplingActivation,
      taddrSupport: rng.nextBool(),
      vendor: rng.pick(["ECC LightWalletD", "Zaino", "Zaino (Umbriel)"] as const),
      version: rng.pick(["v0.4.18", "0.3.0", "0.4.0"] as const),
      estimatedHeight: height,
    },
    referenceHeight: height,
    compactBlock: {
      height,
      hashHex: withPrefix(blockHash),
      txCount: rng.nextInt(1, 120),
      saplingOutputs: rng.nextInt(0, 40),
      orchardActions: rng.nextInt(0, 64),
    },
    treeState: {
      network: chainName,
      height,
      hashHex: withPrefix(blockHash),
      time: 1_760_000_000 + index * 75,
      saplingTreeRoot: withPrefix(saplingRoot),
      orchardTreeRoot: withPrefix(orchardRoot),
    },
    unindexedTxGrpcCode: 5,
    unindexedTxGrpcDetail: rng.pick(TOR_SWIFT_NOT_FOUND_SUBSTRINGS),
  };
}

function flipSingleHexNibble(rawHex: string, positionRatio: number): string {
  const hasPrefix = /^0x/i.test(rawHex);
  const body = rawHex.replace(/^0x/i, "");
  const targetIdx = Math.min(body.length - 1, Math.max(0, Math.floor(positionRatio * body.length)));
  const currentChar = body[targetIdx]!.toLowerCase();
  const replacement = currentChar === "f" ? "0" : "f";
  const mutated = `${body.slice(0, targetIdx)}${replacement}${body.slice(targetIdx + 1)}`;
  return hasPrefix ? `0x${mutated}` : mutated;
}

interface MockZip307ServerOptions {
  readonly chainName?: string;
  readonly consensusBranchId?: string;
  readonly blockHeight?: number;
  readonly saplingActivationHeight?: number;
  readonly taddrSupport?: boolean;
  readonly vendor?: string;
  readonly version?: string;
  readonly upgradeName?: string;
  readonly upgradeHeight?: number;
  readonly lightwalletProtocolVersion?: string;
  readonly blockHashHex?: string;
  readonly saplingOutputs?: number;
  readonly orchardActions?: number;
  readonly extraCoinbaseTx?: boolean;
  readonly saplingTree?: string;
  readonly orchardTree?: string;
  readonly txProbeGrpcStatus?: grpc.status;
  readonly txProbeMessage?: string;
}

interface RunningMockGrpcServer {
  readonly target: string;
  readonly getRequestCount: () => number;
  readonly close: () => Promise<void>;
}

async function startMockZip307Server(
  opts: MockZip307ServerOptions = {},
): Promise<RunningMockGrpcServer> {
  const ServiceCtor = getParityCompactTxStreamerConstructor();
  const server = new grpc.Server();
  let requestCount = 0;

  const chainName = opts.chainName ?? "test";
  const consensusBranchId = opts.consensusBranchId ?? "c8e71055";
  const blockHeight = opts.blockHeight ?? 3_620_400;
  const saplingActivationHeight = opts.saplingActivationHeight ?? 280_000;
  const taddrSupport = opts.taddrSupport ?? true;
  const vendor = opts.vendor ?? "Zaino";
  const version = opts.version ?? "0.3.0";
  const blockHashHex =
    opts.blockHashHex ?? "000000048e2f91b34a7d6c55e1094c8a72f16d9304bc8a112233445566778899";
  const saplingTree =
    opts.saplingTree ?? "0201a4f8c91d7e63b540219c88e7d6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5";
  const orchardTree =
    opts.orchardTree ?? "030177c2d9e4f1a8b5603249d1e2f3a4b5c6d7e8f90112233445566778899aabbccddeeff";
  const saplingOutCount = opts.saplingOutputs ?? 3;
  const orchardActCount = opts.orchardActions ?? 5;
  const txProbeStatus = opts.txProbeGrpcStatus ?? grpc.status.NOT_FOUND;
  const txProbeMessage = opts.txProbeMessage ?? "No such mempool or main chain transaction";

  server.addService(ServiceCtor.service, {
    GetLightdInfo: (
      _call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
      cb: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      requestCount += 1;
      cb(null, {
        version,
        vendor,
        taddrSupport,
        chainName,
        saplingActivationHeight,
        consensusBranchId,
        blockHeight,
        estimatedHeight: blockHeight,
        upgradeName: opts.upgradeName ?? "",
        upgradeHeight: opts.upgradeHeight ?? 0,
        lightwalletProtocolVersion: opts.lightwalletProtocolVersion ?? "",
      });
    },
    GetLatestBlock: (
      _call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
      cb: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      requestCount += 1;
      cb(null, {
        height: blockHeight,
        hash: Buffer.from(blockHashHex, "hex"),
      });
    },
    GetBlock: (
      call: grpc.ServerUnaryCall<{ height?: number }, Record<string, unknown>>,
      cb: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      requestCount += 1;
      const reqHeight = Number(call.request.height ?? blockHeight);
      const shieldedTx = {
        index: 1,
        txid: Buffer.alloc(32, 0x11),
        fee: 10_000,
        spends: [],
        outputs: Array.from({ length: saplingOutCount }, (_, idx) => ({
          cmu: Buffer.alloc(32, idx + 1),
          ephemeralKey: Buffer.alloc(32, idx + 2),
          ciphertext: Buffer.alloc(52, idx + 3),
        })),
        actions: Array.from({ length: orchardActCount }, (_, idx) => ({
          nullifier: Buffer.alloc(32, idx + 4),
          cmx: Buffer.alloc(32, idx + 5),
          ephemeralKey: Buffer.alloc(32, idx + 6),
          ciphertext: Buffer.alloc(52, idx + 7),
        })),
      };
      const vtx =
        opts.extraCoinbaseTx === false
          ? [shieldedTx]
          : [
              {
                index: 0,
                txid: Buffer.alloc(32, 0xaa),
                fee: 0,
                spends: [],
                outputs: [],
                actions: [],
              },
              shieldedTx,
            ];
      cb(null, {
        height: reqHeight,
        hash: Buffer.from(blockHashHex, "hex"),
        vtx,
      });
    },
    GetTreeState: (
      call: grpc.ServerUnaryCall<{ height?: number }, Record<string, unknown>>,
      cb: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      requestCount += 1;
      const reqHeight = Number(call.request.height ?? blockHeight);
      cb(null, {
        network: chainName,
        height: reqHeight,
        hash: blockHashHex,
        time: 1_766_960_000,
        saplingTree,
        orchardTree,
      });
    },
    GetTransaction: (
      _call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
      cb: grpc.sendUnaryData<Record<string, unknown>>,
    ) => {
      requestCount += 1;
      if (txProbeStatus === grpc.status.OK) {
        cb(null, { data: Buffer.from([0x04, 0x00, 0x00, 0x80]), height: blockHeight });
        return;
      }
      cb({
        code: txProbeStatus,
        details: txProbeMessage,
        name: "ServiceError",
        message: txProbeMessage,
      });
    },
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(boundPort);
    });
  });

  return {
    target: `127.0.0.1:${port}`,
    getRequestCount: () => requestCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve());
      }),
  };
}

interface RunningMockAlertmanager {
  readonly baseUrl: string;
  readonly receivedBatches: AlertmanagerV2Alert[][];
  setNextStatusCode(code: number): void;
  close(): Promise<void>;
}

async function startMockAlertmanager(): Promise<RunningMockAlertmanager> {
  const receivedBatches: AlertmanagerV2Alert[][] = [];
  let statusCode = 200;

  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/api/v2/alerts") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AlertmanagerV2Alert[];
        receivedBatches.push(parsed);
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: statusCode === 200 ? "success" : "error" }));
      } catch {
        res.writeHead(400).end();
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    receivedBatches,
    setNextStatusCode: (code: number) => {
      statusCode = code;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function buildHealthTick(overrides?: {
  timestampMs?: number;
  indexerLagBlocks?: number;
  zebraConnectivity?: Z3HealthSnapshot["zebra"]["connectivity"];
  zainoConnectivity?: Z3HealthSnapshot["zaino"]["connectivity"];
  zalletConnectivity?: Z3HealthSnapshot["zallet"]["connectivity"];
  zebraChain?: string;
  zainoChain?: string;
  zainoBranchId?: string;
  zebraBranchId?: string;
}): Z3HealthSnapshot {
  const zebraBlocks = 3_620_400;
  const lag = overrides?.indexerLagBlocks ?? 0;
  const zebraBase: Z3HealthSnapshot["zebra"] & { consensusBranchId?: string } = {
    connectivity: overrides?.zebraConnectivity ?? "online",
    chain: overrides?.zebraChain ?? "test",
    blocks: zebraBlocks,
    headers: zebraBlocks,
    estimatedHeight: zebraBlocks,
    verificationProgress: 1,
    peerCount: 24,
    mempoolTxCount: 3,
    subversion: "/Zebra:7.0.0/",
    rpcLatencyMs: 6,
    ...(overrides?.zebraBranchId ? { consensusBranchId: overrides.zebraBranchId } : {}),
  };

  return {
    timestampMs: overrides?.timestampMs ?? 1_766_960_000_000,
    timestampSec: Math.floor((overrides?.timestampMs ?? 1_766_960_000_000) / 1000),
    demoMode: false,
    zebra: zebraBase,
    zaino: {
      connectivity: overrides?.zainoConnectivity ?? "online",
      version: "0.3.0",
      vendor: "Zaino",
      chainName: overrides?.zainoChain ?? "test",
      indexedHeight: zebraBlocks - lag,
      consensusBranchId: overrides?.zainoBranchId ?? "c8e71055",
      grpcLatencyMs: 4,
    },
    zallet: {
      connectivity: overrides?.zalletConnectivity ?? "not_configured",
    },
    indexerLagBlocks: lag,
  };
}

describe("ZIP-307 Indexer Cutover Parity, Config Translator & Local AlertManager Dispatcher", () => {
  const activeCleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (activeCleanups.length > 0) {
      const fn = activeCleanups.pop();
      if (fn) await fn();
    }
  });

  describe("compareIndexerSnapshots & Sample Presets", () => {
    it("evaluates built-in synced_ready, tree_diverged, and target_lagging presets accurately", () => {
      const readyPair = buildSampleIndexerSnapshots("synced_ready");
      const readyReport = compareIndexerSnapshots(readyPair.legacy, readyPair.target);
      expect(readyReport.verdict).toBe("ready");
      expect(readyReport.summary.fail).toBe(0);
      expect(readyReport.referenceHeight).toBe(3_620_400);

      const divergedPair = buildSampleIndexerSnapshots("tree_diverged");
      const divergedReport = compareIndexerSnapshots(divergedPair.legacy, divergedPair.target);
      expect(divergedReport.verdict).toBe("diverged");
      expect(divergedReport.summary.fail).toBeGreaterThanOrEqual(2);
      expect(divergedReport.checks.find((c) => c.id === "tree.orchard_root")?.status).toBe("fail");
      expect(
        divergedReport.checks.find((c) => c.id === "tx_probe.unindexed_grpc_code")?.status,
      ).toBe("fail");

      const laggingPair = buildSampleIndexerSnapshots("target_lagging");
      const laggingReport = compareIndexerSnapshots(laggingPair.legacy, laggingPair.target, {
        maxAllowedLagBlocks: 2,
      });
      expect(laggingReport.verdict).toBe("lagging");
      expect(laggingReport.summary.fail).toBe(0);

      const md = formatIndexerParityMarkdown(readyReport);
      expect(md).toContain("Verdict: **READY**");
      expect(md).toContain("GetTreeState");

      const parsedJson = JSON.parse(formatIndexerParityJson(readyReport)) as {
        verdict: string;
      };
      expect(parsedJson.verdict).toBe("ready");
    });

    it("returns unreachable when either legacy or target snapshot is offline or not_configured", () => {
      const { legacy, target } = buildSampleIndexerSnapshots("synced_ready");
      const offlineLegacy: IndexerProbeSnapshot = {
        label: "lightwalletd:9067",
        connectivity: "not_configured",
      };
      const rep1 = compareIndexerSnapshots(offlineLegacy, target);
      expect(rep1.verdict).toBe("unreachable");
      expect(rep1.referenceHeight).toBeNull();

      const offlineTarget: IndexerProbeSnapshot = {
        label: "zaino:8137",
        connectivity: "offline",
        errorMessage: "connect ECONNREFUSED",
      };
      const rep2 = compareIndexerSnapshots(legacy, offlineTarget);
      expect(rep2.verdict).toBe("unreachable");
    });

    it("property: reflexivity and hex case-normalization hold across 140 generated valid online snapshots", () => {
      const rng = createSeededPrng(0x5a33_0400);

      for (let i = 0; i < 140; i += 1) {
        const snap = generateValidOnlineSnapshot(rng, i);
        const selfReport = compareIndexerSnapshots(snap, snap);
        expect(selfReport.verdict).toBe("ready");
        expect(selfReport.summary.fail).toBe(0);

        // Equivalent snapshot with inverted hex case, 0x prefix toggled, and distinct vendor string
        const reencoded: IndexerProbeSnapshot = {
          ...snap,
          label: "zaino-cutover:8137",
          lightdInfo: {
            ...snap.lightdInfo!,
            chainName:
              snap.lightdInfo!.chainName === "main" ? "Mainnet" : snap.lightdInfo!.chainName,
            consensusBranchId: snap.lightdInfo!.consensusBranchId.toLowerCase(),
            vendor: "Zaino",
            version: "0.4.0",
          },
          compactBlock: {
            ...snap.compactBlock!,
            hashHex: snap.compactBlock!.hashHex.replace(/^0x/i, "").toUpperCase(),
          },
          treeState: {
            ...snap.treeState!,
            hashHex: `0x${snap.treeState!.hashHex.replace(/^0x/i, "").toLowerCase()}`,
            saplingTreeRoot: snap.treeState!.saplingTreeRoot.replace(/^0x/i, "").toUpperCase(),
            orchardTreeRoot: `0X${snap.treeState!.orchardTreeRoot.replace(/^0x/i, "").toLowerCase()}`,
          },
        };

        const equivReport = compareIndexerSnapshots(snap, reencoded);
        expect(equivReport.verdict).toBe("ready");
        expect(equivReport.summary.fail).toBe(0);
      }
    });

    it("property: sensitivity detects consensusBranchId, saplingTreeRoot, orchardTreeRoot, or blockHash mutations across 140 snapshots", () => {
      const rng = createSeededPrng(0x2026_0307);

      for (let i = 0; i < 140; i += 1) {
        const base = generateValidOnlineSnapshot(rng, i);

        // 1. Mutate consensusBranchId
        const altBranch =
          base.lightdInfo!.consensusBranchId.toLowerCase() === "c8e71055" ? "f519a198" : "c8e71055";
        const branchMutated: IndexerProbeSnapshot = {
          ...base,
          lightdInfo: { ...base.lightdInfo!, consensusBranchId: altBranch },
        };
        const branchReport = compareIndexerSnapshots(base, branchMutated);
        expect(branchReport.verdict).toBe("diverged");
        expect(branchReport.summary.fail).toBeGreaterThanOrEqual(1);

        // 2. Mutate a single nibble anywhere (including deep frontier tail) of saplingTreeRoot
        const mutatedSapling = flipSingleHexNibble(
          base.treeState!.saplingTreeRoot,
          rng.nextFloat(),
        );
        const saplingMutated: IndexerProbeSnapshot = {
          ...base,
          treeState: { ...base.treeState!, saplingTreeRoot: mutatedSapling },
        };
        const saplingReport = compareIndexerSnapshots(base, saplingMutated);
        expect(saplingReport.verdict).toBe("diverged");
        expect(saplingReport.summary.fail).toBeGreaterThanOrEqual(1);

        // 3. Mutate a single nibble of orchardTreeRoot
        const mutatedOrchard = flipSingleHexNibble(
          base.treeState!.orchardTreeRoot,
          rng.nextFloat(),
        );
        const orchardMutated: IndexerProbeSnapshot = {
          ...base,
          treeState: { ...base.treeState!, orchardTreeRoot: mutatedOrchard },
        };
        expect(compareIndexerSnapshots(base, orchardMutated).verdict).toBe("diverged");

        // 4. Advance legacy tip beyond maxAllowedLagBlocks without corrupting shared reference block
        const maxLag = rng.nextInt(0, 5);
        const extraLag = rng.nextInt(1, 40);
        const aheadLegacy: IndexerProbeSnapshot = {
          ...base,
          lightdInfo: {
            ...base.lightdInfo!,
            blockHeight: base.lightdInfo!.blockHeight + maxLag + extraLag,
          },
        };
        const lagReport = compareIndexerSnapshots(aheadLegacy, base, {
          maxAllowedLagBlocks: maxLag,
        });
        expect(lagReport.verdict).toBe("lagging");
        expect(lagReport.summary.fail).toBe(0);
      }
    });
  });

  describe("migrateLightwalletdToZainoToml Config Translator", () => {
    it("translates systemd ExecStart, docker-compose args, and legacy insecure flags cleanly", () => {
      const sampleRes = migrateLightwalletdToZainoToml(SAMPLE_LIGHTWALLETD_CONFIG);
      expect(sampleRes.zainoToml).toContain("RUST_LOG=debug");
      expect(sampleRes.zainoToml).toContain('backend = "fetch"');
      expect(sampleRes.zainoToml).toContain('network = "Testnet"');
      expect(sampleRes.zainoToml).toContain("[grpc_settings]");
      expect(sampleRes.zainoToml).toContain('listen_address = "0.0.0.0:9067"');
      expect(sampleRes.zainoToml).toContain("[grpc_settings.tls]");
      expect(sampleRes.zainoToml).toContain('cert_path = "/etc/lightwalletd/tls/fullchain.pem"');
      expect(sampleRes.zainoToml).toContain('key_path = "/etc/lightwalletd/tls/privkey.pem"');
      expect(sampleRes.zainoToml).toContain("[json_server_settings]");
      expect(sampleRes.zainoToml).toContain('json_rpc_listen_address = "127.0.0.1:9068"');
      expect(sampleRes.zainoToml).toContain("[validator_settings]");
      expect(sampleRes.zainoToml).toContain('validator_jsonrpc_listen_address = "zebra:18232"');
      expect(sampleRes.zainoToml).toContain('validator_cookie_path = "/var/run/auth/.cookie"');
      expect(sampleRes.zainoToml).toContain("[storage.database]");
      expect(sampleRes.zainoToml).toContain('path = "/var/lib/lightwalletd/db-zaino"');
      expect(sampleRes.warnings.some((w) => w.includes("--zcash-conf-path"))).toBe(true);
      expect(sampleRes.warnings.some((w) => w.includes("--ping-very-insecure"))).toBe(true);

      const composeInput = `
services:
  lightwalletd:
    command:
      - "--grpc-bind-addr=127.0.0.1:8137"
      - "--no-tls-very-insecure"
      - "--darkside-very-insecure"
      - "--redownload"
`;
      const composeRes = migrateLightwalletdToZainoToml(composeInput);
      expect(composeRes.zainoToml).toContain('network = "Regtest"');
      expect(composeRes.zainoToml).not.toContain("[grpc_settings.tls]");
      expect(composeRes.warnings.some((w) => w.includes("--darkside-very-insecure"))).toBe(true);
      expect(composeRes.warnings.some((w) => w.includes("--no-tls-very-insecure"))).toBe(true);
      expect(composeRes.warnings.some((w) => w.includes("--redownload"))).toBe(true);

      const emptyLogLevelRes = migrateLightwalletdToZainoToml('lightwalletd --log-level ""');
      expect(emptyLogLevelRes.zainoToml).toContain("RUST_LOG=error");
      expect(migrateLightwalletdToZainoToml("lightwalletd --log-level=").zainoToml).toContain(
        "RUST_LOG=error",
      );
    });

    it("property: deterministic and valid nested TOML table structure across 120 generated flag combinations", () => {
      const rng = createSeededPrng(0x0400_7091);
      const tomlSectionRe = /^\[[a-z][a-z0-9_.]*\]$/;
      const tomlKvLineRe = /^[a-z][a-z0-9_]* = (?:true|false|\d+|"(?:[^"\\]|\\.)*")$/;

      for (let i = 0; i < 120; i += 1) {
        const formatStyle = rng.pick(["cli", "systemd", "compose", "yaml"] as const);
        const host = rng.pick(["0.0.0.0", "127.0.0.1", "[::]"] as const);
        const grpcPort = rng.nextInt(8000, 19999);
        const httpPort = rng.nextInt(8000, 19999);
        const netHint = rng.pick(["mainnet", "testnet", "regtest"] as const);
        const dataPath = rng.pick([
          "/var/lib/lightwalletd",
          "/srv/z3 node/lwd-data",
          "/opt/zcash/cache_v1",
        ] as const);

        const flagPairs: Array<[string, string?]> = [];
        if (rng.nextBool()) flagPairs.push(["--grpc-bind-addr", `${host}:${grpcPort}`]);
        if (rng.nextBool()) flagPairs.push(["--http-bind-addr", `127.0.0.1:${httpPort}`]);
        if (rng.nextBool()) {
          flagPairs.push(["--zcash-conf-path", `/etc/zcash/${netHint}-zcash.conf`]);
        }
        if (rng.nextBool()) flagPairs.push(["--data-dir-path", dataPath]);
        if (rng.nextBool()) flagPairs.push(["--log-file", "/var/log/lwd/current.log"]);
        if (rng.nextBool()) {
          flagPairs.push([
            "--log-level",
            rng.pick(["0", "2", "4", "7", "9", "info", "debug", "warn"] as const),
          ]);
        }
        const includeCert = rng.nextBool();
        const includeKey = rng.nextBool();
        if (includeCert) flagPairs.push(["--tls-cert", "/etc/tls/server-cert.pem"]);
        if (includeKey) flagPairs.push(["--tls-key", "/etc/tls/server-key.pem"]);

        const hasNoTls = rng.nextBool();
        const hasPing = rng.nextBool();
        const hasDarkside = rng.nextBool();
        const hasRedownload = rng.nextBool();
        if (hasNoTls) flagPairs.push(["--no-tls-very-insecure"]);
        if (hasPing) flagPairs.push(["--ping-very-insecure"]);
        if (hasDarkside) flagPairs.push(["--darkside-very-insecure"]);
        if (hasRedownload) flagPairs.push(["--redownload"]);

        let sourceText: string;
        if (formatStyle === "yaml") {
          sourceText = flagPairs
            .map(([f, v]) => `${f.slice(2)}: ${v !== undefined ? `"${v}"` : "true"}`)
            .join("\n");
        } else if (formatStyle === "compose") {
          const items = flagPairs.map(([f, v]) =>
            v !== undefined
              ? rng.nextBool()
                ? `  - "${f}=${v}"`
                : `  - "${f}"\n  - "${v}"`
              : `  - "${f}"`,
          );
          sourceText = `command:\n${items.join("\n")}`;
        } else {
          const args = flagPairs.map(([f, v]) => {
            if (v === undefined) return f;
            const quoted = v.includes(" ") ? `"${v}"` : v;
            return rng.nextBool() ? `${f}=${quoted}` : `${f} ${quoted}`;
          });
          sourceText =
            formatStyle === "systemd"
              ? `ExecStart=/usr/bin/lightwalletd \\\n  ${args.join(" \\\n  ")}`
              : `lightwalletd ${args.join(" ")}`;
        }

        const first = migrateLightwalletdToZainoToml(sourceText);
        const second = migrateLightwalletdToZainoToml(sourceText);

        // 1. Determinism
        expect(second).toEqual(first);

        // 2. Valid nested [section] + key = value TOML structure with unique scoped keys
        const lines = first.zainoToml.split("\n").filter((ln) => ln.trim().length > 0);
        const seenSections = new Set<string>();
        const seenKeys = new Set<string>();
        let currentSection = "root";
        for (const line of lines) {
          if (line.startsWith("#")) continue;
          if (line.startsWith("[")) {
            expect(line).toMatch(tomlSectionRe);
            currentSection = line.slice(1, -1);
            expect(seenSections.has(currentSection)).toBe(false);
            seenSections.add(currentSection);
            continue;
          }
          expect(line).toMatch(tomlKvLineRe);
          const eqIdx = line.indexOf(" = ");
          const key = `${currentSection}.${line.slice(0, eqIdx)}`;
          const rawVal = line.slice(eqIdx + 3);
          expect(seenKeys.has(key)).toBe(false);
          seenKeys.add(key);
          if (rawVal.startsWith('"')) {
            expect(() => JSON.parse(rawVal)).not.toThrow();
          }
        }

        // 3. Semantic flag-to-warning invariants
        if (hasDarkside) {
          expect(first.warnings.some((w) => w.includes("--darkside-very-insecure"))).toBe(true);
        }
        if (hasPing) {
          expect(first.warnings.some((w) => w.includes("--ping-very-insecure"))).toBe(true);
        }
      }
    });
  });

  describe("indexerParityRunner against Real Local @grpc/grpc-js Servers", () => {
    it("enforces read-only allowlist and excludes SendTransaction from the embedded descriptor", () => {
      expect(() => assertReadOnlyParityMethod("GetLightdInfo")).not.toThrow();
      expect(() => assertReadOnlyParityMethod("GetTreeState")).not.toThrow();
      expect(() => assertReadOnlyParityMethod("GetTransaction")).not.toThrow();
      expect(() => assertReadOnlyParityMethod("SendTransaction")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );

      const serializedDescriptor = JSON.stringify(PARITY_COMPACT_TX_STREAMER_DESCRIPTOR);
      expect(serializedDescriptor).not.toContain("SendTransaction");

      const sanitized = sanitizeParityGrpcError(
        new Error(
          "upstream https://zcashrpc:supersecretpass@127.0.0.1:8232 cookie=__cookie__:abcdef1234567890",
        ),
      );
      expect(sanitized).not.toContain("supersecretpass");
      expect(sanitized).not.toContain("abcdef1234567890");
      expect(sanitized).toContain("[REDACTED_CREDENTIALS]");
      expect(sanitized).toContain("[REDACTED_COOKIE]");
    });

    it("verifies full GetLightdInfo, GetBlock, GetTreeState, and GetTransaction NOT_FOUND (5) parity", async () => {
      const legacySrv = await startMockZip307Server({
        vendor: "ECC LightWalletD",
        version: "v0.4.18",
        blockHeight: 3_620_405,
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
      });
      activeCleanups.push(legacySrv.close);

      const zainoSrv = await startMockZip307Server({
        vendor: "Zaino",
        version: "0.3.0",
        blockHeight: 3_620_404,
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
      });
      activeCleanups.push(zainoSrv.close);

      const report = await runCliIndexerComparison({
        legacyTarget: legacySrv.target,
        zainoTarget: zainoSrv.target,
        maxAllowedLagBlocks: 2,
      });

      expect(report.verdict).toBe("ready");
      expect(report.referenceHeight).toBe(3_620_404);
      expect(report.tipDeltaBlocks).toBe(1);
      expect(report.summary.fail).toBe(0);
      expect(report.target.compactBlock?.txCount).toBe(2);
      expect(report.target.compactBlock?.saplingOutputs).toBe(3);
      expect(report.target.compactBlock?.orchardActions).toBe(5);
      expect(report.legacy.unindexedTxGrpcCode).toBe(grpc.status.NOT_FOUND);
      expect(report.target.unindexedTxGrpcCode).toBe(grpc.status.NOT_FOUND);
    });

    it("flags GetTransaction status 5 (NOT_FOUND) vs status 13 (INTERNAL) mismatch as diverged", async () => {
      const legacySrv = await startMockZip307Server({
        vendor: "ECC LightWalletD",
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
      });
      activeCleanups.push(legacySrv.close);

      const zainoSrv = await startMockZip307Server({
        vendor: "Zaino",
        txProbeGrpcStatus: grpc.status.INTERNAL,
        txProbeMessage: "Zebra RPC missing txindex",
      });
      activeCleanups.push(zainoSrv.close);

      const report = await runCliIndexerComparison({
        legacyTarget: legacySrv.target,
        zainoTarget: zainoSrv.target,
      });

      expect(report.verdict).toBe("diverged");
      const txCheck = report.checks.find((c) => c.id === "tx_probe.unindexed_grpc_code");
      expect(txCheck?.status).toBe("fail");
      expect(txCheck?.legacyValue).toContain("5 (NOT_FOUND)");
      expect(txCheck?.targetValue).toContain("13 (INTERNAL)");
    });

    it("enforces case-sensitive TorClient.swift GetTransaction text parity and GetLightdInfo upgrade schedule checks", async () => {
      expect(isTorSwiftNotFoundMessage("No such mempool or main chain transaction")).toBe(true);
      expect(isTorSwiftNotFoundMessage("Transaction not found: 0000")).toBe(true);
      expect(isTorSwiftNotFoundMessage("transaction not found: 0000")).toBe(false);

      const legacySrv = await startMockZip307Server({
        vendor: "ECC LightWalletD",
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
        txProbeMessage: "No such mempool or main chain transaction",
        upgradeName: "NU9",
        upgradeHeight: 4_100_000,
        lightwalletProtocolVersion: "v0.4.0",
      });
      activeCleanups.push(legacySrv.close);

      // Lowercase "transaction not found: ..." passes gRPC code 5 but fails TorClient.swift
      const lowercaseTorFailSrv = await startMockZip307Server({
        vendor: "Zaino",
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
        txProbeMessage:
          "transaction not found: 0000000000000000000000000000000000000000000000000000000000000000",
        upgradeName: "Nu9",
        upgradeHeight: 4_100_000,
      });
      activeCleanups.push(lowercaseTorFailSrv.close);

      const torFailReport = await runCliIndexerComparison({
        legacyTarget: legacySrv.target,
        zainoTarget: lowercaseTorFailSrv.target,
      });
      expect(torFailReport.verdict).toBe("diverged");
      expect(
        torFailReport.checks.find((c) => c.id === "tx_probe.unindexed_grpc_code")?.status,
      ).toBe("pass");
      expect(torFailReport.checks.find((c) => c.id === "tx_probe.tor_swift_message")?.status).toBe(
        "fail",
      );
      expect(torFailReport.checks.find((c) => c.id === "lightd.upgrade_schedule")?.status).toBe(
        "pass",
      );
      expect(torFailReport.legacy.lightdInfo?.lightwalletProtocolVersion).toBe("v0.4.0");

      // Missing scheduled upgradeHeight on target flags divergence
      const missingUpgradeSrv = await startMockZip307Server({
        vendor: "Zaino",
        txProbeGrpcStatus: grpc.status.NOT_FOUND,
        txProbeMessage: "Transaction not found: 0000",
      });
      activeCleanups.push(missingUpgradeSrv.close);

      const missingUpgradeReport = await runCliIndexerComparison({
        legacyTarget: legacySrv.target,
        zainoTarget: missingUpgradeSrv.target,
      });
      expect(missingUpgradeReport.verdict).toBe("diverged");
      expect(
        missingUpgradeReport.checks.find((c) => c.id === "tx_probe.tor_swift_message")?.status,
      ).toBe("pass");
      expect(
        missingUpgradeReport.checks.find((c) => c.id === "lightd.upgrade_schedule")?.status,
      ).toBe("fail");
    });

    it("applies 15s TTL caching in publicReadonlyDemo mode and returns graceful not_configured when legacy target is unset", async () => {
      const zainoSrv = await startMockZip307Server({ vendor: "Zaino" });
      activeCleanups.push(zainoSrv.close);

      // 1. Unset LEGACY_LIGHTWALLETD_GRPC_TARGET -> graceful not_configured
      const unconfiguredRunner = new IndexerParityRunner({
        legacyGrpcTarget: "",
        targetGrpcTarget: zainoSrv.target,
        publicReadonlyDemo: false,
      });
      expect(unconfiguredRunner.isLegacyConfigured()).toBe(false);
      const unconfRes = await unconfiguredRunner.runPinnedParityCheck();
      expect(unconfRes.pinnedTargets).toBe(true);
      expect(unconfRes.readOnlyEnforced).toBe(true);
      expect(unconfRes.configured).toBe(false);
      expect(unconfRes.report.legacy.connectivity).toBe("not_configured");
      expect(unconfRes.report.target.connectivity).toBe("online");
      expect(unconfRes.report.verdict).toBe("unreachable");

      // 2. 15s TTL cache when publicReadonlyDemo is true
      const legacySrv = await startMockZip307Server({ vendor: "ECC LightWalletD" });
      activeCleanups.push(legacySrv.close);

      let clockMs = 1_766_960_000_000;
      const demoRunner = new IndexerParityRunner({
        legacyGrpcTarget: legacySrv.target,
        targetGrpcTarget: zainoSrv.target,
        publicReadonlyDemo: true,
        demoCacheTtlMs: 15_000,
        nowFn: () => clockMs,
      });

      const first = await demoRunner.runPinnedParityCheck();
      expect(first.cached).toBe(false);
      expect(first.report.verdict).toBe("ready");
      const reqCountAfterFirst = legacySrv.getRequestCount();
      expect(reqCountAfterFirst).toBe(5);

      clockMs += 5_000;
      const second = await demoRunner.runPinnedParityCheck();
      expect(second.cached).toBe(true);
      expect(legacySrv.getRequestCount()).toBe(reqCountAfterFirst);

      clockMs += 10_001;
      const third = await demoRunner.runPinnedParityCheck();
      expect(third.cached).toBe(false);
      expect(legacySrv.getRequestCount()).toBe(reqCountAfterFirst + 5);
    });
  });

  describe("AlertDispatcher against Local HTTP Mock AlertManager (:9093)", () => {
    it("remains disabled with zero network calls when alertmanagerUrl is unset", async () => {
      const dispatcher = new AlertDispatcher({ alertmanagerUrl: "" });
      expect(dispatcher.isEnabled()).toBe(false);
      expect(resolveAlertmanagerEndpoint("")).toBe("");
      expect(resolveAlertmanagerEndpoint("http://127.0.0.1:9093/")).toBe(
        "http://127.0.0.1:9093/api/v2/alerts",
      );

      const res = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 99 }));
      expect(res.enabled).toBe(false);
      expect(res.dispatched).toBe(0);
    });

    it("tracks firing transitions, enforces cooldown suppression, and auto-resolves with matching labels", async () => {
      const mockAm = await startMockAlertmanager();
      activeCleanups.push(mockAm.close);

      let clockMs = 1_766_960_000_000;
      const dispatcher = new AlertDispatcher({
        alertmanagerUrl: mockAm.baseUrl,
        lagThresholdBlocks: 10,
        cooldownMs: 60_000,
        nowFn: () => clockMs,
      });

      // Tick 0: healthy (lag = 2 <= 10, optional zallet = not_configured) -> 0 alerts
      const t0 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 2 }));
      expect(t0.dispatched).toBe(0);
      expect(mockAm.receivedBatches.length).toBe(0);

      // Tick 1 (+5s): Zaino lag spikes to 24 blocks -> fires Z3IndexerLagHigh
      clockMs += 5_000;
      const t1 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 24 }));
      expect(t1.dispatched).toBe(1);
      expect(mockAm.receivedBatches.length).toBe(1);
      const firedLag = mockAm.receivedBatches[0]![0]!;
      expect(firedLag.labels.alertname).toBe("Z3IndexerLagHigh");
      expect(firedLag.endsAt).toBeUndefined();

      // Tick 2 (+10s) & Tick 3 (+35s): still lagging, suppressed by 60s cooldown
      clockMs += 5_000;
      const t2 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 25 }));
      expect(t2.dispatched).toBe(0);
      expect(t2.suppressed).toBe(1);

      clockMs += 25_000;
      const t3 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 26 }));
      expect(t3.dispatched).toBe(0);
      expect(mockAm.receivedBatches.length).toBe(1);

      // Tick 4 (+65s >= 60s cooldown since Tick 1): re-dispatches active firing lease
      clockMs += 35_000;
      const t4 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 22 }));
      expect(t4.dispatched).toBe(1);
      expect(mockAm.receivedBatches.length).toBe(2);
      expect(mockAm.receivedBatches[1]![0]!.startsAt).toBe(firedLag.startsAt);

      // Tick 5 (+70s): lag recovers to 0 -> immediate auto-resolve with identical labels & endsAt
      clockMs += 5_000;
      const t5 = await dispatcher.evaluate(buildHealthTick({ indexerLagBlocks: 0 }));
      expect(t5.resolved).toBe(1);
      expect(mockAm.receivedBatches.length).toBe(3);
      const resolvedLag = mockAm.receivedBatches[2]![0]!;
      expect(resolvedLag.labels).toEqual(firedLag.labels);
      expect(resolvedLag.startsAt).toBe(firedLag.startsAt);
      expect(resolvedLag.endsAt).toBe(new Date(clockMs).toISOString());
    });

    it("fires and resolves Z3ConsensusBranchMismatch and Z3DaemonOffline and swallows HTTP/network errors safely", async () => {
      const mockAm = await startMockAlertmanager();
      let closed = false;
      activeCleanups.push(async () => {
        if (!closed) await mockAm.close();
      });

      const clockMs = 1_766_960_100_000;
      const dispatcher = new AlertDispatcher({
        alertmanagerUrl: mockAm.baseUrl,
        expectedConsensusBranchId: "c8e71055",
        nowFn: () => clockMs,
      });

      // Attach to EventEmitter like Z3Poller
      const fakePoller = new EventEmitter();
      const detach = dispatcher.attach(fakePoller);
      expect(typeof detach).toBe("function");
      detach();

      // Trigger branch mismatch + Zaino offline simultaneously
      const fireRes = await dispatcher.evaluate(
        buildHealthTick({
          zebraBranchId: "f519a198",
          zainoConnectivity: "offline",
        }),
      );
      expect(fireRes.dispatched).toBe(2);
      const names = fireRes.payloads.map((p) => p.labels.alertname).sort();
      expect(names).toEqual(["Z3ConsensusBranchMismatch", "Z3DaemonOffline"]);

      // Restore alignment -> auto-resolves both
      const resolveRes = await dispatcher.evaluate(
        buildHealthTick({
          zebraBranchId: "c8e71055",
          zainoBranchId: "c8e71055",
          zainoConnectivity: "online",
        }),
      );
      expect(resolveRes.resolved).toBe(2);

      // Simulate AlertManager HTTP 503 and complete server shutdown -> never throws
      mockAm.setNextStatusCode(503);
      const httpFailRes = await dispatcher.evaluate(
        buildHealthTick({ zebraConnectivity: "offline" }),
      );
      expect(httpFailRes.deliveryFailed).toBe(true);
      expect(httpFailRes.deliveryError).toContain("HTTP 503");

      await mockAm.close();
      closed = true;
      const netFailRes = await dispatcher.evaluate(
        buildHealthTick({ zebraConnectivity: "offline" }),
      );
      expect(netFailRes.deliveryFailed).toBe(true);
      expect(netFailRes.deliveryError).toBeTruthy();

      const stats = dispatcher.getStats();
      expect(stats.failedDeliveries).toBe(2);
      expect(stats.lastDeliveryError).toBe(netFailRes.deliveryError);
      expect(stats.lastDeliveryErrorAtMs).toBe(clockMs);
    });

    it("logs sanitized delivery errors via logWarning/onDeliveryError and keeps attach(poller) resilient on webhook failure", async () => {
      const warnings: string[] = [];
      const failures: Array<{ errorMessage: string; statusCode?: number; endpointUrl: string }> =
        [];
      let clockMs = 1_766_960_200_000;

      const dispatcher = new AlertDispatcher({
        alertmanagerUrl: "http://alertuser:superSecretHookPass@127.0.0.1:9093",
        nowFn: () => clockMs,
        fetchImpl: (async () =>
          new Response("gateway error for http://u:secretToken@am:9093", {
            status: 502,
          })) as typeof fetch,
        logWarning: (msg) => {
          warnings.push(msg);
        },
        onDeliveryError: (failure) => {
          failures.push(failure);
        },
      });

      const fakePoller = new EventEmitter();
      const detach = dispatcher.attach(fakePoller);
      fakePoller.emit("snapshot", buildHealthTick({ indexerLagBlocks: 25 }));
      await new Promise((r) => setTimeout(r, 25));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("HTTP 502");
      expect(warnings[0]).not.toContain("superSecretHookPass");
      expect(warnings[0]).not.toContain("secretToken");

      expect(failures).toHaveLength(1);
      expect(failures[0]?.statusCode).toBe(502);
      expect(failures[0]?.errorMessage).toContain("HTTP 502");
      expect(failures[0]?.endpointUrl).not.toContain("superSecretHookPass");

      clockMs += 1000;
      expect(dispatcher.getStats().failedDeliveries).toBe(1);
      expect(dispatcher.getStats().lastDeliveryError).toContain("HTTP 502");
      detach();
    });

    it("retries firing, escalation, and resolved AlertManager notifications after HTTP 503 delivery failures", async () => {
      let now = 1_767_100_000_000;
      let nextStatus = 503;
      const batches: AlertmanagerV2Alert[][] = [];
      const dispatcher = new AlertDispatcher({
        alertmanagerUrl: "http://127.0.0.1:9093",
        cooldownMs: 60_000,
        nowFn: () => now,
        logWarning: () => {},
        fetchImpl: (async (_url, init) => {
          if (nextStatus === 200) {
            batches.push(JSON.parse(String(init?.body ?? "[]")) as AlertmanagerV2Alert[]);
          }
          return new Response(nextStatus === 200 ? "ok" : "err", { status: nextStatus });
        }) as typeof fetch,
      });

      const fireFail = await dispatcher.evaluate(
        buildHealthTick({ timestampMs: now, indexerLagBlocks: 25 }),
      );
      expect(fireFail.deliveryFailed).toBe(true);
      expect(dispatcher.getStats().activeAlertKeys).toEqual([]);

      // Next tick within cooldown retries firing when AlertManager recovers
      now += 5_000;
      nextStatus = 200;
      const fireRetry = await dispatcher.evaluate(
        buildHealthTick({ timestampMs: now, indexerLagBlocks: 25 }),
      );
      expect(fireRetry.deliveryFailed).toBe(false);
      expect(fireRetry.dispatched).toBe(1);
      expect(fireRetry.suppressed).toBe(0);
      expect(batches).toHaveLength(1);

      // Failed resolution does not drop endsAt; next tick retries resolved notification
      now += 5_000;
      nextStatus = 503;
      const resolveFail = await dispatcher.evaluate(
        buildHealthTick({ timestampMs: now, indexerLagBlocks: 0 }),
      );
      expect(resolveFail.deliveryFailed).toBe(true);

      now += 5_000;
      nextStatus = 200;
      const resolveRetry = await dispatcher.evaluate(
        buildHealthTick({ timestampMs: now, indexerLagBlocks: 0 }),
      );
      expect(resolveRetry.deliveryFailed).toBe(false);
      expect(resolveRetry.resolved).toBe(1);
      expect(batches[1]?.[0]?.endsAt).toBeDefined();
    });
  });

  describe("IndexerCutoverPanel Static SSR & Bundle Hygiene", () => {
    it("renders parity and config translator sub-modes cleanly with zero golfed classes or external URLs", () => {
      const parityHtml = renderToStaticMarkup(
        createElement(IndexerCutoverPanel, { isStaticDemo: true, initialSubMode: "parity" }),
      );
      expect(parityHtml).toContain("READY FOR CUTOVER");
      expect(parityHtml).toContain("Synced Ready");
      expect(parityHtml).toContain("Tree Root Diverged");
      expect(parityHtml).toContain("GetTreeState");
      const stripSvgXmlns = (html: string) => html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");

      expect(parityHtml).not.toContain("Probe Live Indexers");
      expect(parityHtml).not.toMatch(/\bz3-c\d{2,3}\b/);
      expect(stripSvgXmlns(parityHtml)).not.toMatch(/https?:\/\//i);

      const translatorHtml = renderToStaticMarkup(
        createElement(IndexerCutoverPanel, {
          isStaticDemo: false,
          initialSubMode: "translator",
        }),
      );
      expect(translatorHtml).toContain("Generated Z3 zaino.toml");
      expect(translatorHtml).toContain("[grpc_settings]");
      expect(translatorHtml).toContain("listen_address");
      expect(translatorHtml).toContain("/var/run/auth/.cookie");
      expect(translatorHtml).toContain("Download zaino.toml");
      expect(translatorHtml).not.toMatch(/\bz3-c\d{2,3}\b/);
      expect(stripSvgXmlns(translatorHtml)).not.toMatch(/https?:\/\//i);

      const componentUrl = new URL(
        "../src/web/features/migration/IndexerCutoverPanel.tsx",
        import.meta.url,
      );
      const gzBytes = zlib.gzipSync(readFileSync(componentUrl), { level: 9 }).byteLength;
      expect(gzBytes).toBeLessThan(5.5 * 1024);

      expect(parseCockpitHash("#migration?view=cutover")).toEqual({
        tab: "migration",
        view: "cutover",
      });
      expect(formatCockpitHash({ tab: "migration", view: "cutover" })).toBe(
        "#migration?view=cutover",
      );

      const screenHtml = renderToStaticMarkup(
        createElement(MigrationVerifierScreen, {
          focusedCatalogEntry: null,
          onClearFocusedEntry: () => {},
          isStaticDemo: true,
          initialViewMode: "cutover",
        }),
      );
      expect(screenHtml).toContain("ZIP-307 Cutover &amp; zaino.toml");
      expect(screenHtml).toContain("READY FOR CUTOVER");
      expect(screenHtml).not.toContain("Filter by Z3 owner");
    });
  });

  describe("POST /api/v1/indexer/parity HTTP Route & Zero-SSRF Guards", () => {
    function buildParityTestApp(opts: {
      parityRunner: IndexerParityRunner;
      publicReadonlyDemo?: boolean;
    }) {
      const store = new RingBufferStore(16);
      const zebra = new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" });
      const zaino = new ZainoGrpcClient({ grpcTarget: "" });
      const zallet = new ZalletRpcClient({ rpcUrl: "" });
      const poller = new Z3Poller({
        zebra,
        zaino,
        zallet,
        store,
        demoMode: true,
        publicDemoMode: opts.publicReadonlyDemo,
      });
      return createCockpitAppWithHandle({
        store,
        poller,
        analyzer: new MigrationAnalyzer(),
        sanitizer: new BundleSanitizer({ redactNetworkAddresses: true }),
        parityRunner: opts.parityRunner,
        config: { publicReadonlyDemo: opts.publicReadonlyDemo },
      });
    }

    it("enforces expanded READ_ONLY_ZAINO_METHODS, rejects SSRF target overrides (400/403), validates payloads, and serves pinned parity", async () => {
      expect(READ_ONLY_ZAINO_METHODS).toEqual([
        "GetLightdInfo",
        "GetLatestBlock",
        "GetBlock",
        "GetTreeState",
        "GetTransaction",
      ]);

      const legacySrv = await startMockZip307Server({
        vendor: "ECC LightWalletD",
        version: "v0.4.18",
        blockHeight: 3_620_500,
      });
      activeCleanups.push(legacySrv.close);

      const zainoSrv = await startMockZip307Server({
        vendor: "Zaino",
        version: "0.3.0",
        blockHeight: 3_620_500,
      });
      activeCleanups.push(zainoSrv.close);

      const stdApp = buildParityTestApp({
        parityRunner: new IndexerParityRunner({
          legacyGrpcTarget: legacySrv.target,
          targetGrpcTarget: zainoSrv.target,
          publicReadonlyDemo: false,
        }),
        publicReadonlyDemo: false,
      });
      activeCleanups.push(stdApp.closeAllStreams);

      for (const forbiddenKey of [
        "legacyTarget",
        "legacyGrpcTarget",
        "targetGrpcTarget",
        "lightwalletdTarget",
        "zainoTarget",
      ]) {
        const ssrfRes = await stdApp.app.request("/api/v1/indexer/parity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [forbiddenKey]: "169.254.169.254:9067" }),
        });
        expect(ssrfRes.status).toBe(400);
        expect(((await ssrfRes.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");
      }
      expect(legacySrv.getRequestCount()).toBe(0);

      const invalidRes = await stdApp.app.request("/api/v1/indexer/parity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkHeight: -5 }),
      });
      expect(invalidRes.status).toBe(400);
      expect(((await invalidRes.json()) as { code: string }).code).toBe("VALIDATION_ERROR");

      const okRes = await stdApp.app.request("/api/v1/indexer/parity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkHeight: 3_620_500, maxAllowedLagBlocks: 2 }),
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);
      const okPayload = (await okRes.json()) as {
        pinnedTargets: boolean;
        readOnlyEnforced: boolean;
        configured: boolean;
        cached: boolean;
        report: { verdict: string; referenceHeight: number };
      };
      expect(okPayload.pinnedTargets).toBe(true);
      expect(okPayload.readOnlyEnforced).toBe(true);
      expect(okPayload.configured).toBe(true);
      expect(okPayload.cached).toBe(false);
      expect(okPayload.report.verdict).toBe("ready");
      expect(okPayload.report.referenceHeight).toBe(3_620_500);

      const demoApp = buildParityTestApp({
        parityRunner: new IndexerParityRunner({
          legacyGrpcTarget: legacySrv.target,
          targetGrpcTarget: zainoSrv.target,
          publicReadonlyDemo: true,
        }),
        publicReadonlyDemo: true,
      });
      activeCleanups.push(demoApp.closeAllStreams);

      const demoSsrf = await demoApp.app.request("/api/v1/indexer/parity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ legacyTarget: "10.0.0.9:9067" }),
      });
      expect(demoSsrf.status).toBe(403);
      expect(((await demoSsrf.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");

      const demoFirst = await demoApp.app.request("/api/v1/indexer/parity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(demoFirst.status).toBe(200);
      expect(((await demoFirst.json()) as { cached: boolean }).cached).toBe(false);

      const demoSecond = await demoApp.app.request("/api/v1/indexer/parity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(demoSecond.status).toBe(200);
      expect(((await demoSecond.json()) as { cached: boolean }).cached).toBe(true);
    });
  });

  describe("z3-probe compare-indexer CLI Subcommand", () => {
    it("supports --legacy, --zaino/--target, --height, --max-lag, --format md|json, -o, --strict, and exit codes 0/1/2", async () => {
      expect(CLI_VERSION).toBe("0.4.1");

      const legacySrv = await startMockZip307Server({
        vendor: "ECC LightWalletD",
        blockHeight: 3_620_610,
      });
      activeCleanups.push(legacySrv.close);

      const zainoReadySrv = await startMockZip307Server({
        vendor: "Zaino",
        blockHeight: 3_620_609,
      });
      activeCleanups.push(zainoReadySrv.close);

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "z3-cmp-cli-"));
      activeCleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
      const outJsonPath = path.join(tmpDir, "parity.json");

      let stdoutJson = "";
      let stderrJson = "";
      const readyCode = await runCli(
        [
          "compare-indexer",
          "--legacy",
          legacySrv.target,
          "--target",
          zainoReadySrv.target,
          "--height",
          "3620609",
          "--max-lag",
          "2",
          "--format",
          "json",
          "-o",
          outJsonPath,
        ],
        {
          stdout: (t) => {
            stdoutJson += t;
          },
          stderr: (t) => {
            stderrJson += t;
          },
        },
      );
      expect(readyCode).toBe(0);
      expect(stderrJson).toBe("");
      const parsedReady = JSON.parse(stdoutJson) as {
        verdict: string;
        referenceHeight: number;
      };
      expect(parsedReady.verdict).toBe("ready");
      expect(parsedReady.referenceHeight).toBe(3_620_609);
      const writtenJson = JSON.parse(await readFile(outJsonPath, "utf8")) as { verdict: string };
      expect(writtenJson.verdict).toBe("ready");

      // Lagging target: exit 0 by default, exit 1 with --strict
      const zainoLagSrv = await startMockZip307Server({
        vendor: "Zaino",
        blockHeight: 3_620_590,
      });
      activeCleanups.push(zainoLagSrv.close);

      let stdoutMd = "";
      const lagNonStrictCode = await runCli(
        [
          "compare-indexer",
          "--legacy",
          legacySrv.target,
          "--zaino",
          zainoLagSrv.target,
          "--max-lag",
          "2",
          "--format",
          "md",
        ],
        {
          stdout: (t) => {
            stdoutMd += t;
          },
          stderr: () => {},
        },
      );
      expect(lagNonStrictCode).toBe(0);
      expect(stdoutMd).toContain("Verdict: **LAGGING**");

      const lagStrictCode = await runCli(
        [
          "compare-indexer",
          "--legacy",
          legacySrv.target,
          "--zaino",
          zainoLagSrv.target,
          "--max-lag",
          "2",
          "--strict",
        ],
        { stdout: () => {}, stderr: () => {} },
      );
      expect(lagStrictCode).toBe(1);

      // Diverged target -> exit 1
      const zainoDivSrv = await startMockZip307Server({
        vendor: "Zaino",
        blockHeight: 3_620_610,
        txProbeGrpcStatus: grpc.status.INTERNAL,
      });
      activeCleanups.push(zainoDivSrv.close);

      const divCode = await runCli(
        ["compare-indexer", "--legacy", legacySrv.target, "--zaino", zainoDivSrv.target],
        { stdout: () => {}, stderr: () => {} },
      );
      expect(divCode).toBe(1);

      // Invalid CLI flags -> exit 2
      const badFmtCode = await runCli(["compare-indexer", "--format", "sarif"], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(badFmtCode).toBe(2);

      const badHeightCode = await runCli(["compare-indexer", "--height", "-3"], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(badHeightCode).toBe(2);

      let writeErr = "";
      const writeFailCode = await runCli(
        [
          "compare-indexer",
          "--legacy",
          legacySrv.target,
          "--zaino",
          zainoReadySrv.target,
          "--format",
          "json",
          "-o",
          "/nonexistent/z3-missing-dir/parity.json",
        ],
        {
          stdout: () => {},
          stderr: (t) => {
            writeErr += t;
          },
        },
      );
      expect(writeFailCode).toBe(2);
      expect(writeErr).toBeTruthy();
    });

    it("flags Orchard-only treeSize divergence in block.tree_sizes when saplingTreeSize and ironwoodTreeSize are 0", () => {
      const { legacy: legacySample, target: targetSample } =
        buildSampleIndexerSnapshots("synced_ready");
      const legacyOrchard: IndexerProbeSnapshot = {
        ...legacySample,
        compactBlock: {
          ...legacySample.compactBlock!,
          saplingTreeSize: 0,
          orchardTreeSize: 10,
          ironwoodTreeSize: 0,
        },
      };
      const targetOrchard: IndexerProbeSnapshot = {
        ...targetSample,
        compactBlock: {
          ...targetSample.compactBlock!,
          saplingTreeSize: 0,
          orchardTreeSize: 99,
          ironwoodTreeSize: 0,
        },
      };
      const report = compareIndexerSnapshots(legacyOrchard, targetOrchard);
      expect(report.verdict).toBe("diverged");
      const treeSizesCheck = report.checks.find((c) => c.id === "block.tree_sizes");
      expect(treeSizesCheck?.status).toBe("fail");
      expect(treeSizesCheck?.legacyValue).toBe("0/10/0");
      expect(treeSizesCheck?.targetValue).toBe("0/99/0");
    });
  });
});
