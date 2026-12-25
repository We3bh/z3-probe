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

interface CatalogEntrySpec {
  readonly method: string;
  readonly kind?: MigrationEntryKind;
  readonly category: MigrationRuleCategory;
  readonly catalogCategory?: CatalogCategory;
  readonly status: MigrationRuleStatus;
  readonly owner: MigrationRuleOwner;
  readonly upstreamStatus: UpstreamMigrationStatus;
  readonly compat?: ZcashdCompatSupport;
  readonly summary: string;
  readonly snippet?: string;
}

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

const PARTIAL_WARNINGS_BY_ID: Readonly<Record<string, readonly string[]>> = {
  "legacy:getinfo": [
    "No timeoffset field in Zebra response.",
    "All wallet fields are zcashd-only placeholders/omitted in Zebra; Zallet does not implement getinfo.",
  ],
  "legacy:stop": [
    "Available on Regtest only in Zebra.",
    'Returns "Zebra server stopping" instead of "Zcash server stopping".',
  ],
  "legacy:getblock": [
    "verbosity must be numeric 0|1|2|3 (boolean true/false is rejected by Zebra).",
    "Omits authdataroot, chainhistoryroot, chainwork, and anchor.",
    "Adds nTx, nsmValueBalance, and trees.ironwood; verbosity=3 adds prevout and fee.",
  ],
  "legacy:getblockchaininfo": [
    "Omits softforks; several legacy fields are placeholders.",
    "Adds nsmValueBalance, fdldf in valuePools, and shieldedPoolFreezes.",
    "initial_block_download_complete is true from genesis on Regtest.",
  ],
  "legacy:getblockheader": ["Omits chainwork.", "Adds blockcommitments field."],
  "legacy:getdifficulty": [
    "Computed from high 128 bits of expanded target.",
    "Returns an error on an empty chain instead of 1.0.",
  ],
  "legacy:getmempoolinfo": [
    "Regtest key is spelled fully_notified (snake_case) instead of fullyNotified.",
  ],
  "legacy:z_gettreestate": [
    "Each pool reports finalState only (no finalRoot or skipHash).",
    "Omits sprout key when Sprout pool is empty.",
    "Adds ironwood tree state.",
  ],
  "legacy:getaddressbalance": [
    "Accepts post-quantum (PQ) address lookup strings.",
    "Accepts optional chainInfo object to return tip hash and height.",
  ],
  "legacy:getaddresstxids": [
    "Accepts post-quantum (PQ) address lookup strings.",
    "Accepts optional chainInfo object to return tip hash and height.",
  ],
  "legacy:getaddressutxos": ["Accepts post-quantum (PQ) address lookup strings."],
  "legacy:getblocktemplate": [
    "Superset: adds maxtime and submitold fields.",
    "Excluded from zcashd-compat sidecar (-32601 Method not found); call Zebra directly.",
  ],
  "legacy:getmininginfo": [
    "Omits difficulty, errors, errorstimestamp, genproclimit, localsolps, pooledtx, and generate.",
  ],
  "legacy:submitblock": [
    'Returns only null, "duplicate", or "rejected" (omits granular BIP-22 reject strings).',
    "Excluded from zcashd-compat sidecar (-32601 Method not found); call Zebra directly.",
  ],
  "legacy:addnode": [
    "Available on Regtest only in Zebra.",
    'Supports only the "add" command.',
    "Excluded from zcashd-compat sidecar (-32601 Method not found).",
  ],
  "legacy:getdeprecationinfo": [
    "Returns only end_of_service; omits version, subversion, deprecated_features, and disabled_features.",
  ],
  "legacy:getnetworkinfo": [
    "Omits warningstimestamp.",
    "localaddresses and warnings arrays are returned empty.",
  ],
  "legacy:getpeerinfo": [
    "Returns 10 of 24 zcashd per-peer fields.",
    "Adds connection_state field.",
  ],
  "legacy:getrawtransaction": [
    "vout omits valueSat; calculate zatoshis from value.",
    "No -spentindex fields (spentTxId, spentIndex, spentHeight).",
    "P2PK outputs have empty addresses array; adds ironwood, pqvin/pqvout, and V7 valuePoolDeltas.",
    "Zallet also serves getrawtransaction but requires blockhash=null.",
  ],
  "legacy:sendrawtransaction": ["Accepts and ignores allowhighfees (ZIP-317 fee rules enforced)."],
  "legacy:validateaddress": ["Omits scriptPubKey field.", "Adds isscript boolean field."],
  "legacy:z_validateaddress": [
    "Emits address_type without deprecated type alias.",
    "Omits Sapling diversifier/diversifiedtransmissionkey and Sprout payingkey/transmissionkey.",
    "ismine is always false on Zebra (check Zallet listaddresses for ownership).",
  ],
  "legacy:getwalletinfo": [
    "Balance fields are unpopulated placeholders (use z_getbalances / z_getbalanceforaccount).",
    "Only unlocked_until, mnemonic_seedfp (when single seed), and mnemonic_seedfps are populated; remaining fields are placeholders.",
  ],
  "legacy:listaddresses": [
    "Altered schema: includes derived_transparent, bech32m zip32seedfp1 seedfp, and legacy_address_index.",
  ],
  "legacy:z_exportviewingkey": [
    "Accepts Unified Addresses and optional ivk boolean (returns uivk...).",
    "Rejects legacy Sprout addresses.",
  ],
  "legacy:z_getaddressforaccount": [
    "Accepts account UUID string in addition to numeric index and returns account_uuid.",
    "Uses time-based diversifier when transparent receiver is omitted.",
  ],
  "legacy:z_getnewaccount": [
    "Requires account_name string parameter and accepts optional bech32m seedfp.",
  ],
  "legacy:z_gettotalbalance": [
    "Deprecated in Zallet; include_watchonly=false is not honored yet; prefer z_getbalanceforaccount.",
  ],
  "legacy:z_importkey": ["Accepts Sapling extended spending keys only (Sprout keys rejected)."],
  "legacy:z_importviewingkey": ["Accepts Sapling extended full viewing keys only."],
  "legacy:z_listaccounts": [
    "Altered schema: includes account_uuid, name, seedfp, legacy_address_index, and optional include_addresses.",
  ],
  "legacy:z_listunspent": [
    "Field renames: amount -> value (+valueZat), account -> account_uuid, spendable -> is_watch_only.",
    "Removes change field; adds walletInternal.",
    'Now includes transparent UTXOs with pool="transparent".',
  ],
  "legacy:z_sendmany": [
    "Requires explicit fee=null (ZIP-317 enforced).",
    "Operation result returns txids[] and broadcast flag.",
    "ANY_TADDR requires features.legacy_pool_seed_fingerprint and AllowLinkingAccountAddresses/NoPrivacy.",
    "Sidecar (†) rejects Ironwood always and Orchard from NU6.3 onward (-8 RPC_INVALID_PARAMETER).",
  ],
  "legacy:z_shieldcoinbase": [
    'Rejects "*" wildcard fromaddress (InvalidParameter); requires explicit t-addr or account UUID.',
    "Requires fee=null and valid privacy_policy.",
    "Sidecar (†) rejects Ironwood always and Orchard from NU6.3 onward.",
  ],
  "legacy:z_viewtransaction": [
    "Adds status, confirmations, blockhash, accounts, transparent I/O (tIn, tOutPrev, tOut), and walletInternal.",
  ],
  "legacy:reconsiderblock": ["Returns array of reconsidered block hashes instead of null."],
};

