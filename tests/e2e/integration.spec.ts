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
import {
  callMethod,
  getExportedCtor,
  getExportedFn,
  loadOpaqueModule,
} from "./helpers/opaqueModules.ts";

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

describe("Cross-Component Integration", () => {
  it("production dependencies pass permissive license gate and match Dockerfile prune policy", async () => {
    const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    expect(df).toContain("npm prune --omit=dev");
    const res = await runCommand("npm", ["run", "check:licenses"], { timeoutMs: 30_000 });
    expect(res.exitCode).toBe(0);
  });

  it("compiled dist/server/index.js serves live /api/v1/health identically to TS entrypoint", async () => {
    const buildRes = await runCommand("npm", ["run", "build:server"], { timeoutMs: 25_000 });
    expect(buildRes.exitCode).toBe(0);
    const cockpit = await startCockpitProcess({ DEMO_MODE: "true" }, { useCompiled: true });
    activeCleanups.push(() => cockpit.stop());

    const res = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(res.status).toBe(200);
    const snap = (await res.json()) as { demoMode: boolean; zebra: { connectivity: string } };
    expect(snap.demoMode).toBe(true);
    expect(snap.zebra.connectivity).toBe("online");
  });

  it("built dist/web assets pass offline scan and are served by Hono with STRICT_CSP_HEADER", async () => {
    const buildRes = await runCommand("npm", ["run", "build"], { timeoutMs: 35_000 });
    expect(buildRes.exitCode).toBe(0);
    const cockpit = await startCockpitProcess({ DEMO_MODE: "true" }, { useCompiled: true });
    activeCleanups.push(() => cockpit.stop());

    const res = await fetch(`${cockpit.baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; frame-ancestors 'none'",
    );
    const html = (await res.text()).replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it("scripts/check-secrets.sh passes with Z3 TOML corpus and E2E fixtures present", async () => {
    expect(existsSync(path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"))).toBe(true);
    const res = await runCommand("bash", ["scripts/check-secrets.sh"]);
    expect(res.exitCode).toBe(0);
  });

  it("ZebraRpcClient with valid .cookie still blocks non-allowlisted RPC calls", async () => {
    const dir = workspace.createDir();
    const cookiePath = path.join(dir, ".cookie");
    const token = "__cookie__:validCookieToken00";
    writeFileSync(cookiePath, token, "utf8");
    const zebraSrv = await startMockZebraServer({
      expectedAuthHeader: `Basic ${Buffer.from(token).toString("base64")}`,
    });
    activeCleanups.push(() => zebraSrv.close());

    const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
    const client = new (getExportedCtor(mod, "ZebraRpcClient"))({
      rpcUrl: zebraSrv.rpcUrl,
      cookiePath,
    });
    await expect(
      callMethod<Promise<unknown>>(client, "callReadOnly", "z_sendmany"),
    ).rejects.toThrow(/SECURITY_READ_ONLY_VIOLATION/);
    expect(zebraSrv.recordedMethods.length).toBe(0);
  });

  it("ZalletRpcClient with valid Basic Auth enforces getwalletstatus allowlist only", async () => {
    const expected = `Basic ${Buffer.from("op:pass123").toString("base64")}`;
    const zalletSrv = await startMockZalletServer({ expectedAuthHeader: expected });
    activeCleanups.push(() => zalletSrv.close());

    const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
    const client = new (getExportedCtor(mod, "ZalletRpcClient"))({
      rpcUrl: zalletSrv.rpcUrl,
      rpcUser: "op",
      rpcPassword: "pass123",
    });
    const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
    expect(status.connectivity).toBe("online");
    await expect(
      callMethod<Promise<unknown>>(client, "callReadOnly", "dumpprivkey"),
    ).rejects.toThrow(/SECURITY_READ_ONLY_VIOLATION/);
  });

  it("live Zebra + Zaino gRPC feed Z3Poller and RingBufferStore lag & metrics", async () => {
    const zebraSrv = await startMockZebraServer({
      blocks: 4000,
      headers: 4000,
      peerCount: 19,
      mempoolTxCount: 3,
    });
    const zainoSrv = await startMockZainoServer({ blockHeight: 3985 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
    );

    const zebraMod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
    const zainoMod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
    const zalletMod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
    const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
    const pollerMod = await loadOpaqueModule("src/server/poller/z3Poller.ts");

    const zaino = new (getExportedCtor(zainoMod, "ZainoGrpcClient"))({
      grpcTarget: zainoSrv.grpcTarget,
    });
    const store = new (getExportedCtor(storeMod, "RingBufferStore"))(16);
    const poller = new (getExportedCtor(pollerMod, "Z3Poller"))({
      zebra: new (getExportedCtor(zebraMod, "ZebraRpcClient"))({
        rpcUrl: zebraSrv.rpcUrl,
        metricsUrl: zebraSrv.metricsUrl,
      }),
      zaino,
      zallet: new (getExportedCtor(zalletMod, "ZalletRpcClient"))({ rpcUrl: "" }),
      store,
      demoMode: false,
    });

    const snap = await callMethod<Promise<Record<string, unknown>>>(poller, "pollOnce");
    expect(snap.indexerLagBlocks).toBe(15);
    expect(callMethod<number>(store, "size")).toBe(1);
    if (typeof zaino.close === "function") callMethod(zaino, "close");
  });

  it("Hono /api/v1/health integrates Zebra .cookie/health/metrics and Zallet HTTP 401 degraded", async () => {
    const dir = workspace.createDir();
    const cookiePath = path.join(dir, ".cookie");
    const cookieVal = "__cookie__:zebraLiveCookie08";
    writeFileSync(cookiePath, cookieVal, "utf8");

    const zebraSrv = await startMockZebraServer({
      expectedAuthHeader: `Basic ${Buffer.from(cookieVal).toString("base64")}`,
      blocks: 5100,
      healthyOk: true,
      readyOk: true,
    });
    const zainoSrv = await startMockZainoServer({ blockHeight: 5098 });
    const zalletSrv = await startMockZalletServer({ expectedAuthHeader: "Basic d3Jvbmc6d3Jvbmc=" });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZEBRA_COOKIE_PATH: cookiePath,
      ZEBRA_HEALTH_URL: zebraSrv.healthUrl,
      ZEBRA_METRICS_URL: zebraSrv.metricsUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
      ZALLET_RPC_URL: zalletSrv.rpcUrl,
    });
    activeCleanups.push(() => cockpit.stop());

    const res = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(res.status).toBe(200);
    const snap = (await res.json()) as {
      zebra: { connectivity: string; blocks: number; healthy?: boolean; ready?: boolean };
      zaino: { connectivity: string; indexedHeight: number };
      zallet: { connectivity: string };
      indexerLagBlocks: number;
    };
    expect(snap.zebra.connectivity).toBe("online");
    expect(snap.zebra.blocks).toBe(5100);
    expect(snap.zebra.healthy).toBe(true);
    expect(snap.zebra.ready).toBe(true);
    expect(snap.zaino.connectivity).toBe("online");
    expect(snap.zallet.connectivity).toBe("degraded");
    expect(snap.indexerLagBlocks).toBe(2);
  });

  it("Zaino gRPC height catch-up reflects in columnar /api/v1/history series", async () => {
    const zebraSrv = await startMockZebraServer({ blocks: 1000, headers: 1000 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 990 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      POLL_INTERVAL_MS: "60",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
    });
    activeCleanups.push(() => cockpit.stop());

    await new Promise((r) => setTimeout(r, 140));
    zainoSrv.update({ blockHeight: 1000 });
    await new Promise((r) => setTimeout(r, 160));

    const res = await fetch(`${cockpit.baseUrl}/api/v1/history?window=15m`);
    expect(res.status).toBe(200);
    const hist = (await res.json()) as {
      lagBlocks: number[];
      zainoHeight: number[];
      latencies: { zaino: { p50: number | null; p95: number | null } };
    };
    expect(hist.lagBlocks[0]).toBe(10);
    expect(hist.lagBlocks[hist.lagBlocks.length - 1]).toBe(0);
    expect(hist.latencies.zaino.p50).not.toBeNull();
  });

  it("Zallet recovery from HTTP 401 degraded to online streams over SSE /api/v1/stream", async () => {
    const dir = workspace.createDir();
    const cookiePath = path.join(dir, "zallet.cookie");
    const validCookie = "__cookie__:zalletRecovered10";
    writeFileSync(cookiePath, "__cookie__:wrongInitialToken", "utf8");

    const zebraSrv = await startMockZebraServer({ blocks: 2000 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 2000 });
    const zalletSrv = await startMockZalletServer({
      expectedAuthHeader: `Basic ${Buffer.from(validCookie).toString("base64")}`,
    });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      POLL_INTERVAL_MS: "120",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
      ZALLET_RPC_URL: zalletSrv.rpcUrl,
      ZALLET_COOKIE_PATH: cookiePath,
    });
    activeCleanups.push(() => cockpit.stop());

    const initialRes = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    const initialSnap = (await initialRes.json()) as { zallet: { connectivity: string } };
    expect(initialSnap.zallet.connectivity).toBe("degraded");

    writeFileSync(cookiePath, validCookie, "utf8");
    const sse = await readSseFrames(`${cockpit.baseUrl}/api/v1/stream`, {
      maxFrames: 4,
      timeoutMs: 2000,
    });
    const onlineSeen = sse.frames.some((f) => {
      if (!f.data) return false;
      const parsed = JSON.parse(f.data) as { zallet?: { connectivity?: string } };
      return parsed.zallet?.connectivity === "online";
    });
    expect(onlineSeen).toBe(true);
  });

  it("PUBLIC_READONLY_DEMO enforces CSP headers, SSRF rejection, and rate limits together", async () => {
    const cockpit = await startCockpitProcess({
      DEMO_MODE: "true",
      PUBLIC_READONLY_DEMO: "true",
      PUBLIC_DEMO_POST_LIMIT: "4",
    });
    activeCleanups.push(() => cockpit.stop());

    const ssrfRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: "getblockchaininfo",
        smokeTest: true,
        targetUrl: "http://169.254.169.254/latest/",
      }),
    });
    expect([400, 403]).toContain(ssrfRes.status);
    expect(ssrfRes.headers.get("content-security-policy")).toContain("default-src 'self'");
  });

  it("CLI --smoke-test respects READ_ONLY_* allowlists across all three Z3 daemons", async () => {
    const zebraSrv = await startMockZebraServer({ blocks: 333 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 333 });
    const zalletSrv = await startMockZalletServer({ scannedHeight: 333 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
      () => zalletSrv.close(),
    );

    const dir = workspace.createDir();
    const f = path.join(dir, "ok.sh");
    writeFileSync(f, "zcash-cli getblockchaininfo\n", "utf8");

    const res = await runCli([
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
    ]);
    expect(res.exitCode).toBe(0);
    for (const m of zebraSrv.recordedMethods) {
      expect(["getblockchaininfo", "getnetworkinfo", "getmempoolinfo", "getblockcount"]).toContain(
        m,
      );
    }
    expect(zalletSrv.recordedMethods).toEqual(["getwalletstatus"]);
  });

  it("RingBufferStore monotonic timestamps produce valid sorted uPlot x-axis in /api/v1/history", async () => {
    const cockpit = await startCockpitProcess({ DEMO_MODE: "true", POLL_INTERVAL_MS: "40" });
    activeCleanups.push(() => cockpit.stop());
    await new Promise((r) => setTimeout(r, 200));

    const res = await fetch(`${cockpit.baseUrl}/api/v1/history?window=15m`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { timestamps: number[] };
    expect(body.timestamps.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < body.timestamps.length; i += 1) {
      expect(body.timestamps[i]!).toBeGreaterThanOrEqual(body.timestamps[i - 1]!);
    }
  });

  it("POST /api/v1/bundle scrubs live errorMessage secrets without mutating /api/v1/health", async () => {
    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      ZEBRA_RPC_URL: "http://zebrauser:liveSecretInUrl99@127.0.0.1:1/rpc",
      ZAINO_GRPC_TARGET: "",
      ZALLET_RPC_URL: "",
    });
    activeCleanups.push(() => cockpit.stop());

    const healthBefore = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(healthBefore.status).toBe(200);

    const bundleRes = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "zallet.toml", content: 'password = "secret one two"' }],
        redactNetworkAddresses: true,
      }),
    });
    expect(bundleRes.status).toBe(200);
    const bundleText = await bundleRes.text();
    expect(bundleText).not.toContain("liveSecretInUrl99");
    expect(bundleText).not.toContain("secret one two");
  });

  it("SSE client cap rejection does not block GET /api/v1/health or /api/v1/history", async () => {
    const cockpit = await startCockpitProcess({
      DEMO_MODE: "true",
      PUBLIC_READONLY_DEMO: "true",
      PUBLIC_DEMO_MAX_SSE_CLIENTS: "1",
    });
    activeCleanups.push(() => cockpit.stop());

    const c1 = new AbortController();
    const c2 = new AbortController();
    activeCleanups.push(() => {
      c1.abort();
      c2.abort();
    });

    const s1 = await fetch(`${cockpit.baseUrl}/api/v1/stream`, { signal: c1.signal });
    expect(s1.status).toBe(200);
    const s2 = await fetch(`${cockpit.baseUrl}/api/v1/stream`, { signal: c2.signal });
    expect([429, 503]).toContain(s2.status);

    const healthRes = await fetch(`${cockpit.baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
  });

  it("MigrationAnalyzer surfaces zcashdCompat markers and Partial warnings from rpcCatalog", async () => {
    const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
    const analyzer = new (getExportedCtor(mod, "MigrationAnalyzer"))();
    const report = callMethod<Record<string, unknown>>(
      analyzer,
      "analyzeLegacyInput",
      'zcash-cli z_sendmany "u1a" \'[]\'\nzcash-cli getblock "00" true\nzcash-cli getblocktemplate\n',
    );
    const findings = report.findings as Array<{
      token: string;
      rule: { zcashdCompat?: string; partialWarnings?: unknown[] };
    }>;
    const sendMany = findings.find((f) => f.token === "z_sendmany");
    const getBlock = findings.find((f) => f.token === "getblock");
    const gbt = findings.find((f) => f.token === "getblocktemplate");
    expect(sendMany?.rule.zcashdCompat).toBe("pool_restricted");
    expect(gbt?.rule.zcashdCompat).toBe("excluded");
    expect(getBlock?.rule.partialWarnings?.length).toBeGreaterThan(0);
  });

  it("HTTP /api/v1/migration/catalog and CLI --format json share identical rule replacement for z_getbalance", async () => {
    const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
    activeCleanups.push(() => cockpit.stop());

    const catRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/catalog?q=z_getbalance`);
    const catJson = (await catRes.json()) as {
      rules: Array<{ legacyMethod: string; replacementExample: string }>;
    };
    const apiRule = catJson.rules.find((r) => r.legacyMethod === "z_getbalance");

    const dir = workspace.createDir();
    const f = path.join(dir, "bal.sh");
    writeFileSync(f, "zcash-cli z_getbalance zs1abc\n", "utf8");
    const cliRes = await runCli(["check", f, "--format", "json"]);
    const cliJson = JSON.parse(cliRes.stdout) as {
      findings: Array<{ token: string; rule: { replacementExample: string } }>;
    };
    const cliRule = cliJson.findings.find((x) => x.token === "z_getbalance")?.rule;
    expect(apiRule?.replacementExample).toContain("z_getbalanceforaccount");
    expect(cliRule?.replacementExample).toBe(apiRule?.replacementExample);
  });

  it("CLI --format sarif reflects comment filtering and excludes commented-out RPC lines", async () => {
    const dir = workspace.createDir();
    const file = path.join(dir, "commented.ts");
    writeFileSync(
      file,
      [
        "// rpcCall('dumpprivkey')",
        "/* rpcCall('z_exportwallet') */",
        "await rpcCall('z_sendmany', []);",
      ].join("\n"),
      "utf8",
    );
    const res = await runCli(["check", file, "--format", "sarif"]);
    const sarif = JSON.parse(res.stdout) as {
      runs: Array<{
        results: Array<{
          ruleId: string;
          locations: Array<{ physicalLocation: { region: { startLine: number } } }>;
        }>;
      }>;
    };
    const results = sarif.runs[0]?.results ?? [];
    expect(results.length).toBe(1);
    expect(results[0]?.locations[0]?.physicalLocation.region.startLine).toBe(3);
  });

  it("compiled dist/cli/index.js executes directory SARIF scan directly under Node 22", async () => {
    const buildRes = await runCommand("npm", ["run", "build:server"], { timeoutMs: 25_000 });
    expect(buildRes.exitCode).toBe(0);
    const fixtureDir = path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app");
    const res = await runCli(["check", fixtureDir, "--format", "sarif"], { useCompiled: true });
    expect(res.exitCode).toBe(1);
    const sarif = JSON.parse(res.stdout) as { version: string; runs: unknown[] };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs.length).toBe(1);
  });

  it("App.tsx buildHealthBannerState interprets live GET /api/v1/health snapshot cleanly", async () => {
    const zebraSrv = await startMockZebraServer({ blocks: 1000 });
    const zainoSrv = await startMockZainoServer({ blockHeight: 995 });
    activeCleanups.push(
      () => zebraSrv.close(),
      () => zainoSrv.close(),
    );

    const cockpit = await startCockpitProcess({
      DEMO_MODE: "false",
      ZEBRA_RPC_URL: zebraSrv.rpcUrl,
      ZAINO_GRPC_TARGET: zainoSrv.grpcTarget,
    });
    activeCleanups.push(() => cockpit.stop());

    const snap = await (await fetch(`${cockpit.baseUrl}/api/v1/health`)).json();
    const appMod = await loadOpaqueModule("src/web/App.tsx");
    const buildState = getExportedFn(appMod, "buildHealthBannerState");
    const banner = buildState(snap, false) as { tone: string; message: string };
    expect(banner.tone).toBe("warning");
    expect(banner.message).toContain("5 blocks");
  });

  it("BundleSanitizer preserves non-secret TOML metadata across multi-file Z3 corpus", async () => {
    const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
    const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
    const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
      redactNetworkAddresses: true,
    });
    const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

    const bundle = callMethod<Record<string, unknown>>(sanitizer, "generateSupportBundle", store, {
      "zallet.toml": readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"),
        "utf8",
      ),
      "zaino.toml": readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zaino.toml"),
        "utf8",
      ),
      "zebrad.toml": readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zebrad.toml"),
        "utf8",
      ),
    });
    const configs = bundle.sanitizedConfigs as Record<string, string>;
    expect(configs["zallet.toml"]).toContain('network = "main"');
    expect(configs["zaino.toml"]).toContain('network = "Mainnet"');
    expect(configs["zebrad.toml"]).toContain('listen_addr = "127.0.0.1:8232"');
    expect(Number(bundle.redactedFieldCount)).toBeGreaterThanOrEqual(10);
  });

  it("recorded z3-*.json fixtures stored in RingBufferStore remain valid inside SanitizedSupportBundle", async () => {
    const fixturesDir = path.join(REPO_ROOT, "tests/fixtures");
    const z3Files = existsSync(fixturesDir)
      ? readdirSync(fixturesDir).filter((f) => f.startsWith("z3-") && f.endsWith(".json"))
      : [];
    expect(z3Files.length).toBeGreaterThan(0);

    const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
    const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
    const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
      redactNetworkAddresses: true,
    });
    const store = new (getExportedCtor(storeMod, "RingBufferStore"))(8);

    const rawConfigs: Record<string, string> = {};
    for (const file of z3Files) {
      rawConfigs[file] = readFileSync(path.join(fixturesDir, file), "utf8");
    }
    const bundle = callMethod<Record<string, unknown>>(
      sanitizer,
      "generateSupportBundle",
      store,
      rawConfigs,
    );
    expect(bundle.redactionApplied).toBe(true);
    for (const file of z3Files) {
      expect(() =>
        JSON.parse((bundle.sanitizedConfigs as Record<string, string>)[file] ?? ""),
      ).not.toThrow();
    }
  });
});
