/**
 * zcashd 6.20.0 to Z3 (Zebra 7.0, Zaino, and Zallet 0.1.0-beta.3) RPC and integration catalog.
 *
 * Covers 135 legacy zcashd JSON-RPCs, 5 new Zebra JSON-RPCs, 14 new Zallet JSON-RPCs,
 * and 9 ZMQ, REST, and notification hook migration rules.
 * Dual-licensed under MIT OR Apache-2.0.
 */
import type {
  MigrationEntryKind,
  MigrationRuleCategory,
  MigrationRuleOwner,
  MigrationRuleStatus,
  ParameterHazard,
  RpcMigrationRule,
  UpstreamMigrationStatus,
  ZcashdCompatSupport,
} from "../contracts.ts";

export type CatalogOrigin = "zcashd_legacy" | "zebra_new" | "zallet_new" | "integration";

export type CatalogCategory =
  | "control"
  | "blockchain"
  | "address_index"
  | "mining"
  | "generating"
  | "network"
  | "rawtransactions"
  | "util"
  | "wallet"
  | "shielded"
  | "disclosure"
  | "hidden"
  | "pczt"
  | "zmq"
  | "rest"
  | "hooks";

export type UpstreamDisposition =
  "Done" | "Partial" | "Stub" | "Replaced" | "Planned" | "Deferred" | "Undecided" | "Retired";

export type SidecarCompatMode = "supported" | "pool_restricted" | "excluded" | "z3_only";

export type SnippetLang = "bash" | "json" | "toml" | "typescript" | "python";

export interface Z3CatalogEntry {
  readonly id: string;
  readonly method: string;
  readonly origin: CatalogOrigin;
  readonly category: CatalogCategory;
  readonly status: MigrationRuleStatus;
  readonly upstreamOwner: "zebra" | "zallet" | "zaino" | "none";
  readonly upstreamStatus: UpstreamDisposition;
  readonly sinceVersion: string;
  readonly isPartial: boolean;
  readonly fieldDiffWarning?: string;
  readonly sidecarMarker: "" | "†" | "*";
  readonly sidecarCompat: SidecarCompatMode;
  readonly summary: string;
  readonly replacementLang: SnippetLang;
  readonly replacementExample: string;
  readonly parameterHazards?: readonly ParameterHazard[];
}

type CompactSpecTuple = readonly [
  method: string,
  kindIdx: number,
  catIdx: number,
  catOverrideIdx: number,
  statusIdx: number,
  ownerIdx: number,
  upStatusIdx: number,
  compatIdx: number,
  summary: string,
  snippetOrCode?: string | number,
];

const ENTRY_KINDS: readonly MigrationEntryKind[] = [
  "legacy_rpc",
  "zebra_new",
  "zallet_new",
  "zmq_topic",
  "rest_endpoint",
  "notify_hook",
];

const RULE_CATEGORIES: readonly MigrationRuleCategory[] = [
  "control",
  "blockchain",
  "addressindex",
  "mining",
  "generating",
  "network",
  "rawtransactions",
  "util",
  "wallet",
  "shielded",
  "disclosure",
  "hidden",
  "zmq",
  "rest",
  "hooks",
];

const CATALOG_CATEGORY_OVERRIDES: readonly (CatalogCategory | undefined)[] = [
  undefined,
  "blockchain",
  "control",
  "pczt",
];

const RULE_STATUSES: readonly MigrationRuleStatus[] = [
  "supported_zebra",
  "moved_zallet",
  "moved_zaino",
  "changed_behavior",
  "removed",
];

const RULE_OWNERS: readonly MigrationRuleOwner[] = ["zebra", "zallet", "zaino", "none"];

const UPSTREAM_STATUSES: readonly UpstreamMigrationStatus[] = [
  "Done",
  "Partial",
  "Stub",
  "Replaced",
  "Planned",
  "Deferred",
  "Undecided",
  "Retired",
  "New",
];

const COMPAT_OVERRIDES: readonly (ZcashdCompatSupport | undefined)[] = [
  undefined,
  "excluded",
  "pool_restricted",
];

const ZALLET_PLANNED_SNIPPET =
  "# Status: Planned on Zallet (:28232)\n# Track release notes or bridge temporarily via zcashd-compat sidecar if supported.";

const ZALLET_UNDECIDED_SNIPPET =
  "# Status: Undecided on Zallet (:28232)\n# Track release notes or bridge temporarily via zcashd-compat sidecar if supported.";

const ZEBRA_P2P_DEFERRED_SNIPPET =
  "# Status: Deferred on Zebra (:8232)\n# Deferred to the Zebra v2 P2P protocol.";

const ZAINO_GRPC_SNIPPET =
  '// Retired on validator node: query Zaino ZIP-307 gRPC (:8137) or Zebra indexer gRPC\nconst info = await zainoClient.invokeReadOnly("GetLightdInfo");\nconst tip = await zainoClient.invokeReadOnly("GetLatestBlock");';

const ZALLET_PCZT_PIPELINE_SNIPPET =
  '# Replaced by Zallet PCZT pipeline (:28232)\nzallet rpc pczt_create \'[{"address":"u1...","amount":"0.1"}]\' 1 "FullPrivacy"\nzallet rpc pczt_prove "<pczt_hex>"\nzallet rpc pczt_sign "<pczt_hex>"\nzallet rpc pczt_extract "<pczt_hex>"';

function zebraJsonRpcSnippet(method: string, paramsJson = "[]"): string {
  return `curl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"${method}","params":${paramsJson}}' \\\n  http://127.0.0.1:8232`;
}

function zalletServedRpcSnippet(method: string): string {
  return `# Served by Zallet JSON-RPC (:28232)\nzallet rpc ${method}`;
}

function zalletNewRpcSnippet(method: string, args = ""): string {
  return `# Zallet JSON-RPC (:28232)\nzallet rpc ${method}${args ? ` ${args}` : ""}`;
}

function retiredNote(note: string): string {
  return `# Retired in Z3 (zcashd EOL)\n${note}`;
}

const SHARED_SNIPPETS: readonly string[] = [
  retiredNote("# Out of scope for a validator node."),
  ZALLET_PCZT_PIPELINE_SNIPPET,
  retiredNote(
    "# Controls zcashd's built-in CPU miner. Mine with `getblocktemplate` and `submitblock`.",
  ),
  retiredNote("# Not planned by Zallet."),
  retiredNote("# Sprout-only."),
  retiredNote(
    "# Sprout migration; Zallet does not support Sprout. May be revisited for a future pool migration.",
  ),
  retiredNote("# Use `z_importkey` per key, or `zallet migrate-zcashd-wallet`."),
  '# Replaced by z_sendfromaccount / z_sendmany on Zallet (:28232)\nzallet rpc z_sendfromaccount "<account_uuid>" \'[{"address":"u1...","amount":"0.25"}]\' 1 null "FullPrivacy"',
  '# Replaced by account-scoped balance RPC on Zallet (:28232)\nzallet rpc z_listaccounts\nzallet rpc z_getbalanceforaccount "<account_uuid>" 1',
  '# Replaced by ZIP-32 / ZIP-316 unified account derivation on Zallet (:28232)\nzallet rpc z_getnewaccount "treasury-acct"\nzallet rpc z_getaddressforaccount "<account_uuid>"',
];