const PARAMETER_HAZARDS_BY_ID: Readonly<Record<string, readonly ParameterHazard[]>> = {
  "legacy:getblock": [
    {
      id: "getblock-boolean-verbosity",
      severity: "error",
      message: "Zebra rejects boolean verbosity (true/false) on getblock.",
      remediation: "Pass numeric verbosity 0, 1, 2, or 3 instead of true/false.",
    },
  ],
  "legacy:getrawtransaction": [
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
  "legacy:sendrawtransaction": [
    {
      id: "sendrawtransaction-allowhighfees",
      severity: "note",
      message: "allowhighfees argument is accepted and ignored by Zebra.",
      remediation: "Omit allowhighfees and ensure transaction satisfies ZIP-317 fees.",
    },
  ],
  "legacy:z_getbalance": [
    {
      id: "z_getbalance-retired",
      severity: "error",
      message: "z_getbalance is removed in Zallet; imported keys/addresses belong to accounts.",
      remediation: "Migrate to z_getbalanceforaccount or z_getbalances.",
    },
  ],
  "legacy:z_gettotalbalance": [
    {
      id: "z_gettotalbalance-watchonly",
      severity: "warning",
      message: "include_watchonly=false is not honored in Zallet z_gettotalbalance.",
      remediation: "Migrate to z_getbalanceforaccount or z_getbalances.",
    },
  ],
  "legacy:z_mergetoaddress": [
    {
      id: "z_mergetoaddress-wildcard",
      severity: "warning",
      message: "ANY_TADDR / ANY_SPROUT selectors are retired or pool-restricted in Z3.",
      remediation: "Select explicit addresses or migrate to z_sendfromaccount.",
    },
  ],
  "legacy:z_sendmany": [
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
  "legacy:z_shieldcoinbase": [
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

const CATALOG_SPECS: readonly CatalogEntrySpec[] = [
  // Legacy zcashd 6.20.0 JSON-RPCs (135)
  {
    method: "getexperimentalfeatures",
    category: "control",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary:
      "Retired in Z3; zcashd experimental feature flags are out of scope for Zebra and Zallet.",
    snippet: retiredNote("# Out of scope for a validator node."),
  },
  {
    method: "getinfo",
    category: "control",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Partially supported on Zebra (deprecated node summary); omits timeoffset and all wallet fields (Zallet does not expose getinfo).",
  },
  {
    method: "getmemoryinfo",
    category: "control",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary:
      "Retired in Z3; internal allocator statistics are out of scope for the consensus validator RPC.",
    snippet: retiredNote("# Out of scope for a validator node."),
  },
  {
    method: "help",
    category: "control",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Implemented by Zallet for its own wallet RPCs; Zebra does not serve the legacy help RPC (use rpc.discover).",
  },
  {
    method: "setlogfilter",
    category: "control",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary:
      "Replaced by Zebra's tracing HTTP /filter endpoint when compiled with the filter-reload feature.",
    snippet:
      '# Replaced by Zebra tracing reload filter endpoint\ncurl -X POST http://127.0.0.1:3000/filter -d "zebrad=info,zebra_rpc=debug"',
  },
  {
    method: "stop",
    category: "control",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      'Regtest-only on Zebra and returns "Zebra server stopping" instead of "Zcash server stopping"; use OS signals in production.',
  },
  {
    method: "getbestblockhash",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "getblock",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC with numeric verbosity 0, 1, 2, or 3; rejects boolean verbosity and alters several header/tree fields.",
    snippet:
      '# Note: pass numeric verbosity (0, 1, 2, or 3); Zebra rejects boolean true/false\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getblock","params":["0", 1]}\' \\\n  http://127.0.0.1:8232',
  },
  {
    method: "getblockchaininfo",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary: "Supported by Zebra JSON-RPC (:8232/:18232) with minor schema differences vs zcashd.",
  },
  {
    method: "getblockcount",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "getblockdeltas",
    category: "blockchain",
    status: "moved_zaino",
    owner: "zaino",
    upstreamStatus: "Retired",
    summary:
      "Block-explorer delta index is retired in Zebra; migrate to Zaino gRPC/indexer queries.",
  },
  {
    method: "getblockhash",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "getblockhashes",
    category: "blockchain",
    status: "moved_zaino",
    owner: "zaino",
    upstreamStatus: "Retired",
    summary: "Timestamp range block-hash index is retired in Zebra; migrate to Zaino gRPC indexer.",
  },
  {
    method: "getblockheader",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary: "Supported by Zebra JSON-RPC; omits chainwork and adds blockcommitments.",
  },
  {
    method: "getchaintips",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Planned",
    summary: "Planned in Zebra; not yet available in Zebra 7.0.0-rc.0.",
    snippet:
      "# Status: Planned on Zebra (:8232)\n# Track release notes or bridge temporarily via zcashd-compat sidecar if supported.",
  },
  {
    method: "getdifficulty",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC using high-128-bit target math; errors on an empty chain instead of returning 1.0.",
  },
  {
    method: "getmempoolinfo",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC; Regtest response key is snake_case fully_notified instead of camelCase fullyNotified.",
  },
  {
    method: "getrawmempool",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "getspentinfo",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Planned",
    summary:
      "Planned in Zebra using the optional indexer build feature; use Zaino gRPC for outpoint spend lookups today.",
    snippet:
      "# Status: Planned on Zebra (:8232)\n# Will use the spending-transaction index from Zebra's `indexer` build feature.",
  },
  {
    method: "gettxout",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "gettxoutproof",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Planned",
    summary:
      "Planned in Zebra; Merkle block proof generation is not yet available in Zebra 7.0.0-rc.0.",
    snippet:
      "# Status: Planned on Zebra (:8232)\n# Merkle block proof generation is planned for a future Zebra release.",
  },
  {
    method: "gettxoutsetinfo",
    category: "blockchain",
    status: "moved_zaino",
    owner: "zaino",
    upstreamStatus: "Retired",
    summary:
      "UTXO set summary RPC is retired in Zebra; query Zaino indexer gRPC or Zebra chain state.",
  },
  {
    method: "verifychain",
    category: "blockchain",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary:
      "Retired in Z3; Zebra continuously validates chain state without an on-demand verifychain RPC.",
    snippet: retiredNote("# Out of scope for a validator node."),
  },
  {
    method: "verifytxoutproof",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Planned",
    summary:
      "Planned in Zebra; Merkle block proof verification is not yet available in Zebra 7.0.0-rc.0.",
    snippet:
      "# Status: Planned on Zebra (:8232)\n# Merkle block proof verification is planned for a future Zebra release.",
  },
  {
    method: "z_getsubtreesbyindex",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "z_gettreestate",
    category: "blockchain",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC; each pool reports finalState only, omits empty sprout, and adds ironwood.",
  },
  {
    method: "getaddressbalance",
    category: "addressindex",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary:
      "Supported by Zebra JSON-RPC with superset PQ string support and optional chainInfo object.",
  },
  {
    method: "getaddressdeltas",
    category: "addressindex",
    status: "moved_zaino",
    owner: "zaino",
    upstreamStatus: "Retired",
    summary:
      "Retired in Zebra; migrate transparent address delta history queries to Zaino gRPC CompactTxStreamer (:8137).",
  },
  {
    method: "getaddressmempool",
    category: "addressindex",
    status: "moved_zaino",
    owner: "zaino",
    upstreamStatus: "Retired",
    summary:
      "Retired in Zebra; migrate mempool address tracking to Zaino gRPC or Zebra indexer MempoolChange stream.",
  },
  {
    method: "getaddresstxids",
    category: "addressindex",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary:
      "Supported by Zebra JSON-RPC with superset PQ string support and optional chainInfo object.",
  },
  {
    method: "getaddressutxos",
    category: "addressindex",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Supported by Zebra JSON-RPC with superset PQ string support.",
  },
  {
    method: "getblocksubsidy",
    category: "mining",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary:
      "Directly supported by Zebra JSON-RPC; includes FDLDF contributions in lockboxstreams while active.",
  },
  {
    method: "getblocktemplate",
    category: "mining",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    compat: "excluded",
    summary:
      "Supported directly by Zebra JSON-RPC (adds maxtime, submitold); excluded from zcashd-compat sidecar (-32601).",
  },
  {
    method: "getlocalsolps",
    category: "mining",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; built-in CPU mining statistics are out of scope for Zebra.",
    snippet: retiredNote("# Out of scope for a validator node."),
  },
  {
    method: "getmininginfo",
    category: "mining",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Partially supported by Zebra; omits difficulty, errors, errorstimestamp, genproclimit, localsolps, pooledtx, and generate.",
  },
  {
    method: "getnetworkhashps",
    category: "mining",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Supported by Zebra JSON-RPC as a deprecated alias for getnetworksolps.",
  },
  {
    method: "getnetworksolps",
    category: "mining",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (:8232/:18232).",
  },
  {
    method: "prioritisetransaction",
    category: "mining",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Planned",
    summary: "Planned in Zebra; transaction fee priority override is not yet implemented.",
    snippet:
      "# Status: Planned on Zebra (:8232)\n# Transaction fee priority override support is planned for a future Zebra release.",
  },
  {
    method: "submitblock",
    category: "mining",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    compat: "excluded",
    summary:
      "Supported directly by Zebra (returns null, duplicate, or rejected only); excluded from zcashd-compat sidecar (-32601).",
  },
  {
    method: "generate",
    category: "generating",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    compat: "excluded",
    summary:
      "Regtest-only block generation on Zebra; excluded from zcashd-compat sidecar (-32601); see also generatetoaddress.",
  },
  {
    method: "getgenerate",
    category: "generating",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    compat: "excluded",
    summary: "Retired in Z3 and excluded from zcashd-compat sidecar; CPU miner is removed.",
    snippet: retiredNote(
      "# Controls zcashd's built-in CPU miner. Mine with `getblocktemplate` and `submitblock`.",
    ),
  },
  {
    method: "setgenerate",
    category: "generating",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    compat: "excluded",
    summary: "Retired in Z3 and excluded from zcashd-compat sidecar; CPU miner is removed.",
    snippet: retiredNote(
      "# Controls zcashd's built-in CPU miner. Mine with `getblocktemplate` and `submitblock`.",
    ),
  },
  {
    method: "addnode",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    compat: "excluded",
    summary:
      'Regtest-only on Zebra and supports only the "add" command; excluded from zcashd-compat sidecar (-32601).',
  },
  {
    method: "clearbanned",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "disconnectnode",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "getaddednodeinfo",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "getconnectioncount",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary: "Replaced by the connections field in getnetworkinfo or getinfo.",
    snippet:
      '# Read .result.connections from Zebra getnetworkinfo (:8232)\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getnetworkinfo","params":[]}\' http://127.0.0.1:8232',
  },
  {
    method: "getdeprecationinfo",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Partially supported by Zebra; returns only end_of_service and omits version, subversion, and feature lists.",
  },
  {
    method: "getnettotals",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "getnetworkinfo",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC; omits warningstimestamp and returns empty localaddresses and warnings arrays.",
  },
  {
    method: "getpeerinfo",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC; returns 10 of 24 zcashd per-peer fields and adds connection_state.",
  },
  {
    method: "listbanned",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "ping",
    category: "network",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Stub",
    summary:
      "Intentional no-op stub on Zebra; Zebra automatically pings connected peers roughly once per minute.",
  },
  {
    method: "setban",
    category: "network",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Deferred",
    summary: "Deferred to Zebra v2 P2P protocol refactor.",
  },
  {
    method: "createrawtransaction",
    category: "rawtransactions",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet PCZT workflow (pczt_create, pczt_prove, pczt_sign, pczt_extract).",
    snippet: ZALLET_PCZT_PIPELINE_SNIPPET,
  },
  {
    method: "decoderawtransaction",
    category: "rawtransactions",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Implemented in Zallet (not Zebra); route decoderawtransaction calls to Zallet (:28232).",
  },
  {
    method: "decodescript",
    category: "rawtransactions",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Implemented in Zallet; route decodescript calls to Zallet (:28232).",
  },
  {
    method: "fundrawtransaction",
    category: "rawtransactions",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet PCZT creation/funding pipeline (pczt_create).",
    snippet: ZALLET_PCZT_PIPELINE_SNIPPET,
  },
  {
    method: "getrawtransaction",
    category: "rawtransactions",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra (and Zallet with blockhash=null); omits valueSat and -spentindex fields and adds V7/ironwood fields.",
    snippet:
      '# Note: numeric verbose=1; vout omits valueSat & spentIndex fields\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getrawtransaction","params":["<txid>", 1]}\' \\\n  http://127.0.0.1:8232',
  },
  {
    method: "sendrawtransaction",
    category: "rawtransactions",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC for broadcasting raw transactions; accepts and ignores allowhighfees.",
  },
  {
    method: "signrawtransaction",
    category: "rawtransactions",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet PCZT signing and extraction (pczt_sign, pczt_extract).",
    snippet: ZALLET_PCZT_PIPELINE_SNIPPET,
  },
  {
    method: "createmultisig",
    category: "util",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary:
      "Planned in Zallet; transparent P2SH multisig creation is not yet available in Zallet 0.1.0-beta.3.",
  },
  {
    method: "validateaddress",
    category: "util",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary: "Supported by Zebra (and Zallet); omits scriptPubKey and adds isscript.",
  },
  {
    method: "verifymessage",
    category: "util",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Implemented in Zallet (not Zebra); route verifymessage calls to Zallet (:28232).",
  },
  {
    method: "z_validateaddress",
    category: "util",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra; emits address_type (no type), omits Sapling diversifier/Sprout keys, and sets ismine=false.",
  },
  {
    method: "addmultisigaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet (blocked on P2SH support in zcash_client_sqlite).",
  },
  {
    method: "backupwallet",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired as an RPC; wallet backups are handled via Zallet CLI.",
    snippet: retiredNote("# Not planned as a Zallet RPC; may become a Zallet CLI command."),
  },
  {
    method: "dumpprivkey",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Legacy key export RPC retired in Z3 and not planned by Zallet.",
    snippet: retiredNote("# Not planned by Zallet."),
  },
  {
    method: "encryptwallet",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced in Zallet; Zallet keystores are always encrypted via age identity.",
    snippet: retiredNote(
      "# Key material is always encrypted from wallet setup; use `walletpassphrase`/`walletlock`.",
    ),
  },
  {
    method: "getbalance",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by account-scoped Zallet RPCs z_getbalanceforaccount and z_getbalances.",
    snippet:
      '# Replaced by account-scoped balance RPC on Zallet (:28232)\nzallet rpc z_listaccounts\nzallet rpc z_getbalanceforaccount "<account_uuid>" 1',
  },
  {
    method: "getnewaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet account creation (z_getnewaccount) and z_getaddressforaccount.",
    snippet:
      '# Replaced by ZIP-32 / ZIP-316 unified account derivation on Zallet (:28232)\nzallet rpc z_getnewaccount "treasury-acct"\nzallet rpc z_getaddressforaccount "<account_uuid>"',
  },
  {
    method: "getrawchangeaddress",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Zallet derives internal change addresses automatically.",
    snippet: retiredNote("# Not needed: Zallet derives change addresses internally."),
  },
  {
    method: "getreceivedbyaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet; use z_listunspent or z_listtransactions for current receipts.",
  },
  {
    method: "gettransaction",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet z_viewtransaction.",
    snippet:
      '# Replaced by shielded/transparent wallet view RPC on Zallet (:28232)\nzallet rpc z_viewtransaction "<txid>"',
  },
  {
    method: "getunconfirmedbalance",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet; query z_getbalanceforaccount / z_getbalances with minconf=0.",
  },
  {
    method: "getwalletinfo",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Partial",
    summary:
      "Partially supported in Zallet; balance fields are unpopulated placeholders and seed fingerprints use zip32seedfp1 bech32m.",
  },
  {
    method: "importaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet `zallet import-address` CLI or `z_importaddress` RPC.",
    snippet: retiredNote("# Use the `zallet import-address` CLI command, or `z_importaddress`."),
  },
  {
    method: "importprivkey",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet; transparent WIF import is not yet exposed via JSON-RPC.",
  },
  {
    method: "importpubkey",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet z_importaddress RPC.",
    snippet: retiredNote("# Use `z_importaddress`."),
  },
  {
    method: "importwallet",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by per-key z_importkey or `zallet migrate-zcashd-wallet` CLI.",
    snippet: retiredNote("# Use `z_importkey` per key, or `zallet migrate-zcashd-wallet`."),
  },
  {
    method: "keypoolrefill",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary:
      "Retired in Z3; Zallet uses HD ZIP-32 / ZIP-316 derivation with no pre-allocated keypool.",
    snippet: retiredNote("# Not needed: Zallet has no key pool."),
  },
  {
    method: "listaddresses",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Implemented in Zallet with altered fields (derived_transparent, bech32m zip32seedfp1, legacy_address_index).",
  },
  {
    method: "listaddressgroupings",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3 and not planned by Zallet.",
    snippet: retiredNote("# Not planned by Zallet."),
  },
  {
    method: "listlockunspent",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet with modified semantics.",
  },
  {
    method: "listreceivedbyaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet.",
  },
  {
    method: "listsinceblock",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet.",
  },
  {
    method: "listtransactions",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet; available today as account-scoped z_listtransactions.",
    snippet:
      "# Status: Planned on Zallet (:28232)\n# Available today as the account-scoped `z_listtransactions`.",
  },
  {
    method: "listunspent",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary:
      "Subsumed by Zallet z_listunspent, which now returns both shielded notes and transparent UTXOs.",
    snippet: retiredNote("# Use `z_listunspent` instead."),
  },
  {
    method: "lockunspent",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet with modified semantics.",
  },
  {
    method: "sendmany",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet z_sendmany or z_sendfromaccount.",
    snippet:
      '# Replaced by z_sendfromaccount / z_sendmany on Zallet (:28232)\nzallet rpc z_sendfromaccount "<account_uuid>" \'[{"address":"u1...","amount":"0.25"}]\' 1 null "FullPrivacy"',
  },
  {
    method: "sendtoaddress",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet z_sendfromaccount or z_sendmany.",
    snippet:
      '# Replaced by z_sendfromaccount / z_sendmany on Zallet (:28232)\nzallet rpc z_sendfromaccount "<account_uuid>" \'[{"address":"u1...","amount":"0.25"}]\' 1 null "FullPrivacy"',
  },
  {
    method: "settxfee",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; ZIP-317 fee calculation is always enforced by Zallet.",
    snippet: retiredNote("# Not needed: ZIP 317 fees are always used."),
  },
  {
    method: "signmessage",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Implemented in Zallet 0.1.0-beta.3.",
  },
  {
    method: "walletconfirmbackup",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by `zallet confirm-backup` CLI command.",
    snippet: retiredNote("# Internal to zcashd; use the `zallet confirm-backup` command."),
  },
  {
    method: "walletlock",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232) to re-lock the age-encrypted keystore.",
  },
  {
    method: "walletpassphrase",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232) to unlock the age-encrypted keystore.",
  },
  {
    method: "walletpassphrasechange",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Undecided",
    summary: "Undecided in Zallet; age keystore identity management currently uses CLI tooling.",
  },
  {
    method: "z_converttex",
    category: "shielded",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Implemented in both Zebra (:8232) and Zallet (:28232).",
  },
  {
    method: "z_exportkey",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232); supports Sapling extended spending keys only (Sprout retired).",
  },
  {
    method: "z_exportviewingkey",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232); accepts Unified Addresses, adds optional ivk boolean, and rejects Sprout.",
  },
  {
    method: "z_exportwallet",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned as ZeWIF export (likely via Zallet CLI).",
    snippet:
      "# Status: Planned on Zallet (:28232)\n# Planned as a ZeWIF export, likely a CLI command.",
  },
  {
    method: "z_getaddressforaccount",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232); accepts account UUID and returns account_uuid with time-based diversifier when no taddr.",
  },
  {
    method: "z_getbalance",
    category: "shielded",
    status: "removed",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary:
      "Removed in Zallet. Replace single-address z_getbalance calls with account-based z_getbalanceforaccount (or z_getbalances).",
    snippet:
      '# Served by Zallet JSON-RPC (:28232)\nzallet rpc z_getbalanceforaccount "<account_uuid>" 1',
  },
  {
    method: "z_getbalanceforaccount",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Account-based shielded + transparent balance query in Zallet (:28232).",
  },
  {
    method: "z_getbalanceforviewingkey",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary:
      "Replaced by z_getbalanceforaccount in Zallet (imported viewing keys are assigned an account UUID).",
    snippet:
      '# Replaced by account-scoped balance RPC on Zallet (:28232)\nzallet rpc z_listaccounts\nzallet rpc z_getbalanceforaccount "<account_uuid>" 1',
  },
  {
    method: "z_getmigrationstatus",
    category: "shielded",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Sprout-to-Sapling automatic migration is retired.",
    snippet: retiredNote(
      "# Sprout migration; Zallet does not support Sprout. May be revisited for a future pool migration.",
    ),
  },
  {
    method: "z_getnewaccount",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232); requires account_name parameter and accepts optional seedfp.",
  },
  {
    method: "z_getnewaddress",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet z_getnewaccount + z_getaddressforaccount.",
    snippet:
      '# Replaced by ZIP-32 / ZIP-316 unified account derivation on Zallet (:28232)\nzallet rpc z_getnewaccount "treasury-acct"\nzallet rpc z_getaddressforaccount "<account_uuid>"',
  },
  {
    method: "z_getnotescount",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232).",
  },
  {
    method: "z_getoperationresult",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232).",
  },
  {
    method: "z_getoperationstatus",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232).",
  },
  {
    method: "z_gettotalbalance",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Supported in Zallet (:28232) but deprecated; include_watchonly=false is not honored yet (prefer z_getbalanceforaccount).",
  },
  {
    method: "z_importkey",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232); supports Sapling extended spending keys only.",
  },
  {
    method: "z_importviewingkey",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232); supports Sapling extended full viewing keys only.",
  },
  {
    method: "z_importwallet",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by per-key z_importkey or `zallet migrate-zcashd-wallet` CLI.",
    snippet: retiredNote("# Use `z_importkey` per key, or `zallet migrate-zcashd-wallet`."),
  },
  {
    method: "z_listaccounts",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232) with updated account fields (include_addresses, account_uuid, name, seedfp, legacy_address_index).",
  },
  {
    method: "z_listaddresses",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Replaced",
    summary: "Replaced by Zallet listaddresses RPC.",
    snippet: retiredNote("# Use `listaddresses` instead."),
  },
  {
    method: "z_listoperationids",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232).",
  },
  {
    method: "z_listreceivedbyaddress",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    summary: "Planned in Zallet; use z_listtransactions or z_listunspent today.",
  },
  {
    method: "z_listunifiedreceivers",
    category: "shielded",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Implemented in both Zebra (:8232) and Zallet (:28232).",
  },
  {
    method: "z_listunspent",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary: "Moved to Zallet (:28232) with renamed fields and transparent UTXOs included.",
  },
  {
    method: "z_mergetoaddress",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Planned",
    compat: "pool_restricted",
    summary:
      "Planned in Zallet; zcashd-compat sidecar restricts Ironwood always and Orchard from NU6.3 onward.",
  },
  {
    method: "z_sendmany",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    compat: "pool_restricted",
    summary:
      "Moved to Zallet (:28232); requires fee=null (ZIP-317), supports broadcast flag, and zcashd-compat sidecar restricts Ironwood/NU6.3+ Orchard.",
  },
  {
    method: "z_setmigration",
    category: "shielded",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Sprout migration is no longer supported.",
    snippet: retiredNote(
      "# Sprout migration; Zallet does not support Sprout. May be revisited for a future pool migration.",
    ),
  },
  {
    method: "z_shieldcoinbase",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    compat: "pool_restricted",
    summary:
      'Moved to Zallet (:28232); rejects "*" wildcard fromaddress, requires fee=null, and sidecar restricts Ironwood/NU6.3+ Orchard.',
  },
  {
    method: "z_viewtransaction",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to Zallet (:28232) with enriched status, confirmations, blockhash, accounts, transparent I/O, and walletInternal fields.",
  },
  {
    method: "zcbenchmark",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; internal zcashd benchmarking RPC is out of scope.",
    snippet: retiredNote("# Out of scope for a validator node."),
  },
  {
    method: "zcsamplejoinsplit",
    category: "wallet",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Sprout JoinSplit test RPC is removed.",
    snippet: retiredNote("# Sprout-only."),
  },
  {
    method: "z_getpaymentdisclosure",
    category: "disclosure",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Sprout-only payment disclosure is removed.",
    snippet: retiredNote("# Sprout-only, like `z_validatepaymentdisclosure`."),
  },
  {
    method: "z_validatepaymentdisclosure",
    category: "disclosure",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; Sprout-only payment disclosure verification is removed.",
    snippet: retiredNote("# Sprout-only."),
  },
  {
    method: "dumpwallet",
    category: "hidden",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary:
      "Removed in zcashd 6.x / retired in Z3; Zallet plans ZeWIF export via z_exportwallet / CLI.",
    snippet: retiredNote(
      "# Already removed from zcashd. Zallet plans a ZeWIF export (`z_exportwallet`) instead.",
    ),
  },
  {
    method: "invalidateblock",
    category: "hidden",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary: "Directly supported by Zebra JSON-RPC (Regtest / testing).",
  },
  {
    method: "reconsiderblock",
    category: "hidden",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Partial",
    summary:
      "Supported by Zebra JSON-RPC; returns an array of reconsidered block hashes instead of null.",
  },
  {
    method: "resendwallettransactions",
    category: "hidden",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Undecided",
    summary:
      "Undecided in Zallet; re-broadcast raw transactions via Zebra sendrawtransaction if needed.",
  },
  {
    method: "setmocktime",
    category: "hidden",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; test-only mock clock RPC is out of scope.",
    snippet: retiredNote("# Test-only; out of scope for a validator node."),
  },

  // New Zebra 7.0 JSON-RPCs (5)
  {
    method: "getbestblockheightandhash",
    kind: "zebra_new",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "New",
    summary:
      "New Zebra-only RPC returning atomic tip height and hash together to prevent torn reads.",
  },
  {
    method: "getstandardfee",
    kind: "zebra_new",
    category: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "New",
    summary:
      "New Zebra-only RPC returning recommended ZIP-317 fee per logical action ({standard_fee, version}).",
  },
  {
    method: "generatetoaddress",
    kind: "zebra_new",
    category: "generating",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "New",
    summary:
      "New Zebra-only Regtest RPC that mines blocks paying the coinbase to a specified address.",
  },
  {
    method: "preciousblock",
    kind: "zebra_new",
    category: "hidden",
    catalogCategory: "blockchain",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "New",
    summary: "New Zebra-only RPC marking a non-finalized equal-work chain tip as preferred.",
  },
  {
    method: "rpc.discover",
    kind: "zebra_new",
    category: "control",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "New",
    summary: "New Zebra OpenRPC schema discovery endpoint.",
  },

  // New Zallet 0.1.0-beta.3 JSON-RPCs (14)
  {
    method: "getwalletstatus",
    kind: "zallet_new",
    category: "wallet",
    catalogCategory: "control",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet read-only status RPC returning sync height, readiness, and wallet state.",
  },
  {
    method: "pczt_create",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary:
      "New Zallet RPC creating an unproven/unsigned Partially Constructed Zcash Transaction (PCZT).",
    snippet: zalletNewRpcSnippet(
      "pczt_create",
      '\'[{"address":"u1...","amount":"0.1"}]\' 1 "FullPrivacy"',
    ),
  },
  {
    method: "pczt_prove",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC adding Sapling/Orchard/Ironwood zero-knowledge proofs to a PCZT.",
    snippet: zalletNewRpcSnippet("pczt_prove", '"<pczt_hex>"'),
  },
  {
    method: "pczt_sign",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC signing PCZT inputs with explicit privacy policy acknowledgement.",
    snippet: zalletNewRpcSnippet("pczt_sign", '"<pczt_hex>"'),
  },
  {
    method: "pczt_combine",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC merging multi-party PCZT proofs and signatures.",
    snippet: zalletNewRpcSnippet("pczt_combine", '\'["<pczt_hex_a>","<pczt_hex_b>"]\''),
  },
  {
    method: "pczt_inspect",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary:
      "New Zallet RPC inspecting PCZT inputs, outputs, fee, and privacy policy before signing.",
    snippet: zalletNewRpcSnippet("pczt_inspect", '"<pczt_hex>"'),
  },
  {
    method: "pczt_extract",
    kind: "zallet_new",
    category: "rawtransactions",
    catalogCategory: "pczt",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC finalizing and extracting raw transaction hex from a completed PCZT.",
    snippet: zalletNewRpcSnippet("pczt_extract", '"<pczt_hex>"'),
  },
  {
    method: "z_getaccount",
    kind: "zallet_new",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC returning details for a single account by account_uuid.",
    snippet: zalletNewRpcSnippet("z_getaccount", '"<account_uuid>"'),
  },
  {
    method: "z_getbalances",
    kind: "zallet_new",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet RPC returning balances across all independent spending authorities.",
    snippet: zalletNewRpcSnippet("z_getbalances", "1"),
  },
  {
    method: "z_importaddress",
    kind: "zallet_new",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary:
      "New Zallet RPC importing a transparent P2PKH pubkey or P2SH redeem script into an account UUID.",
    snippet: zalletNewRpcSnippet("z_importaddress", '"<account_uuid>" "<pubkey_or_script_hex>"'),
  },
  {
    method: "z_listtransactions",
    kind: "zallet_new",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet account-scoped transaction listing RPC.",
    snippet: zalletNewRpcSnippet("z_listtransactions", '"<account_uuid>"'),
  },
  {
    method: "z_recoveraccounts",
    kind: "zallet_new",
    category: "wallet",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary:
      "New Zallet RPC re-creating accounts from existing seeds (name, seedfp, zip32_account_index, birthday_height).",
    snippet: zalletNewRpcSnippet(
      "z_recoveraccounts",
      '"<seedfp>" \'[{"name":"main","account_index":0}]\'',
    ),
  },
  {
    method: "z_sendfromaccount",
    kind: "zallet_new",
    category: "shielded",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary:
      "New Zallet synchronous send RPC isolated to an account UUID with explicit fund_source and privacy_policy.",
    snippet: zalletNewRpcSnippet(
      "z_sendfromaccount",
      '"<account_uuid>" \'[{"address":"u1...","amount":"0.5"}]\' 1 null "FullPrivacy"',
    ),
  },
  {
    method: "rpc.discover",
    kind: "zallet_new",
    category: "control",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "New",
    summary: "New Zallet OpenRPC schema discovery endpoint.",
  },

  // ZMQ, REST, and notification hook integration rules (9)
  {
    method: "zmqpubhashblock",
    kind: "zmq_topic",
    category: "zmq",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary:
      "Zebra does not implement ZeroMQ; replace zmqpubhashblock with Zebra indexer ChainTipChange gRPC stream or [notify] block_notify_command.",
    snippet:
      '# zebrad.toml: replace ZMQ topic zmqpubhashblock with Zebra indexer gRPC stream\n[rpc]\nindexer_listen_addr = "127.0.0.1:8234" # ChainTipChange / MempoolChange',
  },
  {
    method: "zmqpubrawblock",
    kind: "zmq_topic",
    category: "zmq",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary:
      "Zebra does not implement ZeroMQ; replace zmqpubrawblock with Zebra indexer NonFinalizedStateChange stream + getblock(verbosity=0).",
    snippet:
      '# zebrad.toml: replace ZMQ topic zmqpubrawblock with Zebra indexer gRPC stream\n[rpc]\nindexer_listen_addr = "127.0.0.1:8234" # ChainTipChange / MempoolChange',
  },
  {
    method: "zmqpubhashtx",
    kind: "zmq_topic",
    category: "zmq",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary:
      "Zebra does not implement ZeroMQ; replace zmqpubhashtx with Zebra indexer MempoolChange stream.",
    snippet:
      '# zebrad.toml: replace ZMQ topic zmqpubhashtx with Zebra indexer gRPC stream\n[rpc]\nindexer_listen_addr = "127.0.0.1:8234" # ChainTipChange / MempoolChange',
  },
  {
    method: "zmqpubrawtx",
    kind: "zmq_topic",
    category: "zmq",
    status: "changed_behavior",
    owner: "zebra",
    upstreamStatus: "Replaced",
    summary:
      "Zebra does not implement ZeroMQ; replace zmqpubrawtx with Zebra indexer MempoolChange stream + getrawtransaction.",
    snippet:
      '# zebrad.toml: replace ZMQ topic zmqpubrawtx with Zebra indexer gRPC stream\n[rpc]\nindexer_listen_addr = "127.0.0.1:8234" # ChainTipChange / MempoolChange',
  },
  {
    method: "/rest/",
    kind: "rest_endpoint",
    category: "rest",
    status: "removed",
    owner: "none",
    upstreamStatus: "Undecided",
    summary:
      "Legacy zcashd HTTP REST interface (/rest/block/*, /rest/tx/*, -rest) is not supported in Zebra.",
    snippet:
      '# Legacy HTTP /rest/* is unsupported in Zebra. Use JSON-RPC (:8232):\ncurl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"getblock","params":["<hash>", 1]}\' http://127.0.0.1:8232',
  },
  {
    method: "-blocknotify",
    kind: "notify_hook",
    category: "hooks",
    status: "supported_zebra",
    owner: "zebra",
    upstreamStatus: "Done",
    summary:
      "Supported in zebrad.toml under [notify] block_notify_command (%s = new tip hash; runs only near network tip).",
    snippet: '# zebrad.toml\n[notify]\nblock_notify_command = "/usr/local/bin/on-new-tip.sh %s"',
  },
  {
    method: "-walletnotify",
    kind: "notify_hook",
    category: "hooks",
    status: "moved_zallet",
    owner: "zallet",
    upstreamStatus: "Done",
    summary:
      "Moved to zallet.toml under [external] notify (%s = txid; converted by `zallet migrate-zcash-conf`).",
    snippet: '# zallet.toml\n[external]\nnotify = "/usr/local/bin/on-wallet-tx.sh %s"',
  },
  {
    method: "-txexpirynotify",
    kind: "notify_hook",
    category: "hooks",
    status: "removed",
    owner: "none",
    upstreamStatus: "Undecided",
    summary:
      "No direct hook in Zebra or Zallet; MempoolChange reports invalidated transactions without distinguishing expiry.",
    snippet:
      "# No hook. The indexer `MempoolChange` stream reports expired transactions as invalidated, without distinguishing expiry from other removals.",
  },
  {
    method: "-alertnotify",
    kind: "notify_hook",
    category: "hooks",
    status: "removed",
    owner: "none",
    upstreamStatus: "Retired",
    summary: "Retired in Z3; legacy Zcash P2P alert system was decommissioned.",
    snippet: "# The Zcash alert system is retired; `zcashd` no longer sends alerts.",
  },
];

