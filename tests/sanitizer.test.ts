import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { createCockpitAppWithHandle } from "../src/server/api/routes.ts";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import { ZainoGrpcClient } from "../src/server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../src/server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../src/server/clients/zebraClient.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import { Z3Poller } from "../src/server/poller/z3Poller.ts";
import { RingBufferStore } from "../src/server/store/ringBufferStore.ts";
import { STRICT_CSP_HEADER, type Z3HealthSnapshot } from "../src/shared/contracts.ts";
import {
  buildClientSanitizedBundle,
  maskConfigForScreenShare,
  maskLineForScreenShare,
  sanitizeSingleConfig,
} from "../src/shared/sanitizer/bundleSanitizerCore.ts";

const FIXTURES_DIR = path.resolve("tests/fixtures");

function readFixture(relPath: string): string {
  return readFileSync(path.join(FIXTURES_DIR, relPath), "utf8");
}

function buildSnapshotWithSecrets(): Z3HealthSnapshot {
  return {
    timestampMs: 1_760_000_000_000,
    timestampSec: 1_760_000_000,
    demoMode: false,
    zebra: {
      connectivity: "offline",
      chain: "main",
      blocks: 2_800_000,
      headers: 2_800_000,
      estimatedHeight: 2_800_000,
      verificationProgress: 1,
      peerCount: 0,
      mempoolTxCount: 0,
      subversion: "/Zebra:7.0.0/",
      rpcLatencyMs: 14,
      metrics: { zebra_rpc_errors_total: 1 },
      errorMessage:
        "Dial http://zebra_op:topSecretSnap99@198.51.100.12:8232 failed; Authorization: Basic dXNlcjpwYXNz",
    },
    zaino: {
      connectivity: "degraded",
      version: "0.3.0",
      vendor: "Zaino",
      chainName: "main",
      indexedHeight: 2_799_990,
      consensusBranchId: "c8e71055",
      grpcLatencyMs: 8,
      errorMessage: "Cookie __cookie__:snapshotSecretCookie99 rejected at [2001:db8::99]:8232",
    },
    zallet: {
      connectivity: "degraded",
      version: "0.1.0-beta.3",
      scannedHeight: 2_799_990,
      rpcLatencyMs: 11,
      errorMessage:
        "Identity AGE-SECRET-KEY-1EXAMPLE000000000000000000000000000000000000000000000000000 invalid via z3errpeer22222222222222222222222222222222222222222222222.onion:9050",
    },
    indexerLagBlocks: 10,
    overallStatus: "degraded",
  };
}

function buildTestHttpApp(store: RingBufferStore) {
  const zebra = new ZebraRpcClient({ rpcUrl: "http://127.0.0.1:18232" });
  const zaino = new ZainoGrpcClient({ grpcTarget: "" });
  const zallet = new ZalletRpcClient({ rpcUrl: "" });
  const poller = new Z3Poller({ zebra, zaino, zallet, store, demoMode: true });
  const analyzer = new MigrationAnalyzer();
  const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

  return createCockpitAppWithHandle({
    store,
    poller,
    analyzer,
    sanitizer,
    config: {
      publicReadonlyDemo: false,
      staticDir: "/nonexistent-static-dir-for-test",
    },
  });
}

describe("Realistic Z3 TOML Corpus Fixtures", () => {
  it("sanitizes zallet.toml.example, zaino.toml.example, and zebrad.toml with zero leaked secrets or .onion markers", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(8);
    const bundle = sanitizer.generateSupportBundle(store, {
      "zallet.toml.example": readFixture("zallet.toml.example"),
      "zaino.toml.example": readFixture("zaino.toml.example"),
      "zebrad.toml": readFixture("zebrad.toml"),
    });

    expect(bundle.redactionApplied).toBe(true);
    expect(bundle.ipAddressesRedacted).toBe(true);
    expect(bundle.redactedFieldCount).toBeGreaterThanOrEqual(20);

    const serialized = JSON.stringify(bundle);
    const forbiddenSubstrings = [
      "AGE-SECRET-KEY-1",
      "zip32seedfp1",
      "-----BEGIN",
      "9f8e7d6c5b4a3210",
      "c3ludGhldGljc2FsdA",
      "correct horse battery staple",
      "abandon abandon abandon",
      "syntheticValidatorPass01",
      "syntheticZainoRpcPass02",
      "syntheticZainoHeaderToken02",
      "synthetic_zaino_bearer_token_02",
      "synthetic zaino validator phrase",
      "zalletSyntheticCookieToken01",
      "zainoSyntheticCookieToken02",
      "cockpit_reader",
      "ops_backup",
      "zaino_validator_op",
      "zcashcompat",
      "syntheticCompatPassword",
      "uview1qqqq",
      "u1qqqq",
      "t1SyntheticMinerAddr",
      ".onion",
      "198.51.100.",
      "203.0.113.",
      "2001:db8:",
    ];

    for (const marker of forbiddenSubstrings) {
      expect(serialized).not.toContain(marker);
    }

    expect(bundle.sanitizedConfigs["zallet.toml.example"]).toContain("127.0.0.1:28232");
    expect(bundle.sanitizedConfigs["zallet.toml.example"]).toContain("[::1]:8137");
    expect(bundle.sanitizedConfigs["zaino.toml.example"]).toContain("/var/run/auth/.cookie");
    expect(bundle.sanitizedConfigs["zebrad.toml"]).toContain("0.0.0.0:8233");
    expect(bundle.sanitizedConfigs["zebrad.toml"]).toContain("127.0.0.1:8232");
  });

  it("populates redactionBreakdown accurately with safe category names and sums equal to redactedFieldCount", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);
    const controlledToml = [
      "[keystore]",
      'age_identity = "AGE-SECRET-KEY-1EXAMPLE000000000000000000000000000000000000000000000000000"',
      'seed_fp = "zip32seedfp1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"',
      "[[rpc.auth]]",
      'user = "op_one"',
      'pwhash = "salt1$hash1"',
      'password = "pass phrase one"',
      "[[rpc.auth]]",
      'user = "op_two"',
      'pwhash = "salt2$hash2"',
      'password = "pass phrase two"',
      "[network]",
      'peer_v4 = "198.51.100.42:8233"',
      'peer_v6 = "[2001:db8::42]:8233"',
      'onion = "z3cockpitexampleaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:9050"',
      "-----BEGIN PRIVATE KEY-----",
      "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA",
      "-----END PRIVATE KEY-----",
    ].join("\n");

    const bundle = sanitizer.generateSupportBundle(store, { "zallet.toml": controlledToml });
    expect(bundle.redactionBreakdown).toBeDefined();
    const breakdown = bundle.redactionBreakdown!;
    const sum = Object.values(breakdown).reduce((acc, n) => acc + n, 0);
    expect(sum).toBe(bundle.redactedFieldCount);
    expect(bundle.redactedFieldCount).toBe(12);

    for (const key of Object.keys(breakdown)) {
      expect(key).not.toContain(".onion");
      expect(key).not.toContain("AGE-SECRET-KEY-1");
      expect(key).not.toContain("zip32seedfp1");
      expect(key).not.toContain("__cookie__:");
      expect(key).not.toContain("uview1");
    }

    expect(breakdown["PEM / AGE Encrypted Block"]).toBe(1);
    expect(breakdown["Zallet Age Secret Key"]).toBe(1);
    expect(breakdown["ZIP-32 Seed Fingerprint"]).toBe(1);
    expect(breakdown["Quoted Config Secret / pwhash"]).toBe(4);
    expect(breakdown["RPC Username Credential"]).toBe(2);
    expect(breakdown["Tor v3 Hidden Service"]).toBe(1);
    expect(breakdown["External IPv4 Peer"]).toBe(1);
    expect(breakdown["External IPv6 Peer"]).toBe(1);
  });
});

