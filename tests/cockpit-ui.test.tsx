import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ColumnarHistoryResponse, Z3HealthSnapshot } from "../src/shared/contracts.ts";
import { App, buildHealthBannerState, summarizeHealthBanner } from "../src/web/App.tsx";
import {
  CmdkPalette,
  filterPaletteResultsByScope,
  scrollActiveOptionIntoView,
  searchCatalogForPalette,
  stepPaletteIndex,
} from "../src/web/components/CmdkPalette.tsx";
import { CodeSnippet } from "../src/web/components/CodeSnippet.tsx";
import {
  Z3_19_NEW_RPCS,
  Z3_ALL_154_RPC_METHODS,
  Z3_FULL_CATALOG,
  ZCASHD_135_LEGACY_RPCS,
} from "../src/web/data/z3RpcCatalog.ts";
import {
  buildClientSanitizedBundle,
  buildSyntheticSampleConfigs,
  sanitizeSingleConfig,
} from "../src/web/lib/clientBundleSanitizer.ts";
import {
  analyzeMigrationSource,
  filterMigrationFindings,
  MIGRATION_PRESETS,
  stripCommentsFromLines,
} from "../src/web/lib/clientMigrationVerifier.ts";
import { highlightCodeToLines } from "../src/web/lib/syntaxHighlight.ts";
import {
  buildColumnarHistory,
  buildColumnarHistoryFromApi,
  buildSyntheticTestnetTick,
  computeEffectiveLag,
  computePercentile,
  createStaticDemoHistory,
} from "../src/web/lib/telemetryAdapter.ts";
import { DiagnosticsScreen } from "../src/web/screens/DiagnosticsScreen.tsx";
import { MigrationVerifierScreen } from "../src/web/screens/MigrationVerifierScreen.tsx";
import { OverviewScreen } from "../src/web/screens/OverviewScreen.tsx";

