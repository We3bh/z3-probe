import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  getParityCompactTxStreamerConstructor,
  IndexerParityRunner,
  runCliIndexerComparison,
} from "../src/server/api/indexerParityRunner.ts";
import { ZainoGrpcClient } from "../src/server/clients/zainoClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { AlertDispatcher, type AlertmanagerV2Alert } from "../src/server/poller/alertDispatcher.ts";
import type { Z3HealthSnapshot } from "../src/shared/contracts.ts";
import {
  detectIndexerClient,
  detectValidatorClient,
  evaluateNodeEosStatus,
  formatEosSummary,
} from "../src/shared/eosSchedule.ts";
import {
  compareIndexerSnapshots,
  type IndexerProbeSnapshot,
} from "../src/shared/migration/indexerParity.ts";
import {
  ConsensusPoolsBar,
  formatValuePoolName,
  resolveConsensusUpgradeBadge,
} from "../src/web/features/overview/ConsensusPoolsBar.tsx";
import { DaemonHealthCards } from "../src/web/features/overview/DaemonHealthCards.tsx";
import { buildColumnarHistory, createStaticDemoHistory } from "../src/web/lib/telemetryAdapter.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("NU8 Client-Neutral Support (Zebra/Zakura, Zaino/Ztreamer) & EOS Countdown", () => {
  it("detects Zebra and Zakura releases and computes exact Mainnet EOS countdown windows", () => {
    expect(detectValidatorClient("/Zebra:8.0.1/")).toEqual({ kind: "zebra", version: "8.0.1" });
    expect(detectValidatorClient("/Zakura:1.11.0-modified/")).toEqual({
      kind: "zakura",
      version: "1.11.0",
    });
    expect(detectIndexerClient("Ztreamer")).toBe("ztreamer");
    expect(detectIndexerClient("ZingoLabs ZainoD")).toBe("zaino");
    expect(detectIndexerClient("ECC LightWalletD")).toBe("lightwalletd");

    // Zakura 1.11.0 EOS = 3,752,904; 3-day warn window = 10,368 blocks at 25s spacing
    const okZakura = evaluateNodeEosStatus({
      subversion: "/Zakura:1.11.0/",
      chain: "main",
      tipHeight: 3_729_355,
    });
    expect(okZakura?.status).toBe("ok");
    expect(okZakura?.eosHeight).toBe(3_752_904);
    expect(okZakura?.remainingBlocks).toBe(23_549);
    expect(formatEosSummary(okZakura!)).toContain("EOS #3,752,904");

    const warnZakura = evaluateNodeEosStatus({
      subversion: "/Zakura:1.11.0/",
      chain: "main",
      tipHeight: 3_750_000,
    });
    expect(warnZakura?.status).toBe("warning");

    const haltedZakura = evaluateNodeEosStatus({
      subversion: "/Zakura:1.10.3/",
      chain: "main",
      tipHeight: 3_729_355,
    });
    expect(haltedZakura?.status).toBe("halted");
    expect(formatEosSummary(haltedZakura!)).toContain("EOS HALTED");

    // Testnet returns null (never fabricates EOS schedules)
    expect(
      evaluateNodeEosStatus({
        subversion: "/Zebra:8.0.1/",
        chain: "test",
        tipHeight: 3_777_123,
      }),
    ).toBeNull();
  });

  it("polls Zakura JSON-RPC cleanly and populates clientKind, EOS status, and NU8/FDLDF pools", async () => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const rpc = JSON.parse(body) as { method: string };
        res.setHeader("Content-Type", "application/json");
        if (rpc.method === "getblockchaininfo") {
          res.end(
            JSON.stringify({
              result: {
                chain: "main",
                blocks: 3_745_000,
                headers: 3_745_000,
                estimatedheight: 3_745_000,
                verificationprogress: 1.0,
                consensus: { chaintip: "42e13092", nextblock: "42e13092" },
                valuePools: [
                  { id: "ironwood", monitored: true, chainValue: 412_500.5 },
                  { id: "fdldf", monitored: true, chainValue: 12_345.0 },
                ],
              },
            }),
          );
          return;
        }
        if (rpc.method === "getnetworkinfo") {
          res.end(JSON.stringify({ result: { subversion: "/Zakura:1.11.0/", connections: 42 } }));
          return;
        }
        if (rpc.method === "getmempoolinfo") {
          res.end(JSON.stringify({ result: { size: 7 } }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const client = new ZebraRpcClient({ rpcUrl: `http://127.0.0.1:${port}` });
    const status = await client.pollStatus();
    expect(status.connectivity).toBe("online");
    expect(status.clientKind).toBe("zakura");
    expect(status.eosHeight).toBe(3_752_904);
    expect(status.eosRemainingBlocks).toBe(7_904);
    expect(status.eosStatus).toBe("warning");
    expect(status.consensusBranchId).toBe("42e13092");
    expect(status.valuePools?.map((p) => p.id)).toEqual(["ironwood", "fdldf"]);
  });

  it("decodes NU8 Ironwood, PQ support, ChainMetadata, and transparent-only GetBlock differences over live gRPC", async () => {
    const ServiceCtor = getParityCompactTxStreamerConstructor();
    const blkHash = Buffer.from(
      "c787ae4c6eb911223344556677889900aabbccddeeff00112233445500000000",
      "hex",
    );
    const irwTree = `01ebcbcaa12ceabd${"99".repeat(24)}`;
    const sapTree = `01c335f26a3e${"aa".repeat(26)}`;
    const orcTree = `018ab5791532${"bb".repeat(26)}`;

    const startMock = async (opts: {
      vendor: string;
      version: string;
      subversion: string;
      includeTransparentCoinbase: boolean;
      pqCompactSupport: boolean;
      ironwoodTree?: string;
      txMsg: string;
    }) => {
      const srv = new grpc.Server();
      srv.addService(ServiceCtor.service, {
        GetLightdInfo: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, {
            version: opts.version,
            vendor: opts.vendor,
            taddrSupport: true,
            chainName: "main",
            saplingActivationHeight: 419_200,
            consensusBranchId: "42e13092",
            blockHeight: 3_729_355,
            estimatedHeight: 3_729_355,
            zcashdSubversion: opts.subversion,
            lightwalletProtocolVersion: "v0.7.0-pq.1",
            pqTransparentSupport: true,
            pqCompactSupport: opts.pqCompactSupport,
          });
        },
        GetLatestBlock: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, { height: 3_729_355, hash: blkHash });
        },
        GetBlock: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          const vtx: Array<Record<string, unknown>> = [];
          if (opts.includeTransparentCoinbase) {
            vtx.push({
              index: 0,
              txid: Buffer.alloc(32, 1),
              vout: [{ value: 125_000_000, scriptPubKey: Buffer.alloc(25, 2) }],
            });
          }
          vtx.push({
            index: 1,
            txid: Buffer.alloc(32, 3),
            ironwoodActions: [{ nullifier: Buffer.alloc(32, 4), cmx: Buffer.alloc(32, 5) }],
            pqVout: [
              { value: 50_000, format: 0, scheme: 1, commitment: Buffer.alloc(32, 6), index: 0 },
            ],
          });
          cb(null, {
            height: 3_729_355,
            hash: blkHash,
            vtx,
            chainMetadata: {
              saplingCommitmentTreeSize: 74_015_319,
              orchardCommitmentTreeSize: 50_492_241,
              ironwoodCommitmentTreeSize: 1_754_576,
            },
          });
        },
        GetTreeState: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, {
            network: "main",
            height: 3_729_355,
            hash: blkHash.toString("hex"),
            time: 1_767_060_000,
            saplingTree: sapTree,
            orchardTree: orcTree,
            ironwoodTree: opts.ironwoodTree ?? irwTree,
          });
        },
        GetTransaction: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb({
            code: grpc.status.NOT_FOUND,
            details: opts.txMsg,
            message: opts.txMsg,
          } as grpc.ServiceError);
        },
      });

      const port = await new Promise<number>((resolve, reject) => {
        srv.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
          err ? reject(err) : resolve(boundPort),
        );
      });
      cleanups.push(() => new Promise<void>((resolve) => srv.tryShutdown(() => resolve())));
      return `127.0.0.1:${port}`;
    };

    const legacyTarget = await startMock({
      vendor: "ECC LightWalletD",
      version: "v0.7.0",
      subversion: "/Zebra:8.0.0/",
      includeTransparentCoinbase: true,
      pqCompactSupport: true,
      txMsg: "Transaction not found",
    });
    const ztreamerTarget = await startMock({
      vendor: "Ztreamer",
      version: "0.4.5",
      subversion: "/Zakura:1.11.0/",
      includeTransparentCoinbase: false,
      pqCompactSupport: true,
      txMsg: "Transaction not found",
    });

    const report = await runCliIndexerComparison({
      legacyTarget,
      zainoTarget: ztreamerTarget,
      checkHeight: 3_729_355,
    });

    // Shielded vtx match (1 === 1) while transparent-only coinbase differs -> WARN (not FAIL), verdict stays READY!
    expect(report.verdict).toBe("ready");
    const vtxCheck = report.checks.find((c) => c.id === "block.tx_count");
    expect(vtxCheck?.status).toBe("warn");
    expect(vtxCheck?.detail).toContain("Shielded vtx match (1)");

    const shieldedCheck = report.checks.find((c) => c.id === "block.shielded_counts");
    expect(shieldedCheck?.status).toBe("pass");
    expect(shieldedCheck?.legacyValue).toBe("0/0/1");
    expect(shieldedCheck?.targetValue).toBe("0/0/1");

    expect(report.checks.find((c) => c.id === "lightd.pq_support")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "lightd.backing_node")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "block.pq_counts")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "block.tree_sizes")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "tree.ironwood_root")?.status).toBe("pass");

    // ZainoGrpcClient also populates NU8 PQ + backingSubversion metadata from Ztreamer
    const grpcClient = new ZainoGrpcClient({ grpcTarget: ztreamerTarget });
    cleanups.push(() => grpcClient.close());
    const idxStatus = await grpcClient.pollStatus();
    expect(idxStatus.vendor).toBe("Ztreamer");
    expect(idxStatus.backingSubversion).toBe("/Zakura:1.11.0/");
    expect(idxStatus.pqTransparentSupport).toBe(true);
    expect(idxStatus.pqCompactSupport).toBe(true);
  });

  it("verifies cross-schema wire compatibility between proto/service.proto server and IndexerParityRunner", async () => {
    const protoPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../proto/service.proto",
    );
    const packageDef = protoLoader.loadSync(protoPath, {
      keepCase: true,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const loaded = grpc.loadPackageDefinition(packageDef) as Record<string, unknown>;
    const rpcPkg = (
      ((loaded.cash as Record<string, unknown>).z as Record<string, unknown>).wallet as Record<
        string,
        unknown
      >
    ).sdk as Record<string, unknown>;
    const streamer = (rpcPkg.rpc as Record<string, unknown>)
      .CompactTxStreamer as grpc.ServiceClientConstructor & {
      service: grpc.ServiceDefinition;
    };

    const blkHash = Buffer.from(
      "aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233",
      "hex",
    );
    const txid0 = Buffer.alloc(32, 0x21);
    const txid1 = Buffer.alloc(32, 0x32);
    const spk = Buffer.alloc(25, 0x43);
    const sapEpk = Buffer.alloc(32, 0x54);
    const pqCommitment = Buffer.alloc(32, 0x65);

    const buildProtoServer = async (vendor: string, version: string) => {
      const srv = new grpc.Server();
      srv.addService(streamer.service, {
        GetLightdInfo: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, {
            version,
            vendor,
            taddrSupport: true,
            chainName: "main",
            saplingActivationHeight: 419_200,
            consensusBranchId: "42e13092",
            blockHeight: 3_730_000,
            estimatedHeight: 3_730_000,
            zcashdSubversion: "/Zebra:8.0.1/",
            lightwalletProtocolVersion: "v0.7.0-pq.1",
            pqTransparentSupport: true,
            pqCompactSupport: true,
          });
        },
        GetLatestBlock: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, { height: 3_730_000, hash: blkHash });
        },
        GetBlock: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, {
            height: 3_730_000,
            hash: blkHash,
            vtx: [
              {
                index: 0,
                txid: txid0,
                fee: 10_000,
                vout: [{ value: 125_000_000, scriptPubKey: spk }],
                pqVin: [{ prevoutTxid: Buffer.alloc(32, 0x76), prevoutIndex: 1 }],
                pqVout: [
                  {
                    value: 98_765_432,
                    format: 2,
                    scheme: 3,
                    commitment: pqCommitment,
                    index: 4,
                  },
                ],
              },
              {
                index: 1,
                txid: txid1,
                fee: 15_000,
                outputs: [
                  {
                    cmu: Buffer.alloc(32, 0x87),
                    ephemeralKey: sapEpk,
                    ciphertext: Buffer.alloc(52, 0x98),
                  },
                ],
                actions: [
                  {
                    nullifier: Buffer.alloc(32, 0xa9),
                    cmx: Buffer.alloc(32, 0xba),
                    ephemeralKey: Buffer.alloc(32, 0xcb),
                    ciphertext: Buffer.alloc(52, 0xdc),
                  },
                ],
                ironwoodActions: [
                  {
                    nullifier: Buffer.alloc(32, 0xed),
                    cmx: Buffer.alloc(32, 0xfe),
                    ephemeralKey: Buffer.alloc(32, 0x0f),
                    ciphertext: Buffer.alloc(52, 0x1e),
                  },
                ],
              },
            ],
            chainMetadata: {
              saplingCommitmentTreeSize: 74_100_000,
              orchardCommitmentTreeSize: 50_600_000,
              ironwoodCommitmentTreeSize: 1_800_000,
            },
          });
        },
        GetTreeState: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb(null, {
            network: "main",
            height: 3_730_000,
            hash: blkHash.toString("hex"),
            time: 1_767_100_000,
            saplingTree: "11".repeat(32),
            orchardTree: "22".repeat(32),
            ironwoodTree: "33".repeat(32),
          });
        },
        GetTransaction: (_call: unknown, cb: grpc.sendUnaryData<Record<string, unknown>>) => {
          cb({
            code: grpc.status.NOT_FOUND,
            details: "No such mempool or main chain transaction",
            message: "No such mempool or main chain transaction",
          } as grpc.ServiceError);
        },
      });
      const port = await new Promise<number>((resolve, reject) => {
        srv.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
          err ? reject(err) : resolve(boundPort),
        );
      });
      cleanups.push(() => new Promise<void>((resolve) => srv.tryShutdown(() => resolve())));
      return `127.0.0.1:${port}`;
    };

    const legacyTarget = await buildProtoServer("ECC LightWalletD", "v0.7.0");
    const zainoTarget = await buildProtoServer("Ztreamer", "0.5.0");

    const runner = new IndexerParityRunner({
      legacyGrpcTarget: legacyTarget,
      targetGrpcTarget: zainoTarget,
    });
    const res = await runner.runPinnedParityCheck({ checkHeight: 3_730_000 });
    expect(res.report.verdict).toBe("ready");
    expect(res.report.summary.fail).toBe(0);
    expect(res.report.target.compactBlock?.txCount).toBe(2);
    expect(res.report.target.compactBlock?.saplingOutputs).toBe(1);
    expect(res.report.target.compactBlock?.orchardActions).toBe(1);
    expect(res.report.target.compactBlock?.ironwoodActions).toBe(1);
    expect(res.report.target.compactBlock?.pqVinCount).toBe(1);
    expect(res.report.target.compactBlock?.pqVoutCount).toBe(1);

    // Direct wire-level decode check using PARITY_COMPACT_TX_STREAMER_DESCRIPTOR against proto/service.proto server
    const ClientCtor = getParityCompactTxStreamerConstructor();
    const rawClient = new ClientCtor(zainoTarget, grpc.credentials.createInsecure());
    cleanups.push(() => rawClient.close());
    const decodedBlock = await new Promise<Record<string, unknown>>((resolve, reject) => {
      (
        rawClient.GetBlock as (
          req: Record<string, unknown>,
          cb: (err: grpc.ServiceError | null, resp?: Record<string, unknown>) => void,
        ) => void
      )({ height: 3_730_000 }, (err, resp) => {
        if (err) reject(err);
        else resolve(resp ?? {});
      });
    });
    const decodedVtx = decodedBlock.vtx as Array<Record<string, unknown>>;
    expect(Buffer.from(decodedVtx[0]!.txid as Uint8Array)).toEqual(txid0);
    const decodedVout = (decodedVtx[0]!.vout as Array<Record<string, unknown>>)[0]!;
    expect(decodedVout.value).toBe(125_000_000);
    expect(Buffer.from(decodedVout.scriptPubKey as Uint8Array)).toEqual(spk);
    const decodedPqVout = (decodedVtx[0]!.pqVout as Array<Record<string, unknown>>)[0]!;
    expect(decodedPqVout.value).toBe(98_765_432);
    expect(decodedPqVout.format).toBe(2);
    expect(decodedPqVout.scheme).toBe(3);
    expect(Buffer.from(decodedPqVout.commitment as Uint8Array)).toEqual(pqCommitment);
    expect(decodedPqVout.index).toBe(4);
    const decodedSapOut = (decodedVtx[1]!.outputs as Array<Record<string, unknown>>)[0]!;
    expect(Buffer.from(decodedSapOut.ephemeralKey as Uint8Array)).toEqual(sapEpk);
  });

  it("fails parity when Ironwood tree root diverges or target drops PQ support", () => {
    const base: IndexerProbeSnapshot = {
      label: "lightwalletd:443",
      connectivity: "online",
      lightdInfo: {
        chainName: "main",
        consensusBranchId: "42e13092",
        blockHeight: 3_729_355,
        saplingActivationHeight: 419_200,
        taddrSupport: true,
        vendor: "ECC LightWalletD",
        version: "v0.7.0",
        pqTransparentSupport: true,
        pqCompactSupport: true,
      },
      treeState: {
        height: 3_729_355,
        hashHex: "aa".repeat(32),
        saplingTreeRoot: "11".repeat(32),
        orchardTreeRoot: "22".repeat(32),
        ironwoodTreeRoot: "33".repeat(32),
      },
    };
    const degradedTarget: IndexerProbeSnapshot = {
      ...base,
      label: "target:8137",
      lightdInfo: { ...base.lightdInfo!, pqCompactSupport: false },
      treeState: { ...base.treeState!, ironwoodTreeRoot: "44".repeat(32) },
    };

    const rep = compareIndexerSnapshots(base, degradedTarget);
    expect(rep.verdict).toBe("diverged");
    expect(rep.checks.find((c) => c.id === "lightd.pq_support")?.status).toBe("fail");
    expect(rep.checks.find((c) => c.id === "tree.ironwood_root")?.status).toBe("fail");
  });

  it("dispatches and resolves Z3NodeEosImminent AlertManager webhook transitions", async () => {
    const sent: AlertmanagerV2Alert[][] = [];
    const dispatcher = new AlertDispatcher({
      alertmanagerUrl: "http://127.0.0.1:9093",
      cooldownMs: 60_000,
      nowFn: () => 1_767_100_000_000,
      fetchImpl: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body ?? "[]")) as AlertmanagerV2Alert[]);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const baseSnap = createStaticDemoHistory(1_767_100_000_000).at(-1)!;
    const warnSnap: Z3HealthSnapshot = {
      ...baseSnap,
      demoMode: false,
      zebra: {
        ...baseSnap.zebra,
        subversion: "/Zakura:1.11.0/",
        clientKind: "zakura",
        blocks: 3_750_000,
        eosHeight: 3_752_904,
        eosRemainingBlocks: 2_904,
        eosStatus: "warning",
      },
    };

    const fireRes = await dispatcher.evaluate(warnSnap);
    expect(fireRes.dispatched).toBe(1);
    expect(sent[0]?.[0]?.labels.alertname).toBe("Z3NodeEosImminent");
    expect(sent[0]?.[0]?.labels.service).toBe("zakura");
    expect(sent[0]?.[0]?.labels.severity).toBe("warning");

    const okSnap: Z3HealthSnapshot = {
      ...warnSnap,
      zebra: { ...warnSnap.zebra, eosStatus: "ok", eosRemainingBlocks: 40_000 },
    };
    const resolveRes = await dispatcher.evaluate(okSnap);
    expect(resolveRes.resolved).toBe(1);
    expect(sent[1]?.[0]?.endsAt).toBeDefined();
  });

  it("escalates Z3NodeEosImminent warning -> halted inside cooldown by resolving warning and firing critical", async () => {
    const sent: AlertmanagerV2Alert[][] = [];
    let clockMs = 1_767_100_000_000;
    const dispatcher = new AlertDispatcher({
      alertmanagerUrl: "http://127.0.0.1:9093",
      cooldownMs: 60_000,
      nowFn: () => clockMs,
      fetchImpl: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body ?? "[]")) as AlertmanagerV2Alert[]);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const baseSnap = createStaticDemoHistory(1_767_100_000_000).at(-1)!;
    const warnSnap: Z3HealthSnapshot = {
      ...baseSnap,
      demoMode: false,
      zebra: {
        ...baseSnap.zebra,
        subversion: "/Zakura:1.11.0/",
        clientKind: "zakura",
        blocks: 3_752_000,
        eosHeight: 3_752_904,
        eosRemainingBlocks: 904,
        eosStatus: "warning",
      },
    };

    const t0Res = await dispatcher.evaluate(warnSnap);
    expect(t0Res.dispatched).toBe(1);
    expect(t0Res.resolved).toBe(0);
    const warningStartIso = new Date(clockMs).toISOString();

    // Escalate to halted within cooldown (t = +5s < 60s)
    clockMs += 5_000;
    const haltedSnap: Z3HealthSnapshot = {
      ...warnSnap,
      zebra: {
        ...warnSnap.zebra,
        blocks: 3_752_904,
        eosRemainingBlocks: 0,
        eosStatus: "halted",
      },
    };

    const escalateRes = await dispatcher.evaluate(haltedSnap);
    expect(escalateRes.suppressed).toBe(0);
    expect(escalateRes.resolved).toBe(1);
    expect(escalateRes.dispatched).toBe(1);
    expect(sent[1]).toHaveLength(2);

    const resolvedWarning = sent[1]!.find((a) => a.endsAt !== undefined);
    const firingCritical = sent[1]!.find((a) => a.endsAt === undefined);
    expect(resolvedWarning?.labels.severity).toBe("warning");
    expect(resolvedWarning?.startsAt).toBe(warningStartIso);
    expect(resolvedWarning?.endsAt).toBe(new Date(clockMs).toISOString());
    expect(firingCritical?.labels.severity).toBe("critical");
    expect(firingCritical?.startsAt).toBe(new Date(clockMs).toISOString());

    // Subsequent halted tick within cooldown IS suppressed
    clockMs += 5_000;
    const suppressedRes = await dispatcher.evaluate(haltedSnap);
    expect(suppressedRes.dispatched).toBe(0);
    expect(suppressedRes.resolved).toBe(0);
    expect(suppressedRes.suppressed).toBe(1);

    // Recovery resolves critical (not stale warning)
    clockMs += 5_000;
    const okSnap: Z3HealthSnapshot = {
      ...haltedSnap,
      zebra: { ...haltedSnap.zebra, eosStatus: "ok", eosRemainingBlocks: 40_000 },
    };
    const clearRes = await dispatcher.evaluate(okSnap);
    expect(clearRes.resolved).toBe(1);
    const resolvedCritical = sent[2]![0]!;
    expect(resolvedCritical.labels.severity).toBe("critical");
    expect(resolvedCritical.endsAt).toBe(new Date(clockMs).toISOString());
  });

  it("renders NU7/NU8 badges, FDLDF pool, EOS badge, and Zakura/Ztreamer cards in SSR", () => {
    expect(resolveConsensusUpgradeBadge("5437f330")).toBe("NU6.2");
    expect(resolveConsensusUpgradeBadge("77190ad9")).toBe("NU7");
    expect(resolveConsensusUpgradeBadge("42e13092")).toBe("NU8");
    expect(formatValuePoolName("fdldf")).toBe("FDLDF");

    const snaps = createStaticDemoHistory(1_800_000_000_000);
    const zakuraSnap: Z3HealthSnapshot = {
      ...snaps.at(-1)!,
      zebra: {
        ...snaps.at(-1)!.zebra,
        chain: "main",
        blocks: 3_729_355,
        subversion: "/Zakura:1.11.0/",
        clientKind: "zakura",
        consensusBranchId: "42e13092",
        valuePools: [
          { id: "ironwood", monitored: true, chainValueZec: 500_000 },
          { id: "fdldf", monitored: true, chainValueZec: 12_000 },
        ],
      },
      zaino: {
        ...snaps.at(-1)!.zaino,
        vendor: "Ztreamer",
        version: "0.4.5",
        consensusBranchId: "42e13092",
      },
    };

    const barHtml = renderToStaticMarkup(
      createElement(ConsensusPoolsBar, { snapshot: zakuraSnap }),
    );
    expect(barHtml).toContain("NU8");
    expect(barHtml).toContain("FDLDF");
    expect(barHtml).toContain("EOS #3,752,904");

    const col = buildColumnarHistory([...snaps.slice(-10), zakuraSnap], "15m");
    const cardsHtml = renderToStaticMarkup(
      createElement(DaemonHealthCards, {
        snapshot: zakuraSnap,
        history: col,
        effectiveLagBlocks: 0,
        prometheusOpen: false,
        onTogglePrometheus: () => {},
      }),
    );
    expect(cardsHtml).toContain("Zakura Validator");
    expect(cardsHtml).toContain("Ztreamer Indexer");
  });
});