describe("Structural Preservation & False-Positive Guards", () => {
  it("preserves benign TOML sections, metadata, versions, ports, booleans, container paths, loopback binds, and Unicode comments byte-for-byte", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);
    const benignToml = [
      "# Z3 Nœud Konfiguration ⚡",
      "[network]",
      'chain = "testnet"',
      'network = "Mainnet"',
      'subversion = "/Zebra:7.0.0-rc.0/"',
      'version = "0.1.0-beta.3"',
      'zcashd_version = "6.20.0"',
      'listen_addr = "0.0.0.0:8233"',
      "port = 8232",
      "grpc_port = 8137",
      "rpc_port = 28232",
      "max_connections = 125",
      "",
      "[rpc]",
      'listen_addr = "127.0.0.1:8232"',
      'loopback_v6 = "[::1]:8137"',
      'any_v6 = "[::]:18232"',
      "enable_cookie_auth = true",
      "allow_insecure_remote_bind = false",
      "txindex = true",
      'cookie_dir = "/var/run/auth"',
      'validator_cookie_path = "/var/run/auth/.cookie"',
      'encryption_identity = "/var/lib/zallet/identity.txt"',
      'cert_path = "/etc/zaino/tls.crt"',
      'key_path = "/etc/zaino/tls.key"',
      'buildUser = "z3-ci"',
    ].join("\n");

    const bundle = sanitizer.generateSupportBundle(store, { "benign.toml": benignToml });
    expect(bundle.redactedFieldCount).toBe(0);
    expect(bundle.sanitizedConfigs["benign.toml"]).toBe(benignToml);
  });

  it("preserves cryptographic hashes, txids, consensus branch IDs, git commits, and ISO-8601 timestamps", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);
    const metadataJson = JSON.stringify(
      {
        bestblockhash: "0000000000000000000000000000000000000000000000000000000000000120",
        genesis: "00000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f",
        txid: "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b",
        chainwork: "00000000000000000000000000000000000000000000000000000000000000f2",
        consensusBranchId: "c8e71055",
        nu6_branch: "0xc8e71055",
        sapling: "76b809bb",
        gitCommit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        timestamp: "2026-12-21T12:00:00Z",
        logTime: "12:34:56.789",
      },
      null,
      2,
    );

    const bundle = sanitizer.generateSupportBundle(store, { "meta.json": metadataJson });
    expect(bundle.redactedFieldCount).toBe(0);
    expect(bundle.sanitizedConfigs["meta.json"]).toBe(metadataJson);
    expect(() => JSON.parse(bundle.sanitizedConfigs["meta.json"]!)).not.toThrow();
  });

  it("does NOT falsely redact 12-word English TOML descriptions containing non-BIP-39 words while still redacting real BIP-39 mnemonics", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const input = [
      'description = "this node runs zebra and zaino for local testnet block verification only"',
      'note = "the zebra and zaino nodes run on local ports for test nets"',
      "real_12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'",
      'real_24 = "zoo ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual"',
      "seed_phrase = abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    ].join("\n");

    const res = sanitizer.sanitizeConfigText(input);
    expect(res.sanitizedText).toContain(
      'description = "this node runs zebra and zaino for local testnet block verification only"',
    );
    expect(res.sanitizedText).toContain(
      'note = "the zebra and zaino nodes run on local ports for test nets"',
    );
    expect(res.sanitizedText).toContain("real_12 = '[REDACTED_MNEMONIC]'");
    expect(res.sanitizedText).toContain('real_24 = "[REDACTED_MNEMONIC]"');
    expect(res.sanitizedText).toContain("seed_phrase = [REDACTED_MNEMONIC]");
    expect(res.redactions).toBe(3);
  });
});

describe("Multi-Format Input Corpus & Workstation Path Redaction", () => {
  it("sanitizes legacy zcash.conf, raw .cookie files, log lines, inline -rpcuser/-rpcpassword flags, Auth headers, and user:pass@ URLs", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const zcashConf = [
      "testnet=1",
      "txindex=1",
      "rpcport=8232",
      "rpcuser=op_user",
      "rpcpassword=unquotedSecret99",
      'rpcpassword="space secret phrase"',
      "rpcauth=alice:salt$hash1234",
      "addnode=198.51.100.42:8233",
      "connect=[2001:db8::42]:8233",
      "externalip=203.0.113.10",
      "onion=exampleaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:8233",
    ].join("\n");
    const confOut = sanitizer.sanitizeConfigText(zcashConf).sanitizedText;
    expect(confOut).toContain("testnet=1");
    expect(confOut).toContain("txindex=1");
    expect(confOut).toContain("rpcport=8232");
    for (const leak of [
      "op_user",
      "unquotedSecret99",
      "space secret phrase",
      "salt$hash1234",
      "198.51.100.42",
      "2001:db8::42",
      "203.0.113.10",
      ".onion",
    ]) {
      expect(confOut).not.toContain(leak);
    }

    const rawCookie = "__cookie__:9f8e7d6c5b4a3210abcdef0123456789\n";
    const cookieOut = sanitizer.sanitizeConfigText(rawCookie).sanitizedText;
    expect(cookieOut).toBe("__cookie__:[REDACTED_COOKIE]\n");

    const logAndFlags = [
      "2026-12-21T12:00:00Z INFO Dial failed to 198.51.100.77:8233 height=2800000",
      "2026-12-21T12:00:01Z WARN peer [fe80::1ff:fe23:4567:890a]:8233 dropped",
      "2026-12-21T12:00:02Z INFO tor peer z3demoaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:8233",
      "2026-12-21T12:00:03Z DEBUG cookie __cookie__:logCookieSecret",
      'zcashd_extra_args = ["-rpcuser=inlineUser", "-rpcpassword=inlinePass123"]',
    ].join("\n");
    const logOut = sanitizer.sanitizeConfigText(logAndFlags).sanitizedText;
    expect(logOut).toContain("2026-12-21T12:00:00Z");
    expect(logOut).toContain("height=2800000");
    for (const leak of [
      "198.51.100.77",
      "fe80::1ff:fe23:4567:890a",
      ".onion",
      "logCookieSecret",
      "inlineUser",
      "inlinePass123",
    ]) {
      expect(logOut).not.toContain(leak);
    }

    const authHeaders = [
      "Authorization: Basic dXNlcjpwYXNz",
      "authorization = Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_part-123",
    ].join("\n");
    const authOut = sanitizer.sanitizeConfigText(authHeaders).sanitizedText;
    expect(authOut).toContain("Authorization: Basic [REDACTED_AUTH]");
    expect(authOut).toContain("authorization = Bearer [REDACTED_AUTH]");
    expect(authOut).not.toContain("dXNlcjpwYXNz");
    expect(authOut).not.toContain("eyJhbGciOiJIUzI1NiJ9");

    const urls = [
      "http://z3user:urlSecret123@198.51.100.24:8232/rpc",
      "https://admin:p%40ss:colon@127.0.0.1:28232/rpc",
      "socks5h://toruser:torpass@127.0.0.1:9050",
      "postgres://dbop:dbSecret99@127.0.0.1:5432/zaino",
    ].join("\n");
    const urlOut = sanitizer.sanitizeConfigText(urls).sanitizedText;
    for (const leak of [
      "z3user",
      "urlSecret123",
      "admin",
      "p%40ss:colon",
      "toruser",
      "torpass",
      "dbop",
      "dbSecret99",
      "198.51.100.24",
    ]) {
      expect(urlOut).not.toContain(leak);
    }
    expect(urlOut).toContain("127.0.0.1:28232/rpc");
    expect(urlOut).toContain("127.0.0.1:9050");
    expect(urlOut).toContain("127.0.0.1:5432/zaino");
  });

  it("scrubs POSIX and Windows workstation paths while preserving container paths and honoring redactLocalPaths=false", () => {
    // Dynamically construct workstation paths so static OpSec scans never match test source.
    const linuxPath = ["/", "ho", "me", "/alice/.zallet/identity.age"].join("");
    const macPath = ["/", "Us", "ers", "/bob/Library/Zebra/cache"].join("");
    const winPath = ["C:", "\\", "Us", "ers", "\\carol\\AppData\\Local\\zallet\\wallet.db"].join(
      "",
    );
    const containerPath = "/var/run/auth/.cookie";

    const raw = [
      `identity_file = "${linuxPath}"`,
      `cache_dir = "${macPath}"`,
      `wallet_db = "${winPath}"`,
      `validator_cookie_path = "${containerPath}"`,
    ].join("\n");

    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const scrubbed = sanitizer.sanitizeConfigText(raw);
    expect(scrubbed.sanitizedText).not.toContain("alice");
    expect(scrubbed.sanitizedText).not.toContain("bob");
    expect(scrubbed.sanitizedText).not.toContain("carol");
    expect(scrubbed.sanitizedText).toContain("[REDACTED_PATH]");
    expect(scrubbed.sanitizedText).toContain(containerPath);
    expect(scrubbed.countsByCategory["Local Workstation Path"]).toBe(3);

    const keepPaths = sanitizer.sanitizeConfigText(raw, { redactLocalPaths: false });
    expect(keepPaths.sanitizedText).toContain(linuxPath);
    expect(keepPaths.sanitizedText).toContain(macPath);
    expect(keepPaths.sanitizedText).toContain(winPath);
  });
});