function resolveEntryIdPrefix(kind: MigrationEntryKind): {
  readonly prefix: "legacy" | "zebra" | "zallet" | "integration";
  readonly origin: CatalogOrigin;
} {
  if (kind === "legacy_rpc") return { prefix: "legacy", origin: "zcashd_legacy" };
  if (kind === "zebra_new") return { prefix: "zebra", origin: "zebra_new" };
  if (kind === "zallet_new") return { prefix: "zallet", origin: "zallet_new" };
  return { prefix: "integration", origin: "integration" };
}

function resolveCatalogCategory(
  category: MigrationRuleCategory,
  override?: CatalogCategory,
): CatalogCategory {
  if (override) return override;
  if (category === "addressindex") return "address_index";
  if (category === "shielded") return "wallet";
  return category;
}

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
    if (upstreamStatus === "Planned") return "Zebra (Planned)";
    if (upstreamStatus === "Deferred") return "Zebra (Deferred to v2 P2P)";
    return "Zebra 7.0.0-rc.0";
  }
  if (upstreamStatus === "Planned") return "Zallet (Planned)";
  if (upstreamStatus === "Undecided") return "Zallet (Undecided)";
  return "Zallet 0.1.0-beta.3";
}

function resolveDefaultSnippet(
  method: string,
  kind: MigrationEntryKind,
  owner: MigrationRuleOwner,
  upstreamStatus: UpstreamMigrationStatus,
): string {
  if (kind === "zallet_new") return zalletNewRpcSnippet(method);
  if (owner === "zaino") return ZAINO_GRPC_SNIPPET;
  if (owner === "zebra") {
    if (upstreamStatus === "Deferred") return ZEBRA_P2P_DEFERRED_SNIPPET;
    return zebraJsonRpcSnippet(method);
  }
  if (owner === "zallet") {
    if (upstreamStatus === "Planned") return ZALLET_PLANNED_SNIPPET;
    if (upstreamStatus === "Undecided") return ZALLET_UNDECIDED_SNIPPET;
    return zalletServedRpcSnippet(method);
  }
  return "";
}