describe("Web UI Components, Telemetry Adapter & Migration Catalog", () => {
  it("encodes exact 154 RPC methods (135 legacy zcashd + 5 Zebra + 14 Zallet) + 9 hooks with zero external https:// URLs", () => {
    expect(ZCASHD_135_LEGACY_RPCS.length).toBe(135);
    expect(Z3_19_NEW_RPCS.filter((e) => e.origin === "zebra_new").length).toBe(5);
    expect(Z3_19_NEW_RPCS.filter((e) => e.origin === "zallet_new").length).toBe(14);
    expect(Z3_ALL_154_RPC_METHODS.length).toBe(154);
    expect(Z3_FULL_CATALOG.length).toBe(163);

    for (const entry of Z3_FULL_CATALOG) {
      expect(entry.summary).not.toMatch(/https?:\/\//i);
      expect(entry.replacementExample).not.toMatch(/https:\/\//i);
    }
  });

  it("CmdkPalette searches across all 154 methods including fuzzy subsequence, Partial, and Z3-only methods", () => {
    expect(searchCatalogForPalette("", false, 200).length).toBe(154);

    const pcztHits = searchCatalogForPalette("pczt_create", false, 10);
    expect(pcztHits[0]?.method).toBe("pczt_create");
    expect(pcztHits[0]?.origin).toBe("zallet_new");

    const zebraNew = searchCatalogForPalette("getbestblockheightandhash", false, 10);
    expect(zebraNew[0]?.method).toBe("getbestblockheightandhash");
    expect(zebraNew[0]?.origin).toBe("zebra_new");

    const fuzzyHits = searchCatalogForPalette("gws", false, 20);
    expect(fuzzyHits.some((e) => e.method === "getwalletstatus")).toBe(true);

    const emptyMiss = searchCatalogForPalette("nonexistent_xyz_rpc_999", true, 10);
    expect(emptyMiss).toEqual([]);

    const paletteHtml = renderToStaticMarkup(
      <CmdkPalette
        open={true}
        onClose={() => {}}
        onSelectMethod={() => {}}
        onNavigateTab={() => {}}
      />,
    );
    expect(paletteHtml).toContain("Search 154 RPCs");
    expect(paletteHtml).toContain("154 RPCs + 9 Hooks");
  });

  it("telemetryAdapter enforces monotonic Unix-sec timestamps, zero-height syncing lag, p50/p95, and 60-tick uptime", () => {
    const history24h = createStaticDemoHistory(1_800_000_000_000);
    expect(history24h.length).toBeGreaterThan(1500);

    for (const win of ["15m", "1h", "6h", "24h"] as const) {
      const col = buildColumnarHistory(history24h, win);
      expect(col.timestampsSec.length).toBeGreaterThan(10);
      for (let i = 1; i < col.timestampsSec.length; i += 1) {
        expect(col.timestampsSec[i]!).toBeGreaterThan(col.timestampsSec[i - 1]!);
      }
    }

    // Edge case: duplicate timestamps on rapid polls still produce strictly increasing timestampsSec for uPlot
    const duplicateTs = [
      buildSyntheticTestnetTick(1_700_000_000_100, 1),
      buildSyntheticTestnetTick(1_700_000_000_200, 2),
      buildSyntheticTestnetTick(1_700_000_000_300, 3),
    ];
    const dupCol = buildColumnarHistory(duplicateTs, "15m");
    expect(dupCol.timestampsSec).toEqual([1_700_000_000, 1_700_000_001, 1_700_000_002]);

    // Edge case: empty snapshot array
    const emptyCol = buildColumnarHistory([], "15m");
    expect(emptyCol.timestampsSec).toEqual([]);
    expect(emptyCol.stats.uptimePct60).toBe(100);
    expect(computePercentile([], 95)).toBe(0);

    // Edge case: Zebra at tip > 0 while Zaino indexedHeight === 0 (syncing from genesis)
    const zeroZainoSnap: Z3HealthSnapshot = {
      ...buildSyntheticTestnetTick(1_700_000_005_000, 4),
      zebra: { ...buildSyntheticTestnetTick(1_700_000_005_000, 4).zebra, blocks: 250_000 },
      zaino: { ...buildSyntheticTestnetTick(1_700_000_005_000, 4).zaino, indexedHeight: 0 },
    };
    expect(computeEffectiveLag(zeroZainoSnap)).toEqual({
      lagBlocks: 250_000,
      isSyncingFromZero: true,
    });
  });

  it("OverviewScreen renders Zebra, Zaino, and Zallet (including HTTP 401 degraded & disabled states) + 60-tick uptime", () => {
    const snaps = createStaticDemoHistory(1_800_000_000_000);
    const degradedZalletSnap: Z3HealthSnapshot = {
      ...snaps[snaps.length - 1]!,
      zallet: {
        connectivity: "degraded",
        errorMessage: "HTTP 401 Unauthorized",
      },
    };
    const col = buildColumnarHistory([...snaps.slice(-70), degradedZalletSnap], "15m");
    const html = renderToStaticMarkup(
      <OverviewScreen
        snapshot={degradedZalletSnap}
        history={col}
        activeWindow="15m"
        onSelectWindow={() => {}}
        isStaticDemo={true}
      />,
    );

    expect(html).toContain("Zebra Validator");
    expect(html).toContain("Zaino Indexer");
    expect(html).toContain("Zallet Wallet");
    expect(html).toContain("HTTP 401");
    expect(html).toContain("60-Tick Rolling Availability Tracker");
    expect(html).toContain("Synchronized Rolling Telemetry");
  });

  it("MigrationVerifier analyzes all 4 operator presets, ignores comments, flags boolean getblock hazards, and filters Partial/sidecar rules", () => {
    for (const preset of MIGRATION_PRESETS) {
      const rep = analyzeMigrationSource(preset.content);
      expect(rep.totalFindings).toBeGreaterThanOrEqual(4);
      expect(rep.markdownSummary).toContain("Migration Audit Report");
    }

    // Comment lines must NOT produce false-positive findings
    const commentedOut = [
      "# zcash-cli dumpprivkey t1secret",
      "// zcash-cli z_sendmany",
      "/* zcash-cli getblockchaininfo */",
    ].join("\n");
    expect(analyzeMigrationSource(commentedOut).totalFindings).toBe(0);

    // Empty input edge case
    const emptyRep = analyzeMigrationSource("");
    expect(emptyRep.totalFindings).toBe(0);
    expect(emptyRep.markdownSummary).toContain("No legacy");

    // Preset 1 has getblock boolean verbosity hazard + Partial + † pool_restricted z_sendmany
    const p1 = analyzeMigrationSource(MIGRATION_PRESETS[0]!.content);
    expect(p1.hazardCount).toBeGreaterThanOrEqual(1);
    expect(p1.partialCount).toBeGreaterThanOrEqual(2);
    expect(
      filterMigrationFindings(p1.findings, {
        statusFilter: "all",
        ownerFilter: "all",
        sidecarFilter: "pool_restricted",
        searchQuery: "",
      }).some((f) => f.matchedToken === "z_sendmany"),
    ).toBe(true);

    const screenHtml = renderToStaticMarkup(
      <MigrationVerifierScreen focusedCatalogEntry={null} onClearFocusedEntry={() => {}} />,
    );
    expect(screenHtml).toContain("Operator Migration Presets");
    expect(screenHtml).toContain("Partial Field-Diff");
    expect(screenHtml).toContain("Export .md Report");
  });

  it("pure-JS syntax highlighter tokenizes bash, toml, json, typescript, and python with zero HTML injection", () => {
    const malicious = `curl -d '<script>alert(1)</script>' http://127.0.0.1:8232`;
    const tokens = highlightCodeToLines(malicious, "bash");
    expect(tokens.length).toBe(1);
    const html = renderToStaticMarkup(<CodeSnippet code={malicious} lang="bash" />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("DiagnosticsScreen & clientBundleSanitizer scrub AGE keys, cookies, pwhash, viewing keys, PEM, IPs, and .onion while respecting IP toggle", () => {
    const samples = buildSyntheticSampleConfigs();
    const withIpRedaction = buildClientSanitizedBundle({
      rawConfigs: samples,
      redactNetworkAddresses: true,
      latestSnapshot: {
        ...buildSyntheticTestnetTick(1_700_000_000_000, 1),
        zebra: {
          ...buildSyntheticTestnetTick(1_700_000_000_000, 1).zebra,
          connectivity: "offline",
          errorMessage: "connect ETIMEDOUT 198.51.100.88:18232",
        },
      },
      recentLagHistory: [],
    });

    expect(withIpRedaction.bundle.redactedFieldCount).toBeGreaterThanOrEqual(9);
    const fullJson = JSON.stringify(withIpRedaction.bundle);
    expect(fullJson).not.toContain("AGE-SECRET-KEY-1");
    expect(fullJson).not.toContain("synthetic987654");
    expect(fullJson).not.toContain("zip32seedfp1");
    expect(fullJson).not.toContain("uview1");
    expect(fullJson).not.toContain("correct horse synthetic");
    expect(fullJson).not.toContain("198.51.100.42");
    expect(fullJson).not.toContain("198.51.100.88");
    expect(fullJson).not.toContain("2001:db8:85a3");
    expect(fullJson).not.toContain(".onion");
    // Loopback preserved
    expect(fullJson).toContain("127.0.0.1:18232");

    // Toggle IP/Tor redaction OFF -> secrets still scrubbed, external peer IPs preserved
    const withoutIpRedaction = sanitizeSingleConfig("zebrad.toml", samples["zebrad.toml"], false);
    expect(withoutIpRedaction.sanitizedText).not.toContain("synthetic987654");
    expect(withoutIpRedaction.sanitizedText).toContain("198.51.100.42");

    const diagHtml = renderToStaticMarkup(
      <DiagnosticsScreen latestSnapshot={null} recentSnapshots={[]} />,
    );
    expect(diagHtml).toContain("Z3-Aware Support Bundle Sanitizer");
    expect(diagHtml).toContain("REDACTED_");
    expect(diagHtml).toContain("Download Sanitized .json");
  });

  it("App shell renders complete layout and preserves summarizeHealthBanner & buildHealthBannerState contracts", () => {
    const appHtml = renderToStaticMarkup(<App />);
    expect(appHtml).toContain("z3-probe");
    expect(appHtml).toContain("READ-ONLY");
    expect(appHtml).toContain("154 RPCs");
    expect(summarizeHealthBanner(null)).toBe("Waiting for initial Z3 telemetry tick...");
    expect(buildHealthBannerState(null, true).tone).toBe("healthy");
  });

  it("static demo 24h height has uniform ~48 blocks/hr slope and buildColumnarHistoryFromApi preserves null offline gaps & 24h span", () => {
    const nowMs = 1_800_000_000_000;
    const hist = createStaticDemoHistory(nowMs);
    const first = hist[0]!;
    const oneHourAgo = hist.find((s) => s.timestampMs >= nowMs - 3_600_000)!;
    const last = hist[hist.length - 1]!;
    const delta23h = oneHourAgo.zebra.blocks - first.zebra.blocks;
    const delta1h = last.zebra.blocks - oneHourAgo.zebra.blocks;
    expect(delta23h).toBeGreaterThanOrEqual(1_100);
    expect(delta23h).toBeLessThanOrEqual(1_110);
    expect(delta1h).toBe(48);

    // 17,280-sample 24h server payload with offline null gap must preserve full 24h span and offline uptime ticks
    const timestamps = Array.from({ length: 17_280 }, (_, i) => 1_800_000_000 + i * 5);
    const apiPayload: ColumnarHistoryResponse = {
      window: "24h",
      timestamps,
      zebraHeight: timestamps.map((_, i) => (i >= 17_270 ? null : 3_000_000 + Math.floor(i / 15))),
      zainoHeight: timestamps.map((_, i) => (i >= 17_270 ? null : 3_000_000 + Math.floor(i / 15))),
      lagBlocks: timestamps.map((_, i) => (i >= 17_270 ? null : 0)),
      zebraRpcMs: timestamps.map((_, i) => (i >= 17_270 ? null : 8)),
      zainoGrpcMs: timestamps.map((_, i) => (i >= 17_270 ? null : 4)),
      peerCount: timestamps.map((_, i) => (i >= 17_270 ? null : 20)),
      mempoolTxCount: timestamps.map((_, i) => (i >= 17_270 ? null : 3)),
      latencies: {
        zebra: { p50: 8, p95: 9 },
        zaino: { p50: 4, p95: 5 },
        zallet: { p50: null, p95: null },
      },
    };
    const apiCol = buildColumnarHistoryFromApi(apiPayload, [], "24h");
    // Full 24h span (~86,395s) preserved without 5h truncation
    expect(
      apiCol.timestampsSec[apiCol.timestampsSec.length - 1]! - apiCol.timestampsSec[0]!,
    ).toBeGreaterThanOrEqual(86_000);
    expect(apiCol.zebraHeights[apiCol.zebraHeights.length - 1]).toBeNull();
    expect(apiCol.uptimeTicks60.slice(-10)).toEqual(Array(10).fill("offline"));

    // OverviewScreen surfaces Zebra :8080 health/ready & Zaino :8237 JSON-RPC probes
    const overviewHtml = renderToStaticMarkup(
      <OverviewScreen
        snapshot={last}
        history={apiCol}
        activeWindow="24h"
        onSelectWindow={() => {}}
        isStaticDemo={false}
      />,
    );
    expect(overviewHtml).toContain("healthy=ok");
    expect(overviewHtml).toContain("ready=ok");
    expect(overviewHtml).toContain("JSON-RPC :8237 reachable");
  });

  it("syntaxHighlight preserves curl http:// flags/payloads and MigrationVerifier avoids generic word false positives while flagging z_shieldcoinbase '*'", () => {
    const curlLine = `curl -X POST http://127.0.0.1:8232 -d '{"jsonrpc":"2.0","method":"getinfo"}'`;
    const tokens = highlightCodeToLines(curlLine, "bash")[0]!;
    expect(tokens.some((t) => t.kind === "comment")).toBe(false);
    expect(tokens.some((t) => t.kind === "flag" && t.text === "-d")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text.includes("getinfo"))).toBe(true);

    const normalAppCode = [
      "await server.stop();",
      'if (args.includes("--help")) { printHelp(); }',
      "const ok = await db.ping();",
      "function generate(count: number) { return count; }",
    ].join("\n");
    expect(analyzeMigrationSource(normalAppCode).totalFindings).toBe(0);

    const genuineRpcCode = [
      "zcash-cli stop",
      "zallet rpc help",
      '{"jsonrpc":"2.0","method":"ping","params":[]}',
      'await rpcCall("generate", [1]);',
      'await rpcCall("z_shieldcoinbase", ["*", "u1dest"]);',
    ].join("\n");
    const genuineRep = analyzeMigrationSource(genuineRpcCode);
    expect(genuineRep.findings.map((f) => f.matchedToken)).toEqual([
      "stop",
      "help",
      "ping",
      "generate",
      "z_shieldcoinbase",
    ]);
    expect(
      genuineRep.findings.find((f) => f.matchedToken === "z_shieldcoinbase")?.parameterHazard,
    ).toContain('Wildcard "*"');
  });

  it("clientBundleSanitizer scrubs RSA/AGE PEM blocks, regtest keys, URL user:pass@, rpcuser/rpcauth, 12-word mnemonics, compressed IPv6, and E2E TOML corpus", () => {
    const edgeInput = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEA7secretPayload",
      "-----END RSA PRIVATE KEY-----",
      "-----BEGIN AGE ENCRYPTED FILE-----",
      "YWdlLWVuY3J5cHRpb24ub3JnL3Yx",
      "-----END AGE ENCRYPTED FILE-----",
      "u_reg = uregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "vk_reg = uviewregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "sk_reg = secret-extended-key-regtest1qqqqqqqqqqqqqqqqqqqq",
      "url = http://zebrauser:liveSecretInUrl99@127.0.0.1:8232/rpc",
      "rpcuser=operator_admin",
      "rpcauth=alice:7d8e9f0a1b2c$deadbeef",
      'recovery_words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"',
      'peer_short_v6 = "[2001:db8::42]:18233"',
      'peer_full_v6 = "[2001:db8:85a3::8a2e:370:7334]:18233"',
      'loopback_v6 = "[::1]:18232"',
    ].join("\n");

    const report = sanitizeSingleConfig("edge.toml", edgeInput, true);
    const out = report.sanitizedText;
    expect(out).not.toContain("MIIEpAIBAAKCAQEA7secretPayload");
    expect(out).not.toContain("YWdlLWVuY3J5cHRpb24");
    expect(out).not.toContain("uregtest1qqq");
    expect(out).not.toContain("uviewregtest1qqq");
    expect(out).not.toContain("secret-extended-key-regtest1qqq");
    expect(out).not.toContain("liveSecretInUrl99");
    expect(out).not.toContain("operator_admin");
    expect(out).not.toContain("deadbeef");
    expect(out).not.toContain("abandon abandon abandon");
    expect(out).not.toContain("2001:db8::42");
    expect(out).not.toContain("2001:db8:85a3");
    expect(out).toContain("[::1]:18232");
    expect(out).toContain("127.0.0.1:8232");

    // Verify against all 3 official E2E TOML fixtures
    const e2eBundle = buildClientSanitizedBundle({
      rawConfigs: {
        "zallet.toml": readFileSync(path.resolve("tests/fixtures/e2e/sample-zallet.toml"), "utf8"),
        "zaino.toml": readFileSync(path.resolve("tests/fixtures/e2e/sample-zaino.toml"), "utf8"),
        "zebrad.toml": readFileSync(path.resolve("tests/fixtures/e2e/sample-zebrad.toml"), "utf8"),
      },
      redactNetworkAddresses: true,
      latestSnapshot: null,
      recentLagHistory: [],
    });
    const serialized = JSON.stringify(e2eBundle.bundle);
    expect(serialized).not.toContain("quotedpass123");
    expect(serialized).not.toContain("cockpit_reader");
    expect(serialized).not.toContain("zaino_validator");
    expect(serialized).not.toContain("2001:db8::42");
    expect(serialized).not.toContain("t1ExampleTransparentAddress1234567890");
    expect(serialized).toContain("/var/run/auth/.cookie");
  });

  it("clientMigrationVerifier detects /rest/ inside URLs (sync.sh & explorer_poller.py) and strips --, trailing // after http://, and trailing # outside quotes", () => {
    // 1. E2E fixture sync.sh must detect /rest/ inside curl http://127.0.0.1:8232/rest/block/00000000.json
    const syncSh = readFileSync(
      path.resolve("tests/fixtures/e2e/legacy-node-app/scripts/sync.sh"),
      "utf8",
    );
    const syncReport = analyzeMigrationSource(syncSh);
    expect(syncReport.findings.map((f) => f.matchedToken)).toEqual([
      "getblockchaininfo",
      "z_getbalance",
      "z_sendmany",
      "/rest/",
    ]);

    // 2. Operator preset MIGRATION_PRESETS[1] (explorer_poller.py) must detect /rest/ inside urllib URL
    const explorerReport = analyzeMigrationSource(MIGRATION_PRESETS[1]!.content);
    expect(explorerReport.findings.map((f) => f.matchedToken)).toEqual([
      "/rest/",
      "getaddressdeltas",
      "getaddressutxos",
      "z_gettreestate",
      "getpeerinfo",
    ]);

    // 3. Path/template /rest/ variants match while disabled rest=0, -restore, and non-URL paths do not false-positive
    const restEdgeCases = [
      'const res = await fetch("/rest/tx/7e4a9f.json");',
      "const tpl = `${baseUrl}/rest/chaininfo.json`;",
      "zcashd -daemon -rest=1",
      "rest=0",
      "zcashd -restore",
      "const docsPath = '/usr/local/share/rest/README.md';",
      "const block_rest = 1;",
    ].join("\n");
    const restEdgeReport = analyzeMigrationSource(restEdgeCases);
    expect(restEdgeReport.findings.map((f) => [f.lineNumber, f.matchedToken])).toEqual([
      [1, "/rest/"],
      [2, "/rest/"],
      [3, "/rest/"],
    ]);

    // 4. Comment filtering: -- line/trailing comments, trailing // on lines with http://, and trailing # outside quotes
    const commentLines = [
      "-- zcash-cli dumpprivkey t1secret",
      "SELECT height FROM blocks; -- zcash-cli getrawtransaction deadbeef 1",
      'const rpc = "http://127.0.0.1:8232"; // zcash-cli z_sendmany',
      "curl -s --user u:p http://127.0.0.1:8232/rest/block/00.json // zcash-cli dumpprivkey t1secret",
      "zcash-cli getblockchaininfo # zcash-cli dumpprivkey t1secret",
      'echo "height #1 -- ok // inside quotes" && zcash-cli getpeerinfo',
      "if [ $# -eq 0 ]; then zcash-cli getnetworkinfo; fi",
    ];
    const stripped = stripCommentsFromLines(commentLines);
    expect(stripped[0]).toBe("");
    expect(stripped[1]).not.toContain("getrawtransaction");
    expect(stripped[2]).not.toContain("z_sendmany");
    expect(stripped[3]).toContain("/rest/block/00.json");
    expect(stripped[3]).not.toContain("dumpprivkey");
    expect(stripped[4]).not.toContain("dumpprivkey");

    const commentReport = analyzeMigrationSource(commentLines.join("\n"));
    expect(commentReport.findings.map((f) => [f.lineNumber, f.matchedToken])).toEqual([
      [4, "/rest/"],
      [5, "getblockchaininfo"],
      [6, "getpeerinfo"],
      [7, "getnetworkinfo"],
    ]);
  });

  it("clientBundleSanitizer scrubs multi-line PGP PRIVATE KEY BLOCK and DiagnosticsScreen renders [SCRUBBED ...] diff row for multi-line PEM/PGP blocks", () => {
    const pgpConfig = [
      "# Operator backup notes",
      "rpcuser=zcashoperator",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "Version: GnuPG v2",
      "",
      "lQdGBGsyntheticPgpPrivateKeyPayloadLine1==",
      "lQdGBGsyntheticPgpPrivateKeyPayloadLine2==",
      "=a1b2",
      "-----END PGP PRIVATE KEY BLOCK-----",
      "testnet=1",
    ].join("\n");

    const report = sanitizeSingleConfig("zcash.conf", pgpConfig, true);
    expect(report.sanitizedText).not.toContain("PGP PRIVATE KEY BLOCK");
    expect(report.sanitizedText).not.toContain("syntheticPgpPrivateKeyPayload");
    expect(report.sanitizedText).toContain("[REDACTED_PEM_KEY]");
    expect(report.countsByCategory["PEM / AGE Encrypted Block"]).toBe(1);

    const pgpRow = report.rows.find((r) => r.sanitized.includes("[REDACTED_PEM_KEY]"));
    expect(pgpRow).toBeDefined();
    expect(pgpRow?.changed).toBe(true);
    expect(pgpRow?.redactionCount).toBe(1);
    expect(pgpRow?.original).toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(pgpRow?.original).not.toBe(pgpRow?.sanitized);

    // Idempotency: re-sanitizing already-sanitized output must not double-count [REDACTED_PEM_KEY]
    const resanitized = sanitizeSingleConfig("zcash.conf", report.sanitizedText, true);
    expect(resanitized.redactionCount).toBe(0);
    expect(resanitized.rows.every((r) => !r.changed)).toBe(true);

    // DiagnosticsScreen SSR diff view must display [SCRUBBED 1 sensitive token on line ...] for both synthetic PEM and PGP blocks
    const defaultZcashConfHtml = renderToStaticMarkup(
      <DiagnosticsScreen
        latestSnapshot={null}
        recentSnapshots={[]}
        initialActiveTab="zcash.conf"
      />,
    );
    expect(defaultZcashConfHtml).toContain("[SCRUBBED 1 sensitive token on line 6]");
    expect(defaultZcashConfHtml).toContain("[REDACTED_PEM_KEY]");

    const pgpScreenHtml = renderToStaticMarkup(
      <DiagnosticsScreen
        latestSnapshot={null}
        recentSnapshots={[]}
        initialActiveTab="zcash.conf"
        initialConfigs={{ "zcash.conf": pgpConfig }}
      />,
    );
    const diffPaneHtml = pgpScreenHtml.split("</textarea>")[1] ?? "";
    expect(diffPaneHtml).toContain("[SCRUBBED 1 sensitive token on line 3]");
    expect(diffPaneHtml).toContain("[REDACTED_PEM_KEY]");
    expect(diffPaneHtml).not.toContain("syntheticPgpPrivateKeyPayload");
  });

  it("CmdkPalette aligns All (163) scope header with 163 matching entries and scrolls active option into view on ArrowDown/ArrowUp", () => {
    const paletteHtml = renderToStaticMarkup(
      <CmdkPalette
        open={true}
        onClose={() => {}}
        onSelectMethod={() => {}}
        onNavigateTab={() => {}}
      />,
    );
    expect(paletteHtml).toContain("All (163)");
    expect(paletteHtml).toContain("135 Legacy");
    expect(paletteHtml).toContain("19 Z3-New");
    expect(paletteHtml).toContain("9 Hooks");
    expect(paletteHtml).toContain("163 matching entries");
    expect(paletteHtml).not.toContain("All (154 RPCs)");
    expect(paletteHtml).toContain('aria-controls="cmdk-results-listbox"');
    expect(paletteHtml).toContain('aria-activedescendant="cmdk-option-');

    // Scope filtering partitions 163 entries cleanly into 135 + 19 + 9
    expect(filterPaletteResultsByScope(Z3_FULL_CATALOG, "all").length).toBe(163);
    expect(filterPaletteResultsByScope(Z3_FULL_CATALOG, "legacy").length).toBe(135);
    expect(filterPaletteResultsByScope(Z3_FULL_CATALOG, "new_z3").length).toBe(19);
    expect(filterPaletteResultsByScope(Z3_FULL_CATALOG, "hooks").length).toBe(9);

    // Keyboard index stepping wraps cleanly across all 163 items
    expect(stepPaletteIndex(0, 163, "ArrowDown")).toBe(1);
    expect(stepPaletteIndex(162, 163, "ArrowDown")).toBe(0);
    expect(stepPaletteIndex(0, 163, "ArrowUp")).toBe(162);
    expect(stepPaletteIndex(0, 0, "ArrowDown")).toBe(0);

    // scrollActiveOptionIntoView invokes native scrollIntoView({ block: "nearest" }) when available
    const scrollCalls: Array<ScrollIntoViewOptions | undefined> = [];
    scrollActiveOptionIntoView({
      scrollIntoView: (opts) => {
        scrollCalls.push(opts);
      },
    });
    expect(scrollCalls).toEqual([{ block: "nearest" }]);

    // Fallback scrollTop geometry scrolls down when ArrowDown reaches below viewport and back up on ArrowUp/wrap
    const listBox = { scrollTop: 0, clientHeight: 200 };
    scrollActiveOptionIntoView({ offsetTop: 640, offsetHeight: 40 }, listBox);
    expect(listBox.scrollTop).toBe(480);
    // Already visible inside [480, 680] -> does not jump scrollTop
    scrollActiveOptionIntoView({ offsetTop: 520, offsetHeight: 40 }, listBox);
    expect(listBox.scrollTop).toBe(480);
    // Wrapping back to top entry (offsetTop: 0) scrolls up to 0
    scrollActiveOptionIntoView({ offsetTop: 0, offsetHeight: 40 }, listBox);
    expect(listBox.scrollTop).toBe(0);
  });

  it("buildColumnarHistoryFromApi merges 60-tick uptime by timestamp across SSE reconnect gaps instead of stopping at liveSnapshots[0]", () => {
    // 60 server ticks: t = 1000..1295 (5s interval)
    const timestamps = Array.from({ length: 60 }, (_, i) => 1_000 + i * 5);
    // Indices 20..23 (t = 1100..1115) were offline during an SSE disconnect; indices 24..26 (t = 1120..1130) had lag = 5 (degraded)
    const apiPayload: ColumnarHistoryResponse = {
      window: "15m",
      timestamps,
      zebraHeight: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : 2_500_000 + i)),
      zainoHeight: timestamps.map((_, i) =>
        i >= 20 && i <= 23 ? null : i >= 24 && i <= 26 ? 2_500_000 + i - 5 : 2_500_000 + i,
      ),
      lagBlocks: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : i >= 24 && i <= 26 ? 5 : 0)),
      zebraRpcMs: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : 7)),
      zainoGrpcMs: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : 4)),
      peerCount: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : 18)),
      mempoolTxCount: timestamps.map((_, i) => (i >= 20 && i <= 23 ? null : 2)),
      latencies: {
        zebra: { p50: 7, p95: 8 },
        zaino: { p50: 4, p95: 5 },
        zallet: { p50: null, p95: null },
      },
    };

    // Browser observed t=1010 and t=1015 before SSE drop, missed t=1020..1285, then reconnected at t=1290, t=1295 (Zallet degraded), and t=1300
    const mkLive = (sec: number, zalletDegraded = false): Z3HealthSnapshot => ({
      ...buildSyntheticTestnetTick(sec * 1_000, sec),
      timestampMs: sec * 1_000,
      timestampSec: sec,
      indexerLagBlocks: 0,
      zebra: {
        ...buildSyntheticTestnetTick(sec * 1_000, sec).zebra,
        blocks: 2_500_100,
      },
      zaino: {
        ...buildSyntheticTestnetTick(sec * 1_000, sec).zaino,
        indexedHeight: 2_500_100,
      },
      zallet: zalletDegraded
        ? { connectivity: "degraded", errorMessage: "HTTP 401 Unauthorized" }
        : buildSyntheticTestnetTick(sec * 1_000, sec).zallet,
    });

    const liveWithReconnectGap = [
      mkLive(1_010),
      mkLive(1_015),
      mkLive(1_295, true), // intentionally out-of-order with 1290 to test timestamp sort
      mkLive(1_290),
      mkLive(1_300),
    ];

    const merged = buildColumnarHistoryFromApi(apiPayload, liveWithReconnectGap, "15m");
    // Must produce full 60 ticks covering t = 1005..1300 (indices 1..59 of apiPayload + t=1300)
    expect(merged.uptimeTicks60.length).toBe(60);
    // Offline outage during SSE gap (t = 1100..1115 -> positions 19..22 in t=1005..1300) must be preserved
    expect(merged.uptimeTicks60.slice(19, 23)).toEqual([
      "offline",
      "offline",
      "offline",
      "offline",
    ]);
    // Degraded lag spike during SSE gap (t = 1120..1130 -> positions 23..25) must be preserved
    expect(merged.uptimeTicks60.slice(23, 26)).toEqual(["degraded", "degraded", "degraded"]);
    // Live Zallet degraded state at t = 1295 (position 58) and healthy tick at t = 1300 (position 59)
    expect(merged.uptimeTicks60[58]).toBe("degraded");
    expect(merged.uptimeTicks60[59]).toBe("healthy");
  });

  it("avoids rest=true code false positives, detects schemeless/interpolated /rest/ URLs, and handles Rust raw strings, docstrings, unspaced #, and slug boundaries", () => {
    // Normal code variables/kwargs named `rest` must NOT false-positive `/rest/`
    expect(
      analyzeMigrationSource("const rest = true;\nconst opts = { rest: true };").totalFindings,
    ).toBe(0);
    expect(analyzeMigrationSource("def check():\n    rest = True\n").totalFindings).toBe(0);
    expect(analyzeMigrationSource("invoke(rest=True)").totalFindings).toBe(0);

    // Standalone zcash.conf rest=1 / rest=true still matches `/rest/`
    expect(
      analyzeMigrationSource("server=1\nrest=1\n").findings.map((f) => f.matchedToken),
    ).toEqual(["/rest/"]);

    // Interpolated and schemeless host:port `/rest/` URLs must be detected
    const interpolatedRest = [
      'curl -s "$ZEBRA_URL/rest/block/00000000.json"',
      "curl -s 127.0.0.1:8232/rest/headers/5/0000.json",
      'url := fmt.Sprintf("%s/rest/tx/%s.json", host, txid)',
    ].join("\n");
    expect(
      analyzeMigrationSource(interpolatedRest).findings.map((f) => [f.lineNumber, f.matchedToken]),
    ).toEqual([
      [1, "/rest/"],
      [2, "/rest/"],
      [3, "/rest/"],
    ]);

    // Rust raw strings with odd inner quotes, Python docstrings, unspaced `# `, and slug/filename boundaries
    const adversarialCode = [
      '"""',
      "Legacy docstring mentioning zcash-cli dumpprivkey and z_sendmany",
      '"""',
      'let raw = r#"unbalanced " quote"#; // zcash-cli dumpprivkey',
      "x = 1# zcash-cli dumpprivkey",
      'const slug = "getblock-height";',
      'const fixture = "getblock.json";',
      'const real = await rpc.call("getblockcount", []);',
    ].join("\n");
    const advReport = analyzeMigrationSource(adversarialCode);
    expect(advReport.findings.map((f) => [f.lineNumber, f.matchedToken])).toEqual([
      [8, "getblockcount"],
    ]);
  });

  it("preserves true raw line numbers after multi-line PGP/PEM blocks, scrubs truncated armor, TEX/UIVK/Sprout/WIF/CLI/socks5h/paths, and avoids BIP-39 prose false positives", () => {
    const pgpBegin = ["-----", "BEGIN PGP PRIVATE KEY BLOCK-----"].join("");
    const pgpEnd = ["-----", "END PGP PRIVATE KEY BLOCK-----"].join("");
    const multiBlockInput = [
      "# line 1",
      "rpcuser=first_op",
      pgpBegin,
      "Version: GnuPG v2",
      "",
      "lQdGBGsyntheticBlockOne==",
      pgpEnd,
      "testnet=1",
      "rpcpassword=secretOnRawLine9",
    ].join("\n");

    const multiReport = sanitizeSingleConfig("zcash.conf", multiBlockInput, true);
    expect(
      multiReport.rows.map((r) => [r.lineNumber, r.endLineNumber ?? r.lineNumber, r.changed]),
    ).toEqual([
      [1, 1, false],
      [2, 2, true],
      [3, 7, true],
      [8, 8, false],
      [9, 9, true],
    ]);

    const html = renderToStaticMarkup(
      <DiagnosticsScreen
        latestSnapshot={null}
        recentSnapshots={[]}
        initialActiveTab="zcash.conf"
        initialConfigs={{ "zcash.conf": multiBlockInput }}
      />,
    );
    const diffHtml = html.split("</textarea>")[1] ?? "";
    expect(diffHtml).toContain("[SCRUBBED 1 sensitive token on line 3]");
    expect(diffHtml).toContain("(lines 3–7)");
    expect(diffHtml).toContain("[SCRUBBED 1 sensitive token on line 9]");

    // Truncated/unclosed private key paste still scrubs rather than leaking
    const truncatedPgp = `${pgpBegin}\nlQdGBGtruncatedSecretPayload==`;
    const truncRep = sanitizeSingleConfig("zcash.conf", truncatedPgp, true);
    expect(truncRep.sanitizedText).toBe("[REDACTED_PEM_KEY]");
    expect(truncRep.sanitizedText).not.toContain("truncatedSecretPayload");

    // Client sanitizer parity: TEX, UIVK, Sprout, WIF, inline CLI flags, socks5h auth, unquoted BIP-39, workstation paths, and benign 12-word prose
    const posixHome = ["/", "ho", "me", "/operator/.zallet/identity.age"].join("");
    const parityCorpus = [
      `tex = tex1${"q".repeat(38)}`,
      `uivk = uivk1${"q".repeat(40)}`,
      `sprout = zc${"a".repeat(93)}`,
      `wif = K${"2".repeat(51)}`,
      'extra_args = ["-rpcuser=inlineOp", "-rpcpassword=inlineSecretPass"]',
      'proxy = "socks5h://toruser:torSecret99@127.0.0.1:9050"',
      "seed_phrase = abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      `identity_path = "${posixHome}"`,
      'description = "this node runs zebra and zaino for local test net block sync"',
    ].join("\n");

    const parityRep = sanitizeSingleConfig("zallet.toml", parityCorpus, true);
    expect(parityRep.sanitizedText).not.toContain("tex1qqq");
    expect(parityRep.sanitizedText).not.toContain("uivk1qqq");
    expect(parityRep.sanitizedText).not.toContain("zcaaa");
    expect(parityRep.sanitizedText).not.toContain("K2222");
    expect(parityRep.sanitizedText).not.toContain("inlineOp");
    expect(parityRep.sanitizedText).not.toContain("inlineSecretPass");
    expect(parityRep.sanitizedText).not.toContain("toruser");
    expect(parityRep.sanitizedText).not.toContain("torSecret99");
    expect(parityRep.sanitizedText).not.toContain("abandon abandon");
    expect(parityRep.sanitizedText).not.toContain("operator");
    expect(parityRep.sanitizedText).toContain("[REDACTED_PATH]");
    expect(parityRep.sanitizedText).toContain(
      'description = "this node runs zebra and zaino for local test net block sync"',
    );
  });

  it("CmdkPalette Home/End/offsetParent geometry and telemetryAdapter degraded lagBlocks=null, stale pre-window filtering, and live p95 updates", () => {
    expect(stepPaletteIndex(55, 163, "Home")).toBe(0);
    expect(stepPaletteIndex(0, 163, "End")).toBe(162);

    // When optionEl.offsetParent differs from listBox, listBox.offsetTop is subtracted cleanly
    const outerParent = {};
    const listBox = { scrollTop: 0, clientHeight: 200, offsetTop: 96 };
    scrollActiveOptionIntoView(
      { offsetTop: 356, offsetHeight: 40, offsetParent: outerParent },
      listBox,
    );
    expect(listBox.scrollTop).toBe(100); // (356 - 96) + 40 - 200 = 100

    const apiPayload: ColumnarHistoryResponse = {
      window: "15m",
      timestamps: [1_000, 1_005, 1_010],
      zebraHeight: [2_500_000, 2_500_001, 2_500_002],
      zainoHeight: [2_500_000, 2_500_001, 2_500_002],
      lagBlocks: [0, null, 0], // t=1005 had Zaino connectivity === "degraded" (lagBlocks=null)
      zebraRpcMs: [5, 6, 5],
      zainoGrpcMs: [3, 4, 3],
      peerCount: [15, 15, 15],
      mempoolTxCount: [1, 1, 1],
      latencies: {
        zebra: { p50: 5, p95: 6 },
        zaino: { p50: 3, p95: 4 },
        zallet: { p50: null, p95: null },
      },
    };

    const stalePreWindowTick: Z3HealthSnapshot = {
      ...buildSyntheticTestnetTick(50_000, 1),
      timestampMs: 50_000,
      timestampSec: 50,
    };
    const newerHighLatencyTick: Z3HealthSnapshot = {
      ...buildSyntheticTestnetTick(1_015_000, 2),
      timestampMs: 1_015_000,
      timestampSec: 1_015,
      indexerLagBlocks: 0,
      zebra: {
        ...buildSyntheticTestnetTick(1_015_000, 2).zebra,
        blocks: 2_500_003,
        rpcLatencyMs: 85,
      },
      zaino: {
        ...buildSyntheticTestnetTick(1_015_000, 2).zaino,
        indexedHeight: 2_500_003,
        grpcLatencyMs: 42,
      },
    };

    const col = buildColumnarHistoryFromApi(
      apiPayload,
      [stalePreWindowTick, newerHighLatencyTick],
      "15m",
    );
    // Stale t=50 excluded; t=1000 healthy, t=1005 degraded (lagBlocks=null), t=1010 healthy, t=1015 healthy
    expect(col.uptimeTicks60).toEqual(["healthy", "degraded", "healthy", "healthy"]);
    // Live latency spike at t=1015 updates p95 instead of staying frozen at initial apiHistory p95=6
    expect(col.stats.zebraRpcP95Ms).toBe(85);
    expect(col.stats.zainoGrpcP95Ms).toBe(42);
  });

  it("summarizeHealthBanner and buildHealthBannerState distinguish syncing, degraded, not_configured, offline, and secondary daemon states", () => {
    const base = buildSyntheticTestnetTick(1_800_000_000_000, 1);

    const syncingZebra: Z3HealthSnapshot = {
      ...base,
      zebra: { ...base.zebra, connectivity: "syncing", blocks: 1200, headers: 2500 },
    };
    const syncingState = buildHealthBannerState(syncingZebra, false);
    expect(syncingState.tone).toBe("warning");
    expect(syncingState.message).toContain("Zebra syncing");
    expect(syncingState.message.toLowerCase()).not.toContain("offline");

    const degradedZebra: Z3HealthSnapshot = {
      ...base,
      zebra: { ...base.zebra, connectivity: "degraded", errorMessage: "HTTP 503" },
    };
    const degradedState = buildHealthBannerState(degradedZebra, false);
    expect(degradedState.tone).toBe("warning");
    expect(degradedState.message).toContain("Zebra degraded");
    expect(degradedState.message).toContain("HTTP 503");
    expect(degradedState.message.toLowerCase()).not.toContain("offline");

    const unconfiguredZebra: Z3HealthSnapshot = {
      ...base,
      zebra: { ...base.zebra, connectivity: "not_configured", errorMessage: undefined },
    };
    const unconfiguredState = buildHealthBannerState(unconfiguredZebra, false);
    expect(unconfiguredState.tone).toBe("neutral");
    expect(unconfiguredState.message).toContain("not configured");
    expect(unconfiguredState.message.toLowerCase()).not.toContain("offline");

    const offlineZebra: Z3HealthSnapshot = {
      ...base,
      zebra: { ...base.zebra, connectivity: "offline", errorMessage: "ECONNREFUSED" },
    };
    expect(buildHealthBannerState(offlineZebra, false).tone).toBe("error");
    expect(summarizeHealthBanner(offlineZebra)).toContain("offline");

    const degradedZaino: Z3HealthSnapshot = {
      ...base,
      indexerLagBlocks: 0,
      zaino: { ...base.zaino, connectivity: "degraded", errorMessage: "timeout" },
    };
    const zainoDegradedState = buildHealthBannerState(degradedZaino, false);
    expect(zainoDegradedState.tone).toBe("warning");
    expect(zainoDegradedState.message).toContain("Zaino degraded");

    const unconfiguredZallet: Z3HealthSnapshot = {
      ...base,
      indexerLagBlocks: 0,
      zallet: { connectivity: "not_configured" },
    };
    expect(buildHealthBannerState(unconfiguredZallet, false).tone).toBe("healthy");

    const degradedZallet: Z3HealthSnapshot = {
      ...base,
      indexerLagBlocks: 0,
      zallet: { connectivity: "degraded", errorMessage: "HTTP 401" },
    };
    const zalletDegradedState = buildHealthBannerState(degradedZallet, false);
    expect(zalletDegradedState.tone).toBe("warning");
    expect(zalletDegradedState.message).toContain("Zallet degraded");

    const zalletDegradedNoZaino = buildHealthBannerState(
      {
        ...base,
        indexerLagBlocks: 0,
        zaino: { ...base.zaino, connectivity: "not_configured" },
        zallet: { connectivity: "degraded", errorMessage: "HTTP 503" },
      },
      false,
    );
    expect(zalletDegradedNoZaino.tone).toBe("warning");
    expect(zalletDegradedNoZaino.message).toContain("Zallet degraded");

    const zalletOfflineNoZaino = buildHealthBannerState(
      {
        ...base,
        indexerLagBlocks: 0,
        zaino: { ...base.zaino, connectivity: "not_configured" },
        zallet: { connectivity: "offline", errorMessage: "ECONNREFUSED" },
      },
      false,
    );
    expect(zalletOfflineNoZaino.tone).toBe("warning");
    expect(zalletOfflineNoZaino.message).toContain("Zallet offline");

    const zainoSyncingWithLag = buildHealthBannerState(
      {
        ...base,
        indexerLagBlocks: 5000,
        zaino: { ...base.zaino, connectivity: "syncing", indexedHeight: 0 },
      },
      false,
    );
    expect(zainoSyncingWithLag.tone).toBe("warning");
    expect(zainoSyncingWithLag.message).toContain("Zaino syncing");

    const appHtml = renderToStaticMarkup(<App />);
    expect(appHtml).toContain('aria-live="polite"');
    expect(appHtml).toContain("data-tone=");
    expect(appHtml).toContain('aria-haspopup="dialog"');
  });

  it("renders ARIA combobox, scope aria-pressed, tabpanel linkage, and DiagnosticsScreen bundle source metadata", () => {
    const paletteHtml = renderToStaticMarkup(
      <CmdkPalette
        open={true}
        onClose={() => {}}
        onSelectMethod={() => {}}
        onNavigateTab={() => {}}
      />,
    );
    expect(paletteHtml).toContain('role="combobox"');
    expect(paletteHtml).toContain('aria-expanded="true"');
    expect(paletteHtml).toContain('aria-autocomplete="list"');
    expect(paletteHtml).toContain('role="listbox"');
    expect(paletteHtml).toContain('aria-pressed="true"');
    expect(paletteHtml).toContain('aria-pressed="false"');

    const verifierHtml = renderToStaticMarkup(
      <MigrationVerifierScreen focusedCatalogEntry={null} onClearFocusedEntry={() => {}} />,
    );
    expect(verifierHtml).toContain('role="tabpanel"');
    expect(verifierHtml).toContain('id="workspace-editor-panel"');
    expect(verifierHtml).toContain('aria-pressed="true"');
    expect(verifierHtml).toContain('aria-pressed="false"');

    const diagHtml = renderToStaticMarkup(
      <DiagnosticsScreen latestSnapshot={null} recentSnapshots={[]} isStaticDemo={true} />,
    );
    expect(diagHtml).toContain('data-bundle-source="client"');
    expect(diagHtml).toContain("Loopback 127.0.0.1 / ::1 preserved");
    expect(diagHtml).toContain('aria-controls="diag-config-panel"');
    expect(diagHtml).toContain('id="diag-config-panel"');
    expect(diagHtml).toContain('aria-pressed="false"');
    expect(diagHtml).toContain('aria-pressed="true"');
  });
});