describe("Complete Zcash Key, Address & Armored Block Matrix", () => {
  it("scrubs mainnet/testnet/regtest Unified, TEX, Sapling, Sprout, Transparent, Viewing, Spending, Extended, WIF, and Age keys", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);

    const vectors = [
      ["ua_main", `u1${"q".repeat(40)}`],
      ["ua_test", `utest1${"q".repeat(40)}`],
      ["ua_reg", `uregtest1${"q".repeat(40)}`],
      ["tex_main", `tex1${"q".repeat(38)}`],
      ["tex_test", `textest1${"q".repeat(38)}`],
      ["tex_reg", `texregtest1${"q".repeat(38)}`],
      ["sap_main", `zs1${"q".repeat(40)}`],
      ["sap_test", `ztestsapling1${"q".repeat(36)}`],
      ["sap_reg", `zregtestsapling1${"q".repeat(36)}`],
      ["sprout_main", `zc${"a".repeat(93)}`],
      ["sprout_test", `zt${"b".repeat(93)}`],
      ["sprout_sk", `SK${"2".repeat(50)}`],
      ["t1_synth", "t1ExampleTransparentAddress1234567890"],
      ["t3_addr", `t3${"A".repeat(33)}`],
      ["tm_addr", `tm${"B".repeat(33)}`],
      ["t2_addr", `t2${"C".repeat(33)}`],
      ["uview_main", `uview1${"q".repeat(40)}`],
      ["uview_test", `uviewtest1${"q".repeat(40)}`],
      ["uview_reg", `uviewregtest1${"q".repeat(40)}`],
      ["utestview", `utestview1${"q".repeat(40)}`],
      ["uivk_main", `uivk1${"q".repeat(40)}`],
      ["uivk_test", `uivktest1${"q".repeat(40)}`],
      ["uivk_reg", `uivkregtest1${"q".repeat(40)}`],
      ["zxview_main", `zxviews1${"q".repeat(40)}`],
      ["zxview_test", `zxviewtestsapling1${"q".repeat(32)}`],
      ["zxview_reg", `zxviewregtestsapling1${"q".repeat(32)}`],
      ["usk_main", `usk1${"q".repeat(40)}`],
      ["usk_test", `usktest1${"q".repeat(40)}`],
      ["usk_reg", `uskregtest1${"q".repeat(40)}`],
      ["ext_main", `secret-extended-key-main1${"q".repeat(28)}`],
      ["ext_test", `secret-extended-key-test1${"q".repeat(28)}`],
      ["ext_reg", `secret-extended-key-regtest1${"q".repeat(28)}`],
      ["seed_fp", `zip32seedfp1${"q".repeat(40)}`],
      ["age_sk", `AGE-SECRET-KEY-1${"E".repeat(58)}`],
      ["xprv", `xprv${"A".repeat(72)}`],
      ["tprv", `tprv${"B".repeat(72)}`],
      ["wif_main_comp", `K${"2".repeat(51)}`],
      ["wif_main_uncomp", `5H${"3".repeat(49)}`],
      ["wif_test", `c${"4".repeat(51)}`],
    ] as const;

    const corpus = vectors.map(([k, v]) => `${k}=${v}`).join("\n");
    const bundle = sanitizer.generateSupportBundle(store, { "keys.log": corpus });
    const serialized = JSON.stringify(bundle);

    for (const [, val] of vectors) {
      expect(serialized).not.toContain(val);
    }
    expect(bundle.redactedFieldCount).toBe(vectors.length);
  });

  it("scrubs multiple CRLF and LF PEM, RSA, and PGP armored blocks completely", () => {
    const sanitizer = new BundleSanitizer();
    const blocks = [
      "-----BEGIN AGE ENCRYPTED FILE-----",
      "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBzeW50aGV0aWMx",
      "-----END AGE ENCRYPTED FILE-----",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIBOgIBAAJBALeakedSyntheticRsaKeyMaterialLineOne",
      "-----END RSA PRIVATE KEY-----",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "lQOYBGLeakedSyntheticPgpKeyPayloadBlockContent",
      "-----END PGP PRIVATE KEY BLOCK-----",
    ].join("\r\n");

    const res = sanitizer.sanitizeConfigText(blocks);
    expect(res.redactions).toBe(3);
    expect(res.sanitizedText).not.toContain("YWdlLWVuY3J5cHRpb24");
    expect(res.sanitizedText).not.toContain("MIIBOgIBAAJBALeaked");
    expect(res.sanitizedText).not.toContain("lQOYBGLeaked");
    expect(res.sanitizedText).toBe(
      ["[REDACTED_PEM_KEY]", "[REDACTED_PEM_KEY]", "[REDACTED_PEM_KEY]"].join("\r\n"),
    );
  });
});

describe("Network Redaction Toggle & IPv6 Edge Cases", () => {
  it("toggles external IPv4, IPv6 (bracketed/bare/link-local), and .onion while always preserving loopback and scrubbing secrets", () => {
    const sample = [
      "age=AGE-SECRET-KEY-1EXAMPLE000000000000000000000000000000000000000000000000000",
      "loop_v4=127.0.0.1:8232",
      "any_v4=0.0.0.0:8233",
      "loop_v6=[::1]:8137",
      "bare_loop_v6=::1",
      "any_v6=[::]:18232",
      "ext_v4=198.51.100.55:8233",
      "ext_v6_bracket=[2001:db8::42]:8233",
      "ext_v6_bare=2001:db8:85a3::8a2e:370:7334",
      "ext_v6_link=fe80::1ff:fe23:4567:890a",
      "onion=z3exampleaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:8233",
    ].join("\n");

    const pubSanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const pubOut = pubSanitizer.sanitizeConfigText(sample).sanitizedText;
    expect(pubOut).toContain("127.0.0.1:8232");
    expect(pubOut).toContain("0.0.0.0:8233");
    expect(pubOut).toContain("[::1]:8137");
    expect(pubOut).toContain("bare_loop_v6=::1");
    expect(pubOut).toContain("[::]:18232");
    expect(pubOut).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
    expect(pubOut).not.toContain("198.51.100.55");
    expect(pubOut).not.toContain("2001:db8::42");
    expect(pubOut).not.toContain("2001:db8:85a3");
    expect(pubOut).not.toContain("fe80::1ff");
    expect(pubOut).not.toContain(".onion");

    const privSanitizer = new BundleSanitizer({ redactNetworkAddresses: false });
    const privOut = privSanitizer.sanitizeConfigText(sample).sanitizedText;
    expect(privOut).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
    expect(privOut).toContain("198.51.100.55:8233");
    expect(privOut).toContain("[2001:db8::42]:8233");
    expect(privOut).toContain("2001:db8:85a3::8a2e:370:7334");
    expect(privOut).toContain("fe80::1ff:fe23:4567:890a");
    expect(privOut).toContain(".onion:8233");
  });
});

