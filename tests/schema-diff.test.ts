import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { createCockpitAppWithHandle } from "../src/server/api/routes.ts";
import {
  createSchemaDiffCache,
  runPinnedSchemaDiff,
  sanitizeSchemaDiffError,
} from "../src/server/api/schemaDiffRunner.ts";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import { ZainoGrpcClient } from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import { Z3Poller } from "../src/server/poller/z3Poller.ts";
import { RingBufferStore } from "../src/server/store/ringBufferStore.ts";
import { Z3_ALL_154_RPC_METHODS, Z3_FULL_CATALOG } from "../src/shared/catalog/z3RpcCatalog.ts";
import { STRICT_CSP_HEADER, type Z3HealthSnapshot } from "../src/shared/contracts.ts";
import {
  buildSampleOpenRpcDocument,
  detectOpenRpcTargetService,
  diffOpenRpcAgainstCatalog,
  formatOpenRpcDiffJson,
  formatOpenRpcDiffMarkdown,
  formatParamSignature,
  MAX_OPENRPC_REF_DEPTH,
  type OpenRpcTargetService,
  parseOpenRpcDocument,
} from "../src/shared/migration/openRpcDiff.ts";
import { LiveSchemaDiffPanel } from "../src/web/features/migration/LiveSchemaDiffPanel.tsx";
import {
  ConsensusPoolsBar,
  formatValuePoolAmount,
  resolveConsensusUpgradeBadge,
} from "../src/web/features/overview/ConsensusPoolsBar.tsx";
import {
  buildColumnarHistory,
  buildSyntheticTestnetTick,
} from "../src/web/lib/telemetryAdapter.ts";
import { formatCockpitHash, parseCockpitHash } from "../src/web/lib/urlHashState.ts";
import { MigrationVerifierScreen } from "../src/web/screens/MigrationVerifierScreen.tsx";
import { OverviewScreen } from "../src/web/screens/OverviewScreen.tsx";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function startRpcMock(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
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
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function buildApp(opts?: {
  publicReadonlyDemo?: boolean;
  zebra?: ZebraRpcClient;
  zallet?: ZalletRpcClient;
}) {
  const store = new RingBufferStore(32);
  const zebra = opts?.zebra ?? new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" });
  const zaino = new ZainoGrpcClient({ grpcTarget: "" });
  const zallet = opts?.zallet ?? new ZalletRpcClient({ rpcUrl: "" });
  const poller = new Z3Poller({
    zebra,
    zaino,
    zallet,
    store,
    demoMode: true,
    publicDemoMode: opts?.publicReadonlyDemo,
  });

  return createCockpitAppWithHandle({
    store,
    poller,
    analyzer: new MigrationAnalyzer(),
    sanitizer: new BundleSanitizer({ redactNetworkAddresses: true }),
    smokeTestClients: { zebra, zaino, zallet },
    config: {
      publicReadonlyDemo: opts?.publicReadonlyDemo,
      staticDir: "/nonexistent-static-dir-for-test",
    },
  });
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close();
  }
});

