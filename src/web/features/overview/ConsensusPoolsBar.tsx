import { Activity, AlertTriangle, Check } from "lucide-react";
import type { ValuePoolSummary, Z3HealthSnapshot } from "../../../shared/contracts.ts";
import { evaluateNodeEosStatus, formatEosSummary } from "../../../shared/eosSchedule.ts";
import { normalizeHexIdentifier } from "../../../shared/migration/indexerParity.ts";

export interface ConsensusPoolsBarProps {
  readonly snapshot: Z3HealthSnapshot | null;
}

const UPGRADES: Readonly<Record<string, string>> = {
  e9ff75a6: "Canopy",
  c2d6d0b4: "NU5",
  c8e71055: "NU6",
  "4dec4df0": "NU6.1",
  "37519621": "NU6.2",
  "5437f330": "NU6.2",
  "37a5165b": "NU6.3",
  "77190ad9": "NU7",
  "42e13092": "NU8",
};

const DOTS: Readonly<Record<string, string>> = {
  sprout: "bg-purple-400",
  sapling: "bg-sky-400",
  orchard: "bg-emerald-400",
  ironwood: "bg-[#F4B728]",
  lockbox: "bg-[#F4B728]",
  fdldf: "bg-amber-300",
};

export const normalizeConsensusBranchId = normalizeHexIdentifier;

const fmtBranch = (n: string): string =>
  !n ? "—" : /^[0-9a-f]{8}$/.test(n) ? `0x${n}` : n.toUpperCase();

export function resolveConsensusUpgradeBadge(raw?: string): string {
  const n = normalizeConsensusBranchId(raw);
  if (!n) return "Awaiting Tip";
  return (
    UPGRADES[n] ??
    (/^nu\d+(?:\.\d+)?$/.test(n)
      ? n.toUpperCase()
      : /^[0-9a-f]{8}$/.test(n)
        ? "Post-NU8"
        : "Custom")
  );
}

export function formatValuePoolName(poolId: string): string {
  const k = poolId.trim().toLowerCase();
  if (k === "fdldf") return "FDLDF";
  if (k === "nsm") return "NSM";
  return k ? `${k[0]!.toUpperCase()}${k.slice(1)}` : "Pool";
}

export function formatValuePoolAmount(p: ValuePoolSummary): string {
  const z =
    typeof p.chainValueZec === "number" && Number.isFinite(p.chainValueZec)
      ? p.chainValueZec
      : typeof p.chainValueZat === "number" && Number.isFinite(p.chainValueZat)
        ? p.chainValueZat / 1e8
        : null;
  if (z === null) return p.monitored ? "Monitored" : "Unmonitored";
  const opts =
    z !== 0 && Math.abs(z) < 1
      ? { minimumFractionDigits: 2, maximumFractionDigits: 4 }
      : { maximumFractionDigits: 2 };
  return `${z.toLocaleString("en-US", opts)} ZEC`;
}

export function ConsensusPoolsBar({ snapshot }: ConsensusPoolsBarProps) {
  const zb = normalizeConsensusBranchId(snapshot?.zebra.consensusBranchId);
  const nb = normalizeConsensusBranchId(snapshot?.zebra.nextBlockBranchId);
  const zn = normalizeConsensusBranchId(snapshot?.zaino.consensusBranchId);
  const active = zb || zn;
  const both = zb.length > 0 && zn.length > 0;
  const pools = snapshot?.zebra.valuePools ?? [];
  const eos = snapshot
    ? evaluateNodeEosStatus({
        subversion: snapshot.zebra.subversion,
        chain: snapshot.zebra.chain,
        tipHeight: snapshot.zebra.blocks,
      })
    : null;
  const eosBadgeCls =
    eos?.status === "halted"
      ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
      : eos?.status === "warning"
        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
        : "border-zinc-700 bg-[#0C0C0F] text-zinc-300";

  return (
    <section
      aria-label="Consensus Branch and Shielded Value Pools"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#131318] px-4 py-3 font-mono text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 uppercase">
          <Activity className="h-3.5 w-3.5 text-[#F4B728]" />
          Consensus
        </span>
        <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-semibold text-zinc-100">
          {fmtBranch(active)}
        </span>
        <span className="rounded border border-[#F4B728]/40 bg-[#F4B728]/12 px-2 py-0.5 text-[11px] font-semibold text-[#F4B728]">
          {resolveConsensusUpgradeBadge(active)}
        </span>
        {both &&
          (zb === zn ? (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-300">
              <Check className="h-3 w-3" />
              Branch Synced
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-300">
              <AlertTriangle className="h-3 w-3" />
              Branch Mismatch ({fmtBranch(zb)} vs {fmtBranch(zn)})
            </span>
          ))}
        {zb && nb && nb !== zb && (
          <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200">
            Next Block: {fmtBranch(nb)} ({resolveConsensusUpgradeBadge(nb)})
          </span>
        )}
        {eos && (
          <span className={`rounded border px-2 py-0.5 text-[11px] tabular-nums ${eosBadgeCls}`}>
            {formatEosSummary(eos)}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
        <span className="mr-1 inline-flex items-center gap-1 text-zinc-400 uppercase">
          <Activity className="h-3 w-3 text-[#F4B728]" />
          Value Pools
        </span>
        {pools.length === 0 ? (
          <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 text-zinc-500">
            Pending Zebra getblockchaininfo
          </span>
        ) : (
          pools.map((p) => (
            <span
              key={p.id}
              className="inline-flex items-center gap-1.5 rounded border border-[#23232B] bg-[#0C0C0F] px-2 py-0.5 text-zinc-200"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${DOTS[p.id.trim().toLowerCase()] ?? "bg-zinc-400"}`}
              />
              <span className="text-zinc-400">{formatValuePoolName(p.id)}:</span>
              <strong className="font-semibold text-zinc-100">{formatValuePoolAmount(p)}</strong>
            </span>
          ))
        )}
      </div>
    </section>
  );
}
