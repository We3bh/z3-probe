/**
 * Core Read-Only Contracts & Allowlists for z3-probe.
 * Dual-licensed under MIT OR Apache-2.0.
 */

export const READ_ONLY_ZEBRA_METHODS = [
  "getblockchaininfo",
  "getnetworkinfo",
  "getpeerinfo",
  "getmempoolinfo",
  "getblockcount",
  "getblockhash",
  "getblock",
  "rpc.discover",
] as const;

export type AllowedZebraMethod = (typeof READ_ONLY_ZEBRA_METHODS)[number];

export const READ_ONLY_ZAINO_METHODS = [
  "GetLightdInfo",
  "GetLatestBlock",
  "GetBlock",
  "GetTreeState",
  "GetTransaction",
] as const;

export type AllowedZainoMethod = (typeof READ_ONLY_ZAINO_METHODS)[number];

export const READ_ONLY_ZAINO_RPC_METHODS = [
  "getblockchaininfo",
  "getblockcount",
  "getinfo",
] as const;

export type AllowedZainoRpcMethod = (typeof READ_ONLY_ZAINO_RPC_METHODS)[number];

export const READ_ONLY_ZALLET_METHODS = ["getwalletstatus", "rpc.discover"] as const;

export type AllowedZalletMethod = (typeof READ_ONLY_ZALLET_METHODS)[number];

export function assertReadOnlyMethod<T extends string>(
  method: string,
  allowlist: readonly T[],
  daemonName: string,
): asserts method is T {
  if (!(allowlist as readonly string[]).includes(method)) {
    throw new Error(
      `[SECURITY_READ_ONLY_VIOLATION] Method "${method}" is not permitted on ${daemonName}.`,
    );
  }
}

export type DaemonConnectivity = "online" | "syncing" | "degraded" | "offline" | "not_configured";

export interface ValuePoolSummary {
  id: string;
  monitored: boolean;
  chainValueZec?: number;
  chainValueZat?: number;
}

export interface ZebraNodeStatus {
  connectivity: DaemonConnectivity;
  chain: string;
  blocks: number;
  headers: number;
  estimatedHeight: number;
  verificationProgress: number;
  peerCount: number;
  mempoolTxCount: number;
  subversion: string;
  rpcLatencyMs: number;
  clientKind?: "zebra" | "zakura" | "unknown";
  eosHeight?: number;
  eosRemainingBlocks?: number;
  eosStatus?: "ok" | "warning" | "halted";
  consensusBranchId?: string;
  nextBlockBranchId?: string;
  valuePools?: ValuePoolSummary[];
  healthy?: boolean;
  ready?: boolean;
  metrics?: Record<string, number>;
  errorMessage?: string;
}

export interface ZainoIndexerStatus {
  connectivity: DaemonConnectivity;
  version: string;
  vendor: string;
  chainName: string;
  indexedHeight: number;
  consensusBranchId: string;
  grpcLatencyMs: number;
  backingSubversion?: string;
  pqTransparentSupport?: boolean;
  pqCompactSupport?: boolean;
  rpcReachable?: boolean;
  rpcLatencyMs?: number;
  errorMessage?: string;
}

export interface ZalletWalletStatus {
  connectivity: DaemonConnectivity;
  version?: string;
  scannedHeight?: number;
  rpcLatencyMs?: number;
  errorMessage?: string;
}

export interface LatencyPercentiles {
  p50: number | null;
  p95: number | null;
}

export interface LatencySummary {
  zebra: LatencyPercentiles;
  zaino: LatencyPercentiles;
  zallet: LatencyPercentiles;
}

export interface Z3HealthSnapshot {
  timestampMs: number;
  timestampSec?: number;
  demoMode: boolean;
  publicDemoMode?: boolean;
  zebra: ZebraNodeStatus;
  zaino: ZainoIndexerStatus;
  zallet: ZalletWalletStatus;
  indexerLagBlocks: number;
  overallStatus?: DaemonConnectivity;
  latencies?: LatencySummary;
}

export const HISTORY_WINDOWS = ["15m", "1h", "6h", "24h"] as const;
export type HistoryWindow = (typeof HISTORY_WINDOWS)[number];

export interface ColumnarHistoryResponse {
  window: HistoryWindow;
  timestamps: number[];
  zebraHeight: Array<number | null>;
  zainoHeight: Array<number | null>;
  lagBlocks: Array<number | null>;
  zebraRpcMs: Array<number | null>;
  zainoGrpcMs: Array<number | null>;
  peerCount: Array<number | null>;
  mempoolTxCount: Array<number | null>;
  latencies: LatencySummary;
}

export type MigrationRuleStatus =
  "supported_zebra" | "moved_zallet" | "moved_zaino" | "changed_behavior" | "removed";

