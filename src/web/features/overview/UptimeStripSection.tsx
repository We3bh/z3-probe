import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { Z3HealthSnapshot } from "../../../shared/contracts.ts";
import { fmtNum } from "../../lib/fileDrop.ts";
import type { ColumnarHistoryView } from "../../lib/telemetryAdapter.ts";

export interface UptimeStripSectionProps {
  readonly snapshot: Z3HealthSnapshot | null;
  readonly history: ColumnarHistoryView;
  readonly effectiveLagBlocks: number;
  readonly isSyncingFromZero: boolean;
  readonly lagTone: "healthy" | "warning" | "offline";
  readonly isStaticDemo: boolean;
}

export function UptimeStripSection({
  snapshot,
  history,
  effectiveLagBlocks,
  isSyncingFromZero,
  lagTone,
  isStaticDemo,
}: UptimeStripSectionProps) {
  const paddedUptime: Array<"healthy" | "degraded" | "offline" | "pending"> = Array<
    "healthy" | "degraded" | "offline" | "pending"
  >(Math.max(0, 60 - history.uptimeTicks60.length))
    .fill("pending")
    .concat(history.uptimeTicks60.slice(-60));

  return (
    <section
      aria-label="Indexer Lag and 60-Tick Uptime"
      className="grid grid-cols-1 gap-4 lg:grid-cols-12"
    >
      <div className="flex flex-col justify-between rounded-xl border border-[#23232B] bg-[#111115] p-5 lg:col-span-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[11px] tracking-wider text-zinc-400 uppercase">
              Zebra -&gt; Zaino Indexer Lag
            </span>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span
                className={`font-mono text-3xl font-bold tabular-nums ${
                  lagTone === "healthy"
                    ? "text-emerald-400"
                    : lagTone === "warning"
                      ? "text-[#F4B728]"
                      : "text-rose-400"
                }`}
              >
                {snapshot ? fmtNum(effectiveLagBlocks) : "—"}
              </span>
              <span className="font-mono text-xs text-zinc-400">blocks behind tip</span>
            </div>
          </div>

          {lagTone === "healthy" ? (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-xs text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" /> IN SYNC
            </span>
          ) : lagTone === "warning" ? (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 font-mono text-xs text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />{" "}
              {isSyncingFromZero ? "INDEXER SYNCING" : "LAG ALERT"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-mono text-xs text-rose-300">
              <AlertTriangle className="h-3.5 w-3.5" /> WAITING / OFFLINE
            </span>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E1E26] pt-3 font-mono text-xs text-zinc-400 tabular-nums">
          <span>
            Zebra Tip:{" "}
            <strong className="text-zinc-100">
              {snapshot ? `#${fmtNum(snapshot.zebra.blocks)}` : "—"}
            </strong>
          </span>
          <span>
            Zaino Tip:{" "}
            <strong className="text-zinc-100">
              {snapshot ? `#${fmtNum(snapshot.zaino.indexedHeight)}` : "—"}
            </strong>
          </span>
          <span>
            Window Peak: <strong className="text-[#F4B728]">{history.stats.maxLagBlocks}b</strong>
          </span>
        </div>
      </div>

      <div className="flex flex-col justify-between rounded-xl border border-[#23232B] bg-[#111115] p-5 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="font-mono text-[11px] tracking-wider text-zinc-400 uppercase">
              60-Tick Rolling Availability Tracker (5s Cadence · Last 5m)
            </span>
            <p className="mt-0.5 text-xs text-zinc-400">
              {isStaticDemo
                ? "Simulated Zcash Testnet telemetry (24h pre-seeded buffer)"
                : "In-memory rolling buffer (24h window, 5s interval)"}
            </p>
          </div>
          <span className="rounded border border-[#F4B728]/30 bg-[#F4B728]/10 px-2.5 py-1 font-mono text-xs font-semibold text-[#F4B728] tabular-nums">
            {history.stats.uptimePct60.toFixed(1)}% HEALTHY
          </span>
        </div>

        <div
          role="img"
          aria-label={`60-tick uptime bar at ${history.stats.uptimePct60.toFixed(1)} percent`}
          className="mt-3 grid grid-cols-60 gap-0.5"
          style={{ gridTemplateColumns: "repeat(60, minmax(0, 1fr))" }}
        >
          {paddedUptime.map((state, idx) => (
            <div
              key={idx}
              title={`Tick ${idx + 1}/60: ${state}`}
              className={`h-6 rounded-xs transition-colors ${
                state === "healthy"
                  ? "bg-emerald-500/80 hover:bg-emerald-400"
                  : state === "degraded"
                    ? "bg-[#F4B728]/85 hover:bg-[#F4B728]"
                    : state === "offline"
                      ? "bg-rose-500/85 hover:bg-rose-400"
                      : "bg-zinc-800/75"
              }`}
            />
          ))}
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-zinc-500">
          <span>-5m (60 ticks ago)</span>
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-emerald-500" /> Synced (&le;2b)
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-[#F4B728]" /> Lag / Auth Warn
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-rose-500" /> Unreachable
            </span>
          </div>
          <span>Now</span>
        </div>
      </div>
    </section>
  );
}