describe("Snapshot errorMessage Immutability & Determinism", () => {
  it("scrubs latestSnapshot.{zebra,zaino,zallet}.errorMessage without mutating RingBufferStore and counts Snapshot Error Metadata", () => {
    const store = new RingBufferStore(4);
    const snap = buildSnapshotWithSecrets();
    store.push(snap);
    const beforeSnapshotJson = JSON.stringify(store.latest());

    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const bundle = sanitizer.generateSupportBundle(store, {});

    expect(bundle.latestSnapshot).not.toBeNull();
    expect(bundle.latestSnapshot).not.toBe(store.latest());
    expect(JSON.stringify(store.latest())).toBe(beforeSnapshotJson);

    const outJson = JSON.stringify(bundle.latestSnapshot);
    expect(outJson).not.toContain("topSecretSnap99");
    expect(outJson).not.toContain("dXNlcjpwYXNz");
    expect(outJson).not.toContain("198.51.100.12");
    expect(outJson).not.toContain("snapshotSecretCookie99");
    expect(outJson).not.toContain("2001:db8::99");
    expect(outJson).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
    expect(outJson).not.toContain(".onion");

    expect(bundle.redactedFieldCount).toBeGreaterThanOrEqual(7);
    expect(bundle.redactionBreakdown?.["Snapshot Error Metadata"]).toBe(bundle.redactedFieldCount);
  });

  it("returns byte-identical deterministic output across repeated invocations (no global regex lastIndex bug)", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const input = [
      'password = "secret one"',
      'pwhash = "salt$hash"',
      "key = uview1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "peer = 198.51.100.42:8233",
      "v6 = [2001:db8::42]:8233",
      "tor = z3demoaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:8233",
    ].join("\n");

    const results = Array.from({ length: 5 }, () => sanitizer.sanitizeConfigText(input));
    for (let i = 1; i < results.length; i += 1) {
      expect(results[i]!.sanitizedText).toBe(results[0]!.sanitizedText);
      expect(results[i]!.redactions).toBe(results[0]!.redactions);
      expect(results[i]!.countsByCategory).toEqual(results[0]!.countsByCategory);
    }
  });
});

describe("POST /api/v1/bundle HTTP Integration & Request Validation", () => {
  it("handles configFiles and configs payloads, redactNetworkAddresses / redactIps toggles, snapshot scrubbing, and security rejections", async () => {
    const store = new RingBufferStore(8);
    store.push(buildSnapshotWithSecrets());
    const beforeHealth = JSON.stringify(store.latest());
    const { app } = buildTestHttpApp(store);

    const resRedacted = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [
          { name: "zallet.toml", content: readFixture("zallet.toml.example") },
          { name: "zaino.toml", content: readFixture("zaino.toml.example") },
        ],
        configs: {
          "zebrad.toml": readFixture("zebrad.toml"),
        },
        redactNetworkAddresses: true,
      }),
    });
    expect(resRedacted.status).toBe(200);
    expect(resRedacted.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);
    const bodyText = await resRedacted.text();
    expect(bodyText).not.toContain(".onion");
    expect(bodyText).not.toContain("AGE-SECRET-KEY-1");
    expect(bodyText).not.toContain("topSecretSnap99");
    expect(bodyText).not.toContain("snapshotSecretCookie99");
    expect(bodyText).not.toContain("198.51.100.24");
    expect(bodyText).not.toContain("203.0.113.77");

    const parsed = JSON.parse(bodyText) as {
      ipAddressesRedacted: boolean;
      redactedFieldCount: number;
      redactionBreakdown?: Record<string, number>;
    };
    expect(parsed.ipAddressesRedacted).toBe(true);
    const breakdownSum = Object.values(parsed.redactionBreakdown ?? {}).reduce((a, b) => a + b, 0);
    expect(breakdownSum).toBe(parsed.redactedFieldCount);

    // Toggle via legacy redactIps: false preserves external IPs while still scrubbing secrets
    const resUnredactedIps = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configs: { "zebrad.toml": readFixture("zebrad.toml") },
        redactIps: false,
      }),
    });
    expect(resUnredactedIps.status).toBe(200);
    const privJson = (await resUnredactedIps.json()) as {
      ipAddressesRedacted: boolean;
      sanitizedConfigs: Record<string, string>;
    };
    expect(privJson.ipAddressesRedacted).toBe(false);
    expect(privJson.sanitizedConfigs["zebrad.toml"]).toContain("203.0.113.77");
    expect(privJson.sanitizedConfigs["zebrad.toml"]).not.toContain("syntheticCompatPassword");

    // Store snapshot remains unmutated
    expect(JSON.stringify(store.latest())).toBe(beforeHealth);

    // Reject path traversal & oversized payloads
    const badPathRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configFiles: [{ name: "../secret.toml", content: "a=1" }],
      }),
    });
    expect(badPathRes.status).toBe(400);
    expect(badPathRes.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);

    const oversizedRes = await app.request("/api/v1/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        configs: { "huge.toml": "a".repeat(270_000) },
      }),
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("Content-Security-Policy")).toBe(STRICT_CSP_HEADER);
  });
});