const PARTIAL_WARNINGS_BY_METHOD: Readonly<Record<string, readonly string[]>> = {
  getinfo: [
    "No timeoffset field in Zebra response.",
    "All wallet fields are zcashd-only placeholders/omitted in Zebra; Zallet does not implement getinfo.",
  ],
  stop: [
    "Available on Regtest only in Zebra.",
    'Returns "Zebra server stopping" instead of "Zcash server stopping".',
  ],
  getblock: [
    "verbosity must be numeric 0|1|2|3 (boolean true/false is rejected by Zebra).",
    "Omits authdataroot, chainhistoryroot, chainwork, and anchor.",
    "Adds nTx, nsmValueBalance, and trees.ironwood; verbosity=3 adds prevout and fee.",
  ],
  getblockchaininfo: [
    "Omits softforks; several legacy fields are placeholders.",
    "Adds nsmValueBalance, fdldf in valuePools, and shieldedPoolFreezes.",
    "initial_block_download_complete is true from genesis on Regtest.",
  ],
  getblockheader: ["Omits chainwork.", "Adds blockcommitments field."],
  getdifficulty: [
    "Computed from high 128 bits of expanded target.",
    "Returns an error on an empty chain instead of 1.0.",
  ],
  getmempoolinfo: ["Regtest key is spelled fully_notified (snake_case) instead of fullyNotified."],
  z_gettreestate: [
    "Each pool reports finalState only (no finalRoot or skipHash).",
    "Omits sprout key when Sprout pool is empty.",
    "Adds ironwood tree state.",
  ],
  getaddressbalance: [
    "Accepts post-quantum (PQ) address lookup strings.",
    "Accepts optional chainInfo object to return tip hash and height.",
  ],
  getaddresstxids: [
    "Accepts post-quantum (PQ) address lookup strings.",
    "Accepts optional chainInfo object to return tip hash and height.",
  ],
  getaddressutxos: ["Accepts post-quantum (PQ) address lookup strings."],
  getblocktemplate: [
    "Superset: adds maxtime and submitold fields.",
    "Excluded from zcashd-compat sidecar (-32601 Method not found); call Zebra directly.",
  ],
  getmininginfo: [
    "Omits difficulty, errors, errorstimestamp, genproclimit, localsolps, pooledtx, and generate.",
  ],
  submitblock: [
    'Returns only null, "duplicate", or "rejected" (omits granular BIP-22 reject strings).',
    "Excluded from zcashd-compat sidecar (-32601 Method not found); call Zebra directly.",
  ],
  addnode: [
    "Available on Regtest only in Zebra.",
    'Supports only the "add" command.',
    "Excluded from zcashd-compat sidecar (-32601 Method not found).",
  ],
  getdeprecationinfo: [
    "Returns only end_of_service; omits version, subversion, deprecated_features, and disabled_features.",
  ],
  getnetworkinfo: [
    "Omits warningstimestamp.",
    "localaddresses and warnings arrays are returned empty.",
  ],
  getpeerinfo: ["Returns 10 of 24 zcashd per-peer fields.", "Adds connection_state field."],
  getrawtransaction: [
    "vout omits valueSat; calculate zatoshis from value.",
    "No -spentindex fields (spentTxId, spentIndex, spentHeight).",
    "P2PK outputs have empty addresses array; adds ironwood, pqvin/pqvout, and V7 valuePoolDeltas.",
    "Zallet also serves getrawtransaction but requires blockhash=null.",
  ],
  sendrawtransaction: ["Accepts and ignores allowhighfees (ZIP-317 fee rules enforced)."],
  validateaddress: ["Omits scriptPubKey field.", "Adds isscript boolean field."],
  z_validateaddress: [
    "Emits address_type without deprecated type alias.",
    "Omits Sapling diversifier/diversifiedtransmissionkey and Sprout payingkey/transmissionkey.",
    "ismine is always false on Zebra (check Zallet listaddresses for ownership).",
  ],
  getwalletinfo: [
    "Balance fields are unpopulated placeholders (use z_getbalances / z_getbalanceforaccount).",
    "Only unlocked_until, mnemonic_seedfp (when single seed), and mnemonic_seedfps are populated; remaining fields are placeholders.",
  ],
  listaddresses: [
    "Altered schema: includes derived_transparent, bech32m zip32seedfp1 seedfp, and legacy_address_index.",
  ],
  z_exportviewingkey: [
    "Accepts Unified Addresses and optional ivk boolean (returns uivk...).",
    "Rejects legacy Sprout addresses.",
  ],
  z_getaddressforaccount: [
    "Accepts account UUID string in addition to numeric index and returns account_uuid.",
    "Uses time-based diversifier when transparent receiver is omitted.",
  ],
  z_getnewaccount: ["Requires account_name string parameter and accepts optional bech32m seedfp."],
  z_gettotalbalance: [
    "Deprecated in Zallet; include_watchonly=false is not honored yet; prefer z_getbalanceforaccount.",
  ],
  z_importkey: ["Accepts Sapling extended spending keys only (Sprout keys rejected)."],
  z_importviewingkey: ["Accepts Sapling extended full viewing keys only."],
  z_listaccounts: [
    "Altered schema: includes account_uuid, name, seedfp, legacy_address_index, and optional include_addresses.",
  ],
  z_listunspent: [
    "Field renames: amount -> value (+valueZat), account -> account_uuid, spendable -> is_watch_only.",
    "Removes change field; adds walletInternal.",
    'Now includes transparent UTXOs with pool="transparent".',
  ],
  z_sendmany: [
    "Requires explicit fee=null (ZIP-317 enforced).",
    "Operation result returns txids[] and broadcast flag.",
    "ANY_TADDR requires features.legacy_pool_seed_fingerprint and AllowLinkingAccountAddresses/NoPrivacy.",
    "Sidecar (†) rejects Ironwood always and Orchard from NU6.3 onward (-8 RPC_INVALID_PARAMETER).",
  ],
  z_shieldcoinbase: [
    'Rejects "*" wildcard fromaddress (InvalidParameter); requires explicit t-addr or account UUID.',
    "Requires fee=null and valid privacy_policy.",
    "Sidecar (†) rejects Ironwood always and Orchard from NU6.3 onward.",
  ],
  z_viewtransaction: [
    "Adds status, confirmations, blockhash, accounts, transparent I/O (tIn, tOutPrev, tOut), and walletInternal.",
  ],
  reconsiderblock: ["Returns array of reconsidered block hashes instead of null."],
};

