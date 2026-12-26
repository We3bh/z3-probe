export type ConfigTabId = "zebrad.toml" | "zaino.toml" | "zallet.toml" | "zcash.conf";

export const CONFIG_TAB_IDS: readonly ConfigTabId[] = [
  "zebrad.toml",
  "zaino.toml",
  "zallet.toml",
  "zcash.conf",
];

export function buildSyntheticSampleConfigs(): Record<ConfigTabId, string> {
  const sampleCookie = "__cookie__:a1b2c3d4e5f6synthetic987654";
  const sampleOnion = `${"z3demopeer234567".repeat(3)}abcdefgh.onion:8137`;

  return {
    "zebrad.toml": `# Zebra validator node configuration
[network]
network = "Testnet"
listen_addr = "0.0.0.0:18233"
initial_testnet_peers = ["198.51.100.42:18233", "[2001:db8:85a3::8a2e:370:7334]:18233"]

[rpc]
listen_addr = "127.0.0.1:18232"
enable_cookie_auth = true
# Active cookie sample: ${sampleCookie}

[metrics]
endpoint_addr = "127.0.0.1:9999"`,
    "zaino.toml": `# Zaino ZIP-307 indexer configuration (zainod generate-config layout)
backend = "fetch"
network = "PubTestnet"

[grpc_settings]
listen_address = "127.0.0.1:8137"

[validator_settings]
validator_jsonrpc_listen_address = "127.0.0.1:18232"
validator_cookie_path = "/var/run/auth/.cookie"
# Active cookie sample: ${sampleCookie}

[storage.database]
path = "/app/data"
# External hidden-service upstream: ${sampleOnion}`,
    "zallet.toml": `# Zallet wallet configuration
[consensus]
network = "test"

[keystore]
age_identity = "AGE-SECRET-KEY-1QQQQSYNTHETICSAMPLEKEY9X8W7V6U5T4S3R2"
primary_seed_fp = "zip32seedfp1qqqqsyntheticfingerprint7x6w5v4u3t"

[[rpc.auth]]
user = "cockpit-readonly"
pwhash = "$argon2id$v=19$m=65536,t=3,p=1$synthetic salt with spaces"

[watchonly]
audit_ufvk = "uview1qqqqsyntheticviewingkeydemopayload99887766"`,
    "zcash.conf": `# Legacy zcash.conf migration backup
testnet=1
rpcuser=legacyoperator
rpcpassword="correct horse synthetic battery staple"
addnode=203.0.113.77:18233
-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7synthetic
-----END PRIVATE KEY-----`,
  };
}