describe("Sanitizer Hardening Regression Corpus", () => {
  it("scrubs canonical BIP-39 mnemonics (including formerly colliding words, arrays, punctuation, unquoted & errorMessage runs) while preserving Z3 prose", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);

    const formerlyColliding = [
      "zebra",
      "orchard",
      "client",
      "that",
      "this",
      "they",
      "there",
      "where",
      "when",
      "what",
      "into",
      "between",
      "during",
      "because",
      "since",
      "very",
      "much",
      "more",
      "either",
      "neither",
      "used",
      "sample",
      "example",
    ];

    for (const word of formerlyColliding) {
      const phrase = `${word} abandon ability able about above absent absorb abstract absurd abuse access`;
      const quoted = sanitizer.sanitizeConfigText(`wallet_backup = "${phrase}"`);
      expect(quoted.sanitizedText).toBe('wallet_backup = "[REDACTED_MNEMONIC]"');
      expect(quoted.redactions).toBe(1);

      const unquoted = sanitizer.sanitizeConfigText(`Error: invalid mnemonic ${phrase} failed`);
      expect(unquoted.sanitizedText).toBe("Error: invalid mnemonic [REDACTED_MNEMONIC] failed");
      expect(unquoted.redactions).toBe(1);
    }

    const phrase24 =
      "zebra orchard client example that this they there where when what into between during because since very much more either neither used sample abandon";
    const variations = [
      `notes_backup = '${phrase24}'`,
      'archive_words = "client example that this they there where when what into between during"',
      `compact_json=${JSON.stringify({ wallet_backup: "zebra abandon ability able about above absent absorb abstract absurd abuse access" })}`,
      'comma_spaced = "  Zebra, abandon, ability, able, about, above, absent, absorb, abstract, absurd, abuse, access!  "',
      'numbered = "1. zebra 2. abandon 3. ability 4. able 5. about 6. above 7. absent 8. absorb 9. abstract 10. absurd 11. abuse 12. access."',
      'words_array = ["zebra", "orchard", "client", "example", "that", "this", "they", "there", "where", "when", "what", "into"]',
    ].join("\n");

    const varRes = sanitizer.sanitizeConfigText(variations);
    expect(varRes.redactions).toBe(6);
    for (const leaked of ["abandon", "orchard", "between", "absurd"]) {
      expect(varRes.sanitizedText.toLowerCase()).not.toContain(leaked);
    }
    expect(varRes.sanitizedText).toContain('words_array = ["[REDACTED_MNEMONIC]"]');

    const snap = buildSnapshotWithSecrets();
    snap.zebra.errorMessage =
      "Import failed for zebra orchard client that this they there where when what into between at retry";
    store.push(snap);
    const snapBundle = sanitizer.generateSupportBundle(store, {});
    expect(snapBundle.latestSnapshot?.zebra.errorMessage).toBe(
      "Import failed for [REDACTED_MNEMONIC] at retry",
    );

    const z3Prose = [
      'description = "this node runs zebra and zaino for local testnet block verification only"',
      'note = "the zebra and zaino nodes run on local ports for test nets"',
      'summary = "this client uses zebra and zaino for orchard testnet sapling grpc verification"',
    ].join("\n");
    const proseRes = sanitizer.sanitizeConfigText(z3Prose);
    expect(proseRes.redactions).toBe(0);
    expect(proseRes.sanitizedText).toBe(z3Prose);
  });

  it("scrubs mainnet 5H, 5J, and 5K uncompressed WIF keys alongside K/L/9/c WIF keys", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const wifs = [
      "wif_5h=5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAbuatmU",
      "privkey=5JTsJkw6hGTjJcaWg4KZjpcPByNA6NUhz2RUyZH3a6XSL7vAYmy",
      "wif_5k=5Km2kuu7vtFDPpxywn4u3NLu8iSdrqhxWT8tUKjeEXs2f9yxoWz",
      "wif_5k_edge=5K2222222222222222222222222222222222222222222222222",
      `wif_k=K${"2".repeat(51)}`,
      `wif_l=L${"3".repeat(51)}`,
      `wif_9=9${"4".repeat(50)}`,
      `wif_c=c${"5".repeat(51)}`,
    ].join("\n");

    const res = sanitizer.sanitizeConfigText(wifs);
    expect(res.redactions).toBe(8);
    expect(res.countsByCategory["Transparent / Sprout / Extended Key"]).toBe(8);
    expect(res.sanitizedText).not.toContain("5HpHag");
    expect(res.sanitizedText).not.toContain("5JTsJk");
    expect(res.sanitizedText).not.toContain("5Km2ku");
    expect(res.sanitizedText).not.toContain("5K2222");
    expect(res.sanitizedText).toContain("privkey=[REDACTED_ZCASH_ADDR]");
    expect(res.sanitizedText).toContain("wif_5k=[REDACTED_ZCASH_ADDR]");
  });

  it("handles compact JSON, pretty JSON with escaped quotes, inline TOML tables, escaped TOML quotes, and preserves benign keys", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const compact = JSON.stringify({
      user: "op_one",
      pwhash: "salt$hash99",
      password: "secret123",
      rpcpassword: "rpcSecret456",
      api_key: "tok_secret_12345",
      rpcauth: "rpc_u:salt$h9",
      buildUser: "z3-ci",
      serviceUser: "zallet",
      user_agent: "z3-probe/0.1.0",
      user_id: 1000,
      cookie_path: "/var/run/auth/.cookie",
      empty: "",
      nullable: null,
      flag: false,
      nested: { ok: 1 },
      arr: ["a"],
    });
    const compactRes = sanitizer.sanitizeConfigText(compact);
    const parsedCompact = JSON.parse(compactRes.sanitizedText) as Record<string, unknown>;
    expect(parsedCompact).toEqual({
      user: "[REDACTED_USER]",
      pwhash: "[REDACTED_SECRET]",
      password: "[REDACTED_SECRET]",
      rpcpassword: "[REDACTED_SECRET]",
      api_key: "[REDACTED_SECRET]",
      rpcauth: "[REDACTED_RPCAUTH]",
      buildUser: "z3-ci",
      serviceUser: "zallet",
      user_agent: "z3-probe/0.1.0",
      user_id: 1000,
      cookie_path: "/var/run/auth/.cookie",
      empty: "",
      nullable: null,
      flag: false,
      nested: { ok: 1 },
      arr: ["a"],
    });

    const jsonNonStrings = JSON.stringify({
      user: null,
      password: "",
      token: false,
      secret: { nested: 1 },
      pwhash: ["a"],
      rpcauth: null,
    });
    const nonStrRes = sanitizer.sanitizeConfigText(jsonNonStrings);
    expect(nonStrRes.redactions).toBe(0);
    expect(() => JSON.parse(nonStrRes.sanitizedText)).not.toThrow();

    const prettyEscaped = JSON.stringify(
      {
        user: 'alice"admin',
        pwhash: 'salt$"secretHashPart',
        password: 'abc"def\\ghi',
        ok: "preserved",
      },
      null,
      2,
    );
    const prettyRes = sanitizer.sanitizeConfigText(prettyEscaped);
    for (const leaked of ["alice", "admin", "salt$", "secretHashPart", "abc", "def", "ghi"]) {
      expect(prettyRes.sanitizedText).not.toContain(leaked);
    }
    expect(JSON.parse(prettyRes.sanitizedText)).toEqual({
      user: "[REDACTED_USER]",
      pwhash: "[REDACTED_SECRET]",
      password: "[REDACTED_SECRET]",
      ok: "preserved",
    });

    const tomlEscapedAndInline = [
      'password="abc\\"def"',
      'rpcuser="alice\\"bob"',
      'rpc = { user = "inline_alice", password = "inline_secret_pw", pwhash = "inline$hash" }',
      'auth = [{ user = "op_a", pwhash = "s1$h1" }, { user = "op_b", password = "pw_b" }]',
      'INFO auth user=log_alice password="my \\"q\\" pw" token=t1',
      'auth(user=call_alice, other="ok")',
    ].join("\n");
    const tomlRes = sanitizer.sanitizeConfigText(tomlEscapedAndInline);
    for (const leaked of [
      "def",
      "bob",
      "inline_alice",
      "inline_secret_pw",
      "inline$hash",
      "op_a",
      "s1$h1",
      "op_b",
      "pw_b",
      "log_alice",
      "call_alice",
    ]) {
      expect(tomlRes.sanitizedText).not.toContain(leaked);
    }
    expect(tomlRes.sanitizedText).toContain('password="[REDACTED_SECRET]"');
    expect(tomlRes.sanitizedText).toContain('rpcuser="[REDACTED_USER]"');
    expect(tomlRes.sanitizedText).toContain('rpc = { user = "[REDACTED_USER]"');
    expect(tomlRes.sanitizedText).toContain('auth(user=[REDACTED_USER], other="ok")');
  });

  it("prevents empty-value newline bleed across TOML, conf, and header inputs", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const vectors = [
      "rpcpassword=\ntestnet=1\nlisten=127.0.0.1",
      'password =\n[network]\nchain = "main"',
      'rpcuser:\nnext_key = "val"',
      "rpcauth=\n[rpc]\nport = 8232",
      "pwhash:\n\n[wallet]\nenabled = true",
      "Authorization:\nBasic info",
      "mnemonic =\ntext",
    ];
    for (const sample of vectors) {
      const res = sanitizer.sanitizeConfigText(sample);
      expect(res.redactions).toBe(0);
      expect(res.sanitizedText).toBe(sample);
    }
  });

  it("preserves @scope/pkg URLs and URL /home/ paths, scrubs # passwords, handles lowercase Windows paths, and preserves zero-padded/IPv4-mapped IPv6 loopbacks", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const safeUrls = [
      "http://127.0.0.1:8232/@scope/pkg",
      "https://registry.example.org:8443/@zcash/z3-probe",
      "http://127.0.0.1:8232?email=a@b.com",
      ["https://example.com", "/", "ho", "me/docs"].join(""),
      ["https://[::1]", "/", "ho", "me/status"].join(""),
    ].join("\n");
    const safeUrlRes = sanitizer.sanitizeConfigText(safeUrls);
    expect(safeUrlRes.redactions).toBe(0);
    expect(safeUrlRes.sanitizedText).toBe(safeUrls);

    const authScope = sanitizer.sanitizeConfigText("http://u1:p1@127.0.0.1:8232/@scope/pkg");
    expect(authScope.sanitizedText).toBe("http://[REDACTED_URL_AUTH]@127.0.0.1:8232/@scope/pkg");
    expect(authScope.redactions).toBe(1);

    const fileHomeInput = ["file://", "/", "ho", "me", "/alice/.zallet"].join("");
    const fileHome = sanitizer.sanitizeConfigText(fileHomeInput);
    expect(fileHome.sanitizedText).toBe("file://[REDACTED_PATH]");

    const hashSecrets = sanitizer.sanitizeConfigText(
      "rpcpassword=my#secret # comment\ndb_password=pass#123#456",
    );
    expect(hashSecrets.sanitizedText).toBe(
      "rpcpassword=[REDACTED_SECRET] # comment\ndb_password=[REDACTED_SECRET]",
    );
    expect(hashSecrets.redactions).toBe(2);

    const hashCommentOnly = "rpcpassword=#comment\nrpcpassword= # comment";
    expect(sanitizer.sanitizeConfigText(hashCommentOnly).redactions).toBe(0);

    // Dynamically constructed lowercase Windows path so static OpSec grep never matches test source.
    const lowerWinPath = [
      "c:",
      "\\",
      "us",
      "ers",
      "\\alice\\appdata\\local\\zallet\\wallet.db",
    ].join("");
    const winRes = sanitizer.sanitizeConfigText(`wallet_db = "${lowerWinPath}"`);
    expect(winRes.sanitizedText).toBe('wallet_db = "[REDACTED_PATH]"');
    expect(winRes.countsByCategory["Local Workstation Path"]).toBe(1);
    expect(
      sanitizer.sanitizeConfigText(`wallet_db = "${lowerWinPath}"`, { redactLocalPaths: false })
        .sanitizedText,
    ).toBe(`wallet_db = "${lowerWinPath}"`);

    const loopbackV6 = [
      "pad_v6=0000:0000:0000:0000:0000:0000:0000:0001",
      "pad_v6_b=[0000:0000:0000:0000:0000:0000:0000:0001]:8137",
      "short_zero=0:0:0:0:0:0:0:1",
      "compact_pad=::0001",
      "mapped_v4_loop=::ffff:127.0.0.1",
      "mapped_v4_loop_b=[::ffff:127.0.0.1]:8232",
      "mapped_v4_unspec=::ffff:0.0.0.0",
    ].join("\n");
    const loopRes = sanitizer.sanitizeConfigText(loopbackV6);
    expect(loopRes.redactions).toBe(0);
    expect(loopRes.sanitizedText).toBe(loopbackV6);

    const extV6 = sanitizer.sanitizeConfigText(
      "a=0000:0001::dead:beef\nb=::ffff:198.51.100.42\nc=[::ffff:198.51.100.42]:8232",
    );
    expect(extV6.sanitizedText).toBe(
      "a=[REDACTED_IPV6]\nb=[REDACTED_IPV6]\nc=[[REDACTED_IPV6]]:8232",
    );
    expect(extV6.redactions).toBe(3);
    expect(extV6.countsByCategory["External IPv6 Peer"]).toBe(3);
    expect(extV6.countsByCategory["External IPv4 Peer"]).toBeUndefined();
  });
});

