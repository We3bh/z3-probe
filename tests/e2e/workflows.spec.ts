import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempWorkspace,
  REPO_ROOT,
  readSseFrames,
  runCli,
  runCommand,
  startCockpitProcess,
} from "./helpers/cockpitHarness.ts";
import {
  startMockZainoServer,
  startMockZalletServer,
  startMockZebraServer,
} from "./helpers/mockZ3Stack.ts";
import { callMethod, getExportedCtor, loadOpaqueModule } from "./helpers/opaqueModules.ts";

const workspace = createTempWorkspace();
const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) {
      await fn();
    }
  }
  workspace.cleanupAll();
});

describe("Operator End-to-End Workflows", () => {
  it("Full Z3 operator stack monitoring (Zebra .cookie + Zaino gRPC + Zallet getwalletstatus -> health/SSE/history)", async () => {
    const dir = workspace.createDir();
    const zebraCookie = "__cookie__:liveZebraOpCookie01";
    const zebraCookiePath = path.join(dir, "zebra.cookie");
    writeFileSync(zebraCookiePath, zebraCookie, "utf8");

    const zalletAuth = `Basic ${Buffer.from("zallet_op:opSecretPhrase").toString("base64")}`;

    const zebraSrv = await startMockZebraServer({
      expectedAuthHeader: `Basic ${Buffer.from(zebraCookie).toString("base64")}`,
      blocks: 3_620_600,
      headers: 3_620_600,
      healthyOk: true,
      readyOk: true,
      peerCount: 31,
      mempoolTxCount: 9,
      metricsBody: "zebra_sync_blocks 3620600 1735689600000\n",
    });
    const zainoSrv = await startMockZainoServer({
      blockHeight: 3_620_599,
      enableJsonRpc: true,
      version: "0.3.2",
    });
    const zalletSrv = await startMockZalletServer({
      expectedAuthHeader: zalletAuth,
      scannedHeight: 3_620_595,
      version: "0.1.0-beta.3",
    });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      POLL_INTERVAL_MS: "100",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZEBRA_COOKIE_PATH: zebraCookiePath,
      ZEBRA_HEALTH_URL: zebraSrv.healthUrl,
      ZEBRA_METRICS_URL: zebraSrv.metricsUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
      ZAINO_RPC_URL: zainoSrv.rpcUrl,
      ZALLET_RPC_URL: zalletSrv.rpcUrl,
      ZALLET_RPC_USER: "zallet_op",
      ZALLET_RPC_PASSWORD: "opSecretPhrase",
    });
    activeCleanups.push(() => cockpit.stop());

    const healthRes = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const snap = (await healthRes.json()) as {
      zebra: { connectivity: string; blocks: number; healthy?: boolean; ready?: boolean };
      zaino: { connectivity: string; indexedHeight: number; rpcReachable?: boolean };
      zallet: { connectivity: string; scannedHeight?: number };
      indexerLagBlocks: number;
    };
    expect(snap.zebra.connectivity).toBe("online");
    expect(snap.zebra.healthy).toBe(true);
    expect(snap.zebra.ready).toBe(true);
    expect(snap.zaino.connectivity).toBe("online");
    expect(snap.zaino.rpcReachable).toBe(true);
    expect(snap.zallet.connectivity).toBe("online");
    expect(snap.indexerLagBlocks).toBe(1);

    const sse = await readSseFrames(`${cockpit.baseUrl}/api/v1/stream`, {
      maxFrames: 2,
      timeoutMs: 2000,
    });
    expect(sse.frames.length).toBeGreaterThanOrEqual(2);

    const histRes = await fetch(`${cockpit.baseUrl}/api/v1/history?window=15m`);
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as { timestamps: number[]; lagBlocks: number[] };
    expect(hist.timestamps.length).toBeGreaterThanOrEqual(1);

    // Strictly read-only verification across all mock daemons
    expect(zebraSrv.recordedMethods).not.toContain("sendrawtransaction");
    expect(zalletSrv.recordedMethods.every((m) => m === "getwalletstatus")).toBe(true);
  });

  it("Public read-only testnet demo mode withstands SSE cap + POST burst + SSRF probes without breaking health", async () => {
    const cockpit = await startCockpitProcess({
      DEMO_MODE: "true",
      PUBLIC_READONLY_DEMO: "true",
      PUBLIC_DEMO_POST_LIMIT: "4",
      PUBLIC_DEMO_MAX_SSE_CLIENTS: "2",
    });
    activeCleanups.push(() => cockpit.stop());

    // 1. SSRF attempt blocked
    const ssrf = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: "getblockchaininfo",
        smokeTest: true,
        zebraUrl: "http://169.254.169.254/latest/meta-data/",
      }),
    });
    expect([400, 403]).toContain(ssrf.status);

    // 2. Burst POST triggers 429
    let hit429 = false;
    for (let i = 0; i < 20; i += 1) {
      const r = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.88" },
        body: JSON.stringify({ sourceText: "zcash-cli getblockchaininfo" }),
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);

    // 3. SSE cap enforces limit cleanly and health stays 200
    const ctrls = [new AbortController(), new AbortController(), new AbortController()];
    activeCleanups.push(() => ctrls.forEach((c) => c.abort()));
    const sseStatuses: number[] = [];
    for (const c of ctrls) {
      const r = await fetch(`${cockpit.baseUrl}/api/v1/stream`, { signal: c.signal });
      sseStatuses.push(r.status);
    }
    expect(sseStatuses.some((s) => s === 429 || s === 503)).toBe(true);

    const health = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { publicDemoMode?: boolean };
    expect(body.publicDemoMode).toBe(true);
  });

  it("Exchange/pool zcashd 6.20.0 -> Z3 CI migration gate fails on legacy repo and passes after remediation", async () => {
    const dir = workspace.createDir();
    const scriptPath = path.join(dir, "payout.sh");
    writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "zcash-cli z_getbalance zs1legacy000000000000000000000",
        "zcash-cli dumpprivkey t1Legacy000000000000",
        "curl -s http://127.0.0.1:8232/rest/block/0000.json",
      ].join("\n"),
      "utf8",
    );

    const initialSarif = await runCli(["check", dir, "--format", "sarif"]);
    expect(initialSarif.exitCode).toBe(1);
    const sarifDoc = JSON.parse(initialSarif.stdout) as { runs: Array<{ results: unknown[] }> };
    expect(sarifDoc.runs[0]?.results.length).toBeGreaterThanOrEqual(3);

    // Operator migrates to Zebra + Zallet calls
    writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "# Migrated to Zallet & Zebra",
        "zallet-cli z_getbalanceforaccount 0",
        "zcash-cli getblockchaininfo",
      ].join("\n"),
      "utf8",
    );

    const remediated = await runCli(["check", dir, "--format", "json"]);
    expect(remediated.exitCode).toBe(0);
    const report = JSON.parse(remediated.stdout) as { countsByStatus: { removed: number } };
    expect(report.countsByStatus.removed).toBe(0);
  });

  it("Fresh Zaino sync from height 0 catches up to Zebra tip with accurate lag telemetry", async () => {
    const zebraSrv = await startMockZebraServer({ blocks: 3_620_500, headers: 3_620_500 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 0 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      POLL_INTERVAL_MS: "80",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
    });
    activeCleanups.push(() => cockpit.stop());

    const h1 = (await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json()) as {
      indexerLagBlocks: number;
    };
    expect(h1.indexerLagBlocks).toBe(3_620_500);

    zainoSrv.update({ blockHeight: 3_620_450 });
    await new Promise((r) => setTimeout(r, 150));
    const h2 = (await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json()) as {
      indexerLagBlocks: number;
    };
    expect(h2.indexerLagBlocks).toBe(50);

    zainoSrv.update({ blockHeight: 3_620_500 });
    await new Promise((r) => setTimeout(r, 150));
    const h3 = (await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json()) as {
      indexerLagBlocks: number;
    };
    expect(h3.indexerLagBlocks).toBe(0);
  });

  it("Zebra .cookie rotation and Zallet auth recovery without restarting z3-probe", async () => {
    const dir = workspace.createDir();
    const zebraCookiePath = path.join(dir, "zebra.cookie");
    const zalletCookiePath = path.join(dir, "zallet.cookie");
    const zToken1 = "__cookie__:zebraRot1";
    const zToken2 = "__cookie__:zebraRot2";
    const wToken = "__cookie__:zalletRec1";

    writeFileSync(zebraCookiePath, zToken1, "utf8");
    writeFileSync(zalletCookiePath, "__cookie__:badInitial", "utf8");

    const zebraSrv = await startMockZebraServer({
      expectedAuthHeader: `Basic ${Buffer.from(zToken1).toString("base64")}`,
      blocks: 700,
    });
    const zainoSrv = await startMockZainoServer({ blockHeight: 700 });
    const zalletSrv = await startMockZalletServer({
      expectedAuthHeader: `Basic ${Buffer.from(wToken).toString("base64")}`,
      scannedHeight: 700,
    });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      POLL_INTERVAL_MS: "80",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZEBRA_COOKIE_PATH: zebraCookiePath,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
      ZALLET_RPC_URL: zalletSrv.rpcUrl,
      ZALLET_COOKIE_PATH: zalletCookiePath,
    });
    activeCleanups.push(() => cockpit.stop());

    const before = (await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json()) as {
      zebra: { connectivity: string };
      zallet: { connectivity: string };
    };
    expect(before.zebra.connectivity).toBe("online");
    expect(before.zallet.connectivity).toBe("degraded");

    // Rotate Zebra cookie & fix Zallet cookie simultaneously
    writeFileSync(zebraCookiePath, zToken2, "utf8");
    zebraSrv.update({
      expectedAuthHeader: `Basic ${Buffer.from(zToken2).toString("base64")}`,
      blocks: 705,
    });
    writeFileSync(zalletCookiePath, wToken, "utf8");

    await new Promise((r) => setTimeout(r, 200));
    const after = (await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json()) as {
      zebra: { connectivity: string; blocks: number };
      zallet: { connectivity: string; scannedHeight?: number };
    };
    expect(after.zebra.connectivity).toBe("online");
    expect(after.zebra.blocks).toBe(705);
    expect(after.zallet.connectivity).toBe("online");
    expect(after.zallet.scannedHeight).toBe(700);
  });

  it("Support bundle export scrubs live incident errorMessage secrets and all three Z3 TOMLs", async () => {
    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      ZEBRA_RPC_URL: "http://zuser:zebraIncidentSecret@127.0.0.1:1/rpc",
      ZAINO_GRPC_TARGET: "",
      ZALLET_RPC_URL: "http://wuser:zalletIncidentSecret@127.0.0.1:2/rpc",
    });
    activeCleanups.push(() => cockpit.stop());

    await fetch(`${cockpit.baseUrl}/api/v1/health`);

    const bundleRes = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [
          {
            name: "zallet.toml",
            content: readFileSync(
              path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"),
              "utf8",
            ),
          },
          {
            name: "zaino.toml",
            content: readFileSync(
              path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zaino.toml"),
              "utf8",
            ),
          },
          {
            name: "zebrad.toml",
            content: readFileSync(
              path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zebrad.toml"),
              "utf8",
            ),
          },
        ],
        redactNetworkAddresses: true,
      }),
    });
    expect(bundleRes.status).toBe(200);
    const jsonText = await bundleRes.text();
    for (const secret of [
      "zebraIncidentSecret",
      "zalletIncidentSecret",
      "AGE-SECRET-KEY-1EXAMPLE",
      "correct horse battery staple",
      "zip32seedfp1qqqq",
      "198.51.100.24",
      "2001:db8:85a3",
      ".onion",
    ]) {
      expect(jsonText).not.toContain(secret);
    }
    expect(jsonText).toContain("127.0.0.1");
  });

  it("Operator inspects migration catalog via HTTP and audits polyglot application code", async () => {
    const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
    activeCleanups.push(() => cockpit.stop());

    const catRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/catalog?status=moved_zallet`);
    expect(catRes.status).toBe(200);
    const cat = (await catRes.json()) as { rules: Array<{ legacyMethod: string }> };
    expect(cat.rules.some((r) => r.legacyMethod === "z_sendmany")).toBe(true);

    const combinedCode = [
      readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/src/wallet.ts"),
        "utf8",
      ),
      readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/scripts/payout.py"),
        "utf8",
      ),
    ].join("\n");

    const chkRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceText: combinedCode, fileName: "mixed.ts" }),
    });
    expect(chkRes.status).toBe(200);
    const report = (await chkRes.json()) as {
      totalFindings: number;
      hazardCount?: number;
      findings: Array<{ token: string }>;
    };
    expect(report.totalFindings).toBeGreaterThanOrEqual(4);
    expect(report.hazardCount).toBeGreaterThanOrEqual(2);
    expect(report.findings.map((f) => f.token)).not.toContain("z_exportwallet");
  });

  it("Compiled production dist/ build serves offline web UI and runs CLI --smoke-test cleanly", async () => {
    const buildRes = await runCommand("npm", ["run", "build"], { timeoutMs: 35_000 });
    expect(buildRes.exitCode).toBe(0);

    const zebraSrv = await startMockZebraServer({ blocks: 9001 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 9001 });
    const zalletSrv = await startMockZalletServer({ scannedHeight: 9001 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const cockpit = await startCockpitProcess(
      {
        DEMO_MODE: "false",
        ZEBRA_RPC_URL: zebraSrv.rpcUrl,
        ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
        ZALLET_RPC_URL: zalletSrv.rpcUrl,
      },
      { useCompiled: true },
    );
    activeCleanups.push(() => cockpit.stop());

    const uiRes = await fetch(`${cockpit.baseUrl}/`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-security-policy")).toContain("default-src 'self'");

    const dir = workspace.createDir();
    const f = path.join(dir, "clean.sh");
    writeFileSync(f, "zcash-cli getblockchaininfo\n", "utf8");
    const cliRes = await runCli(
      [
        "check",
        f,
        "--format",
        "json",
        "--smoke-test",
        "--zebra-url",
        zebraSrv.rpcUrl,
        "--zaino-target",
        zainoSrv.grpcTarget,
        "--zallet-url",
        zalletSrv.rpcUrl,
      ],
      { useCompiled: true },
    );
    expect(cliRes.exitCode).toBe(0);
  });

  it("Split-network bundle toggle scrubs peers for public forum vs keeps peers for private debug while still scrubbing keys", async () => {
    const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
    const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
    const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
    const sample = readFileSync(
      path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"),
      "utf8",
    );

    const publicSanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
      redactNetworkAddresses: true,
    });
    const privateSanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
      redactNetworkAddresses: false,
    });

    const pubBundle = callMethod<Record<string, unknown>>(
      publicSanitizer,
      "generateSupportBundle",
      store,
      {
        "zallet.toml": sample,
      },
    );
    const privBundle = callMethod<Record<string, unknown>>(
      privateSanitizer,
      "generateSupportBundle",
      store,
      {
        "zallet.toml": sample,
      },
    );

    const pubText = (pubBundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";
    const privText = (privBundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";

    expect(pubText).not.toContain("198.51.100.24");
    expect(pubText).not.toContain(".onion");
    expect(privText).toContain("198.51.100.24");

    // Secrets & keys MUST be redacted in BOTH modes
    for (const out of [pubText, privText]) {
      expect(out).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
      expect(out).not.toContain("correct horse battery staple");
      expect(out).not.toContain("zip32seedfp1");
      expect(out).not.toContain("uview1");
    }
  });

  it("Multi-network (mainnet, testnet, regtest) Zcash key and address corpus scrubbing", async () => {
    const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
    const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
    const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
      redactNetworkAddresses: true,
    });
    const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

    const debugLog = [
      "mainnet_ua=u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "testnet_ua=utest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "regtest_ua=uregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "tex_main=tex1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "tex_test=textest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "sapling_reg=zregtestsapling1qqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "reg_fvk=uviewregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "main_sk=secret-extended-key-main1qqqqqqqqqqqqqqqqqqqqqq",
      "test_sk=secret-extended-key-test1qqqqqqqqqqqqqqqqqqqqqq",
      "reg_sk=secret-extended-key-regtest1qqqqqqqqqqqqqqqqqqqq",
    ].join("\n");

    const bundle = callMethod<Record<string, unknown>>(sanitizer, "generateSupportBundle", store, {
      "multi.log": debugLog,
    });
    const out = (bundle.sanitizedConfigs as Record<string, string>)["multi.log"] ?? "";
    for (const marker of [
      "u1qqq",
      "utest1qqq",
      "uregtest1qqq",
      "tex1qqq",
      "textest1qqq",
      "zregtestsapling1qqq",
      "uviewregtest1qqq",
      "secret-extended-key-main1",
      "secret-extended-key-test1",
      "secret-extended-key-regtest1",
    ]) {
      expect(out).not.toContain(marker);
    }
  });

  it("Static demo build (VITE_STATIC_DEMO=true) bundles local assets without external URLs or sourcemaps", async () => {
    const buildRes = await runCommand("npm", ["run", "build:demo-static"], { timeoutMs: 30_000 });
    expect(buildRes.exitCode).toBe(0);

    const webRoot = path.join(REPO_ROOT, "dist/web");
    expect(existsSync(path.join(webRoot, "index.html"))).toBe(true);
    const assets = readdirSync(path.join(webRoot, "assets"));
    expect(assets.some((f) => f.endsWith(".woff2"))).toBe(true);
    expect(assets.some((f) => f.endsWith(".map"))).toBe(false);

    const html = readFileSync(path.join(webRoot, "index.html"), "utf8").replace(
      /http:\/\/www\.w3\.org\/2000\/svg/g,
      "",
    );
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it("Full release compliance checks (Secrets + Licenses + Typecheck + Core Vitest)", async () => {
    const secrets = await runCommand("bash", ["scripts/check-secrets.sh"]);
    expect(secrets.exitCode).toBe(0);

    const licenses = await runCommand("npm", ["run", "check:licenses"], { timeoutMs: 30_000 });
    expect(licenses.exitCode).toBe(0);

    const typecheck = await runCommand("npm", ["run", "typecheck"], { timeoutMs: 25_000 });
    expect(typecheck.exitCode).toBe(0);

    const unit = await runCommand("npm", ["test"], { timeoutMs: 30_000 });
    expect(unit.exitCode).toBe(0);
  });
});