describe("openRpcDiff", () => {
  it("classifies matched, planned_now_live, undocumented_live, and missing_on_live methods with parameter signatures", () => {
    const zebraEnvelope = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        openrpc: "1.2.6",
        info: { title: "Zebra JSON-RPC", version: "7.0.0" },
        components: {
          contentDescriptors: {
            BlockHashParam: {
              name: "blockhash",
              required: true,
              schema: { type: "string" },
            },
          },
        },
        methods: [
          { name: "rpc.discover", params: [] },
          { name: "getblockchaininfo", summary: "Chain state overview", params: [] },
          {
            name: "getblock",
            params: [
              { $ref: "#/components/contentDescriptors/BlockHashParam" },
              { name: "verbosity", required: false, schema: { type: "integer" } },
            ],
          },
          { name: "getchaintips", summary: "Active chain branch tips", params: [] },
          { name: "clearbanned", params: [] },
          {
            name: "getnu8activationinfo",
            summary: "Experimental post-NU8 fork height report",
            params: [{ name: "include_pending", required: false, schema: { type: "boolean" } }],
          },
        ],
      },
    };

    const parsed = parseOpenRpcDocument(zebraEnvelope);
    expect(detectOpenRpcTargetService(parsed)).toBe("zebra");
    expect(parsed.openrpcVersion).toBe("1.2.6");
    expect(parsed.daemonVersion).toBe("7.0.0");

    const report = diffOpenRpcAgainstCatalog(zebraEnvelope, "zebra", {
      nowIso: "2026-12-25T00:00:00.000Z",
    });

    expect(report.liveMethodCount).toBe(6);
    expect(report.catalogExpectedLiveCount).toBe(42);
    expect(
      report.counts.matched + report.counts.planned_now_live + report.counts.undocumented_live,
    ).toBe(report.liveMethodCount);
    expect(report.counts.matched + report.counts.missing_on_live).toBe(
      report.catalogExpectedLiveCount,
    );

    const getblockMatch = report.matched.find((m) => m.method === "getblock");
    expect(getblockMatch).toBeDefined();
    expect(getblockMatch?.isPartial).toBe(true);
    expect(getblockMatch?.paramCount).toBe(2);
    expect(getblockMatch?.requiredParamCount).toBe(1);
    expect(formatParamSignature(getblockMatch!)).toBe("(blockhash, verbosity?)");

    expect(report.planned_now_live.map((m) => [m.method, m.catalogStatus])).toEqual([
      ["getchaintips", "Planned"],
      ["clearbanned", "Deferred"],
    ]);
    expect(report.undocumented_live.map((m) => m.method)).toEqual(["getnu8activationinfo"]);
    expect(report.missing_on_live.some((m) => m.method === "getblockcount")).toBe(true);

    const md = formatOpenRpcDiffMarkdown(report);
    expect(md).toContain("Z3 Live OpenRPC Schema Diff (`rpc.discover`): Zebra");
    expect(md).toContain("`getblock(blockhash, verbosity?)`");
    expect(md).toContain("`getchaintips()`");
    expect(md).toContain("`getnu8activationinfo(include_pending?)`");

    const json = JSON.parse(formatOpenRpcDiffJson(report)) as { service: string };
    expect(json.service).toBe("zebra");

    // Zallet diff recognizes dual-daemon RPCs (e.g. z_converttex) as matched instead of undocumented
    const zalletReport = diffOpenRpcAgainstCatalog(
      {
        openrpc: "1.3.2",
        info: { title: "Zallet Wallet RPC", version: "0.1.0-beta.4" },
        methods: [
          { name: "getwalletstatus", params: [] },
          { name: "z_converttex", params: [{ name: "taddr", required: true }] },
          { name: "createmultisig", params: [] },
          { name: "walletpassphrasechange", params: [] },
        ],
      },
      "zallet",
    );
    expect(zalletReport.matched.map((m) => m.method)).toEqual(["getwalletstatus", "z_converttex"]);
    expect(zalletReport.planned_now_live.map((m) => [m.method, m.catalogStatus])).toEqual([
      ["createmultisig", "Planned"],
      ["walletpassphrasechange", "Undecided"],
    ]);
  });

  it("rejects malformed payloads and JSON-RPC error envelopes", () => {
    expect(() => parseOpenRpcDocument("")).toThrow(/Empty OpenRPC payload/);
    expect(() => parseOpenRpcDocument("{broken")).toThrow(/Malformed JSON/);
    expect(() => parseOpenRpcDocument({ openrpc: "1.2.6" })).toThrow(/missing 'methods' array/);
    expect(() =>
      parseOpenRpcDocument({
        jsonrpc: "2.0",
        error: { code: -32601, message: "Method not found" },
      }),
    ).toThrow(/JSON-RPC error -32601: Method not found/);
  });

  it("holds partition conservation and pairwise-disjointness invariants across 150 mulberry32-generated OpenRPC documents", () => {
    const rng = mulberry32(0x5a33_0300);
    const catalogMethodPool = Array.from(
      new Set(
        Z3_ALL_154_RPC_METHODS.map((entry) => entry.method).filter((m) => m !== "rpc.discover"),
      ),
    );
    const schemaTypes = ["string", "integer", "boolean", "array", "object"] as const;
    const zebraOwnedExpected = new Set(
      Z3_FULL_CATALOG.filter(
        (e) =>
          e.origin !== "integration" &&
          e.upstreamOwner === "zebra" &&
          (e.upstreamStatus === "Done" ||
            e.upstreamStatus === "Partial" ||
            e.upstreamStatus === "Stub"),
      ).map((e) => e.method),
    );
    const zalletOwnedExpected = new Set(
      Z3_FULL_CATALOG.filter(
        (e) =>
          e.origin !== "integration" &&
          e.upstreamOwner === "zallet" &&
          (e.upstreamStatus === "Done" ||
            e.upstreamStatus === "Partial" ||
            e.upstreamStatus === "Stub"),
      ).map((e) => e.method),
    );

    const fixedNowIso = "2026-12-29T00:00:00.000Z";

    for (let trial = 0; trial < 150; trial += 1) {
      const target: OpenRpcTargetService = trial % 2 === 0 ? "zebra" : "zallet";
      // Pin empty (trial 0/1), single-method (trial 2/3), and dense subsets across remaining trials
      const desiredCount = trial < 2 ? 0 : trial < 4 ? 1 : 1 + Math.floor(rng() * 48);

      const chosenNames = new Set<string>();
      const methods: Array<Record<string, unknown>> = [];
      const contentDescriptors: Record<string, Record<string, unknown>> = {};
      const schemas: Record<string, Record<string, unknown>> = {};

      while (chosenNames.size < desiredCount) {
        const pickFromCatalog = rng() < 0.72;
        const candidate = pickFromCatalog
          ? catalogMethodPool[Math.floor(rng() * catalogMethodPool.length)]!
          : `z3_synth_${trial}_${chosenNames.size}_${Math.floor(rng() * 10_000)}`;
        if (chosenNames.has(candidate)) continue;
        chosenNames.add(candidate);

        const paramCount = Math.floor(rng() * 5);
        const params: Array<Record<string, unknown>> = [];
        for (let p = 0; p < paramCount; p += 1) {
          const pType = schemaTypes[Math.floor(rng() * schemaTypes.length)]!;
          const req = rng() < 0.5;
          if (rng() < 0.35) {
            const schemaKey = `Schema_${trial}_${chosenNames.size}_${p}`;
            const descKey = `Param_${trial}_${chosenNames.size}_${p}`;
            schemas[schemaKey] = { type: pType };
            contentDescriptors[descKey] = {
              name: `arg_${p}`,
              required: req,
              schema: { $ref: `#/components/schemas/${schemaKey}` },
            };
            params.push({ $ref: `#/components/contentDescriptors/${descKey}` });
          } else {
            params.push({
              name: `arg_${p}`,
              required: req,
              schema: { type: pType },
            });
          }
        }

        methods.push({
          name: candidate,
          ...(rng() < 0.5 ? { summary: `Generated summary for ${candidate}` } : {}),
          params,
        });
      }

      const uniqueNonRpcDiscoverLiveMethods = chosenNames.size;
      const doc = {
        openrpc: "1.2.6",
        info: {
          title: target === "zebra" ? "Zebra Generated OpenRPC" : "Zallet Generated OpenRPC",
          version: "0.3.0-prop",
        },
        components: {
          contentDescriptors,
          schemas,
        },
        methods,
      };

      const report = diffOpenRpcAgainstCatalog(doc, target, { nowIso: fixedNowIso });

      // (a) Partition conservation invariant over all generated unique non-rpc.discover live methods
      expect(
        report.counts.matched + report.counts.planned_now_live + report.counts.undocumented_live,
      ).toBe(uniqueNonRpcDiscoverLiveMethods);
      expect(report.liveMethodCount).toBe(uniqueNonRpcDiscoverLiveMethods);
      expect(report.matched.length).toBe(report.counts.matched);
      expect(report.planned_now_live.length).toBe(report.counts.planned_now_live);
      expect(report.undocumented_live.length).toBe(report.counts.undocumented_live);
      expect(report.missing_on_live.length).toBe(report.counts.missing_on_live);

      // Pairwise disjointness and exact set union reconstruction
      const livePartitions = [
        ...report.matched.map((m) => m.method),
        ...report.planned_now_live.map((m) => m.method),
        ...report.undocumented_live.map((m) => m.method),
      ];
      expect(new Set(livePartitions).size).toBe(uniqueNonRpcDiscoverLiveMethods);
      for (const name of chosenNames) {
        expect(livePartitions).toContain(name);
      }
      for (const missing of report.missing_on_live) {
        expect(chosenNames.has(missing.method)).toBe(false);
      }

      // Expected-catalog conservation invariant
      const ownedExpected = target === "zebra" ? zebraOwnedExpected : zalletOwnedExpected;
      const matchedOwnedCount = report.matched.filter((m) => ownedExpected.has(m.method)).length;
      expect(matchedOwnedCount + report.counts.missing_on_live).toBe(
        report.catalogExpectedLiveCount,
      );

      // (b) Determinism across repeated evaluations and JSON stringification round-trips
      const secondRun = diffOpenRpcAgainstCatalog(JSON.stringify(doc), target, {
        nowIso: fixedNowIso,
      });
      expect(secondRun).toEqual(report);
    }
  });

  it("terminates cleanly on cyclic $ref chains (A -> B -> A, self-refs, deep chains > maxDepth) while resolving valid multi-hop $refs", () => {
    expect(MAX_OPENRPC_REF_DEPTH).toBe(8);

    const deepSchemas: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 12; i += 1) {
      deepSchemas[`Deep${i}`] = { $ref: `#/components/schemas/Deep${i + 1}` };
    }
    deepSchemas.Deep12 = { type: "string" };

    // In-memory circular JS reference in addition to JSON Pointer $ref cycles
    const circularJsSchema: Record<string, unknown> = {};
    circularJsSchema.$ref = "#/components/schemas/CircularSelf";

    const cyclicDoc = {
      openrpc: "1.2.6",
      info: { title: "Zebra Cyclic Ref Stress", version: "7.1.0" },
      components: {
        methods: {
          MethodCycleA: { $ref: "#/components/methods/MethodCycleB" },
          MethodCycleB: { $ref: "#/components/methods/MethodCycleA" },
          ValidMultiHopMethod0: { $ref: "#/components/methods/ValidMultiHopMethod1" },
          ValidMultiHopMethod1: {
            name: "getblockhash",
            params: [{ $ref: "#/components/contentDescriptors/ParamHop0" }],
            result: {
              name: "hash",
              schema: { $ref: "#/components/schemas/ValidHop0" },
            },
          },
        },
        contentDescriptors: {
          ParamCycleA: { $ref: "#/components/contentDescriptors/ParamCycleB" },
          ParamCycleB: { $ref: "#/components/contentDescriptors/ParamCycleA" },
          ParamHop0: { $ref: "#/components/contentDescriptors/ParamHop1" },
          ParamHop1: {
            name: "height",
            required: true,
            schema: { $ref: "#/components/schemas/ValidHop0" },
          },
        },
        schemas: {
          SchemaCycleA: { $ref: "#/components/schemas/SchemaCycleB" },
          SchemaCycleB: { $ref: "#/components/schemas/SchemaCycleA" },
          CircularSelf: circularJsSchema,
          AllOfCycleA: { allOf: [{ $ref: "#/components/schemas/AllOfCycleB" }] },
          AllOfCycleB: { allOf: [{ $ref: "#/components/schemas/AllOfCycleA" }] },
          ValidHop0: { $ref: "#/components/schemas/ValidHop1" },
          ValidHop1: { $ref: "#/components/schemas/ValidHop2" },
          ValidHop2: { type: "integer" },
          ...deepSchemas,
        },
      },
      methods: [
        { $ref: "#/components/methods/MethodCycleA" },
        { $ref: "#/components/methods/ValidMultiHopMethod0" },
        {
          name: "getblockchaininfo",
          params: [
            { $ref: "#/components/contentDescriptors/ParamCycleA" },
            {
              name: "cyclic_schema_arg",
              required: false,
              schema: { $ref: "#/components/schemas/SchemaCycleA" },
            },
            {
              name: "self_cycle_arg",
              required: false,
              schema: { $ref: "#/components/schemas/CircularSelf" },
            },
            {
              name: "allof_cycle_arg",
              required: false,
              schema: { $ref: "#/components/schemas/AllOfCycleA" },
            },
            {
              name: "too_deep_arg",
              required: false,
              schema: { $ref: "#/components/schemas/Deep0" },
            },
          ],
          result: {
            name: "chain_info",
            schema: { $ref: "#/components/schemas/SchemaCycleA" },
          },
        },
      ],
    };

    const parsed = parseOpenRpcDocument(cyclicDoc);
    expect(parsed.methods.map((m) => m.name)).toEqual(["getblockhash", "getblockchaininfo"]);

    const getblockhash = parsed.methods[0]!;
    expect(getblockhash.params).toEqual([
      { name: "height", required: true, schemaType: "integer" },
    ]);
    expect(getblockhash.resultType).toBe("integer");

    const getblockchaininfo = parsed.methods[1]!;
    expect(getblockchaininfo.paramCount).toBe(4);
    for (const param of getblockchaininfo.params) {
      expect(param.schemaType).toBeUndefined();
    }
    expect(getblockchaininfo.resultType).toBeUndefined();

    const r1 = diffOpenRpcAgainstCatalog(cyclicDoc, "zebra", {
      nowIso: "2026-12-29T00:00:00.000Z",
    });
    const r2 = diffOpenRpcAgainstCatalog(cyclicDoc, "zebra", {
      nowIso: "2026-12-29T00:00:00.000Z",
    });
    expect(r1).toEqual(r2);
    expect(() => formatOpenRpcDiffJson(r1)).not.toThrow();
  });

  it("renders de-golfed LiveSchemaDiffPanel and MigrationVerifierScreen schema-diff tab + URL hash routing", () => {
    const html = renderToStaticMarkup(createElement(LiveSchemaDiffPanel, { isStaticDemo: true }));
    expect(html).toContain("Offline rpc.discover.json Inspector");
    expect(html).toContain("Zebra JSON-RPC (Testnet Sample)");
    expect(html).toContain("Planned -&gt; Live");
    expect(html).toContain("Export .md");
    expect(html).toContain("Export .json");
    expect(html).not.toMatch(/\bz3-c\d{2,3}\b/);

    const verifierHtml = renderToStaticMarkup(
      createElement(MigrationVerifierScreen, {
        focusedCatalogEntry: null,
        onClearFocusedEntry: () => {},
        isStaticDemo: true,
        initialViewMode: "schema-diff",
      }),
    );
    expect(verifierHtml).toContain("Live OpenRPC Diff (rpc.discover)");
    expect(verifierHtml).toContain("Offline rpc.discover.json Inspector");
    expect(verifierHtml).not.toMatch(/\bz3-c\d{2,3}\b/);

    expect(parseCockpitHash("#migration?view=schema-diff")).toEqual({
      tab: "migration",
      view: "schema-diff",
    });
    expect(formatCockpitHash({ tab: "migration", view: "schema-diff" })).toBe(
      "#migration?view=schema-diff",
    );
  });
});

