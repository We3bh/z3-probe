import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_VERSION, runCli } from "../src/cli/index.ts";
import { COMPACT_TX_STREAMER_DESCRIPTOR } from "../src/server/clients/zainoClient.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import {
  getCatalogCountsByUpstreamStatus,
  getMigrationRuleById,
  INTEGRATION_MIGRATION_RULES,
  LEGACY_SCAN_RULES,
  NEW_Z3_RPC_CATALOG,
  RPC_MIGRATION_CATALOG,
} from "../src/server/migration/rpcCatalog.ts";
import {
  entryToRpcRule,
  Z3_FULL_CATALOG,
  Z3_MIGRATION_SCAN_RULES,
} from "../src/shared/catalog/z3RpcCatalog.ts";
import {
  READ_ONLY_ZAINO_METHODS,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
} from "../src/shared/contracts.ts";
import { analyzeMigrationSource } from "../src/shared/migration/analyzer.ts";
import { buildSarifReport } from "../src/shared/migration/formatters.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();
const FIXTURES_DIR = path.join(REPO_ROOT, "tests/fixtures/migration");

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "z3-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

async function invokeCli(
  argv: string[],
  stdinText = "",
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    readStdin: async () => stdinText,
  });
  return { exitCode, stdout, stderr };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("rpcCatalog completeness & upstream taxonomy (135 + 19 + 9)", () => {
  it("contains exactly 163 rules (135 legacy + 5 zebra_new + 14 zallet_new + 4 zmq + 1 rest + 4 notify)", () => {
    expect(RPC_MIGRATION_CATALOG).toHaveLength(163);
    expect(NEW_Z3_RPC_CATALOG).toHaveLength(19);
    expect(INTEGRATION_MIGRATION_RULES).toHaveLength(9);
    expect(LEGACY_SCAN_RULES).toHaveLength(144);

    const legacyRpcs = RPC_MIGRATION_CATALOG.filter(
      (r) =>
        !["zmq_topic", "rest_endpoint", "notify_hook", "zebra_new", "zallet_new"].includes(
          String(r.entryKind ?? ""),
        ),
    );
    expect(legacyRpcs).toHaveLength(135);

    const zebraNew = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "zebra_new");
    const zalletNew = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "zallet_new");
    const zmq = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "zmq_topic");
    const rest = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "rest_endpoint");
    const notify = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "notify_hook");

    expect(zebraNew).toHaveLength(5);
    expect(zalletNew).toHaveLength(14);
    expect(zmq).toHaveLength(4);
    expect(rest).toHaveLength(1);
    expect(notify).toHaveLength(4);
  });

  it("matches exact upstream status distribution across the 135 legacy zcashd 6.20.0 RPCs", () => {
    const legacyRpcs = RPC_MIGRATION_CATALOG.filter((r) => r.entryKind === "legacy_rpc");
    const counts = getCatalogCountsByUpstreamStatus(legacyRpcs);

    expect(counts.Done).toBe(42);
    expect(counts.Partial).toBe(20);
    expect(counts.Stub).toBe(1);
    expect(counts.Replaced).toBe(21);
    expect(counts.Planned).toBe(18);
    expect(counts.Deferred).toBe(6);
    expect(counts.Undecided).toBe(2);
    expect(counts.Retired).toBe(25);
    expect(Object.values(counts).reduce((acc, n) => acc + n, 0)).toBe(135);
  });

  it("assigns unique IDs (including both Zebra & Zallet rpc.discover), zcashdCompat markers, sinceVersion, and Partial warnings", () => {
    const ids = RPC_MIGRATION_CATALOG.map((r) => r.id);
    expect(new Set(ids).size).toBe(163);

    expect(getMigrationRuleById("zebra:rpc.discover")?.owner).toBe("zebra");
    expect(getMigrationRuleById("zallet:rpc.discover")?.owner).toBe("zallet");

    const poolRestricted = RPC_MIGRATION_CATALOG.filter(
      (r) => r.zcashdCompat === "pool_restricted",
    );
    const excluded = RPC_MIGRATION_CATALOG.filter((r) => r.zcashdCompat === "excluded");
    const notApplicable = RPC_MIGRATION_CATALOG.filter((r) => r.zcashdCompat === "not_applicable");
    expect(poolRestricted.map((r) => r.legacyMethod).sort()).toEqual([
      "z_mergetoaddress",
      "z_sendmany",
      "z_shieldcoinbase",
    ]);
    expect(excluded.map((r) => r.legacyMethod).sort()).toEqual([
      "addnode",
      "generate",
      "getblocktemplate",
      "getgenerate",
      "setgenerate",
      "submitblock",
    ]);
    expect(notApplicable).toHaveLength(19);

    for (const rule of RPC_MIGRATION_CATALOG) {
      expect(rule.sinceVersion?.length).toBeGreaterThan(0);
      expect(rule.summary.length).toBeGreaterThan(3);
      expect(rule.replacementExample.length).toBeGreaterThan(3);
      if (rule.upstreamStatus === "Partial") {
        expect(Array.isArray(rule.partialWarnings)).toBe(true);
        expect(rule.partialWarnings!.length).toBeGreaterThan(0);
      }
    }

    const zGetBalance = getMigrationRuleById("legacy:z_getbalance");
    expect(zGetBalance?.status).toBe("removed");
    expect(zGetBalance?.owner).toBe("zallet");
    expect(zGetBalance?.upstreamStatus).toBe("Replaced");
    expect(zGetBalance?.replacementExample).toContain("z_getbalanceforaccount");
    expect(zGetBalance?.replacementExample).not.toContain("z_getbalanceforviewingkey");

    const restRule = getMigrationRuleById("integration:/rest/");
    expect(restRule?.status).toBe("removed");
    expect(restRule?.upstreamStatus).toBe("Undecided");
    expect(restRule?.entryKind).toBe("rest_endpoint");

    const catalogSrc = readFileSync(
      path.join(REPO_ROOT, "src/server/migration/rpcCatalog.ts"),
      "utf8",
    );
    expect(catalogSrc).not.toContain("https://");
    expect(catalogSrc).not.toContain("src/web");
  });

  it("maps all 163 Z3_FULL_CATALOG entries via entryToRpcRule with zero field diffs against RPC_MIGRATION_CATALOG and identical SARIF output", () => {
    expect(Z3_FULL_CATALOG).toHaveLength(163);
    expect(Z3_MIGRATION_SCAN_RULES).toHaveLength(144);
    expect(Z3_FULL_CATALOG.map(entryToRpcRule)).toStrictEqual(RPC_MIGRATION_CATALOG);
    expect(Z3_MIGRATION_SCAN_RULES.map(entryToRpcRule)).toStrictEqual(LEGACY_SCAN_RULES);

    for (const entry of Z3_FULL_CATALOG) {
      expect(entryToRpcRule({ ...entry })).toStrictEqual(getMigrationRuleById(entry.id));
    }

    const sample = [
      'zcash-cli z_sendmany "u1src" "[]"',
      'zcash-cli getaddressbalance "t1abc"',
      'zcash-cli preciousblock "0000"',
      "zallet rpc getwalletstatus",
      'zallet rpc z_sendfromaccount "acct" "[]"',
      'zallet rpc pczt_create "[]"',
    ].join("\n");

    const srvScan = new MigrationAnalyzer().analyzeLegacyInput(sample, { fileName: "ops.sh" });
    const webScan = analyzeMigrationSource(sample, Z3_MIGRATION_SCAN_RULES, {
      fileName: "ops.sh",
    });
    expect(webScan.auditReport.findings.map((f) => f.rule)).toStrictEqual(
      srvScan.findings.map((f) => f.rule),
    );
    expect(buildSarifReport(webScan.auditReport, "ops.sh")).toStrictEqual(
      buildSarifReport(srvScan, "ops.sh", { catalog: RPC_MIGRATION_CATALOG }),
    );

    const srvAll = new MigrationAnalyzer().analyzeLegacyInput(sample, {
      fileName: "ops.sh",
      includeNewZ3Rules: true,
    });
    const webAll = analyzeMigrationSource(sample, Z3_FULL_CATALOG, { fileName: "ops.sh" });
    expect(webAll.auditReport.findings.map((f) => f.rule)).toStrictEqual(
      srvAll.findings.map((f) => f.rule),
    );
    expect(buildSarifReport(webAll.auditReport, "ops.sh")).toStrictEqual(
      buildSarifReport(srvAll, "ops.sh", { catalog: RPC_MIGRATION_CATALOG }),
    );
  });
});