const PARAMETER_HAZARDS_BY_METHOD: Readonly<Record<string, readonly ParameterHazard[]>> = {
  getblock: [
    {
      id: "getblock-boolean-verbosity",
      severity: "error",
      message: "Zebra rejects boolean verbosity (true/false) on getblock.",
      remediation: "Pass numeric verbosity 0, 1, 2, or 3 instead of true/false.",
    },
  ],
  getrawtransaction: [
    {
      id: "getrawtransaction-boolean-verbose",
      severity: "warning",
      message:
        "Use numeric verbose (0 or 1) and avoid reading omitted vout.valueSat or -spentindex fields.",
      remediation: "Pass numeric 0|1 verbosity and compute zatoshi values from vout.value.",
    },
    {
      id: "getrawtransaction-zallet-blockhash",
      severity: "warning",
      message: "Zallet getrawtransaction rejects non-null blockhash parameter.",
      remediation: "Omit blockhash or pass null when targeting Zallet.",
    },
  ],
  sendrawtransaction: [
    {
      id: "sendrawtransaction-allowhighfees",
      severity: "note",
      message: "allowhighfees argument is accepted and ignored by Zebra.",
      remediation: "Omit allowhighfees and ensure transaction satisfies ZIP-317 fees.",
    },
  ],
  z_getbalance: [
    {
      id: "z_getbalance-retired",
      severity: "error",
      message: "z_getbalance is removed in Zallet; imported keys/addresses belong to accounts.",
      remediation: "Migrate to z_getbalanceforaccount or z_getbalances.",
    },
  ],
  z_gettotalbalance: [
    {
      id: "z_gettotalbalance-watchonly",
      severity: "warning",
      message: "include_watchonly=false is not honored in Zallet z_gettotalbalance.",
      remediation: "Migrate to z_getbalanceforaccount or z_getbalances.",
    },
  ],
  z_mergetoaddress: [
    {
      id: "z_mergetoaddress-wildcard",
      severity: "warning",
      message: "ANY_TADDR / ANY_SPROUT selectors are retired or pool-restricted in Z3.",
      remediation: "Select explicit addresses or migrate to z_sendfromaccount.",
    },
  ],
  z_sendmany: [
    {
      id: "z_sendmany-explicit-fee",
      severity: "error",
      message:
        "Zallet rejects non-null explicit numeric fee on z_sendmany (ZIP-317 fees are mandatory).",
      remediation: "Pass null as the 4th fee parameter (or use z_sendfromaccount).",
    },
    {
      id: "z_sendmany-any-taddr",
      severity: "warning",
      message:
        'z_sendmany with "ANY_TADDR" requires features.legacy_pool_seed_fingerprint in zallet.toml and compatible privacy policy.',
      remediation:
        "Configure legacy_pool_seed_fingerprint or send from an explicit account UUID via z_sendfromaccount.",
    },
    {
      id: "z_sendmany-sidecar-pool",
      severity: "warning",
      message: "zcashd-compat sidecar rejects Ironwood always and Orchard from NU6.3 onward.",
      remediation: "Target Zallet (:28232) directly rather than the zcashd-compat sidecar.",
    },
  ],
  z_shieldcoinbase: [
    {
      id: "z_shieldcoinbase-wildcard-star",
      severity: "error",
      message:
        'Wildcard "*" fromaddress is rejected by Zallet on z_shieldcoinbase (InvalidParameter).',
      remediation: "Specify an explicit transparent address or account UUID instead of '*'.",
    },
    {
      id: "z_shieldcoinbase-explicit-fee",
      severity: "error",
      message: "Zallet requires fee=null on z_shieldcoinbase (ZIP-317 enforced).",
      remediation: "Pass null (or omit) for the fee parameter.",
    },
  ],
};