describe("ConsensusPoolsBar & ZebraRpcClient post-NU8 consensus + valuePools telemetry", () => {
  it("parses consensus.chaintip, consensus.nextblock, and valuePools from Zebra getblockchaininfo with zero extra RPC calls", async () => {
    const seenMethods: string[] = [];
    const zebraMock = await startRpcMock((_req, res, body) => {
      const parsed = JSON.parse(body) as { method: string };
      seenMethods.push(parsed.method);
      if (parsed.method === "getblockchaininfo") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "z3-probe",
            result: {
              chain: "test",
              blocks: 3_150_200,
              headers: 3_150_200,
              estimatedheight: 3_150_200,
              verificationprogress: 1,
              consensus: {
                chaintip: "8e4b91c0",
                nextblock: "9f5c02d1",
              },
              valuePools: [
                {
                  id: "transparent",
                  monitored: true,
                  chainValue: 4812450,
                  chainValueZat: 481245000000000,
                },
                { id: "sprout", monitored: true, chainValue: 18420, chainValueZat: 1842000000000 },
                {
                  id: "sapling",
                  monitored: true,
                  chainValue: 642900,
                  chainValueZat: 64290000000000,
                },
                {
                  id: "orchard",
                  monitored: true,
                  chainValue: 1935600.5,
                  chainValueZat: 193560050000000,
                },
                { id: "ironwood", monitored: true, chainValueZat: 31425000000000 },
                { id: "", monitored: false },
              ],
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
            result: { subversion: "/Zebra:8.0.0/", connections: 22 },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "z3-probe",
          result: { size: 5 },
        }),
      );
    });
    activeClosers.push(zebraMock.close);

    const client = new ZebraRpcClient({ rpcUrl: zebraMock.url });
    const status = await client.pollStatus();

    expect(seenMethods.sort()).toEqual(["getblockchaininfo", "getmempoolinfo", "getnetworkinfo"]);
    expect(status.consensusBranchId).toBe("8e4b91c0");
    expect(status.nextBlockBranchId).toBe("9f5c02d1");
    expect(status.valuePools).toEqual([
      {
        id: "transparent",
        monitored: true,
        chainValueZec: 4812450,
        chainValueZat: 481245000000000,
      },
      { id: "sprout", monitored: true, chainValueZec: 18420, chainValueZat: 1842000000000 },
      { id: "sapling", monitored: true, chainValueZec: 642900, chainValueZat: 64290000000000 },
      {
        id: "orchard",
        monitored: true,
        chainValueZec: 1935600.5,
        chainValueZat: 193560050000000,
      },
      { id: "ironwood", monitored: true, chainValueZat: 31425000000000 },
    ]);
  });

  it("renders ConsensusPoolsBar upgrade badges, Branch Synced vs Branch Mismatch states, and OverviewScreen HUD in live/static demos", async () => {
    expect(resolveConsensusUpgradeBadge("c2d6d0b4")).toBe("NU5");
    expect(resolveConsensusUpgradeBadge("0xc8e71055")).toBe("NU6");
    expect(resolveConsensusUpgradeBadge("4dec4df0")).toBe("NU6.1");
    expect(resolveConsensusUpgradeBadge("37519621")).toBe("NU6.2");
    expect(resolveConsensusUpgradeBadge("37a5165b")).toBe("NU6.3");
    expect(resolveConsensusUpgradeBadge("8e4b91c0")).toBe("Post-NU8");
    expect(
      formatValuePoolAmount({ id: "ironwood", monitored: true, chainValueZat: 31_425_000_000_000 }),
    ).toBe("314,250 ZEC");

    // 1. Static demo synthetic snapshot includes matching post-NU8 branch ID + 5 value pools
    const staticTick = buildSyntheticTestnetTick(1_800_000_000_000, 1);
    expect(staticTick.zebra.consensusBranchId).toBeTruthy();
    expect(staticTick.zebra.consensusBranchId).toBe(staticTick.zaino.consensusBranchId);
    expect(staticTick.zebra.valuePools?.map((p) => p.id)).toEqual([
      "transparent",
      "sprout",
      "sapling",
      "orchard",
      "ironwood",
    ]);

    const syncedHtml = renderToStaticMarkup(
      createElement(ConsensusPoolsBar, { snapshot: staticTick }),
    );
    expect(syncedHtml).toContain("Post-NU8");
    expect(syncedHtml).toContain("Branch Synced");
    expect(syncedHtml).not.toContain("Branch Mismatch");
    expect(syncedHtml).toContain("Transparent");
    expect(syncedHtml).toContain("Sprout");
    expect(syncedHtml).toContain("Sapling");
    expect(syncedHtml).toContain("Orchard");
    expect(syncedHtml).toContain("Ironwood");
    expect(syncedHtml).toContain("314,250 ZEC");

    // 2. Mismatched Zebra vs Zaino consensus branch IDs + upcoming nextBlockBranchId + Lockbox pool
    const mismatchSnap: Z3HealthSnapshot = {
      ...staticTick,
      zebra: {
        ...staticTick.zebra,
        consensusBranchId: "4dec4df0",
        nextBlockBranchId: "8e4b91c0",
        valuePools: [
          { id: "transparent", monitored: true, chainValueZec: 750 },
          { id: "lockbox", monitored: true, chainValueZec: 125.5 },
        ],
      },
      zaino: {
        ...staticTick.zaino,
        consensusBranchId: "c8e71055",
      },
    };
    const mismatchHtml = renderToStaticMarkup(
      createElement(ConsensusPoolsBar, { snapshot: mismatchSnap }),
    );
    expect(mismatchHtml).toContain("NU6.1");
    expect(mismatchHtml).toContain("Branch Mismatch");
    expect(mismatchHtml).toContain("0x4dec4df0 vs 0xc8e71055");
    expect(mismatchHtml).toContain("Next Block: 0x8e4b91c0 (Post-NU8)");
    expect(mismatchHtml).toContain("Lockbox");
    expect(mismatchHtml).toContain("125.5 ZEC");

    // 3. Z3Poller demoMode populates post-NU8 consensusBranchId + valuePools and renders cleanly in OverviewScreen
    const store = new RingBufferStore(8);
    const poller = new Z3Poller({
      zebra: new ZebraRpcClient({ rpcUrl: "" }),
      zaino: new ZainoGrpcClient({ grpcTarget: "" }),
      zallet: new ZalletRpcClient({ rpcUrl: "" }),
      store,
      demoMode: true,
    });
    const demoSnap = await poller.pollOnce();
    expect(demoSnap.zebra.consensusBranchId).toBe(demoSnap.zaino.consensusBranchId);
    expect(demoSnap.zebra.valuePools?.map((p) => p.id)).toContain("ironwood");

    const col = buildColumnarHistory([demoSnap], "15m");
    const overviewHtml = renderToStaticMarkup(
      createElement(OverviewScreen, {
        snapshot: demoSnap,
        history: col,
        activeWindow: "15m",
        onSelectWindow: () => {},
        isStaticDemo: false,
      }),
    );
    expect(overviewHtml).toContain("Consensus Branch and Shielded Value Pools");
    expect(overviewHtml).toContain("Branch Synced");
    expect(overviewHtml).toContain("Zebra Validator");
    expect(overviewHtml).toContain("60-Tick Rolling Availability Tracker");
  });
});

