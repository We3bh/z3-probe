import { AlertTriangle, CheckCircle2, GitBranch, Layers } from "lucide-react";
import type { ValuePoolSummary, Z3HealthSnapshot } from "../../../shared/contracts.ts";

export interface ConsensusPoolsBarProps {
  readonly snapshot: Z3HealthSnapshot | null;
}

const KNOWN_BRANCH_UPGRADES: Readonly<Record<string, string>> = {
  "5ba81b19": "Overwinter",
  "76b809bb": "Sapling",
  "2bb40e60": "Blossom",
  f5b9230b: "Heartwood",
  e9ff75a6: "Canopy",
  c2d6d0b4: "NU5",
  c8e71055: "NU6",
  "4dec4df0": "NU6.1",
  "37519621": "NU6.2",
  "37a5165b": "NU6.3",
};

const KNOWN_POOL_LABELS: Readonly<Record<string, string>> = {
  transparent: "Transparent",
  sprout: "Sprout",
  sapling: "Sapling",
  orchard: "Orchard",
  ironwood: "Ironwood",
  lockbox: "Lockbox",
};

const POOL_DOT_CLASSES: Readonly<Record<string, string>> = {
  transparent: "bg-zinc-400",
  sprout: "bg-purple-400",
  sapling: "bg-sky-400",
  orchard: "bg-emerald-400",
  ironwood: "bg-[#F4B728]",
  lockbox: "bg-[#F4B728]",
};

const WHOLE_ZEC_FMT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

const FRAC_ZEC_FMT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

export function normalizeConsensusBranchId(raw?: string): string {
  if (!raw) return "";
  return raw.trim().replace(/^0x/i, "").toLowerCase();
}

function formatBranchDisplay(normalized: string): string {
  if (!normalized) return "—";
  if (/^[0-9a-f]{8}$/.test(normalized)) {
    return `0x${normalized}`;
  }
  return normalized.toUpperCase();
}

export function resolveConsensusUpgradeBadge(rawBranchId?: string): string {
  const normalized = normalizeConsensusBranchId(rawBranchId);
  if (!normalized) return "Awaiting Tip";
  const known = KNOWN_BRANCH_UPGRADES[normalized];
  if (known) return known;
  if (/^nu\d+(?:\.\d+)?$/.test(normalized)) return normalized.toUpperCase();
  if (/^[0-9a-f]{8}$/.test(normalized)) return "Post-NU8";
  return "Custom";
}

export function formatValuePoolName(poolId: string): string {
  const key = poolId.trim().toLowerCase();
  if (!key) return "Pool";
  return KNOWN_POOL_LABELS[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1)}`;
}

export function formatValuePoolAmount(pool: ValuePoolSummary): string {
  const zec =
    typeof pool.chainValueZec === "number" && Number.isFinite(pool.chainValueZec)
      ? pool.chainValueZec
      : typeof pool.chainValueZat === "number" && Number.isFinite(pool.chainValueZat)
        ? pool.chainValueZat / 1e8
        : null;

  if (zec === null) {
    return pool.monitored ? "Monitored" : "Unmonitored";
  }
  const formatted =
    zec !== 0 && Math.abs(zec) < 1 ? FRAC_ZEC_FMT.format(zec) : WHOLE_ZEC_FMT.format(zec);
  return `${formatted} ZEC`;
}

export function ConsensusPoolsBar({ snapshot }: ConsensusPoolsBarProps) {
  const zebraBranch = normalizeConsensusBranchId(snapshot?.zebra.consensusBranchId);
  const nextBranch = normalizeConsensusBranchId(snapshot?.zebra.nextBlockBranchId);
  const zainoBranch = normalizeConsensusBranchId(snapshot?.zaino.consensusBranchId);

  const activeBranch = zebraBranch || zainoBranch;
  const upgradeBadge = resolveConsensusUpgradeBadge(activeBranch);
  const bothBranchesPresent = zebraBranch.length > 0 && zainoBranch.length > 0;
  const branchesSynced = bothBranchesPresent && zebraBranch === zainoBranch;
  const hasUpcomingUpgrade =
    zebraBranch.length > 0 && nextBranch.length > 0 && nextBranch !== zebraBranch;

  const pools = snapshot?.zebra.valuePools ?? [];

  return (
    <section
      aria-label="Consensus Branch and Shielded Value Pools"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#131318] px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
        <span className="inline-flex items-center gap-1.5 text-[11px] tracking-wider text-zinc-400 uppercase">
          <GitBranch className="h-3.5 w-3.5 text-[#F4B728]" />
          <span>Consensus</span>
        </span>

        <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-semibold text-zinc-100">
          {formatBranchDisplay(activeBranch)}
        </span>

        <span className="rounded border border-[#F4B728]/40 bg-[#F4B728]/12 px-2 py-0.5 text-[11px] font-semibold text-[#F4B728]">
          {upgradeBadge}
        </span>

        {bothBranchesPresent &&
          (branchesSynced ? (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              <span>Branch Synced</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-300">
              <AlertTriangle className="h-3 w-3" />
              <span>
                Branch Mismatch ({formatBranchDisplay(zebraBranch)} vs{" "}
                {formatBranchDisplay(zainoBranch)})
              </span>
            </span>
          ))}

        {hasUpcomingUpgrade && (
          <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200">
            Next Block: {formatBranchDisplay(nextBranch)} (
            {resolveConsensusUpgradeBadge(nextBranch)})
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
        <span className="mr-1 inline-flex items-center gap-1 text-zinc-400 uppercase">
          <Layers className="h-3 w-3 text-[#F4B728]" />
          <span>Value Pools</span>
        </span>

        {pools.length === 0 ? (
          <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 text-zinc-500">
            Pending Zebra getblockchaininfo
          </span>
        ) : (
          pools.map((pool) => {
            const key = pool.id.trim().toLowerCase();
            const dotCls = POOL_DOT_CLASSES[key] ?? "bg-zinc-400";
            return (
              <span
                key={pool.id}
                className="inline-flex items-center gap-1.5 rounded border border-[#23232B] bg-[#0C0C0F] px-2 py-0.5 text-zinc-200"
              >
                <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                <span className="text-zinc-400">{formatValuePoolName(pool.id)}:</span>
                <strong className="font-semibold text-zinc-100">
                  {formatValuePoolAmount(pool)}
                </strong>
              </span>
            );
          })
        )}
      </div>
    </section>
  );
}