describe("MigrationAnalyzer multi-language detection, comment stripping & hazards", () => {
  const analyzer = new MigrationAnalyzer();

  it("audits all 7 fixtures under tests/fixtures/migration/ accurately", () => {
    const sh = readFileSync(path.join(FIXTURES_DIR, "legacy-shell-ops.sh"), "utf8");
    const shReport = analyzer.analyzeLegacyInput(sh, { fileName: "legacy-shell-ops.sh" });
    const shTokens = shReport.findings.map((f) => f.token);
    expect(shTokens).toContain("getblockchaininfo");
    expect(shTokens).toContain("getblock");
    expect(shTokens).toContain("getrawtransaction");
    expect(shTokens).toContain("getblocktemplate");
    expect(shTokens).toContain("addnode");
    expect(shTokens).toContain("z_sendmany");
    expect(shTokens).toContain("z_shieldcoinbase");
    expect(shTokens).toContain("z_getbalance");
    expect(shTokens).toContain("dumpprivkey");
    expect(shTokens).toContain("getmemoryinfo");
    expect(shTokens).toContain("/rest/");
    expect(shTokens).not.toContain("stop");
    expect(shTokens).not.toContain("dumpwallet");

    const ts = readFileSync(path.join(FIXTURES_DIR, "exchange-payout.ts"), "utf8");
    const tsReport = analyzer.analyze(ts, { fileName: "exchange-payout.ts" });
    const tsTokens = tsReport.findings.map((f) => f.token);
    expect(tsTokens).toContain("getblock");
    expect(tsTokens).toContain("getrawtransaction");
    expect(tsTokens).toContain("z_sendmany");
    expect(tsTokens).toContain("z_shieldcoinbase");
    expect(tsTokens).toContain("createrawtransaction");
    expect(tsTokens).toContain("signrawtransaction");
    expect(tsTokens).not.toContain("z_exportwallet");
    expect(tsTokens).not.toContain("setmocktime");
    expect(tsTokens).not.toContain("stop");
    expect(tsTokens).not.toContain("help");
    expect(tsTokens).not.toContain("ping");
    expect(tsTokens).not.toContain("generate");
    expect(tsReport.hazardCount).toBeGreaterThanOrEqual(5);

    const py = readFileSync(path.join(FIXTURES_DIR, "indexer-worker.py"), "utf8");
    const pyTokens = analyzer
      .analyzeLegacyInput(py, { fileName: "indexer-worker.py" })
      .findings.map((f) => f.token);
    expect(pyTokens).toContain("z_listunspent");
    expect(pyTokens).toContain("getaddressdeltas");
    expect(pyTokens).toContain("z_gettreestate");
    expect(pyTokens).toContain("/rest/");
    expect(pyTokens).toContain("z_getbalance");
    expect(pyTokens).not.toContain("z_importkey");

    const go = readFileSync(path.join(FIXTURES_DIR, "node-watcher.go"), "utf8");
    const goTokens = analyzer
      .analyzeLegacyInput(go, { fileName: "node-watcher.go" })
      .findings.map((f) => f.token);
    expect(goTokens).toEqual(["getpeerinfo", "getblockchaininfo", "getdeprecationinfo"]);

    const rs = readFileSync(path.join(FIXTURES_DIR, "mempool-bridge.rs"), "utf8");
    const rsReport = analyzer.analyzeLegacyInput(rs, { fileName: "mempool-bridge.rs" });
    const rsTokens = rsReport.findings.map((f) => f.token);
    expect(rsTokens).toContain("getmempoolinfo");
    expect(rsTokens).toContain("sendrawtransaction");
    expect(rsTokens).toContain("dumpprivkey");
    expect(rsTokens).not.toContain("z_exportwallet");
    expect(rsReport.hazardCount).toBeGreaterThanOrEqual(1);

    const conf = readFileSync(path.join(FIXTURES_DIR, "zcash.conf"), "utf8");
    const confTokens = analyzer
      .analyzeLegacyInput(conf, { fileName: "zcash.conf" })
      .findings.map((f) => f.token);
    expect(confTokens).toContain("/rest/");
    expect(confTokens).toContain("zmqpubhashblock");
    expect(confTokens).toContain("zmqpubrawblock");
    expect(confTokens).toContain("zmqpubhashtx");
    expect(confTokens).toContain("zmqpubrawtx");
    expect(confTokens).toContain("-blocknotify");
    expect(confTokens).toContain("-walletnotify");
    expect(confTokens).toContain("-txexpirynotify");
    expect(confTokens).toContain("-alertnotify");
    expect(confTokens).toContain("setgenerate");
    expect(confTokens).not.toContain("stop");

    const clean = readFileSync(path.join(FIXTURES_DIR, "clean-z3-app.ts"), "utf8");
    const cleanReport = analyzer.analyzeLegacyInput(clean, { fileName: "clean-z3-app.ts" });
    expect(cleanReport.countsByStatus.removed).toBe(0);
    // Clean Z3-only methods (getbestblockheightandhash, getstandardfee, getwalletstatus, pczt_create) are not flagged
    const cleanTokens = cleanReport.findings.map((f) => f.token);
    expect(cleanTokens).not.toContain("getbestblockheightandhash");
    expect(cleanTokens).not.toContain("getstandardfee");
    expect(cleanTokens).not.toContain("getwalletstatus");
    expect(cleanTokens).not.toContain("pczt_create");
  });

  it("prevents substring traps, quoted prose false positives, and duplicate findings on the same line", () => {
    const tricky = [
      'const path1 = "getblock-height";',
      'const file1 = "getblock.json";',
      'const info = rpc.call("getblockchaininfo");',
      'const bal = rpc.call("z_getbalanceforaccount", ["0"]);',
      'const msg = "Please stop and help generate a ping for getblock";',
      'rpc.call("getblock", ["00", 1]); rpc.call("getblock", ["11", 2]);',
    ].join("\n");

    const report = analyzer.analyzeLegacyInput(tricky, { fileName: "tricky.ts" });
    const tokens = report.findings.map((f) => f.token);

    expect(tokens).toEqual(["getblockchaininfo", "z_getbalanceforaccount", "getblock"]);
    expect(tokens).not.toContain("z_getbalance");
    expect(tokens).not.toContain("getbalance");
    expect(tokens).not.toContain("stop");
    expect(tokens).not.toContain("help");
    expect(tokens).not.toContain("generate");
    expect(tokens).not.toContain("ping");
  });

  it("detects multi-line parameter hazards, ambiguous CLI calls, and provides getCatalogSummary()", () => {
    const multiLine = [
      "zcash-cli -regtest stop",
      'const payload = { "method": "ping" };',
      "await rpc.call(",
      '  "getblock",',
      '  ["0000000000000000", true]',
      ");",
      'await rpc.call("z_gettotalbalance", [1, false]);',
      'await rpc.call("z_mergetoaddress", [["ANY_TADDR"], "u1dest"]);',
    ].join("\n");

    const report = analyzer.analyzeLegacyInput(multiLine, { fileName: "multi.ts" });
    const tokens = report.findings.map((f) => f.token);
    expect(tokens).toContain("stop");
    expect(tokens).toContain("ping");
    expect(tokens).toContain("getblock");
    expect(tokens).toContain("z_gettotalbalance");
    expect(tokens).toContain("z_mergetoaddress");

    const hazardIds = report.findings.flatMap((f) => (f.hazards ?? []).map((h) => h.id));
    expect(hazardIds).toContain("getblock-boolean-verbosity");
    expect(hazardIds).toContain("z_gettotalbalance-watchonly");
    expect(hazardIds).toContain("z_mergetoaddress-wildcard");

    const summary = analyzer.getCatalogSummary();
    expect(summary.total).toBe(163);
    expect(summary.catalogTotal).toBe(163);
    expect(summary.countsByUpstreamStatus.Retired).toBe(26);
    expect(summary.countsByZcashdCompat.pool_restricted).toBe(3);
    expect(summary.countsByZcashdCompat.excluded).toBe(6);
  });

  it("avoids O(N^2) ReDoS backtracking on 100KB-250KB adversarial inputs (< 150 ms)", () => {
    const cases: Array<[string, string, number]> = [
      ["dos.sh", "zcash-cli ".repeat(10_000), 0],
      ["dos.sh", `${"zcash-cli ".repeat(25_000)}unstoppable`, 0],
      ["dos.sh", `${"http://".repeat(35_000)} /rest/foo`, 1],
      ["dos.ts", "'a ".repeat(50_000), 0],
    ];

    for (const [fileName, sourceText, expectedFindings] of cases) {
      const t0 = performance.now();
      const report = analyzer.analyzeLegacyInput(sourceText, { fileName });
      const elapsedMs = performance.now() - t0;
      expect(report.totalFindings).toBe(expectedFindings);
      expect(elapsedMs).toBeLessThan(150);
    }
  });

  it("avoids O(N^2) backtracking in hasValidRestPrefix while preserving trailing /rest/ detection (< 150 ms)", () => {
    const negInput = `foo${"/rest/!".repeat(30_000)}`;
    const tNeg0 = performance.now();
    const negReport = analyzer.analyzeLegacyInput(negInput, { fileName: "dos.sh" });
    const negMs = performance.now() - tNeg0;
    expect(negReport.totalFindings).toBe(0);
    expect(negMs).toBeLessThan(150);

    const prefix = `foo${"/rest/!".repeat(10_000)} `;
    const posInput = `${prefix}http://127.0.0.1:8232/rest/block/1`;
    const tPos0 = performance.now();
    const posReport = analyzer.analyzeLegacyInput(posInput, { fileName: "dos.sh" });
    const posMs = performance.now() - tPos0;
    expect(posReport.totalFindings).toBe(1);
    expect(posReport.findings.map((f) => f.token)).toEqual(["/rest/"]);
    expect(posReport.findings[0]?.column).toBe(prefix.length + "http://127.0.0.1:8232".length + 1);
    expect(posMs).toBeLessThan(150);
  });

  it("avoids O(N^2) rescanning in isInsideMultiWordProseString while detecting trailing RPC calls (< 150 ms)", () => {
    const negInput = '"x getblock y"; '.repeat(15_000);
    const tNeg0 = performance.now();
    const negReport = analyzer.analyzeLegacyInput(negInput, { fileName: "dos.ts" });
    const negMs = performance.now() - tNeg0;
    expect(negReport.totalFindings).toBe(0);
    expect(negMs).toBeLessThan(150);

    const prosePrefix = '"x getblock y"; '.repeat(5_000);
    const posInput = `${prosePrefix}rpc.call("getblock", ["0000", 1]);`;
    const tPos0 = performance.now();
    const posReport = analyzer.analyzeLegacyInput(posInput, { fileName: "dos.ts" });
    const posMs = performance.now() - tPos0;
    expect(posReport.totalFindings).toBe(1);
    expect(posReport.findings.map((f) => f.token)).toEqual(["getblock"]);
    expect(posReport.findings[0]?.column).toBe(prosePrefix.length + 'rpc.call("'.length + 1);
    expect(posReport.hazardCount).toBe(0);
    expect(posMs).toBeLessThan(150);
  });

  it("avoids O(N^2) ReDoS backtracking in detectLanguage for repeated Rust keywords (< 150 ms)", () => {
    const cases: string[] = ["for".repeat(80_000), "impl".repeat(60_000), "struct".repeat(40_000)];

    for (const sourceText of cases) {
      const t0 = performance.now();
      const report = analyzer.analyzeLegacyInput(sourceText);
      const elapsedMs = performance.now() - t0;
      expect(report.totalFindings).toBe(0);
      expect(elapsedMs).toBeLessThan(150);
    }
  });

  it("avoids O(N^2) ReDoS backtracking in detectLanguage on multiline whitespace and brace inputs (< 150 ms) while preserving multi-line jsonrpc and indented conf detection", () => {
    const adversarialCases: string[] = [
      " \n".repeat(125_000),
      "   \n".repeat(50_000),
      "\t\n".repeat(125_000),
      "{ \n".repeat(50_000),
    ];

    for (const sourceText of adversarialCases) {
      const t0 = performance.now();
      const report = analyzer.analyzeLegacyInput(sourceText);
      const elapsedMs = performance.now() - t0;
      expect(report.totalFindings).toBe(0);
      expect(elapsedMs).toBeLessThan(150);
    }

    const multiLineJsonRpc = '  {\n  "jsonrpc": "2.0",\n  "method": "getblockcount"\n}';
    const jsonRpcReport = analyzer.analyzeLegacyInput(multiLineJsonRpc);
    expect(jsonRpcReport.findings.map((f) => f.token)).toEqual(["getblockcount"]);
    expect(jsonRpcReport.findings[0]?.language).toBe("jsonrpc");

    const indentedNotifyConf = "\n  \tblocknotify = /usr/local/bin/notify.sh\n";
    const notifyConfReport = analyzer.analyzeLegacyInput(indentedNotifyConf);
    expect(notifyConfReport.findings.map((f) => f.token)).toEqual(["-blocknotify"]);
    expect(notifyConfReport.findings[0]?.language).toBe("conf");

    const indentedRestConf = "\n\t  rest = 1\n";
    const restConfReport = analyzer.analyzeLegacyInput(indentedRestConf);
    expect(restConfReport.findings.map((f) => f.token)).toEqual(["/rest/"]);
    expect(restConfReport.findings[0]?.language).toBe("conf");
  });

  it("detects multi-line JSON-RPC object hazards without leaking across unrelated statements", () => {
    const multiJsonRpc = [
      "await rpcRequest({",
      '  jsonrpc: "2.0",',
      "  id: 1,",
      '  method: "getblock",',
      '  params: ["0000", true],',
      "});",
    ].join("\n");

    const report = analyzer.analyzeLegacyInput(multiJsonRpc, { fileName: "rpc.ts" });
    const getblockFinding = report.findings.find((f) => f.token === "getblock");
    expect(getblockFinding?.hazards?.map((h) => h.id)).toContain("getblock-boolean-verbosity");

    const cleanAfterFn = [
      "export async function run() {",
      '  await rpcRequest({ jsonrpc: "2.0", id: 1, method: "getblock", params: ["0000", 1] });',
      "  const ok = true;",
      "}",
    ].join("\n");
    expect(analyzer.analyzeLegacyInput(cleanAfterFn, { fileName: "rpc.ts" }).hazardCount).toBe(0);
  });

  it("prevents same-line post-semicolon spillover into parameter hazard windows", () => {
    const c1 = analyzer.analyzeLegacyInput('rpc.call("getblock", ["0000", 1]); const ok = true;', {
      fileName: "a.ts",
    });
    expect(c1.findings.map((f) => f.token)).toEqual(["getblock"]);
    expect(c1.hazardCount).toBe(0);

    const c2 = analyzer.analyzeLegacyInput(
      'rpc.call("z_shieldcoinbase", ["t1abc", "zs1def"]); const area = 2 * 3;',
      { fileName: "a.ts" },
    );
    expect(c2.findings.map((f) => f.token)).toEqual(["z_shieldcoinbase"]);
    expect(c2.hazardCount).toBe(0);

    const c3 = analyzer.analyzeLegacyInput(
      'rpc.call("z_gettotalbalance", [1, true]); const flag = false;',
      { fileName: "a.ts" },
    );
    expect(c3.findings.map((f) => f.token)).toEqual(["z_gettotalbalance"]);
    expect(c3.hazardCount).toBe(0);
  });

  it("preserves RPC detection after Rust single lifetimes and char literals", () => {
    const rsCode = "fn f<'a>(x: &str) { rpc.call(\"dumpprivkey\"); let c = 'z'; }";
    expect(
      analyzer.analyzeLegacyInput(rsCode, { fileName: "lib.rs" }).findings.map((f) => f.token),
    ).toEqual(["dumpprivkey"]);
    expect(analyzer.analyzeLegacyInput(rsCode).findings.map((f) => f.token)).toEqual([
      "dumpprivkey",
    ]);

    const rsWithComment = "fn f<'a>() { // don't dumpprivkey\nrpc.call(\"getblockcount\"); }";
    expect(
      analyzer
        .analyzeLegacyInput(rsWithComment, { fileName: "lib.rs" })
        .findings.map((f) => f.token),
    ).toEqual(["getblockcount"]);

    const rsRawDot =
      'let s = r#"{"method":"sendrawtransaction"}"#.to_string(); rpc.call("dumpprivkey");';
    expect(analyzer.analyzeLegacyInput(rsRawDot).findings.map((f) => f.token)).toEqual([
      "sendrawtransaction",
      "dumpprivkey",
    ]);

    const rsRawHashDot = 'let s=r##"{"method":"sendrawtransaction"}"##.to_string() # dumpprivkey';
    expect(analyzer.analyzeLegacyInput(rsRawHashDot).findings.map((f) => f.token)).toEqual([
      "sendrawtransaction",
    ]);
  });

  it("strips unspaced # inline comments while preserving $#/${#var}, URL #fragments, and C preprocessor directives", () => {
    const pyCode = 'x = 1# dumpprivkey\ny = rpc("getblockcount")# z_sendmany';
    expect(
      analyzer.analyzeLegacyInput(pyCode, { fileName: "worker.py" }).findings.map((f) => f.token),
    ).toEqual(["getblockcount"]);

    const shVars = "echo $# ${#arr[@]}; zcash-cli getblockcount";
    expect(
      analyzer.analyzeLegacyInput(shVars, { fileName: "ops.sh" }).findings.map((f) => f.token),
    ).toEqual(["getblockcount"]);

    const urlFrag =
      "curl -s http://127.0.0.1:8232/rest/block/0000.json#frag && zcash-cli getblockcount";
    expect(
      analyzer.analyzeLegacyInput(urlFrag, { fileName: "ops.sh" }).findings.map((f) => f.token),
    ).toEqual(["/rest/", "getblockcount"]);

    const envUrlFrag =
      "URL=http://127.0.0.1:8232/rest/block/0000.json#frag && zcash-cli getblockcount";
    expect(
      analyzer.analyzeLegacyInput(envUrlFrag, { fileName: "ops.sh" }).findings.map((f) => f.token),
    ).toEqual(["/rest/", "getblockcount"]);
    expect(analyzer.analyzeLegacyInput(envUrlFrag).findings.map((f) => f.token)).toEqual([
      "/rest/",
      "getblockcount",
    ]);

    const envQueryUrlFrag =
      "URL=http://127.0.0.1:8232/rest/block/0000.json?k=v#frag && zcash-cli getblockcount";
    expect(
      analyzer
        .analyzeLegacyInput(envQueryUrlFrag, { fileName: "ops.sh" })
        .findings.map((f) => f.token),
    ).toEqual(["/rest/", "getblockcount"]);

    const curlQueryUrlFrag =
      "curl -s http://127.0.0.1:8232/rest/block/0000.json?k=v#frag && zcash-cli getblockcount";
    expect(
      analyzer
        .analyzeLegacyInput(curlQueryUrlFrag, { fileName: "ops.sh" })
        .findings.map((f) => f.token),
    ).toEqual(["/rest/", "getblockcount"]);

    const colorAndToml = [
      "color=#ff0000 # dumpprivkey",
      "key = val # getrawtransaction",
      "rest=1# z_sendmany",
    ].join("\n");
    expect(
      analyzer
        .analyzeLegacyInput(colorAndToml, { fileName: "config.toml" })
        .findings.map((f) => f.token),
    ).toEqual(["/rest/"]);

    const cCode = '#include "zcash.h"\n#define RPC "getblockcount"\n';
    expect(
      analyzer.analyzeLegacyInput(cCode, { fileName: "client.c" }).findings.map((f) => f.token),
    ).toEqual(["getblockcount"]);
  });

  it("gates rest=1/rest=true to conf/unknown while still detecting /rest/ URLs across all languages", () => {
    const tsRest = "const rest = true\nconst opts = { rest: true };";
    expect(analyzer.analyzeLegacyInput(tsRest, { fileName: "app.ts" }).totalFindings).toBe(0);

    const pyRest = "def check():\n    rest = True\n";
    expect(analyzer.analyzeLegacyInput(pyRest, { fileName: "app.py" }).totalFindings).toBe(0);
    expect(analyzer.analyzeLegacyInput(pyRest).totalFindings).toBe(0);

    const confRest = "rest=1\nrest=true\n";
    expect(
      analyzer
        .analyzeLegacyInput(confRest, { fileName: "zcash.conf" })
        .findings.map((f) => f.token),
    ).toContain("/rest/");

    const fetchRest = 'fetch("http://127.0.0.1:8232/rest/block/0000.json")';
    expect(
      analyzer.analyzeLegacyInput(fetchRest, { fileName: "app.ts" }).findings.map((f) => f.token),
    ).toEqual(["/rest/"]);
  });
});