describe("POST /api/v1/migration/schema-diff", () => {
  it("diffs live Zebra and Zallet rpc.discover endpoints against pinned targets and reports not_configured cleanly", async () => {
    const zebraMock = await startRpcMock((_req, res, body) => {
      const parsed = JSON.parse(body) as { method: string };
      expect(parsed.method).toBe("rpc.discover");
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(buildSampleOpenRpcDocument("zebra")));
    });
    activeClosers.push(zebraMock.close);

    const { app, closeAllStreams } = buildApp({
      zebra: new ZebraRpcClient({ rpcUrl: zebraMock.url }),
      zallet: new ZalletRpcClient({ rpcUrl: "" }),
    });
    activeClosers.push(closeAllStreams);

    const res = await app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);
    const body = (await res.json()) as {
      pinnedTargets: boolean;
      readOnlyEnforced: boolean;
      cached: boolean;
      nodes: Array<{
        service: string;
        status: string;
        report?: { counts: { matched: number; planned_now_live: number } };
      }>;
    };

    expect(body.pinnedTargets).toBe(true);
    expect(body.readOnlyEnforced).toBe(true);
    expect(body.cached).toBe(false);
    expect(body.nodes).toHaveLength(2);
    expect(body.nodes[0]?.service).toBe("zebra");
    expect(body.nodes[0]?.status).toBe("ok");
    expect(body.nodes[0]?.report?.counts.matched).toBeGreaterThan(30);
    expect(body.nodes[0]?.report?.counts.planned_now_live).toBe(1);
    expect(body.nodes[1]?.service).toBe("zallet");
    expect(body.nodes[1]?.status).toBe("not_configured");
  });

  it("falls back to unsupported_method when daemon returns JSON-RPC -32601 Method not found", async () => {
    const legacyDaemon = await startRpcMock((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "z3-probe",
          error: { code: -32601, message: "Method not found" },
        }),
      );
    });
    activeClosers.push(legacyDaemon.close);

    const { app, closeAllStreams } = buildApp({
      zebra: new ZebraRpcClient({ rpcUrl: legacyDaemon.url }),
    });
    activeClosers.push(closeAllStreams);

    const res = await app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "zebra" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: Array<{ service: string; status: string; errorMessage?: string }>;
    };
    expect(body.nodes).toHaveLength(1);
    expect(body.nodes[0]?.status).toBe("unsupported_method");
    expect(body.nodes[0]?.errorMessage).toContain("-32601");
  });

  it("maps HTTP 401 and 403 to degraded and scrubs credentials from error messages", async () => {
    let statusCode = 401;
    const authMock = await startRpcMock((_req, res) => {
      res
        .writeHead(statusCode, { "WWW-Authenticate": 'Basic realm="zebra"' })
        .end(statusCode === 401 ? "Unauthorized" : "Forbidden");
    });
    activeClosers.push(authMock.close);

    const { app, closeAllStreams } = buildApp({
      zebra: new ZebraRpcClient({
        rpcUrl: authMock.url,
        rpcUser: "operator_admin",
        rpcPassword: "topSecretRpcPassword99",
      }),
      zallet: new ZalletRpcClient({
        rpcUrl: "http://wallet_admin:topSecretZalletPass88@127.0.0.1:1/rpc",
        timeoutMs: 250,
      }),
    });
    activeClosers.push(closeAllStreams);

    const res401 = await app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "all" }),
    });
    expect(res401.status).toBe(200);
    const text401 = await res401.text();
    expect(text401).not.toContain("topSecretRpcPassword99");
    expect(text401).not.toContain("operator_admin");
    expect(text401).not.toContain("topSecretZalletPass88");
    expect(text401).not.toContain("wallet_admin");

    const parsed401 = JSON.parse(text401) as {
      nodes: Array<{ service: string; status: string; errorMessage?: string }>;
    };
    expect(parsed401.nodes[0]?.status).toBe("degraded");
    expect(parsed401.nodes[0]?.errorMessage).toContain("HTTP 401");
    expect(parsed401.nodes[1]?.status).toBe("offline");

    statusCode = 403;
    const res403 = await app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "zebra" }),
    });
    const parsed403 = (await res403.json()) as {
      nodes: Array<{ status: string; errorMessage?: string }>;
    };
    expect(parsed403.nodes[0]?.status).toBe("degraded");
    expect(parsed403.nodes[0]?.errorMessage).toContain("HTTP 403");

    const scrubbed = sanitizeSchemaDiffError(
      new Error(
        "Failed http://u:secret123@127.0.0.1:8232 Authorization: Basic dXNlcjpwYXNz __cookie__:tok999 rpcpassword=mysecret",
      ),
    );
    expect(scrubbed).not.toContain("secret123");
    expect(scrubbed).not.toContain("dXNlcjpwYXNz");
    expect(scrubbed).not.toContain("tok999");
    expect(scrubbed).not.toContain("mysecret");
  });

  it("rejects target URL overrides with SSRF_TARGET_FORBIDDEN and caches 15s in publicReadonlyDemo mode", async () => {
    let rpcCalls = 0;
    const zebraMock = await startRpcMock((_req, res) => {
      rpcCalls += 1;
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(buildSampleOpenRpcDocument("zebra")));
    });
    activeClosers.push(zebraMock.close);

    const standardApp = buildApp({
      zebra: new ZebraRpcClient({ rpcUrl: zebraMock.url }),
      publicReadonlyDemo: false,
    });
    activeClosers.push(standardApp.closeAllStreams);

    const ssrfStandard = await standardApp.app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zebraUrl: "http://169.254.169.254/latest/meta-data" }),
    });
    expect(ssrfStandard.status).toBe(400);
    expect(((await ssrfStandard.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");
    expect(rpcCalls).toBe(0);

    const demoApp = buildApp({
      zebra: new ZebraRpcClient({ rpcUrl: zebraMock.url }),
      publicReadonlyDemo: true,
    });
    activeClosers.push(demoApp.closeAllStreams);

    const ssrfDemo = await demoApp.app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rpcUrl: "http://10.0.0.5:8232" }),
    });
    expect(ssrfDemo.status).toBe(403);
    expect(((await ssrfDemo.json()) as { code: string }).code).toBe("SSRF_TARGET_FORBIDDEN");
    expect(rpcCalls).toBe(0);

    const firstOk = await demoApp.app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "zebra" }),
    });
    expect(firstOk.status).toBe(200);
    expect(((await firstOk.json()) as { cached: boolean }).cached).toBe(false);
    expect(rpcCalls).toBe(1);

    const secondCached = await demoApp.app.request("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "zebra" }),
    });
    expect(secondCached.status).toBe(200);
    expect(((await secondCached.json()) as { cached: boolean }).cached).toBe(true);
    expect(rpcCalls).toBe(1);

    // Deterministic TTL expiry check via injected clock
    let clockMs = 1_000_000;
    const cache = createSchemaDiffCache(15_000);
    const zebraClient = new ZebraRpcClient({ rpcUrl: zebraMock.url });

    const r1 = await runPinnedSchemaDiff({
      smokeTestClients: { zebra: zebraClient },
      target: "zebra",
      publicReadonlyDemo: true,
      cache,
      nowMs: () => clockMs,
    });
    expect(r1.cached).toBe(false);
    expect(rpcCalls).toBe(2);

    clockMs += 14_999;
    const r2 = await runPinnedSchemaDiff({
      smokeTestClients: { zebra: zebraClient },
      target: "zebra",
      publicReadonlyDemo: true,
      cache,
      nowMs: () => clockMs,
    });
    expect(r2.cached).toBe(true);
    expect(rpcCalls).toBe(2);

    clockMs += 2;
    const r3 = await runPinnedSchemaDiff({
      smokeTestClients: { zebra: zebraClient },
      target: "zebra",
      publicReadonlyDemo: true,
      cache,
      nowMs: () => clockMs,
    });
    expect(r3.cached).toBe(false);
    expect(rpcCalls).toBe(3);
  });

  it("supports CLI check --schema-diff in standalone JSON and Markdown modes", async () => {
    const zebraMock = await startRpcMock((_req, res) => {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(buildSampleOpenRpcDocument("zebra")));
    });
    activeClosers.push(zebraMock.close);

    let outJson = "";
    let errJson = "";
    const codeJson = await runCli(
      ["check", "--schema-diff", "--zebra-url", zebraMock.url, "--format", "json"],
      {
        stdout: (t) => {
          outJson += t;
        },
        stderr: (t) => {
          errJson += t;
        },
      },
    );
    expect(codeJson).toBe(0);
    expect(errJson).toBe("");
    const parsed = JSON.parse(outJson) as {
      nodes: Array<{ service: string; status: string }>;
    };
    expect(parsed.nodes[0]?.service).toBe("zebra");
    expect(parsed.nodes[0]?.status).toBe("ok");

    let outMd = "";
    const codeMd = await runCli(
      ["check", "--schema-diff", "--zebra-url", zebraMock.url, "--format", "md"],
      {
        stdout: (t) => {
          outMd += t;
        },
        stderr: () => {},
      },
    );
    expect(codeMd).toBe(0);
    expect(outMd).toContain("Z3 Live OpenRPC Schema Diff");
  });
});