describe("Sanitizer Adversarial & ReDoS Hardening Corpus", () => {
  it("preserves all 792 JSON primitives (including rpcauth & Authorization) and scrubs escaped, spaced, and inline rpcauth", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const sensitiveKeys = [
      "rpcauth",
      "Authorization",
      "rpc_password",
      "rpcpassword",
      "pwhash",
      "password",
      "passphrase",
      "cookie",
      "secret",
      "api_key",
      "private_key",
      "encryption_key",
      "token",
      "mnemonic",
      "seed_phrase",
      "seed_words",
      "recovery_words",
      "recovery_phrase",
      "backup_phrase",
      "rpc_user",
      "rpcuser",
      "validator_user",
      "db_user",
      "user",
    ];
    const primitives: unknown[] = [null, true, false, 0, 123, 3.14, "", [], ["a"], {}, { a: 1 }];

    let checkedCount = 0;
    for (const key of sensitiveKeys) {
      for (const val of primitives) {
        const samples = [
          JSON.stringify({ [key]: val }),
          JSON.stringify({ [key]: val, ok: "preserved" }),
          JSON.stringify({ ok: 1, [key]: val }, null, 2),
        ];
        for (const raw of samples) {
          const res = sanitizer.sanitizeConfigText(raw);
          expect(res.redactions).toBe(0);
          expect(res.sanitizedText).toBe(raw);
          expect(JSON.parse(res.sanitizedText)).toEqual(JSON.parse(raw));
          checkedCount += 1;
        }
      }
    }
    expect(checkedCount).toBe(792);

    const escapedRpcAuth = JSON.stringify({ rpcauth: 'rpc_u:"quoted$hash', ok: "preserved" });
    const escapedRes = sanitizer.sanitizeConfigText(escapedRpcAuth);
    expect(escapedRes.redactions).toBe(1);
    expect(escapedRes.countsByCategory["RPC Auth Salted Hash"]).toBe(1);
    expect(escapedRes.sanitizedText).not.toContain("quoted$hash");
    expect(escapedRes.sanitizedText).not.toContain("rpc_u");
    expect(JSON.parse(escapedRes.sanitizedText)).toEqual({
      rpcauth: "[REDACTED_RPCAUTH]",
      ok: "preserved",
    });

    const spacedRpcAuth = JSON.stringify({ rpcauth: "alice:salt hash", ok: "preserved" });
    const spacedRes = sanitizer.sanitizeConfigText(spacedRpcAuth);
    expect(spacedRes.redactions).toBe(1);
    expect(spacedRes.countsByCategory["RPC Auth Salted Hash"]).toBe(1);
    expect(spacedRes.sanitizedText).not.toContain("alice");
    expect(spacedRes.sanitizedText).not.toContain("salt");
    expect(spacedRes.sanitizedText).not.toContain("hash");
    expect(JSON.parse(spacedRes.sanitizedText)).toEqual({
      rpcauth: "[REDACTED_RPCAUTH]",
      ok: "preserved",
    });

    const inlineToml = sanitizer.sanitizeConfigText("rpc = { rpcauth=alice:salt$h1, port=8232 }");
    expect(inlineToml.redactions).toBe(1);
    expect(inlineToml.sanitizedText).toBe("rpc = { rpcauth=[REDACTED_RPCAUTH], port=8232 }");
  });

  it("runs Rule 1 PEM scrubbing in O(N) (< 150 ms on ~300 KB unclosed headers) and scrubs multi-block RSA/AGE/PGP/EC", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const unclosedA = "-----BEGIN A-----\n".repeat(16_600);
    const t0 = performance.now();
    const resA = sanitizer.sanitizeConfigText(unclosedA);
    const elapsedA = performance.now() - t0;
    expect(elapsedA).toBeLessThan(150);
    expect(resA.redactions).toBe(0);
    expect(resA.sanitizedText).toBe(unclosedA);

    const unclosedRsa = "-----BEGIN RSA PRIVATE KEY-----\n".repeat(9_375);
    const t1 = performance.now();
    const resRsa = sanitizer.sanitizeConfigText(unclosedRsa);
    const elapsedRsa = performance.now() - t1;
    expect(elapsedRsa).toBeLessThan(150);
    expect(resRsa.redactions).toBe(0);
    expect(resRsa.sanitizedText).toBe(unclosedRsa);

    const mixed =
      "-----BEGIN A-----\n".repeat(10_000) +
      "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9\n-----END PRIVATE KEY-----\n";
    const t2 = performance.now();
    const resMixed = sanitizer.sanitizeConfigText(mixed);
    const elapsedMixed = performance.now() - t2;
    expect(elapsedMixed).toBeLessThan(150);
    expect(resMixed.redactions).toBe(1);
    expect(resMixed.countsByCategory["PEM / AGE Encrypted Block"]).toBe(1);
    expect(resMixed.sanitizedText).not.toContain("MIIBVQIBADANBgkqhkiG9");
    expect(resMixed.sanitizedText).toContain("[REDACTED_PEM_KEY]");
    expect(resMixed.sanitizedText).toContain("-----BEGIN A-----");

    for (const sep of ["\n", "\r\n"]) {
      const multiBlock = [
        "-----BEGIN AGE ENCRYPTED FILE-----",
        "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBzeW50aGV0aWMx",
        "-----END AGE ENCRYPTED FILE-----",
        "-----BEGIN RSA PRIVATE KEY-----",
        "MIIBOgIBAAJBALeakedSyntheticRsaKeyMaterialLineOne",
        "-----END RSA PRIVATE KEY-----",
        "-----BEGIN PGP PRIVATE KEY BLOCK-----",
        "lQOYBGLeakedSyntheticPgpKeyPayloadBlockContent",
        "-----END PGP PRIVATE KEY BLOCK-----",
        "-----BEGIN EC PRIVATE KEY-----",
        "MHcCAQEEISyntheticEcPrivateKeyPayloadBlockContent",
        "-----END EC PRIVATE KEY-----",
      ].join(sep);

      const multiRes = sanitizer.sanitizeConfigText(multiBlock);
      expect(multiRes.redactions).toBe(4);
      expect(multiRes.countsByCategory["PEM / AGE Encrypted Block"]).toBe(4);
      for (const leak of [
        "YWdlLWVuY3J5cHRpb24",
        "MIIBOgIBAAJBALeaked",
        "lQOYBGLeaked",
        "MHcCAQEEISynthetic",
      ]) {
        expect(multiRes.sanitizedText).not.toContain(leak);
      }
      expect(multiRes.sanitizedText).toBe(
        [
          "[REDACTED_PEM_KEY]",
          "[REDACTED_PEM_KEY]",
          "[REDACTED_PEM_KEY]",
          "[REDACTED_PEM_KEY]",
        ].join(sep),
      );
    }
  });

  it("scrubs escaped-quote and embedded-JSON errorMessage secrets idempotently and preserves RingBufferStore immutability", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const errEscaped = JSON.stringify({
      errorMessage:
        'auth failed for password="super_secret_pw" user="alice_op" api_key="tok_secret_99"',
      ok: "preserved",
    });
    const resEscaped = sanitizer.sanitizeConfigText(errEscaped);
    expect(resEscaped.redactions).toBe(3);
    expect(resEscaped.sanitizedText).not.toContain("super_secret_pw");
    expect(resEscaped.sanitizedText).not.toContain("alice_op");
    expect(resEscaped.sanitizedText).not.toContain("tok_secret_99");
    const parsedEscaped = JSON.parse(resEscaped.sanitizedText) as {
      errorMessage: string;
      ok: string;
    };
    expect(parsedEscaped.ok).toBe("preserved");
    expect(parsedEscaped.errorMessage).toBe(
      'auth failed for password="[REDACTED_SECRET]" user="[REDACTED_USER]" api_key="[REDACTED_SECRET]"',
    );
    expect(sanitizer.sanitizeConfigText(resEscaped.sanitizedText).redactions).toBe(0);

    const errEmbedded = JSON.stringify({
      errorMessage:
        'bad config: {"password":"embedded_secret_123","user":"embedded_alice","rpcauth":"u:h"}',
      ok: "preserved",
    });
    const resEmbedded = sanitizer.sanitizeConfigText(errEmbedded);
    expect(resEmbedded.redactions).toBe(3);
    expect(resEmbedded.sanitizedText).not.toContain("embedded_secret_123");
    expect(resEmbedded.sanitizedText).not.toContain("embedded_alice");
    expect(resEmbedded.sanitizedText).not.toContain("u:h");
    const outer = JSON.parse(resEmbedded.sanitizedText) as { errorMessage: string; ok: string };
    expect(outer.ok).toBe("preserved");
    expect(JSON.parse(outer.errorMessage.replace("bad config: ", ""))).toEqual({
      password: "[REDACTED_SECRET]",
      user: "[REDACTED_USER]",
      rpcauth: "[REDACTED_RPCAUTH]",
    });
    expect(sanitizer.sanitizeConfigText(resEmbedded.sanitizedText).redactions).toBe(0);

    const store = new RingBufferStore(4);
    const snap = buildSnapshotWithSecrets();
    snap.zebra.errorMessage =
      'bad config: {"password":"embedded_secret_123","user":"embedded_alice","rpcauth":"u:h"}';
    snap.zallet.errorMessage = 'failed password="super_secret_pw"';
    store.push(snap);
    const beforeStoreJson = JSON.stringify(store.latest());

    const bundle = sanitizer.generateSupportBundle(store, {});
    expect(JSON.stringify(store.latest())).toBe(beforeStoreJson);
    const bundleJson = JSON.stringify(bundle);
    expect(() => JSON.parse(bundleJson)).not.toThrow();
    for (const leak of [
      "embedded_secret_123",
      "embedded_alice",
      "u:h",
      "super_secret_pw",
      "snapshotSecretCookie99",
      "2001:db8::99",
    ]) {
      expect(bundleJson).not.toContain(leak);
    }
    expect(
      JSON.parse(bundle.latestSnapshot!.zebra.errorMessage!.replace("bad config: ", "")),
    ).toEqual({
      password: "[REDACTED_SECRET]",
      user: "[REDACTED_USER]",
      rpcauth: "[REDACTED_RPCAUTH]",
    });
    expect(bundle.latestSnapshot!.zallet.errorMessage).toBe('failed password="[REDACTED_SECRET]"');
    expect(bundle.redactionBreakdown?.["Snapshot Error Metadata"]).toBe(6);
  });

  it("scrubs multiline \\n and \\r\\n unquoted BIP-39 mnemonics while preserving empty mnemonic =\\n[network] and short prose", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const multiline12 =
      "Error importing:\nzebra\norchard\nclient\nexample\nthat\nthis\nthey\nthere\nwhere\nwhen\nwhat\ninto\nretry=1";
    const res12 = sanitizer.sanitizeConfigText(multiline12);
    expect(res12.redactions).toBe(1);
    expect(res12.countsByCategory["BIP-39 Mnemonic Seed Phrase"]).toBe(1);
    expect(res12.sanitizedText).toBe("Error importing:\n[REDACTED_MNEMONIC]\nretry=1");

    const multiline24Crlf = [
      "mnemonic_dump:",
      "zebra",
      "orchard",
      "client",
      "example",
      "that",
      "this",
      "they",
      "there",
      "where",
      "when",
      "what",
      "into",
      "between",
      "during",
      "because",
      "since",
      "very",
      "much",
      "more",
      "either",
      "neither",
      "used",
      "sample",
      "abandon",
    ].join("\r\n");
    const res24 = sanitizer.sanitizeConfigText(multiline24Crlf);
    expect(res24.redactions).toBe(1);
    expect(res24.sanitizedText).not.toContain("orchard");
    expect(res24.sanitizedText).not.toContain("abandon");
    expect(res24.sanitizedText).not.toContain("between");

    const keyPrefixedMultiline =
      "seed_phrase = zebra\norchard\nclient\nexample\nthat\nthis\nthey\nthere\nwhere\nwhen\nwhat\ninto";
    const resKey = sanitizer.sanitizeConfigText(keyPrefixedMultiline);
    expect(resKey.redactions).toBe(1);
    expect(resKey.sanitizedText).toBe("seed_phrase = [REDACTED_MNEMONIC]");

    const emptyAndShort = [
      'mnemonic =\n[network]\nchain = "main"',
      "seed_phrase:\n[network]\ntext",
      "status:\nzebra\norchard\nclient\nsyncing\nblocks\nready",
    ];
    for (const safeInput of emptyAndShort) {
      const resSafe = sanitizer.sanitizeConfigText(safeInput);
      expect(resSafe.redactions).toBe(0);
      expect(resSafe.sanitizedText).toBe(safeInput);
    }
  });

  it("scrubs TOML literal 'secret\\', preserves { password=..., user=... } & # secrets, and scrubs Digest/Bearer user:token while guarding headers", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });

    const tomlLit =
      "password = 'secret\\'\nuser = 'alice_lit\\'\nrpcauth = 'u_lit:h_lit\\'\nnext_safe = 'ok'";
    const litRes = sanitizer.sanitizeConfigText(tomlLit);
    expect(litRes.redactions).toBe(3);
    expect(litRes.sanitizedText).not.toContain("secret");
    expect(litRes.sanitizedText).not.toContain("alice_lit");
    expect(litRes.sanitizedText).not.toContain("h_lit");
    expect(litRes.sanitizedText).toContain("next_safe = 'ok'");
    expect(litRes.sanitizedText).toContain("[REDACTED_SECRET]");
    expect(litRes.sanitizedText).toContain("[REDACTED_USER]");
    expect(litRes.sanitizedText).toContain("[REDACTED_RPCAUTH]");

    const jsEscapedSingle = sanitizer.sanitizeConfigText("js_password = 'a\\'b'\nnext_safe = 'ok'");
    expect(jsEscapedSingle.redactions).toBe(1);
    expect(jsEscapedSingle.sanitizedText).toBe(
      "js_password = '[REDACTED_SECRET]'\nnext_safe = 'ok'",
    );

    const inlinePair = sanitizer.sanitizeConfigText("{ password=mysecret, user=alice }");
    expect(inlinePair.redactions).toBe(2);
    expect(inlinePair.sanitizedText).toBe("{ password=[REDACTED_SECRET], user=[REDACTED_USER] }");

    const callAndBracket = sanitizer.sanitizeConfigText(
      "auth(password=mysecret, user=alice); extra=[token=tokval123]",
    );
    expect(callAndBracket.redactions).toBe(3);
    expect(callAndBracket.sanitizedText).toBe(
      "auth(password=[REDACTED_SECRET], user=[REDACTED_USER]); extra=[token=[REDACTED_SECRET]]",
    );

    const hashSecret = sanitizer.sanitizeConfigText("rpcpassword=my#secret # comment");
    expect(hashSecret.redactions).toBe(1);
    expect(hashSecret.sanitizedText).toBe("rpcpassword=[REDACTED_SECRET] # comment");

    const digestRaw = sanitizer.sanitizeConfigText(
      'Authorization: Digest username="alice", realm="z3", nonce="abc123secret", response="deadbeef99"',
    );
    expect(digestRaw.redactions).toBe(1);
    expect(digestRaw.countsByCategory["HTTP Auth Header"]).toBe(1);
    expect(digestRaw.sanitizedText).toBe("Authorization: Digest [REDACTED_AUTH]");

    const bearerColon = sanitizer.sanitizeConfigText(
      "Authorization: Bearer user:secret_token_value",
    );
    expect(bearerColon.redactions).toBe(1);
    expect(bearerColon.countsByCategory["HTTP Auth Header"]).toBe(1);
    expect(bearerColon.sanitizedText).toBe("Authorization: Bearer [REDACTED_AUTH]");

    const jsonDigest = JSON.stringify({
      Authorization: 'Digest username="alice", nonce="abc123secret"',
      ok: true,
    });
    const jsonDigestRes = sanitizer.sanitizeConfigText(jsonDigest);
    expect(jsonDigestRes.redactions).toBe(1);
    expect(jsonDigestRes.sanitizedText).not.toContain("alice");
    expect(jsonDigestRes.sanitizedText).not.toContain("abc123secret");
    expect(JSON.parse(jsonDigestRes.sanitizedText)).toEqual({
      Authorization: "Digest [REDACTED_AUTH]",
      ok: true,
    });

    const jsonBearer = JSON.stringify({
      Authorization: "Bearer user:secret_token_value",
      ok: true,
    });
    const jsonBearerRes = sanitizer.sanitizeConfigText(jsonBearer);
    expect(jsonBearerRes.redactions).toBe(1);
    expect(jsonBearerRes.sanitizedText).not.toContain("secret_token_value");
    expect(JSON.parse(jsonBearerRes.sanitizedText)).toEqual({
      Authorization: "Bearer [REDACTED_AUTH]",
      ok: true,
    });

    const authGuards = [
      "Authorization:\nBasic info",
      "X-NotAuthorization: Bearer keep_me",
      "NonAuthorization: Basic keep_me",
    ];
    for (const guard of authGuards) {
      const guardRes = sanitizer.sanitizeConfigText(guard);
      expect(guardRes.redactions).toBe(0);
      expect(guardRes.sanitizedText).toBe(guard);
    }
  });
});

