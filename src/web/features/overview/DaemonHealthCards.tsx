import { Activity, Lock } from "lucide-react";
import type { ReactNode } from "react";
import type { DaemonConnectivity, Z3HealthSnapshot } from "../../../shared/contracts.ts";
import { detectIndexerClient, detectValidatorClient } from "../../../shared/eosSchedule.ts";
import { fmtNum } from "../../lib/fileDrop.ts";
import type { ColumnarHistoryView } from "../../lib/telemetryAdapter.ts";
import { ConnectivityPill, CopyBtn } from "../../ui/Badge.tsx";

export interface DaemonHealthCardsProps {
  readonly snapshot: Z3HealthSnapshot | null;
  readonly history: ColumnarHistoryView;
  readonly effectiveLagBlocks: number;
  readonly prometheusOpen: boolean;
  readonly onTogglePrometheus: () => void;
}

const rpcCurl = (url: string, method: string) =>
  `curl -sS --user "__cookie__:<token>" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"${method}","params":[]}' ${url}`;
const ZEBRA_PROBE_CMD = rpcCurl("http://127.0.0.1:8232", "getblockchaininfo");
const ZAINO_PROBE_CMD =
  "grpcurl -plaintext 127.0.0.1:8137 cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLightdInfo";
const ZALLET_PROBE_CMD = rpcCurl("http://127.0.0.1:28232", "getwalletstatus");

const formatLagLabel = (lag: number) =>
  lag === 0 ? "Synced with tip (0 lag)" : `-${fmtNum(lag)} blocks behind Zebra`;

const probeBtn = (label: string, text: string, ariaLabel: string) => (
  <CopyBtn
    label={label}
    text={text}
    title={text}
    ariaLabel={ariaLabel}
    className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-mono text-[10px] text-zinc-300 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]"
    checkCls="h-2.5 w-2.5 text-emerald-400"
    copyCls="h-2.5 w-2.5"
    durationMs={1500}
  />
);