const CATALOG_SPECS: readonly CompactSpecTuple[] = [
  [
    "getexperimentalfeatures",
    0,
    0,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; zcashd experimental feature flags are out of scope for Zebra and Zallet.",
    0,
  ],
  [
    "getinfo",
    0,
    0,
    0,
    3,
    0,
    1,
    0,
    "Partially supported on Zebra (deprecated node summary); omits timeoffset and all wallet fields (Zallet does not expose getinfo).",
  ],
  [
    "getmemoryinfo",
    0,
    0,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; internal allocator statistics are out of scope for the consensus validator RPC.",
    0,
  ],
  [
    "help",
    0,
    0,
    0,
    1,
    1,
    0,
    0,
    "Implemented by Zallet for its own wallet RPCs; Zebra does not serve the legacy help RPC (use rpc.discover).",
  ],
  [
    "setlogfilter",
    0,
    0,
    0,
    3,
    0,
    3,
    0,
    "Replaced by Zebra's tracing HTTP /filter endpoint when compiled with the filter-reload feature.",
    '# Replaced by Zebra tracing reload filter endpoint\ncurl -X POST http://127.0.0.1:3000/filter -d "zebrad=info,zebra_rpc=debug"',
  ],
  [
    "stop",
    0,
    0,
    0,
    3,
    0,
    1,
    0,
    'Regtest-only on Zebra and returns "Zebra server stopping" instead of "Zcash server stopping"; use OS signals in production.',
  ],
  ["getbestblockhash", 0, 1, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "getblock",
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC with numeric verbosity 0, 1, 2, or 3; rejects boolean verbosity and alters several header/tree fields.",
    '# Note: pass numeric verbosity (0, 1, 2, or 3); Zebra rejects boolean true/false\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getblock","params":["0", 1]}\' \\\n  http://127.0.0.1:8232',
  ],
  [
    "getblockchaininfo",
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC (:8232/:18232) with minor schema differences vs zcashd.",
  ],
  ["getblockcount", 0, 1, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "getblockdeltas",
    0,
    1,
    0,
    2,
    2,
    7,
    0,
    "Block-explorer delta index is retired in Zebra; migrate to Zaino gRPC/indexer queries.",
  ],
  ["getblockhash", 0, 1, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "getblockhashes",
    0,
    1,
    0,
    2,
    2,
    7,
    0,
    "Timestamp range block-hash index is retired in Zebra; migrate to Zaino gRPC indexer.",
  ],
  [
    "getblockheader",
    0,
    1,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; omits chainwork and adds blockcommitments.",
  ],
  [
    "getchaintips",
    0,
    1,
    0,
    3,
    0,
    4,
    0,
    "Planned in Zebra; not yet available in Zebra 7.0.0-rc.0.",
    "# Status: Planned on Zebra (:8232)\n# Track release notes or bridge temporarily via zcashd-compat sidecar if supported.",
  ],
  [
    "getdifficulty",
    0,
    1,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC using high-128-bit target math; errors on an empty chain instead of returning 1.0.",
  ],
  [
    "getmempoolinfo",
    0,
    1,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; Regtest response key is snake_case fully_notified instead of camelCase fullyNotified.",
  ],
  ["getrawmempool", 0, 1, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "getspentinfo",
    0,
    1,
    0,
    3,
    0,
    4,
    0,
    "Planned in Zebra using the optional indexer build feature; use Zaino gRPC for outpoint spend lookups today.",
    "# Status: Planned on Zebra (:8232)\n# Will use the spending-transaction index from Zebra's `indexer` build feature.",
  ],
  ["gettxout", 0, 1, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "gettxoutproof",
    0,
    1,
    0,
    3,
    0,
    4,
    0,
    "Planned in Zebra; Merkle block proof generation is not yet available in Zebra 7.0.0-rc.0.",
    "# Status: Planned on Zebra (:8232)\n# Merkle block proof generation is planned for a future Zebra release.",
  ],
  [
    "gettxoutsetinfo",
    0,
    1,
    0,
    2,
    2,
    7,
    0,
    "UTXO set summary RPC is retired in Zebra; query Zaino indexer gRPC or Zebra chain state.",
  ],
  [
    "verifychain",
    0,
    1,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Zebra continuously validates chain state without an on-demand verifychain RPC.",
    0,
  ],
  [
    "verifytxoutproof",
    0,
    1,
    0,
    3,
    0,
    4,
    0,
    "Planned in Zebra; Merkle block proof verification is not yet available in Zebra 7.0.0-rc.0.",
    "# Status: Planned on Zebra (:8232)\n# Merkle block proof verification is planned for a future Zebra release.",
  ],
  [
    "z_getsubtreesbyindex",
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  ],
  [
    "z_gettreestate",
    0,
    1,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; each pool reports finalState only, omits empty sprout, and adds ironwood.",
  ],
  [
    "getaddressbalance",
    0,
    2,
    0,
    0,
    0,
    0,
    0,
    "Supported by Zebra JSON-RPC with superset PQ string support and optional chainInfo object.",
  ],
  [
    "getaddressdeltas",
    0,
    2,
    0,
    2,
    2,
    7,
    0,
    "Retired in Zebra; migrate transparent address delta history queries to Zaino gRPC CompactTxStreamer (:8137).",
  ],
  [
    "getaddressmempool",
    0,
    2,
    0,
    2,
    2,
    7,
    0,
    "Retired in Zebra; migrate mempool address tracking to Zaino gRPC or Zebra indexer MempoolChange stream.",
  ],
  [
    "getaddresstxids",
    0,
    2,
    0,
    0,
    0,
    0,
    0,
    "Supported by Zebra JSON-RPC with superset PQ string support and optional chainInfo object.",
  ],
  [
    "getaddressutxos",
    0,
    2,
    0,
    0,
    0,
    0,
    0,
    "Supported by Zebra JSON-RPC with superset PQ string support.",
  ],
  [
    "getblocksubsidy",
    0,
    3,
    0,
    0,
    0,
    0,
    0,
    "Directly supported by Zebra JSON-RPC; includes FDLDF contributions in lockboxstreams while active.",
  ],
  [
    "getblocktemplate",
    0,
    3,
    0,
    0,
    0,
    0,
    1,
    "Supported directly by Zebra JSON-RPC (adds maxtime, submitold); excluded from zcashd-compat sidecar (-32601).",
  ],
  [
    "getlocalsolps",
    0,
    3,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; built-in CPU mining statistics are out of scope for Zebra.",
    0,
  ],
  [
    "getmininginfo",
    0,
    3,
    0,
    3,
    0,
    1,
    0,
    "Partially supported by Zebra; omits difficulty, errors, errorstimestamp, genproclimit, localsolps, pooledtx, and generate.",
  ],
  [
    "getnetworkhashps",
    0,
    3,
    0,
    0,
    0,
    0,
    0,
    "Supported by Zebra JSON-RPC as a deprecated alias for getnetworksolps.",
  ],
  ["getnetworksolps", 0, 3, 0, 0, 0, 0, 0, "Directly supported by Zebra JSON-RPC (:8232/:18232)."],
  [
    "prioritisetransaction",
    0,
    3,
    0,
    3,
    0,
    4,
    0,
    "Planned in Zebra; transaction fee priority override is not yet implemented.",
    "# Status: Planned on Zebra (:8232)\n# Transaction fee priority override support is planned for a future Zebra release.",
  ],
  [
    "submitblock",
    0,
    3,
    0,
    3,
    0,
    1,
    1,
    "Supported directly by Zebra (returns null, duplicate, or rejected only); excluded from zcashd-compat sidecar (-32601).",
  ],
  [
    "generate",
    0,
    4,
    0,
    0,
    0,
    0,
    1,
    "Regtest-only block generation on Zebra; excluded from zcashd-compat sidecar (-32601); see also generatetoaddress.",
  ],
  [
    "getgenerate",
    0,
    4,
    0,
    4,
    3,
    7,
    1,
    "Retired in Z3 and excluded from zcashd-compat sidecar; CPU miner is removed.",
    2,
  ],
  [
    "setgenerate",
    0,
    4,
    0,
    4,
    3,
    7,
    1,
    "Retired in Z3 and excluded from zcashd-compat sidecar; CPU miner is removed.",
    2,
  ],
  [
    "addnode",
    0,
    5,
    0,
    3,
    0,
    1,
    1,
    'Regtest-only on Zebra and supports only the "add" command; excluded from zcashd-compat sidecar (-32601).',
  ],
  ["clearbanned", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  ["disconnectnode", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  ["getaddednodeinfo", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  [
    "getconnectioncount",
    0,
    5,
    0,
    3,
    0,
    3,
    0,
    "Replaced by the connections field in getnetworkinfo or getinfo.",
    '# Read .result.connections from Zebra getnetworkinfo (:8232)\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getnetworkinfo","params":[]}\' http://127.0.0.1:8232',
  ],
  [
    "getdeprecationinfo",
    0,
    5,
    0,
    3,
    0,
    1,
    0,
    "Partially supported by Zebra; returns only end_of_service and omits version, subversion, and feature lists.",
  ],
  ["getnettotals", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  [
    "getnetworkinfo",
    0,
    5,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; omits warningstimestamp and returns empty localaddresses and warnings arrays.",
  ],
  [
    "getpeerinfo",
    0,
    5,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; returns 10 of 24 zcashd per-peer fields and adds connection_state.",
  ],
  ["listbanned", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  [
    "ping",
    0,
    5,
    0,
    0,
    0,
    2,
    0,
    "Intentional no-op stub on Zebra; Zebra automatically pings connected peers roughly once per minute.",
  ],
  ["setban", 0, 5, 0, 3, 0, 5, 0, "Deferred to Zebra v2 P2P protocol refactor."],
  [
    "createrawtransaction",
    0,
    6,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet PCZT workflow (pczt_create, pczt_prove, pczt_sign, pczt_extract).",
    1,
  ],
  [
    "decoderawtransaction",
    0,
    6,
    0,
    1,
    1,
    0,
    0,
    "Implemented in Zallet (not Zebra); route decoderawtransaction calls to Zallet (:28232).",
  ],
  [
    "decodescript",
    0,
    6,
    0,
    1,
    1,
    0,
    0,
    "Implemented in Zallet; route decodescript calls to Zallet (:28232).",
  ],
  [
    "fundrawtransaction",
    0,
    6,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet PCZT creation/funding pipeline (pczt_create).",
    1,
  ],
  [
    "getrawtransaction",
    0,
    6,
    0,
    0,
    0,
    1,
    0,
    "Supported by Zebra (and Zallet with blockhash=null); omits valueSat and -spentindex fields and adds V7/ironwood fields.",
    '# Note: numeric verbose=1; vout omits valueSat & spentIndex fields\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getrawtransaction","params":["<txid>", 1]}\' \\\n  http://127.0.0.1:8232',
  ],
  [
    "sendrawtransaction",
    0,
    6,
    0,
    0,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC for broadcasting raw transactions; accepts and ignores allowhighfees.",
  ],
  [
    "signrawtransaction",
    0,
    6,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet PCZT signing and extraction (pczt_sign, pczt_extract).",
    1,
  ],
  [
    "createmultisig",
    0,
    7,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; transparent P2SH multisig creation is not yet available in Zallet 0.1.0-beta.3.",
  ],
  [
    "validateaddress",
    0,
    7,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra (and Zallet); omits scriptPubKey and adds isscript.",
  ],
  [
    "verifymessage",
    0,
    7,
    0,
    1,
    1,
    0,
    0,
    "Implemented in Zallet (not Zebra); route verifymessage calls to Zallet (:28232).",
  ],
  [
    "z_validateaddress",
    0,
    7,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra; emits address_type (no type), omits Sapling diversifier/Sprout keys, and sets ismine=false.",
  ],
  [
    "addmultisigaddress",
    0,
    8,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet (blocked on P2SH support in zcash_client_sqlite).",
  ],
  [
    "backupwallet",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired as an RPC; wallet backups are handled via Zallet CLI.",
    "R:# Not planned as a Zallet RPC; may become a Zallet CLI command.",
  ],
  [
    "dumpprivkey",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Legacy key export RPC retired in Z3 and not planned by Zallet.",
    3,
  ],
  [
    "encryptwallet",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced in Zallet; Zallet keystores are always encrypted via age identity.",
    "R:# Key material is always encrypted from wallet setup; use `walletpassphrase`/`walletlock`.",
  ],
  [
    "getbalance",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by account-scoped Zallet RPCs z_getbalanceforaccount and z_getbalances.",
    8,
  ],
  [
    "getnewaddress",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet account creation (z_getnewaccount) and z_getaddressforaccount.",
    9,
  ],
  [
    "getrawchangeaddress",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Zallet derives internal change addresses automatically.",
    "R:# Not needed: Zallet derives change addresses internally.",
  ],
  [
    "getreceivedbyaddress",
    0,
    8,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; use z_listunspent or z_listtransactions for current receipts.",
  ],
  [
    "gettransaction",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet z_viewtransaction.",
    '# Replaced by shielded/transparent wallet view RPC on Zallet (:28232)\nzallet rpc z_viewtransaction "<txid>"',
  ],
  [
    "getunconfirmedbalance",
    0,
    8,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; query z_getbalanceforaccount / z_getbalances with minconf=0.",
  ],
  [
    "getwalletinfo",
    0,
    8,
    0,
    1,
    1,
    1,
    0,
    "Partially supported in Zallet; balance fields are unpopulated placeholders and seed fingerprints use zip32seedfp1 bech32m.",
  ],
  [
    "importaddress",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet `zallet import-address` CLI or `z_importaddress` RPC.",
    "R:# Use the `zallet import-address` CLI command, or `z_importaddress`.",
  ],
  [
    "importprivkey",
    0,
    8,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; transparent WIF import is not yet exposed via JSON-RPC.",
  ],
  [
    "importpubkey",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet z_importaddress RPC.",
    "R:# Use `z_importaddress`.",
  ],
  [
    "importwallet",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by per-key z_importkey or `zallet migrate-zcashd-wallet` CLI.",
    6,
  ],
  [
    "keypoolrefill",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Zallet uses HD ZIP-32 / ZIP-316 derivation with no pre-allocated keypool.",
    "R:# Not needed: Zallet has no key pool.",
  ],
  [
    "listaddresses",
    0,
    8,
    0,
    1,
    1,
    0,
    0,
    "Implemented in Zallet with altered fields (derived_transparent, bech32m zip32seedfp1, legacy_address_index).",
  ],
  ["listaddressgroupings", 0, 8, 0, 4, 3, 7, 0, "Retired in Z3 and not planned by Zallet.", 3],
  ["listlockunspent", 0, 8, 0, 1, 1, 4, 0, "Planned in Zallet with modified semantics."],
  ["listreceivedbyaddress", 0, 8, 0, 1, 1, 4, 0, "Planned in Zallet."],
  ["listsinceblock", 0, 8, 0, 1, 1, 4, 0, "Planned in Zallet."],
  [
    "listtransactions",
    0,
    8,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; available today as account-scoped z_listtransactions.",
    "# Status: Planned on Zallet (:28232)\n# Available today as the account-scoped `z_listtransactions`.",
  ],
  [
    "listunspent",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Subsumed by Zallet z_listunspent, which now returns both shielded notes and transparent UTXOs.",
    "R:# Use `z_listunspent` instead.",
  ],
  ["lockunspent", 0, 8, 0, 1, 1, 4, 0, "Planned in Zallet with modified semantics."],
  ["sendmany", 0, 8, 0, 1, 1, 3, 0, "Replaced by Zallet z_sendmany or z_sendfromaccount.", 7],
  ["sendtoaddress", 0, 8, 0, 1, 1, 3, 0, "Replaced by Zallet z_sendfromaccount or z_sendmany.", 7],
  [
    "settxfee",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; ZIP-317 fee calculation is always enforced by Zallet.",
    "R:# Not needed: ZIP 317 fees are always used.",
  ],
  ["signmessage", 0, 8, 0, 1, 1, 0, 0, "Implemented in Zallet 0.1.0-beta.3."],
  [
    "walletconfirmbackup",
    0,
    8,
    0,
    1,
    1,
    3,
    0,
    "Replaced by `zallet confirm-backup` CLI command.",
    "R:# Internal to zcashd; use the `zallet confirm-backup` command.",
  ],
  [
    "walletlock",
    0,
    8,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232) to re-lock the age-encrypted keystore.",
  ],
  [
    "walletpassphrase",
    0,
    8,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232) to unlock the age-encrypted keystore.",
  ],
  [
    "walletpassphrasechange",
    0,
    8,
    0,
    1,
    1,
    6,
    0,
    "Undecided in Zallet; age keystore identity management currently uses CLI tooling.",
  ],
  ["z_converttex", 0, 9, 0, 0, 0, 0, 0, "Implemented in both Zebra (:8232) and Zallet (:28232)."],
  [
    "z_exportkey",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); supports Sapling extended spending keys only (Sprout retired).",
  ],
  [
    "z_exportviewingkey",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); accepts Unified Addresses, adds optional ivk boolean, and rejects Sprout.",
  ],
  [
    "z_exportwallet",
    0,
    9,
    0,
    1,
    1,
    4,
    0,
    "Planned as ZeWIF export (likely via Zallet CLI).",
    "# Status: Planned on Zallet (:28232)\n# Planned as a ZeWIF export, likely a CLI command.",
  ],
  [
    "z_getaddressforaccount",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); accepts account UUID and returns account_uuid with time-based diversifier when no taddr.",
  ],
  [
    "z_getbalance",
    0,
    9,
    0,
    4,
    1,
    3,
    0,
    "Removed in Zallet. Replace single-address z_getbalance calls with account-based z_getbalanceforaccount (or z_getbalances).",
    '# Served by Zallet JSON-RPC (:28232)\nzallet rpc z_getbalanceforaccount "<account_uuid>" 1',
  ],
  [
    "z_getbalanceforaccount",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Account-based shielded + transparent balance query in Zallet (:28232).",
  ],
  [
    "z_getbalanceforviewingkey",
    0,
    9,
    0,
    1,
    1,
    3,
    0,
    "Replaced by z_getbalanceforaccount in Zallet (imported viewing keys are assigned an account UUID).",
    8,
  ],
  [
    "z_getmigrationstatus",
    0,
    9,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Sprout-to-Sapling automatic migration is retired.",
    5,
  ],
  [
    "z_getnewaccount",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); requires account_name parameter and accepts optional seedfp.",
  ],
  [
    "z_getnewaddress",
    0,
    9,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet z_getnewaccount + z_getaddressforaccount.",
    9,
  ],
  ["z_getnotescount", 0, 9, 0, 1, 1, 0, 0, "Moved to Zallet (:28232)."],
  ["z_getoperationresult", 0, 9, 0, 1, 1, 0, 0, "Moved to Zallet (:28232)."],
  ["z_getoperationstatus", 0, 9, 0, 1, 1, 0, 0, "Moved to Zallet (:28232)."],
  [
    "z_gettotalbalance",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Supported in Zallet (:28232) but deprecated; include_watchonly=false is not honored yet (prefer z_getbalanceforaccount).",
  ],
  [
    "z_importkey",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); supports Sapling extended spending keys only.",
  ],
  [
    "z_importviewingkey",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232); supports Sapling extended full viewing keys only.",
  ],
  [
    "z_importwallet",
    0,
    9,
    0,
    1,
    1,
    3,
    0,
    "Replaced by per-key z_importkey or `zallet migrate-zcashd-wallet` CLI.",
    6,
  ],
  [
    "z_listaccounts",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232) with updated account fields (include_addresses, account_uuid, name, seedfp, legacy_address_index).",
  ],
  [
    "z_listaddresses",
    0,
    9,
    0,
    1,
    1,
    3,
    0,
    "Replaced by Zallet listaddresses RPC.",
    "R:# Use `listaddresses` instead.",
  ],
  ["z_listoperationids", 0, 9, 0, 1, 1, 0, 0, "Moved to Zallet (:28232)."],
  [
    "z_listreceivedbyaddress",
    0,
    9,
    0,
    1,
    1,
    4,
    0,
    "Planned in Zallet; use z_listtransactions or z_listunspent today.",
  ],
  [
    "z_listunifiedreceivers",
    0,
    9,
    0,
    0,
    0,
    0,
    0,
    "Implemented in both Zebra (:8232) and Zallet (:28232).",
  ],
  [
    "z_listunspent",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232) with renamed fields and transparent UTXOs included.",
  ],
  [
    "z_mergetoaddress",
    0,
    9,
    0,
    1,
    1,
    4,
    2,
    "Planned in Zallet; zcashd-compat sidecar restricts Ironwood always and Orchard from NU6.3 onward.",
  ],
  [
    "z_sendmany",
    0,
    9,
    0,
    1,
    1,
    0,
    2,
    "Moved to Zallet (:28232); requires fee=null (ZIP-317), supports broadcast flag, and zcashd-compat sidecar restricts Ironwood/NU6.3+ Orchard.",
  ],
  [
    "z_setmigration",
    0,
    9,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Sprout migration is no longer supported.",
    5,
  ],
  [
    "z_shieldcoinbase",
    0,
    9,
    0,
    1,
    1,
    0,
    2,
    'Moved to Zallet (:28232); rejects "*" wildcard fromaddress, requires fee=null, and sidecar restricts Ironwood/NU6.3+ Orchard.',
  ],
  [
    "z_viewtransaction",
    0,
    9,
    0,
    1,
    1,
    0,
    0,
    "Moved to Zallet (:28232) with enriched status, confirmations, blockhash, accounts, transparent I/O, and walletInternal fields.",
  ],
  [
    "zcbenchmark",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; internal zcashd benchmarking RPC is out of scope.",
    0,
  ],
  [
    "zcsamplejoinsplit",
    0,
    8,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Sprout JoinSplit test RPC is removed.",
    4,
  ],
  [
    "z_getpaymentdisclosure",
    0,
    10,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Sprout-only payment disclosure is removed.",
    "R:# Sprout-only, like `z_validatepaymentdisclosure`.",
  ],
  [
    "z_validatepaymentdisclosure",
    0,
    10,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; Sprout-only payment disclosure verification is removed.",
    4,
  ],
  [
    "dumpwallet",
    0,
    11,
    0,
    4,
    3,
    7,
    0,
    "Removed in zcashd 6.x / retired in Z3; Zallet plans ZeWIF export via z_exportwallet / CLI.",
    "R:# Already removed from zcashd. Zallet plans a ZeWIF export (`z_exportwallet`) instead.",
  ],
  [
    "invalidateblock",
    0,
    11,
    0,
    0,
    0,
    0,
    0,
    "Directly supported by Zebra JSON-RPC (Regtest / testing).",
  ],
  [
    "reconsiderblock",
    0,
    11,
    0,
    3,
    0,
    1,
    0,
    "Supported by Zebra JSON-RPC; returns an array of reconsidered block hashes instead of null.",
  ],
  [
    "resendwallettransactions",
    0,
    11,
    0,
    1,
    1,
    6,
    0,
    "Undecided in Zallet; re-broadcast raw transactions via Zebra sendrawtransaction if needed.",
  ],
  [
    "setmocktime",
    0,
    11,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; test-only mock clock RPC is out of scope.",
    "R:# Test-only; out of scope for a validator node.",
  ],
  [
    "getbestblockheightandhash",
    1,
    1,
    0,
    0,
    0,
    8,
    0,
    "New Zebra-only RPC returning atomic tip height and hash together to prevent torn reads.",
  ],
  [
    "getstandardfee",
    1,
    1,
    0,
    0,
    0,
    8,
    0,
    "New Zebra-only RPC returning recommended ZIP-317 fee per logical action ({standard_fee, version}).",
  ],
  [
    "generatetoaddress",
    1,
    4,
    0,
    0,
    0,
    8,
    0,
    "New Zebra-only Regtest RPC that mines blocks paying the coinbase to a specified address.",
  ],
  [
    "preciousblock",
    1,
    11,
    1,
    0,
    0,
    8,
    0,
    "New Zebra-only RPC marking a non-finalized equal-work chain tip as preferred.",
  ],
  ["rpc.discover", 1, 0, 0, 0, 0, 8, 0, "New Zebra OpenRPC schema discovery endpoint."],
  [
    "getwalletstatus",
    2,
    8,
    2,
    1,
    1,
    8,
    0,
    "New Zallet read-only status RPC returning sync height, readiness, and wallet state.",
  ],
  [
    "pczt_create",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC creating an unproven/unsigned Partially Constructed Zcash Transaction (PCZT).",
    '\'[{"address":"u1...","amount":"0.1"}]\' 1 "FullPrivacy"',
  ],
  [
    "pczt_prove",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC adding Sapling/Orchard/Ironwood zero-knowledge proofs to a PCZT.",
    '"<pczt_hex>"',
  ],
  [
    "pczt_sign",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC signing PCZT inputs with explicit privacy policy acknowledgement.",
    '"<pczt_hex>"',
  ],
  [
    "pczt_combine",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC merging multi-party PCZT proofs and signatures.",
    '\'["<pczt_hex_a>","<pczt_hex_b>"]\'',
  ],
  [
    "pczt_inspect",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC inspecting PCZT inputs, outputs, fee, and privacy policy before signing.",
    '"<pczt_hex>"',
  ],
  [
    "pczt_extract",
    2,
    6,
    3,
    1,
    1,
    8,
    0,
    "New Zallet RPC finalizing and extracting raw transaction hex from a completed PCZT.",
    '"<pczt_hex>"',
  ],
  [
    "z_getaccount",
    2,
    9,
    0,
    1,
    1,
    8,
    0,
    "New Zallet RPC returning details for a single account by account_uuid.",
    '"<account_uuid>"',
  ],
  [
    "z_getbalances",
    2,
    9,
    0,
    1,
    1,
    8,
    0,
    "New Zallet RPC returning balances across all independent spending authorities.",
    "1",
  ],
  [
    "z_importaddress",
    2,
    8,
    0,
    1,
    1,
    8,
    0,
    "New Zallet RPC importing a transparent P2PKH pubkey or P2SH redeem script into an account UUID.",
    '"<account_uuid>" "<pubkey_or_script_hex>"',
  ],
  [
    "z_listtransactions",
    2,
    8,
    0,
    1,
    1,
    8,
    0,
    "New Zallet account-scoped transaction listing RPC.",
    '"<account_uuid>"',
  ],
  [
    "z_recoveraccounts",
    2,
    8,
    0,
    1,
    1,
    8,
    0,
    "New Zallet RPC re-creating accounts from existing seeds (name, seedfp, zip32_account_index, birthday_height).",
    '"<seedfp>" \'[{"name":"main","account_index":0}]\'',
  ],
  [
    "z_sendfromaccount",
    2,
    9,
    0,
    1,
    1,
    8,
    0,
    "New Zallet synchronous send RPC isolated to an account UUID with explicit fund_source and privacy_policy.",
    '"<account_uuid>" \'[{"address":"u1...","amount":"0.5"}]\' 1 null "FullPrivacy"',
  ],
  ["rpc.discover", 2, 0, 0, 1, 1, 8, 0, "New Zallet OpenRPC schema discovery endpoint."],
  [
    "zmqpubhashblock",
    3,
    12,
    0,
    3,
    0,
    3,
    0,
    "Zebra does not implement ZeroMQ; replace zmqpubhashblock with Zebra indexer ChainTipChange gRPC stream or [notify] block_notify_command.",
    10,
  ],
  [
    "zmqpubrawblock",
    3,
    12,
    0,
    3,
    0,
    3,
    0,
    "Zebra does not implement ZeroMQ; replace zmqpubrawblock with Zebra indexer NonFinalizedStateChange stream + getblock(verbosity=0).",
    10,
  ],
  [
    "zmqpubhashtx",
    3,
    12,
    0,
    3,
    0,
    3,
    0,
    "Zebra does not implement ZeroMQ; replace zmqpubhashtx with Zebra indexer MempoolChange stream.",
    10,
  ],
  [
    "zmqpubrawtx",
    3,
    12,
    0,
    3,
    0,
    3,
    0,
    "Zebra does not implement ZeroMQ; replace zmqpubrawtx with Zebra indexer MempoolChange stream + getrawtransaction.",
    10,
  ],
  [
    "/rest/",
    4,
    13,
    0,
    4,
    3,
    6,
    0,
    "Legacy zcashd HTTP REST interface (/rest/block/*, /rest/tx/*, -rest) is not supported in Zebra.",
    '# Legacy HTTP /rest/* is unsupported in Zebra. Use JSON-RPC (:8232):\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getblock","params":["<hash>", 1]}\' http://127.0.0.1:8232',
  ],
  [
    "-blocknotify",
    5,
    14,
    0,
    0,
    0,
    0,
    0,
    "Supported in zebrad.toml under [notify] block_notify_command (%s = new tip hash; runs only near network tip).",
    '# zebrad.toml\n[notify]\nblock_notify_command = "/usr/local/bin/on-new-tip.sh %s"',
  ],
  [
    "-walletnotify",
    5,
    14,
    0,
    1,
    1,
    0,
    0,
    "Moved to zallet.toml under [external] notify (%s = txid; converted by `zallet migrate-zcash-conf`).",
    '# zallet.toml\n[external]\nnotify = "/usr/local/bin/on-wallet-tx.sh %s"',
  ],
  [
    "-txexpirynotify",
    5,
    14,
    0,
    4,
    3,
    6,
    0,
    "No direct hook in Zebra or Zallet; MempoolChange reports invalidated transactions without distinguishing expiry.",
    "# No hook. The indexer `MempoolChange` stream reports expired transactions as invalidated, without distinguishing expiry from other removals.",
  ],
  [
    "-alertnotify",
    5,
    14,
    0,
    4,
    3,
    7,
    0,
    "Retired in Z3; legacy Zcash P2P alert system was decommissioned.",
    "# The Zcash alert system is retired; `zcashd` no longer sends alerts.",
  ],
];