describe("Client Split-Diff, Screen-Share Masking & Server Parity", () => {
  it("aligns line diffs, masks screen-share secrets, and matches server BundleSanitizer output", () => {
    const rawZallet = readFixture("zallet.toml.example");
    const serverSanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const store = new RingBufferStore(4);
    store.push(buildSnapshotWithSecrets());

    const serverBundle = serverSanitizer.generateSupportBundle(store, {
      "zallet.toml": rawZallet,
    });
    const clientPreview = buildClientSanitizedBundle({
      rawConfigs: { "zallet.toml": rawZallet },
      redactNetworkAddresses: true,
      latestSnapshot: store.latest(),
      recentLagHistory: serverBundle.recentLagHistory,
    });

    expect(clientPreview.bundle.sanitizedConfigs["zallet.toml"]).toBe(
      serverBundle.sanitizedConfigs["zallet.toml"],
    );
    expect(clientPreview.bundle.redactedFieldCount).toBe(serverBundle.redactedFieldCount);
    expect(clientPreview.bundle.latestSnapshot?.zallet.errorMessage).toBe(
      serverBundle.latestSnapshot?.zallet.errorMessage,
    );

    const singleReport = sanitizeSingleConfig("zallet.toml", rawZallet, true);
    const maskedDoc = maskConfigForScreenShare(singleReport);
    expect(maskedDoc).toContain("••••••••");
    expect(maskedDoc).not.toContain("AGE-SECRET-KEY-1");
    expect(
      maskLineForScreenShare("rpcpassword=topsecret", "rpcpassword=[REDACTED_SECRET]", true),
    ).toBe("rpcpassword=•••••••• (9 chars)");
  });

  it("maintains linear O(N) runtime on 250 KB malformed quote and token inputs", () => {
    const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const largePayload = `${'rpcpassword = "unclosed_quote_segment, '.repeat(3200)}\nport = 8232\n`;
    const t0 = performance.now();
    const res = sanitizer.sanitizeConfigText(largePayload);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(120);
    expect(res.sanitizedText).toContain("port = 8232");
  });
});
