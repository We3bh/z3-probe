import { describe, expect, it } from "vitest";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import { ZainoGrpcClient } from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import { Z3Poller } from "../src/server/poller/z3Poller.ts";
import { computeIndexerLag, RingBufferStore } from "../src/server/store/ringBufferStore.ts";
import {
  assertReadOnlyMethod,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
} from "../src/shared/contracts.ts";
import { buildHealthBannerState, summarizeHealthBanner } from "../src/web/App.tsx";

describe("z3-probe core invariants", () => {
  it("blocks wallet-mutating and key-export RPC methods via strict Read-Only allowlist", () => {
    expect(() =>
      assertReadOnlyMethod("getblockchaininfo", READ_ONLY_ZEBRA_METHODS, "Zebra"),
    ).not.toThrow();
    expect(() => assertReadOnlyMethod("z_sendmany", READ_ONLY_ZEBRA_METHODS, "Zebra")).toThrow(
      /SECURITY_READ_ONLY_VIOLATION/,
    );
    expect(() => assertReadOnlyMethod("dumpprivkey", READ_ONLY_ZALLET_METHODS, "Zallet")).toThrow(
      /SECURITY_READ_ONLY_VIOLATION/,
    );
  });

  it("scrubs cookies, rpcpasswords, Zcash viewing keys, and external IPs in BundleSanitizer", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const rawSample = [
      "rpcpassword=superSecretPassword123",
      "cookie=__cookie__:9f8e7d6c5b4a3210abcdef",
      "Authorization: Basic dXNlcjpwYXNz",
      "key=uview1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "peer=198.51.100.42:8233",
      "local=127.0.0.1:8232",
    ].join("\n");

    const store = new RingBufferStore(10);
    const bundle = sanitizer.generateSupportBundle(store, { "zallet.toml": rawSample });
    const cleaned = bundle.sanitizedConfigs["zallet.toml"] ?? "";

    expect(cleaned).not.toContain("superSecretPassword123");
    expect(cleaned).not.toContain("9f8e7d6c5b4a3210abcdef");
    expect(cleaned).not.toContain("dXNlcjpwYXNz");
    expect(cleaned).not.toContain("uview1qqqq");
    expect(cleaned).not.toContain("198.51.100.42");
    expect(cleaned).toContain("127.0.0.1:8232");
    expect(bundle.redactedFieldCount).toBeGreaterThanOrEqual(5);
  });

  it("classifies legacy zcashd RPCs and deprecated /rest/ calls in MigrationAnalyzer", () => {
    const analyzer = new MigrationAnalyzer();
    const legacyScript = `
      zcash-cli getblockchaininfo
      zcash-cli z_getbalance zs1example
      zcash-cli z_sendmany "u1..." '[{"address":"u1...","amount":1.0}]'
      curl http://127.0.0.1:8232/rest/block/000000.json
    `;

    const report = analyzer.analyzeLegacyInput(legacyScript);
    expect(report.countsByStatus.supported_zebra).toBe(1);
    expect(report.countsByStatus.moved_zallet).toBe(1);
    expect(report.countsByStatus.removed).toBe(2);
    expect(report.markdownSummary).toContain("z_sendmany");
  });

  it("stores snapshots in RingBufferStore and runs Z3Poller in DEMO_MODE", async () => {
    const store = new RingBufferStore(4);
    const poller = new Z3Poller({
      zebra: new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" }),
      zaino: new ZainoGrpcClient({ grpcTarget: "", protoPath: "./proto/service.proto" }),
      zallet: new ZalletRpcClient({ rpcUrl: "" }),
      store,
      demoMode: true,
    });

    const snap = await poller.pollOnce();
    expect(snap.demoMode).toBe(true);
    expect(snap.zebra.connectivity).toBe("online");
    expect(snap.zallet.connectivity).toBe("not_configured");
    expect(computeIndexerLag(105, 100)).toBe(5);
    expect(store.size()).toBe(1);
  });

  it("derives offline static-demo and live health banner states cleanly in App.tsx", () => {
    expect(summarizeHealthBanner(null)).toContain("Waiting for initial Z3 telemetry tick");
    expect(buildHealthBannerState(null, false)).toEqual({
      tone: "neutral",
      message: "Waiting for initial Z3 telemetry tick...",
      isStaticDemo: false,
    });
    expect(buildHealthBannerState(null, true)).toEqual({
      tone: "healthy",
      message: "Static Demo Mode (Offline) — Z3 Telemetry & Migration Verifier Ready",
      isStaticDemo: true,
    });
  });
});
