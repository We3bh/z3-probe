/**
 * Client-neutral Zcash validator & indexer detection plus verified Mainnet
 * end-of-support (EOS) halt height schedules for Zebra and Zakura releases.
 * Browser-safe shared module (zero Node.js runtime imports).
 * Dual-licensed under MIT OR Apache-2.0.
 */

export type ValidatorClientKind = "zebra" | "zakura" | "unknown";
export type IndexerClientKind = "zaino" | "ztreamer" | "lightwalletd" | "unknown";
export type NodeEosSeverity = "ok" | "warning" | "halted";

export interface DetectedNodeClient {
  readonly kind: ValidatorClientKind;
  readonly version: string | null;
}

export interface NodeEosStatus {
  readonly clientKind: Exclude<ValidatorClientKind, "unknown">;
  readonly releaseVersion: string;
  readonly eosHeight: number;
  readonly remainingBlocks: number;
  readonly estimatedHoursRemaining: number;
  readonly warnWindowBlocks: number;
  readonly status: NodeEosSeverity;
}

/** Post-NU7 (ZIP 259) Mainnet target block spacing in seconds. */
export const POST_NU7_BLOCK_SPACING_SECONDS = 25;
export const POST_NU7_BLOCKS_PER_DAY = (24 * 60 * 60) / POST_NU7_BLOCK_SPACING_SECONDS; // 3,456

interface EosReleaseEntry {
  readonly eosHeight: number;
  readonly warnDays: number;
}

const ZEBRA_7_EOS: EosReleaseEntry = { eosHeight: 3_684_728, warnDays: 7 };
const ZEBRA_8_EOS: EosReleaseEntry = { eosHeight: 3_777_123, warnDays: 7 };
const ZAKURA_110_EOS: EosReleaseEntry = { eosHeight: 3_728_739, warnDays: 3 };
const ZAKURA_111_EOS: EosReleaseEntry = { eosHeight: 3_752_904, warnDays: 3 };

/**
 * Verified Mainnet last-supported block heights from upstream `end_of_support.rs`
 * in `ZcashFoundation/zebra` and `zakura-core/zakura`.
 */
export const MAINNET_EOS_SCHEDULES: Readonly<
  Record<Exclude<ValidatorClientKind, "unknown">, Readonly<Record<string, EosReleaseEntry>>>
> = {
  zebra: {
    "7.0.0": ZEBRA_7_EOS,
    "7.2.0": ZEBRA_7_EOS,
    "8.0.0": ZEBRA_8_EOS,
    "8.0.1": ZEBRA_8_EOS,
  },
  zakura: {
    "1.10.0": ZAKURA_110_EOS,
    "1.10.1": ZAKURA_110_EOS,
    "1.10.2": ZAKURA_110_EOS,
    "1.10.3": ZAKURA_110_EOS,
    "1.11.0": ZAKURA_111_EOS,
  },
};

const VALIDATOR_CLIENT_RE = /(zakura|zebra)(?:[:/\s]+v?(\d+\.\d+\.\d+))?/i;

export function detectValidatorClient(subversion?: string | null): DetectedNodeClient {
  const m = VALIDATOR_CLIENT_RE.exec((subversion ?? "").trim());
  if (!m) return { kind: "unknown", version: null };
  return {
    kind: m[1]!.toLowerCase() as Exclude<ValidatorClientKind, "unknown">,
    version: m[2] ?? null,
  };
}

export function detectIndexerClient(vendor?: string | null): IndexerClientKind {
  const raw = (vendor ?? "").trim().toLowerCase();
  return raw.includes("ztreamer")
    ? "ztreamer"
    : raw.includes("zaino")
      ? "zaino"
      : raw.includes("lightwallet")
        ? "lightwalletd"
        : "unknown";
}

/**
 * Computes deterministic Mainnet EOS halt countdown for a known Zebra or Zakura
 * release. Returns null for testnet/regtest or unrecognized versions so the UI
 * never displays fabricated halt dates.
 */
export function evaluateNodeEosStatus(params: {
  readonly subversion?: string | null;
  readonly chain?: string | null;
  readonly tipHeight: number;
}): NodeEosStatus | null {
  if (!/^main(?:net)?$/i.test((params.chain ?? "").trim())) return null;
  if (!Number.isFinite(params.tipHeight) || params.tipHeight <= 0) return null;

  const { kind, version } = detectValidatorClient(params.subversion);
  if (kind === "unknown" || !version) return null;
  const entry = MAINNET_EOS_SCHEDULES[kind][version];
  if (!entry) return null;

  const remainingBlocks = entry.eosHeight - Math.floor(params.tipHeight);
  const warnWindowBlocks = entry.warnDays * POST_NU7_BLOCKS_PER_DAY;
  const estimatedHoursRemaining =
    remainingBlocks <= 0
      ? 0
      : Math.round(((remainingBlocks * POST_NU7_BLOCK_SPACING_SECONDS) / 3600) * 10) / 10;

  return {
    clientKind: kind,
    releaseVersion: version,
    eosHeight: entry.eosHeight,
    remainingBlocks,
    estimatedHoursRemaining,
    warnWindowBlocks,
    status:
      remainingBlocks <= 0 ? "halted" : remainingBlocks <= warnWindowBlocks ? "warning" : "ok",
  };
}

export const formatEosDuration = (hours: number): string =>
  !Number.isFinite(hours) || hours <= 0
    ? "0h"
    : hours >= 48
      ? `${(hours / 24).toFixed(1)}d`
      : `${Math.round(hours)}h`;

export function formatEosSummary(eos: NodeEosStatus): string {
  const h = eos.eosHeight.toLocaleString("en-US");
  return eos.status === "halted"
    ? `EOS HALTED (#${h})`
    : `EOS #${h} (~${formatEosDuration(eos.estimatedHoursRemaining)} / ${eos.remainingBlocks.toLocaleString("en-US")} blks)`;
}