describe("CLI flags, formats (md/json/sarif), stdin, directory walk & exit codes", () => {
  it("supports --help, --version, usage/flag/path errors (exit 2), and package.json bin", async () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      bin: Record<string, string>;
    };
    expect(pkg.bin["z3-probe"]).toBe("./dist/cli/index.js");

    const helpRes = await invokeCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("z3-probe");

    const verRes = await invokeCli(["--version"]);
    expect(verRes.exitCode).toBe(0);
    expect(verRes.stdout.trim()).toBe(CLI_VERSION);

    const missingTarget = await invokeCli(["check"]);
    expect(missingTarget.exitCode).toBe(2);
    expect(missingTarget.stderr).toContain("Usage:");

    const badCmd = await invokeCli(["bogus"]);
    expect(badCmd.exitCode).toBe(2);

    const badFmt = await invokeCli(["check", FIXTURES_DIR, "--format", "xml"]);
    expect(badFmt.exitCode).toBe(2);

    const badFailOn = await invokeCli(["check", FIXTURES_DIR, "--fail-on", "unknown"]);
    expect(badFailOn.exitCode).toBe(2);

    const badFlag = await invokeCli(["check", FIXTURES_DIR, "--unknown-flag"]);
    expect(badFlag.exitCode).toBe(2);

    const missingFile = await invokeCli(["check", path.join(FIXTURES_DIR, "does-not-exist.sh")]);
    expect(missingFile.exitCode).toBe(2);
  });

  it("renders valid md, json, and SARIF v2.1.0 with relative POSIX URIs across stdin and directory scans", async () => {
    const dirRes = await invokeCli(["check", FIXTURES_DIR, "--format", "sarif"]);
    expect(dirRes.exitCode).toBe(1);
    const sarif = JSON.parse(dirRes.stdout) as {
      version: string;
      runs: Array<{
        tool: { driver: { name: string; rules: Array<{ id: string }> } };
        results: Array<{
          ruleId: string;
          ruleIndex: number;
          level: string;
          locations: Array<{
            physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } };
          }>;
        }>;
      }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs).toHaveLength(1);
    expect(sarif.runs[0]!.tool.driver.rules).toHaveLength(163);
    expect(sarif.runs[0]!.results.length).toBeGreaterThan(20);
    for (const r of sarif.runs[0]!.results) {
      const uri = r.locations[0]!.physicalLocation.artifactLocation.uri;
      expect(uri).not.toMatch(/^\/(?:home|Users)\//);
      expect(uri).not.toContain("\\");
      expect(r.locations[0]!.physicalLocation.region.startLine).toBeGreaterThanOrEqual(1);
    }

    const stdinRes = await invokeCli(
      ["check", "-", "--format", "json"],
      "zcash-cli getblockchaininfo\nzcash-cli dumpprivkey\n",
    );
    expect(stdinRes.exitCode).toBe(1);
    const stdinJson = JSON.parse(stdinRes.stdout) as {
      scannedFiles: number;
      countsByStatus: { removed: number };
      files: Array<{ filePath: string }>;
    };
    expect(stdinJson.scannedFiles).toBe(1);
    expect(stdinJson.countsByStatus.removed).toBe(1);
    expect(stdinJson.files[0]!.filePath).toBe("stdin");
  });

  it("skips node_modules, .git, dist, and binary files, and implements exit-code escalation flags", async () => {
    const dir = createTempDir();
    mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
    mkdirSync(path.join(dir, ".git/hooks"), { recursive: true });
    mkdirSync(path.join(dir, "dist"), { recursive: true });

    writeFileSync(path.join(dir, "node_modules/pkg/bad.sh"), "zcash-cli dumpprivkey\n", "utf8");
    writeFileSync(path.join(dir, ".git/hooks/bad.sh"), "zcash-cli dumpprivkey\n", "utf8");
    writeFileSync(path.join(dir, "dist/bad.js"), 'rpc.call("dumpprivkey");\n', "utf8");
    writeFileSync(path.join(dir, "binary.dat"), Buffer.from([0x00, 0x01, 0x02, 0x64]));
    writeFileSync(path.join(dir, "oversized.sh"), Buffer.alloc(2 * 1024 * 1024 + 10, 0x61));
    writeFileSync(path.join(dir, "app.sh"), "zcash-cli getblockchaininfo\n", "utf8");
    symlinkSync(path.join(dir, "app.sh"), path.join(dir, "app-link.sh"));

    const defaultRes = await invokeCli(["check", dir, "--format", "json"]);
    expect(defaultRes.exitCode).toBe(0);
    const parsed = JSON.parse(defaultRes.stdout) as {
      scannedFiles: number;
      countsByStatus: { removed: number; supported_zebra: number };
      files: Array<{ filePath: string }>;
    };
    expect(parsed.scannedFiles).toBe(1);
    expect(parsed.files.map((f) => f.filePath)).toEqual(["app.sh"]);
    expect(parsed.countsByStatus.removed).toBe(0);
    expect(parsed.countsByStatus.supported_zebra).toBe(1);

    // Partial warnings trigger --strict exit 1
    const strictRes = await invokeCli(["check", dir, "--strict"]);
    expect(strictRes.exitCode).toBe(1);

    // --fail-on all triggers exit 1 on any finding; --fail-on none exits 0 even on removed
    const cleanFile = path.join(FIXTURES_DIR, "clean-z3-app.ts");
    expect((await invokeCli(["check", cleanFile])).exitCode).toBe(0);
    expect((await invokeCli(["check", cleanFile, "--fail-on", "all"])).exitCode).toBe(1);
    expect((await invokeCli(["check", FIXTURES_DIR, "--fail-on", "none"])).exitCode).toBe(0);
  });

  it("handles unreadable files, 0-byte chmod 000 files, and unreadable subdirectories cleanly without corrupting JSON/SARIF", async () => {
    if (process.getuid?.() === 0) return;

    const dir = createTempDir();
    const okFile = path.join(dir, "ok.sh");
    const secretFile = path.join(dir, "secret.sh");
    const emptySecretFile = path.join(dir, "empty-secret.sh");
    const lockedDir = path.join(dir, "locked-dir");
    const nestedFile = path.join(lockedDir, "nested.sh");

    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(okFile, "zcash-cli getblockchaininfo\n", "utf8");
    writeFileSync(secretFile, "zcash-cli dumpprivkey\n", "utf8");
    writeFileSync(emptySecretFile, "", "utf8");
    writeFileSync(nestedFile, "zcash-cli dumpprivkey\n", "utf8");

    chmodSync(secretFile, 0o000);
    chmodSync(emptySecretFile, 0o000);
    chmodSync(lockedDir, 0o000);
    cleanups.push(() => {
      chmodSync(lockedDir, 0o755);
      chmodSync(secretFile, 0o644);
      chmodSync(emptySecretFile, 0o644);
    });

    const jsonRes = await invokeCli(["check", dir, "--format", "json"]);
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toContain("Warning:");
    expect(jsonRes.stderr).toContain("secret.sh");
    expect(jsonRes.stderr).toContain("empty-secret.sh");
    expect(jsonRes.stderr).toContain("locked-dir");

    const parsedJson = JSON.parse(jsonRes.stdout) as {
      scannedFiles: number;
      files: Array<{ filePath: string }>;
    };
    expect(parsedJson.scannedFiles).toBe(1);
    expect(parsedJson.files.map((f) => f.filePath)).toEqual(["ok.sh"]);

    const sarifRes = await invokeCli(["check", dir, "--format", "sarif"]);
    expect(sarifRes.exitCode).toBe(0);
    const parsedSarif = JSON.parse(sarifRes.stdout) as {
      version: string;
      runs: Array<{
        results: Array<{
          locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }>;
        }>;
      }>;
    };
    expect(parsedSarif.version).toBe("2.1.0");
    expect(parsedSarif.runs[0]!.results).toHaveLength(1);
    expect(
      parsedSarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.artifactLocation.uri,
    ).toBe("ok.sh");

    const singleFileRes = await invokeCli(["check", secretFile, "--format", "json"]);
    expect(singleFileRes.exitCode).toBe(2);
    expect(singleFileRes.stdout).toBe("");
    expect(singleFileRes.stderr).toContain("Cannot read");
  });

  it("writes -o/--output files, returns exit 2 on unwritable -o, and supports serve --help", async () => {
    const dir = createTempDir();
    const outPath = path.join(dir, "out.sarif");
    const cleanFile = path.join(FIXTURES_DIR, "clean-z3-app.ts");

    const writeRes = await invokeCli(["check", cleanFile, "--format", "sarif", "-o", outPath]);
    expect(writeRes.exitCode).toBe(0);
    const fileContent = readFileSync(outPath, "utf8");
    expect(fileContent).toBe(writeRes.stdout);
    expect((JSON.parse(fileContent) as { version: string }).version).toBe("2.1.0");

    const badOutRes = await invokeCli([
      "check",
      cleanFile,
      "--format",
      "json",
      "-o",
      path.join(dir, "missing-dir", "out.json"),
    ]);
    expect(badOutRes.exitCode).toBe(2);
    expect(badOutRes.stdout).toBe("");
    expect(badOutRes.stderr).toContain("Cannot write output file");

    const serveHelp = await invokeCli(["serve", "--help"]);
    expect(serveHelp.exitCode).toBe(0);
    expect(serveHelp.stdout).toContain("z3-probe");

    const serveShortHelp = await invokeCli(["serve", "-h"]);
    expect(serveShortHelp.exitCode).toBe(0);
    expect(serveShortHelp.stdout).toContain("z3-probe");
  });

  it("executes cleanly when invoked through a symlinked CLI binary path", async () => {
    const dir = createTempDir();
    const srcLink = path.join(dir, "z3-probe-src-link");
    symlinkSync(path.join(REPO_ROOT, "src/cli/index.ts"), srcLink);

    const srcRun = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", srcLink, "--version"],
      { cwd: REPO_ROOT },
    );
    expect(srcRun.stdout.trim()).toBe(CLI_VERSION);

    const distTarget = path.join(REPO_ROOT, "dist/cli/index.js");
    if (existsSync(distTarget)) {
      const distLink = path.join(dir, "z3-probe-dist-link");
      symlinkSync(distTarget, distLink);
      const distRun = await execFileAsync(process.execPath, [distLink, "--version"], {
        cwd: REPO_ROOT,
      });
      expect(distRun.stdout.trim()).toBe(CLI_VERSION);
    }
  });
});