export type MigrationRuleCategory =
  | "control"
  | "blockchain"
  | "addressindex"
  | "mining"
  | "generating"
  | "network"
  | "rawtransactions"
  | "util"
  | "wallet"
  | "shielded"
  | "disclosure"
  | "hidden"
  | "rest"
  | "zmq"
  | "hooks";

export type MigrationRuleOwner = "zebra" | "zallet" | "zaino" | "none";

export type UpstreamMigrationStatus =
  | "Done"
  | "Partial"
  | "Stub"
  | "Replaced"
  | "Planned"
  | "Deferred"
  | "Undecided"
  | "Retired"
  | "New";

export type ZcashdCompatSupport = "supported" | "pool_restricted" | "excluded" | "not_applicable";

export type MigrationEntryKind =
  | "legacy_rpc"
  | "new_zebra_rpc"
  | "new_zallet_rpc"
  | "zebra_new"
  | "zallet_new"
  | "zmq_topic"
  | "rest_interface"
  | "rest_endpoint"
  | "notify_hook";

export type MigrationSourceLanguage =
  | "shell"
  | "curl"
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "conf"
  | "jsonrpc"
  | "unknown";

export interface ParameterHazard {
  id: string;
  severity: "error" | "warning" | "note";
  message: string;
  remediation?: string;
}

export interface RpcMigrationRule {
  id?: string;
  legacyMethod: string;
  category: MigrationRuleCategory;
  status: MigrationRuleStatus;
  targetService: "zebra" | "zallet" | "zaino" | "none";
  owner?: MigrationRuleOwner;
  upstreamStatus?: UpstreamMigrationStatus;
  zcashdCompat?: ZcashdCompatSupport;
  sinceVersion?: string;
  entryKind?: MigrationEntryKind;
  summary: string;
  replacementExample: string;
  partialWarnings?: readonly string[];
  parameterHazards?: readonly ParameterHazard[];
}

export interface MigrationFinding {
  token: string;
  lineNumber: number;
  rule: RpcMigrationRule;
  ruleId?: string;
  filePath?: string;
  column?: number;
  snippet?: string;
  language?: MigrationSourceLanguage;
  hazards?: ParameterHazard[];
}

export interface MigrationAuditReport {
  scannedLines: number;
  scannedFiles?: number;
  totalFindings: number;
  countsByStatus: Record<MigrationRuleStatus, number>;
  summaryByUpstreamStatus?: Record<string, number>;
  hazardCount?: number;
  findings: MigrationFinding[];
  markdownSummary: string;
  generatedAt?: string;
}

export interface MigrationCatalogResponse {
  total: number;
  rules: RpcMigrationRule[];
  countsByUpstreamStatus: Record<string, number>;
  countsByStatus?: Record<MigrationRuleStatus, number>;
}

export interface SanitizedSupportBundle {
  generatedAtIso: string;
  cockpitVersion: string;
  redactionApplied: true;
  redactedFieldCount: number;
  ipAddressesRedacted: boolean;
  latestSnapshot: Z3HealthSnapshot | null;
  recentLagHistory: Array<{
    timestampMs: number;
    timestampSec?: number;
    indexerLagBlocks: number;
    zebraRpcMs: number;
    zainoGrpcMs: number;
  }>;
  sanitizedConfigs: Record<string, string>;
  redactionBreakdown?: Record<string, number>;
}

export type SmokeCheckStatus = "ok" | "degraded" | "offline" | "not_configured" | "skipped";

export interface SmokeTestCheck {
  service: "zebra" | "zaino" | "zallet";
  method: string;
  status: SmokeCheckStatus;
  latencyMs?: number;
  errorMessage?: string;
}

export interface SmokeTestReport {
  pinnedTargets?: boolean;
  readOnlyEnforced: true;
  ok?: boolean;
  checks: SmokeTestCheck[];
  skippedNonReadOnlyMethods?: string[];
}

export type SchemaDiffTarget = "zebra" | "zallet" | "all";

export type SchemaDiffNodeStatus =
  "ok" | "degraded" | "unsupported_method" | "offline" | "not_configured";

export type {
  AllowedZainoParityMethod,
  CompareIndexerOptions,
  IndexerCompactBlockSnapshot,
  IndexerLightdInfoSnapshot,
  IndexerParityCheck,
  IndexerParityCheckCategory,
  IndexerParityCheckStatus,
  IndexerParityReport,
  IndexerParityVerdict,
  IndexerProbeSnapshot,
  IndexerTreeStateSnapshot,
  MappedLightwalletdFlag,
  SampleIndexerPresetId,
  ZainoConfigMigrationResult,
} from "./migration/indexerParity.ts";
export {
  isTorSwiftNotFoundMessage,
  READ_ONLY_ZAINO_PARITY_METHODS,
  TOR_SWIFT_NOT_FOUND_SUBSTRINGS,
} from "./migration/indexerParity.ts";

export const STRICT_CSP_HEADER =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; frame-ancestors 'none'";
