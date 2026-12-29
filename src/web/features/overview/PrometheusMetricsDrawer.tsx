import { Activity, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { fmtNum } from "../../lib/fileDrop.ts";
import { CloseBtn } from "../../ui/Modal.tsx";

export interface PrometheusMetricsDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly metrics?: Record<string, number>;
}

export function PrometheusMetricsDrawer({ open, onClose, metrics }: PrometheusMetricsDrawerProps) {
  const [filterText, setFilterText] = useState("");

  const entries = useMemo(() => {
    const raw = Object.entries(metrics ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
    const q = filterText.trim().toLowerCase();
    if (!q) return raw;
    return raw.filter(([name]) => name.toLowerCase().includes(q));
  }, [metrics, filterText]);

  if (!open) return null;

  const totalCount = Object.keys(metrics ?? {}).length;

  return (
    <section
      aria-label="Prometheus :9999 Metrics Inspector"
      data-testid="prometheus-metrics-drawer"
      className="rounded-xl border border-[#F4B728]/35 bg-[#111115] p-4 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23232B] pb-3">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-[#F4B728]" />
          <h3 className="font-mono text-xs font-semibold text-zinc-100">
            Prometheus :9999 Inspector (Zebra Exporter Snapshot)
          </h3>
          <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-zinc-300 tabular-nums">
            {entries.length} / {totalCount} metrics
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-zinc-500" />
            <input
              type="text"
              aria-label="Filter Zebra Prometheus metrics"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter metric name (e.g. rpc, chain, mempool)..."
              className="w-60 rounded-lg border border-[#23232B] bg-[#0C0C0F] py-1 pr-2.5 pl-8 font-mono text-xs text-zinc-100 placeholder-zinc-500 focus:border-[#F4B728]/50 focus:outline-none"
            />
          </div>
          <CloseBtn onClick={onClose} label="Close Prometheus metrics inspector" />
        </div>
      </div>

      {totalCount === 0 ? (
        <div className="py-6 text-center font-mono text-xs text-zinc-500">
          No Prometheus counters exposed on this snapshot yet (ensure zebrad.toml [metrics]
          endpoint_addr = &quot;127.0.0.1:9999&quot; is enabled).
        </div>
      ) : entries.length === 0 ? (
        <div className="py-6 text-center font-mono text-xs text-zinc-500">
          No metrics matched &quot;{filterText}&quot;.
        </div>
      ) : (
        <div className="mt-3 grid max-h-64 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
          {entries.map(([name, val]) => (
            <div
              key={name}
              className="flex items-center justify-between gap-2 rounded-lg border border-[#1E1E26] bg-[#0C0C0F] px-3 py-2 font-mono text-xs"
            >
              <span className="truncate text-zinc-300" title={name}>
                {name}
              </span>
              <strong className="shrink-0 text-[#F4B728] tabular-nums">
                {Number.isInteger(val) ? fmtNum(val) : val.toFixed(3)}
              </strong>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