const renderCard = (
  iconCls: string,
  icon: ReactNode,
  title: string,
  sub: string,
  status: DaemonConnectivity,
  rows: ReadonlyArray<readonly [string, string, string]>,
  mid: ReactNode,
  err: string | false | undefined,
  foot: ReactNode,
) => (
  <article className="flex flex-col justify-between rounded-xl border border-[#23232B] bg-[#111115] p-5">
    <div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className={iconCls}>{icon}</span>
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
            <p className="font-mono text-[11px] text-zinc-400">{sub}</p>
          </div>
        </div>
        <ConnectivityPill status={status} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-[#1E1E26] bg-[#0C0C0F] p-3 font-mono text-xs tabular-nums">
        {rows.map(([dt, dd, cls]) => (
          <div key={dt}>
            <dt className="text-[10px] text-zinc-500 uppercase">{dt}</dt>
            <dd className={cls}>{dd}</dd>
          </div>
        ))}
      </dl>
      {mid}
      {err && (
        <p className="mt-2.5 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] text-rose-200">
          {err}
        </p>
      )}
    </div>
    <div className="mt-4 space-y-2 border-t border-[#1E1E26] pt-3 font-mono text-[11px] text-zinc-400">
      {foot}
    </div>
  </article>
);

export function DaemonHealthCards({
  snapshot,
  history,
  effectiveLagBlocks,
  prometheusOpen,
  onTogglePrometheus,
}: DaemonHealthCardsProps) {
  const z = snapshot?.zebra;
  const i = snapshot?.zaino;
  const w = snapshot?.zallet;
  const validatorKind = z?.clientKind ?? detectValidatorClient(z?.subversion).kind;
  const validatorTitle = validatorKind === "zakura" ? "Zakura Validator" : "Zebra Validator";
  const indexerKind = detectIndexerClient(i?.vendor);
  const indexerTitle = indexerKind === "ztreamer" ? "Ztreamer Indexer" : "Zaino Indexer";
  const syncPct = z
    ? Math.min(100, Math.max(0, Math.round((z.verificationProgress || 0) * 10000) / 100))
    : 0;
  const headerDelta = z ? Math.max(0, z.headers - z.blocks) : 0;
  const metricsCount = Object.keys(z?.metrics ?? {}).length;
  const zalletLag =
    z && w?.scannedHeight !== undefined ? Math.max(0, z.blocks - w.scannedHeight) : null;

  return (
    <section aria-label="Z3 Daemon Health Cards" className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      {renderCard(
        "inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#F4B728]/30 bg-[#F4B728]/10 text-[#F4B728]",
        <Activity className="h-4 w-4" />,
        validatorTitle,
        "JSON-RPC :8232/:18232 · Metrics :9999",
        z?.connectivity ?? "offline",
        [
          [
            "Chain / Subversion",
            z ? `${z.chain} · ${z.subversion || "zebrad"}` : "—",
            "mt-0.5 truncate font-semibold text-zinc-100",
          ],
          [
            "Blocks / Headers",
            z ? `${fmtNum(z.blocks)} / ${fmtNum(z.headers)}` : "—",
            "mt-0.5 font-semibold text-[#F4B728]",
          ],
          [
            "Peers / Mempool",
            z ? `${z.peerCount} peers · ${z.mempoolTxCount} txs` : "—",
            "mt-0.5 text-zinc-200",
          ],
          [
            "RPC Latency (p95)",
            z ? `${z.rpcLatencyMs}ms (${history.stats.zebraRpcP95Ms}ms)` : "—",
            "mt-0.5 text-zinc-200",
          ],
        ],
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between font-mono text-[11px] text-zinc-400 tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <Activity className="h-3 w-3 text-[#F4B728]" />
              Verify: {syncPct.toFixed(2)}%
            </span>
            <span>
              {z
                ? headerDelta === 0
                  ? "Headers aligned (0 delta)"
                  : `+${fmtNum(headerDelta)} headers ahead`
                : "Awaiting tip"}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Zebra chain verification progress"
            aria-valuenow={Math.round(syncPct)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800"
          >
            <div
              style={{ width: `${syncPct}%` }}
              className="h-full rounded-full bg-emerald-400 transition-all"
            />
          </div>
        </div>,
        z?.errorMessage,
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {z?.healthy !== undefined
                ? `:8080 healthy=${z.healthy ? "ok" : "no"} · ready=${z.ready ? "ok" : "no"}`
                : "Allowlist: getblockchaininfo · getnetworkinfo"}
            </span>
            {probeBtn("Copy curl", ZEBRA_PROBE_CMD, "Copy Zebra getblockchaininfo curl command")}
          </div>
          <button
            type="button"
            onClick={onTogglePrometheus}
            aria-expanded={prometheusOpen}
            aria-controls="prometheus-metrics-drawer"
            className={`inline-flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${prometheusOpen ? "border-[#F4B728]/50 bg-[#F4B728]/15 text-[#F4B728]" : "border-zinc-800 bg-[#0C0C0F] text-zinc-300 hover:border-[#F4B728]/40 hover:text-zinc-100"}`}
          >
            <span className="inline-flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-[#F4B728]" />
              <span>Prometheus :9999 Inspector</span>
            </span>
            <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 tabular-nums">
              {metricsCount} metrics
            </span>
          </button>
        </>,
      )}

      {renderCard(
        "inline-flex h-8 w-8 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-400",
        <Activity className="h-4 w-4" />,
        indexerTitle,
        indexerKind === "ztreamer"
          ? "ZIP-307 gRPC :9067 · Compact Indexer"
          : "ZIP-307 gRPC :8137 · JSON-RPC :8237",
        i?.connectivity ?? "offline",
        [
          [
            "Vendor / Version",
            i ? `${i.vendor || "Zaino"} ${i.version}` : "—",
            "mt-0.5 truncate font-semibold text-zinc-100",
          ],
          [
            "Indexed Height",
            i ? `#${fmtNum(i.indexedHeight)}` : "—",
            "mt-0.5 font-semibold text-emerald-400",
          ],
          ["Consensus Branch", i?.consensusBranchId || "—", "mt-0.5 text-zinc-200 uppercase"],
          [
            "gRPC Latency (p95)",
            i ? `${i.grpcLatencyMs}ms (${history.stats.zainoGrpcP95Ms}ms)` : "—",
            "mt-0.5 text-zinc-200",
          ],
        ],
        <div className="mt-3 flex items-center justify-between rounded-lg border border-[#1E1E26] bg-[#0C0C0F] px-3 py-1.5 font-mono text-[11px] tabular-nums">
          <span className="text-zinc-400">Tip Alignment:</span>
          <span
            className={
              !i || i.connectivity === "offline"
                ? "text-rose-300"
                : effectiveLagBlocks === 0
                  ? "text-emerald-300"
                  : effectiveLagBlocks <= 2
                    ? "text-sky-300"
                    : "text-[#F4B728]"
            }
          >
            {!i || i.connectivity === "offline"
              ? "Unreachable"
              : formatLagLabel(effectiveLagBlocks)}
          </span>
        </div>,
        i?.errorMessage,
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-sky-400" />
              CompactTxStreamer
            </span>
            {probeBtn("Copy grpcurl", ZAINO_PROBE_CMD, "Copy Zaino GetLightdInfo grpcurl command")}
          </div>
          <div className="text-zinc-400">
            {i?.rpcReachable !== undefined
              ? `JSON-RPC :8237 ${i.rpcReachable ? "reachable" : "down"}`
              : "GetLightdInfo · GetLatestBlock"}
          </div>
        </>,
      )}

      {renderCard(
        "inline-flex h-8 w-8 items-center justify-center rounded-lg border border-purple-500/30 bg-purple-500/10 text-purple-400",
        <Lock className="h-4 w-4" />,
        "Zallet Wallet",
        "Optional JSON-RPC :28232 (.cookie / Basic)",
        w?.connectivity ?? "not_configured",
        [
          [
            "Daemon Release",
            w?.connectivity === "not_configured"
              ? "Not configured"
              : w?.version || "zallet 0.1.0-beta.3",
            "mt-0.5 truncate font-semibold text-zinc-100",
          ],
          [
            "Scanned Height",
            w?.scannedHeight !== undefined ? `#${fmtNum(w.scannedHeight)}` : "—",
            "mt-0.5 font-semibold text-purple-300",
          ],
          [
            "Auth / Probe Mode",
            w?.connectivity === "degraded"
              ? "HTTP 401 Auth Needed"
              : w?.connectivity === "not_configured"
                ? "Graceful Skip"
                : "getwalletstatus",
            "mt-0.5 text-zinc-200",
          ],
          [
            "RPC Latency",
            w?.rpcLatencyMs !== undefined ? `${w.rpcLatencyMs}ms` : "—",
            "mt-0.5 text-zinc-200",
          ],
        ],
        <>
          <div className="mt-3 flex items-center justify-between rounded-lg border border-[#1E1E26] bg-[#0C0C0F] px-3 py-1.5 font-mono text-[11px] tabular-nums">
            <span className="text-zinc-400">Wallet Scan:</span>
            <span
              className={
                zalletLag === null
                  ? "text-zinc-500"
                  : zalletLag === 0
                    ? "text-emerald-300"
                    : zalletLag <= 5
                      ? "text-purple-300"
                      : "text-[#F4B728]"
              }
            >
              {zalletLag === null ? "Optional / Unscanned" : formatLagLabel(zalletLag)}
            </span>
          </div>
          {w?.connectivity === "degraded" && (
            <p className="mt-2.5 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 font-mono text-[11px] text-amber-200">
              Zallet RPC reachable (:28232), authentication required (HTTP 401). Configure read-only
              [[rpc.auth]] or ZALLET_COOKIE_PATH.
            </p>
          )}
        </>,
        w?.connectivity === "offline" && w.errorMessage,
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-emerald-300">
              <Lock className="h-3.5 w-3.5" />
              No keys or balances queried
            </span>
            {probeBtn("Copy curl", ZALLET_PROBE_CMD, "Copy Zallet getwalletstatus curl command")}
          </div>
          <div className="flex items-center justify-between text-zinc-500">
            <span>Read-only allowlist: getwalletstatus</span>
            <span className="inline-flex items-center gap-1">
              <Activity className="h-3 w-3" />
            </span>
          </div>
        </>,
      )}
    </section>
  );
}