function resolveSinceVersion(
  owner: MigrationRuleOwner,
  upstreamStatus: UpstreamMigrationStatus,
): string {
  if (owner === "zaino") return "Zaino 0.3.x (ZIP-307 gRPC)";
  if (owner === "none") {
    return upstreamStatus === "Undecided"
      ? "zcashd 6.20.0 (Undecided in Z3)"
      : "zcashd 6.20.0 (Retired in Z3)";
  }
  if (owner === "zebra") {
    return upstreamStatus === "Planned"
      ? "Zebra (Planned)"
      : upstreamStatus === "Deferred"
        ? "Zebra (Deferred to v2 P2P)"
        : "Zebra 7.0.0-rc.0";
  }
  return upstreamStatus === "Planned"
    ? "Zallet (Planned)"
    : upstreamStatus === "Undecided"
      ? "Zallet (Undecided)"
      : "Zallet 0.1.0-beta.3";
}

function resolveSnippet(
  method: string,
  kind: MigrationEntryKind,
  owner: MigrationRuleOwner,
  upstreamStatus: UpstreamMigrationStatus,
  snippetOrCode?: string | number,
): string {
  if (typeof snippetOrCode === "number") {
    return snippetOrCode === 10
      ? `# zebrad.toml: replace ZMQ topic ${method} with Zebra indexer gRPC stream\n[rpc]\nindexer_listen_addr = "127.0.0.1:8234" # ChainTipChange / MempoolChange`
      : (SHARED_SNIPPETS[snippetOrCode] ?? "");
  }
  if (typeof snippetOrCode === "string") {
    if (snippetOrCode.startsWith("R:")) return retiredNote(snippetOrCode.slice(2));
    return kind === "zallet_new" && !snippetOrCode.startsWith("#")
      ? zalletNewRpcSnippet(method, snippetOrCode)
      : snippetOrCode;
  }
  if (kind === "zallet_new") return zalletNewRpcSnippet(method);
  if (owner === "zaino") return ZAINO_GRPC_SNIPPET;
  if (owner === "zebra") {
    return upstreamStatus === "Deferred" ? ZEBRA_P2P_DEFERRED_SNIPPET : zebraJsonRpcSnippet(method);
  }
  if (owner === "zallet") {
    if (upstreamStatus === "Planned") return ZALLET_PLANNED_SNIPPET;
    if (upstreamStatus === "Undecided") return ZALLET_UNDECIDED_SNIPPET;
    return zalletServedRpcSnippet(method);
  }
  return "";
}