describe("CLI --smoke-test strict READ_ONLY_* allowlist & gRPC lifecycle", () => {
  it("probes Zebra, Zaino, and Zallet using only allowlisted read-only methods and exits cleanly", async () => {
    const zebraMethods: string[] = [];
    const zalletMethods: string[] = [];
    const zainoMethods: string[] = [];

    const zebraSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        const payload = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        const method = String(payload.method ?? "");
        zebraMethods.push(method);
        res.writeHead(200, { "Content-Type": "application/json" });
        if (method === "getblockchaininfo") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { chain: "main", blocks: 100, headers: 100, verificationprogress: 1 },
            }),
          );
        } else if (method === "getnetworkinfo") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { subversion: "/Zebra:2.0.0/", connections: 4 },
            }),
          );
        } else {
          res.end(JSON.stringify({ id: payload.id, result: { size: 0 } }));
        }
      });
    });

    const zalletSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        const payload = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        const method = String(payload.method ?? "");
        zalletMethods.push(method);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: payload.id,
            result: { version: "0.1.0-beta.3", synced_height: 100 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => zebraSrv.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => zalletSrv.listen(0, "127.0.0.1", resolve));

    const pkgDef = protoLoader.fromJSON(COMPACT_TX_STREAMER_DESCRIPTOR, {
      longs: Number,
      defaults: true,
      oneofs: true,
    });
    const grpcRoot = grpc.loadPackageDefinition(pkgDef) as unknown as {
      cash: {
        z: { wallet: { sdk: { rpc: { CompactTxStreamer: { service: grpc.ServiceDefinition } } } } };
      };
    };
    const zainoSrv = new grpc.Server();
    zainoSrv.addService(grpcRoot.cash.z.wallet.sdk.rpc.CompactTxStreamer.service, {
      GetLightdInfo: (_call: unknown, cb: (err: null, val: Record<string, unknown>) => void) => {
        zainoMethods.push("GetLightdInfo");
        cb(null, {
          version: "0.3.0",
          vendor: "Zaino",
          chainName: "main",
          blockHeight: 100,
          estimatedHeight: 100,
          consensusBranchId: "c8e71055",
        });
      },
      GetLatestBlock: (_call: unknown, cb: (err: null, val: Record<string, unknown>) => void) => {
        zainoMethods.push("GetLatestBlock");
        cb(null, { height: 100, hash: Buffer.alloc(32) });
      },
    });
    const grpcPort = await new Promise<number>((resolve, reject) => {
      zainoSrv.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) reject(err);
        else resolve(port);
      });
    });

    cleanups.push(
      () => new Promise<void>((resolve) => zebraSrv.close(() => resolve())),
      () => new Promise<void>((resolve) => zalletSrv.close(() => resolve())),
      () =>
        new Promise<void>((resolve) => {
          zainoSrv.tryShutdown(() => resolve());
        }),
    );

    const zebraPort = (zebraSrv.address() as { port: number }).port;
    const zalletPort = (zalletSrv.address() as { port: number }).port;
    const dir = createTempDir();
    const script = path.join(dir, "ops.sh");
    writeFileSync(script, "zcash-cli getblockchaininfo\nzcash-cli z_sendmany u1a '[]'\n", "utf8");

    const res = await invokeCli([
      "check",
      script,
      "--format",
      "json",
      "--smoke-test",
      "--zebra-url",
      `http://127.0.0.1:${zebraPort}`,
      "--zaino-target",
      `127.0.0.1:${grpcPort}`,
      "--zallet-url",
      `http://127.0.0.1:${zalletPort}`,
    ]);

    expect(res.exitCode).toBe(0);
    const body = JSON.parse(res.stdout) as {
      smokeTest: {
        readOnlyEnforced: boolean;
        ok: boolean;
        checks: Array<{ service: string; method: string; status: string }>;
        skippedNonReadOnlyMethods: string[];
      };
    };

    expect(body.smokeTest.readOnlyEnforced).toBe(true);
    expect(body.smokeTest.ok).toBe(true);
    expect(body.smokeTest.skippedNonReadOnlyMethods).toContain("z_sendmany");

    for (const m of zebraMethods) {
      expect((READ_ONLY_ZEBRA_METHODS as readonly string[]).includes(m)).toBe(true);
    }
    for (const m of zainoMethods) {
      expect((READ_ONLY_ZAINO_METHODS as readonly string[]).includes(m)).toBe(true);
    }
    for (const m of zalletMethods) {
      expect((READ_ONLY_ZALLET_METHODS as readonly string[]).includes(m)).toBe(true);
    }
    expect(zalletMethods).not.toContain("z_sendmany");

    // Unreachable target must fail smokeTest and return exit code 1
    const failRes = await invokeCli([
      "check",
      script,
      "--format",
      "json",
      "--smoke-test",
      "--zebra-url",
      "http://127.0.0.1:1",
    ]);
    expect(failRes.exitCode).toBe(1);
    const failBody = JSON.parse(failRes.stdout) as { smokeTest: { ok: boolean } };
    expect(failBody.smokeTest.ok).toBe(false);
  });

  it("rejects unexpected trailing arguments passed to 'serve' with exit code 2 instead of hanging", async () => {
    const resFlag = await invokeCli(["serve", "--version"]);
    expect(resFlag.exitCode).toBe(2);
    expect(resFlag.stderr).toContain('Unknown arguments for "serve"');

    const resPositional = await invokeCli(["serve", "unexpected-arg"]);
    expect(resPositional.exitCode).toBe(2);
    expect(resPositional.stderr).toContain('Unknown arguments for "serve"');
  });

  it("wires ZEBRA/ZALLET Basic Auth env vars, cookie precedence, ZAINO_RPC_URL, and ZAINO_USE_TLS=true in check --smoke-test and --schema-diff", async () => {
    const expectedZebraAuth = `Basic ${Buffer.from("zebuser:zebpass", "utf8").toString("base64")}`;
    const expectedZalletAuth = `Basic ${Buffer.from("zaluser:zalpass", "utf8").toString("base64")}`;
    const expectedCookieAuth = `Basic ${Buffer.from("__cookie__:cookieWinsSecret", "utf8").toString("base64")}`;

    let requireCookieForZebra = false;
    let zainoRpcHits = 0;

    const zebraSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        const expected = requireCookieForZebra ? expectedCookieAuth : expectedZebraAuth;
        if (req.headers.authorization !== expected) {
          res.writeHead(401).end("Unauthorized");
          return;
        }
        const payload = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        if (payload.method === "rpc.discover") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { openrpc: "1.2.6", info: { title: "zebra", version: "2.0.0" }, methods: [] },
            }),
          );
        } else if (payload.method === "getblockchaininfo") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { chain: "main", blocks: 100, headers: 100, verificationprogress: 1 },
            }),
          );
        } else if (payload.method === "getnetworkinfo") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { subversion: "/Zebra:7.0.0/", connections: 4 },
            }),
          );
        } else {
          res.end(JSON.stringify({ id: payload.id, result: { size: 0 } }));
        }
      });
    });

    const zalletSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        if (req.headers.authorization !== expectedZalletAuth) {
          res.writeHead(401).end("Unauthorized");
          return;
        }
        const payload = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        if (payload.method === "rpc.discover") {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: {
                openrpc: "1.2.6",
                info: { title: "zallet", version: "0.1.0" },
                methods: [],
              },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              id: payload.id,
              result: { version: "0.1.0-beta.3", synced_height: 100 },
            }),
          );
        }
      });
    });

    const zainoRpcSrv = http.createServer((_req, res) => {
      zainoRpcHits += 1;
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: "z3-probe", result: { blocks: 100 } }));
    });

    await new Promise<void>((resolve) => zebraSrv.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => zalletSrv.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => zainoRpcSrv.listen(0, "127.0.0.1", resolve));

    const pkgDef = protoLoader.fromJSON(COMPACT_TX_STREAMER_DESCRIPTOR, {
      longs: Number,
      defaults: true,
      oneofs: true,
    });
    const grpcRoot = grpc.loadPackageDefinition(pkgDef) as unknown as {
      cash: {
        z: { wallet: { sdk: { rpc: { CompactTxStreamer: { service: grpc.ServiceDefinition } } } } };
      };
    };
    const zainoSrv = new grpc.Server();
    zainoSrv.addService(grpcRoot.cash.z.wallet.sdk.rpc.CompactTxStreamer.service, {
      GetLightdInfo: (_call: unknown, cb: (err: null, val: Record<string, unknown>) => void) => {
        cb(null, {
          version: "0.3.0",
          vendor: "Zaino",
          chainName: "main",
          blockHeight: 100,
          estimatedHeight: 100,
          consensusBranchId: "c8e71055",
        });
      },
      GetLatestBlock: (_call: unknown, cb: (err: null, val: Record<string, unknown>) => void) => {
        cb(null, { height: 100, hash: Buffer.alloc(32) });
      },
    });
    const grpcPort = await new Promise<number>((resolve, reject) => {
      zainoSrv.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) reject(err);
        else resolve(port);
      });
    });

    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          zebraSrv.closeAllConnections?.();
          zebraSrv.close(() => resolve());
        }),
      () =>
        new Promise<void>((resolve) => {
          zalletSrv.closeAllConnections?.();
          zalletSrv.close(() => resolve());
        }),
      () =>
        new Promise<void>((resolve) => {
          zainoRpcSrv.closeAllConnections?.();
          zainoRpcSrv.close(() => resolve());
        }),
      () => {
        zainoSrv.forceShutdown();
      },
    );

    const zebraPort = (zebraSrv.address() as { port: number }).port;
    const zalletPort = (zalletSrv.address() as { port: number }).port;
    const zainoRpcPort = (zainoRpcSrv.address() as { port: number }).port;
    const dir = createTempDir();
    const script = path.join(dir, "ops.sh");
    const cookieFile = path.join(dir, ".cookie");
    writeFileSync(script, "zcash-cli getblockchaininfo\n", "utf8");
    writeFileSync(cookieFile, "__cookie__:cookieWinsSecret", "utf8");

    const envKeys = [
      "ZEBRA_RPC_USER",
      "ZEBRA_RPC_PASSWORD",
      "ZALLET_RPC_USER",
      "ZALLET_RPC_PASSWORD",
      "ZAINO_RPC_URL",
      "ZAINO_JSON_RPC_URL",
      "ZAINO_USE_TLS",
      "ZEBRA_COOKIE_PATH",
      "ZALLET_COOKIE_PATH",
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]])) as Record<
      (typeof envKeys)[number],
      string | undefined
    >;

    try {
      for (const k of envKeys) delete process.env[k];
      process.env.ZEBRA_RPC_USER = "zebuser";
      process.env.ZEBRA_RPC_PASSWORD = "zebpass";
      process.env.ZALLET_RPC_USER = "zaluser";
      process.env.ZALLET_RPC_PASSWORD = "zalpass";
      process.env.ZAINO_RPC_URL = `http://127.0.0.1:${zainoRpcPort}`;
      process.env.ZAINO_USE_TLS = "false";

      // 1. check --smoke-test succeeds using Basic Auth env vars + ZAINO_RPC_URL
      const smokeOk = await invokeCli([
        "check",
        script,
        "--format",
        "json",
        "--smoke-test",
        "--zebra-url",
        `http://127.0.0.1:${zebraPort}`,
        "--zaino-target",
        `127.0.0.1:${grpcPort}`,
        "--zallet-url",
        `http://127.0.0.1:${zalletPort}`,
      ]);
      expect(smokeOk.exitCode).toBe(0);
      expect(zainoRpcHits).toBeGreaterThanOrEqual(1);

      // 2. check --schema-diff succeeds using Basic Auth env vars
      const diffOk = await invokeCli([
        "check",
        "--schema-diff",
        "--format",
        "json",
        "--zebra-url",
        `http://127.0.0.1:${zebraPort}`,
        "--zallet-url",
        `http://127.0.0.1:${zalletPort}`,
      ]);
      expect(diffOk.exitCode).toBe(0);
      const diffJson = JSON.parse(diffOk.stdout) as {
        nodes: Array<{ service: string; status: string }>;
      };
      expect(diffJson.nodes.find((n) => n.service === "zebra")?.status).toBe("ok");
      expect(diffJson.nodes.find((n) => n.service === "zallet")?.status).toBe("ok");

      // 3. Cookie path takes precedence over Basic Auth env vars
      requireCookieForZebra = true;
      const cookieDiff = await invokeCli([
        "check",
        "--schema-diff",
        "--format",
        "json",
        "--zebra-url",
        `http://127.0.0.1:${zebraPort}`,
        "--zebra-cookie",
        cookieFile,
        "--zallet-url",
        `http://127.0.0.1:${zalletPort}`,
      ]);
      expect(cookieDiff.exitCode).toBe(0);
      requireCookieForZebra = false;

      // 4. ZAINO_USE_TLS=true causes smoke-test against insecure mock gRPC server to report offline
      process.env.ZAINO_USE_TLS = "true";
      const smokeTlsFail = await invokeCli([
        "check",
        script,
        "--format",
        "json",
        "--smoke-test",
        "--zebra-url",
        `http://127.0.0.1:${zebraPort}`,
        "--zaino-target",
        `127.0.0.1:${grpcPort}`,
        "--zallet-url",
        `http://127.0.0.1:${zalletPort}`,
      ]);
      expect(smokeTlsFail.exitCode).toBe(1);
      const tlsBody = JSON.parse(smokeTlsFail.stdout) as {
        smokeTest: {
          checks: Array<{ service: string; status: string }>;
        };
      };
      expect(tlsBody.smokeTest.checks.find((c) => c.service === "zebra")?.status).toBe("ok");
      expect(tlsBody.smokeTest.checks.find((c) => c.service === "zaino")?.status).toBe("offline");
      expect(tlsBody.smokeTest.checks.find((c) => c.service === "zallet")?.status).toBe("ok");
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });
});