function inferSnippetLang(snippet: string): SnippetLang {
  if (snippet.startsWith("//")) return "typescript";
  if (snippet.includes("curl ") || snippet.includes("zallet rpc ")) return "bash";
  return "toml";
}

function resolveSidecarMetadata(compat: ZcashdCompatSupport): {
  readonly sidecarCompat: SidecarCompatMode;
  readonly sidecarMarker: "" | "†" | "*";
} {
  if (compat === "excluded") return { sidecarCompat: "excluded", sidecarMarker: "*" };
  if (compat === "pool_restricted") return { sidecarCompat: "pool_restricted", sidecarMarker: "†" };
  if (compat === "not_applicable") return { sidecarCompat: "z3_only", sidecarMarker: "" };
  return { sidecarCompat: "supported", sidecarMarker: "" };
}

const BUILT_PAIRS: ReadonlyArray<readonly [RpcMigrationRule, Z3CatalogEntry]> =
  /*#__PURE__*/ CATALOG_SPECS.map((spec) => {
    const kind: MigrationEntryKind = spec.kind ?? "legacy_rpc";
    const { prefix, origin } = resolveEntryIdPrefix(kind);
    const id = `${prefix}:${spec.method}`;
    const compat: ZcashdCompatSupport =
      spec.compat ??
      (kind === "zebra_new" || kind === "zallet_new" ? "not_applicable" : "supported");
    const sinceVersion = resolveSinceVersion(spec.owner, spec.upstreamStatus);
    const snippet =
      spec.snippet ?? resolveDefaultSnippet(spec.method, kind, spec.owner, spec.upstreamStatus);
    const partialWarnings = PARTIAL_WARNINGS_BY_ID[id];
    const parameterHazards = PARAMETER_HAZARDS_BY_ID[id];
    const upstreamDisposition: UpstreamDisposition =
      spec.upstreamStatus === "New" ? "Done" : spec.upstreamStatus;
    const isPartial =
      spec.upstreamStatus === "Partial" || Boolean(partialWarnings && partialWarnings.length > 0);
    const fieldDiffWarning =
      partialWarnings && partialWarnings.length > 0 ? partialWarnings.join(" ") : undefined;
    const { sidecarCompat, sidecarMarker } = resolveSidecarMetadata(compat);

    return [
      {
        id,
        legacyMethod: spec.method,
        category: spec.category,
        status: spec.status,
        targetService: spec.owner,
        owner: spec.owner,
        upstreamStatus: spec.upstreamStatus,
        zcashdCompat: compat,
        sinceVersion,
        entryKind: kind,
        summary: spec.summary,
        replacementExample: snippet.replace(/\\\n\s*/g, " ").replace(/\n+/g, " ; "),
        ...(partialWarnings ? { partialWarnings } : {}),
        ...(parameterHazards ? { parameterHazards } : {}),
      },
      {
        id,
        method: spec.method,
        origin,
        category: resolveCatalogCategory(spec.category, spec.catalogCategory),
        status: spec.status,
        upstreamOwner: spec.owner,
        upstreamStatus: upstreamDisposition,
        sinceVersion,
        isPartial,
        ...(fieldDiffWarning ? { fieldDiffWarning } : {}),
        sidecarMarker,
        sidecarCompat,
        summary: spec.summary,
        replacementLang: inferSnippetLang(snippet),
        replacementExample: snippet,
        ...(parameterHazards ? { parameterHazards } : {}),
      },
    ] as const;
  });

export const RPC_MIGRATION_CATALOG: readonly RpcMigrationRule[] = /*#__PURE__*/ BUILT_PAIRS.map(
  (pair) => pair[0],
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

export const Z3_FULL_CATALOG: readonly Z3CatalogEntry[] = /*#__PURE__*/ BUILT_PAIRS.map(
  (pair) => pair[1],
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