export const RPC_MIGRATION_CATALOG: readonly RpcMigrationRule[] = /*#__PURE__*/ CATALOG_SPECS.map(
  ([method, kindIdx, catIdx, , statusIdx, ownerIdx, upIdx, compatIdx, summary, snipArg]) => {
    const kind = ENTRY_KINDS[kindIdx]!;
    const category = RULE_CATEGORIES[catIdx]!;
    const status = RULE_STATUSES[statusIdx]!;
    const owner = RULE_OWNERS[ownerIdx]!;
    const upstreamStatus = UPSTREAM_STATUSES[upIdx]!;
    const prefix =
      kind === "legacy_rpc"
        ? "legacy"
        : kind === "zebra_new"
          ? "zebra"
          : kind === "zallet_new"
            ? "zallet"
            : "integration";
    const id = `${prefix}:${method}`;
    const compat: ZcashdCompatSupport =
      COMPAT_OVERRIDES[compatIdx] ??
      (kind === "zebra_new" || kind === "zallet_new" ? "not_applicable" : "supported");
    const snippet = resolveSnippet(method, kind, owner, upstreamStatus, snipArg);
    const partialWarnings = PARTIAL_WARNINGS_BY_METHOD[method];
    const parameterHazards = PARAMETER_HAZARDS_BY_METHOD[method];
    return {
      id,
      legacyMethod: method,
      category,
      status,
      targetService: owner,
      owner,
      upstreamStatus,
      zcashdCompat: compat,
      sinceVersion: resolveSinceVersion(owner, upstreamStatus),
      entryKind: kind,
      summary,
      replacementExample: snippet.replace(/\\\n\s*/g, " ").replace(/\n+/g, " ; "),
      ...(partialWarnings ? { partialWarnings } : {}),
      ...(parameterHazards ? { parameterHazards } : {}),
    };
  },
);

export const NEW_Z3_RPC_CATALOG: readonly RpcMigrationRule[] =
  /*#__PURE__*/ RPC_MIGRATION_CATALOG.filter(
    (rule) => rule.entryKind === "zebra_new" || rule.entryKind === "zallet_new",
  );

export const INTEGRATION_MIGRATION_RULES: readonly RpcMigrationRule[] =
  /*#__PURE__*/ RPC_MIGRATION_CATALOG.filter(
    (rule) =>
      rule.entryKind === "zmq_topic" ||
      rule.entryKind === "rest_endpoint" ||
      rule.entryKind === "rest_interface" ||
      rule.entryKind === "notify_hook",
  );

export const LEGACY_SCAN_RULES: readonly RpcMigrationRule[] =
  /*#__PURE__*/ RPC_MIGRATION_CATALOG.filter(
    (rule) => rule.entryKind !== "zebra_new" && rule.entryKind !== "zallet_new",
  );

export function getMigrationRuleById(id: string): RpcMigrationRule | undefined {
  return RPC_MIGRATION_CATALOG.find((rule) => rule.id === id);
}

export function getCatalogCountsByUpstreamStatus(
  rules: readonly RpcMigrationRule[] = RPC_MIGRATION_CATALOG,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const rule of rules) {
    const key = rule.upstreamStatus ?? rule.status;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

const RAW_CATEGORY_BY_ID = new Map<string, MigrationRuleCategory>();

export function entryToRpcRule(e: Z3CatalogEntry): RpcMigrationRule {
  const partialWarnings =
    e.origin === "zcashd_legacy" ? PARTIAL_WARNINGS_BY_METHOD[e.method] : undefined;
  const parameterHazards =
    e.origin === "zcashd_legacy" ? PARAMETER_HAZARDS_BY_METHOD[e.method] : undefined;
  return {
    id: e.id,
    legacyMethod: e.method,
    category:
      RAW_CATEGORY_BY_ID.get(e.id) ??
      (e.category === "address_index"
        ? "addressindex"
        : e.category === "pczt"
          ? "rawtransactions"
          : e.category),
    status: e.status,
    targetService: e.upstreamOwner,
    owner: e.upstreamOwner,
    upstreamStatus:
      e.origin === "zebra_new" || e.origin === "zallet_new" ? "New" : e.upstreamStatus,
    zcashdCompat: e.sidecarCompat === "z3_only" ? "not_applicable" : e.sidecarCompat,
    sinceVersion: e.sinceVersion,
    entryKind:
      e.origin === "zebra_new"
        ? "zebra_new"
        : e.origin === "zallet_new"
          ? "zallet_new"
          : e.origin === "integration"
            ? e.method === "/rest/"
              ? "rest_endpoint"
              : e.method.startsWith("-")
                ? "notify_hook"
                : "zmq_topic"
            : "legacy_rpc",
    summary: e.summary,
    replacementExample: e.replacementExample.replace(/\\\n\s*/g, " ").replace(/\n+/g, " ; "),
    ...(partialWarnings ? { partialWarnings } : {}),
    ...(parameterHazards ? { parameterHazards } : {}),
  };
}

export const Z3_FULL_CATALOG: readonly Z3CatalogEntry[] = /*#__PURE__*/ CATALOG_SPECS.map(
  ([
    method,
    kindIdx,
    catIdx,
    catOvIdx,
    statusIdx,
    ownerIdx,
    upIdx,
    compatIdx,
    summary,
    snipArg,
  ]) => {
    const kind = ENTRY_KINDS[kindIdx]!;
    const rawCat = RULE_CATEGORIES[catIdx]!;
    const category: CatalogCategory =
      CATALOG_CATEGORY_OVERRIDES[catOvIdx] ??
      (rawCat === "addressindex" ? "address_index" : rawCat === "shielded" ? "wallet" : rawCat);
    const status = RULE_STATUSES[statusIdx]!;
    const owner = RULE_OWNERS[ownerIdx]!;
    const upstreamStatus = UPSTREAM_STATUSES[upIdx]!;
    const [prefix, origin]: readonly [string, CatalogOrigin] =
      kind === "legacy_rpc"
        ? ["legacy", "zcashd_legacy"]
        : kind === "zebra_new"
          ? ["zebra", "zebra_new"]
          : kind === "zallet_new"
            ? ["zallet", "zallet_new"]
            : ["integration", "integration"];
    const compat: ZcashdCompatSupport =
      COMPAT_OVERRIDES[compatIdx] ??
      (kind === "zebra_new" || kind === "zallet_new" ? "not_applicable" : "supported");
    const snippet = resolveSnippet(method, kind, owner, upstreamStatus, snipArg);
    const partialWarnings = PARTIAL_WARNINGS_BY_METHOD[method];
    const sidecarCompat: SidecarCompatMode = compat === "not_applicable" ? "z3_only" : compat;
    const sidecarMarker: "" | "†" | "*" =
      compat === "excluded" ? "*" : compat === "pool_restricted" ? "†" : "";
    const replacementLang: SnippetLang = snippet.startsWith("//")
      ? "typescript"
      : snippet.includes("curl ") || snippet.includes("zallet rpc ")
        ? "bash"
        : "toml";
    const id = `${prefix}:${method}`;
    if (rawCat !== category) RAW_CATEGORY_BY_ID.set(id, rawCat);
    return {
      id,
      method,
      origin,
      category,
      status,
      upstreamOwner: owner,
      upstreamStatus: upstreamStatus === "New" ? "Done" : upstreamStatus,
      sinceVersion: resolveSinceVersion(owner, upstreamStatus),
      isPartial: upstreamStatus === "Partial" || Boolean(partialWarnings?.length),
      ...(partialWarnings?.length ? { fieldDiffWarning: partialWarnings.join(" ") } : {}),
      sidecarMarker,
      sidecarCompat,
      summary,
      replacementLang,
      replacementExample: snippet,
    };
  },
);

export const Z3_ALL_154_RPC_METHODS: readonly Z3CatalogEntry[] =
  /*#__PURE__*/ Z3_FULL_CATALOG.filter((entry) => entry.origin !== "integration");

export const ZCASHD_135_LEGACY_RPCS: readonly Z3CatalogEntry[] =
  /*#__PURE__*/ Z3_FULL_CATALOG.filter((entry) => entry.origin === "zcashd_legacy");

export const Z3_19_NEW_RPCS: readonly Z3CatalogEntry[] = /*#__PURE__*/ Z3_FULL_CATALOG.filter(
  (entry) => entry.origin === "zebra_new" || entry.origin === "zallet_new",
);

export const Z3_MIGRATION_SCAN_RULES: readonly Z3CatalogEntry[] =
  /*#__PURE__*/ Z3_FULL_CATALOG.filter(
    (entry) => entry.origin === "zcashd_legacy" || entry.origin === "integration",
  );
