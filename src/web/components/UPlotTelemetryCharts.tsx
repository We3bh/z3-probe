import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import { fmtNum } from "../lib/fileDrop.ts";
import {
  type ColumnarHistoryView,
  TELEMETRY_WINDOWS,
  type TelemetryWindow,
} from "../lib/telemetryAdapter.ts";

export interface UPlotTelemetryChartsProps {
  readonly history: ColumnarHistoryView;
  readonly activeWindow: TelemetryWindow;
  readonly onSelectWindow: (win: TelemetryWindow) => void;
}

export interface TelemetryHudSample {
  readonly index: number;
  readonly timestampSec: number;
  readonly utcTimeLabel: string;
  readonly relativeLabel: string;
  readonly zebraHeight: number | null;
  readonly zainoHeight: number | null;
  readonly lagBlocks: number | null;
  readonly zebraRpcMs: number | null;
  readonly zainoGrpcMs: number | null;
}

function fmtUtc(sec: number, withSecs: boolean): string {
  const ms = sec * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "";
  const iso = new Date(ms).toISOString();
  const t = iso.indexOf("T") + 1;
  return iso.slice(t, t + (withSecs ? 8 : 5));
}

export function formatRelativeOffsetSec(deltaSec: number): string {
  if (!Number.isFinite(deltaSec)) return "--";
  const abs = Math.max(0, Math.round(deltaSec));
  if (!abs) return "now";
  if (abs < 60) return `-${abs}s`;
  const mins = Math.floor(abs / 60),
    secs = abs % 60,
    hrs = Math.floor(mins / 60),
    rem = mins % 60;
  return mins < 60 ? `-${mins}m${secs ? ` ${secs}s` : ""}` : `-${hrs}h${rem ? ` ${rem}m` : ""}`;
}

export function formatFloatingHudPoint(
  history: ColumnarHistoryView,
  idx: number,
): TelemetryHudSample | null {
  if (idx < 0 || idx >= history.timestampsSec.length) return null;
  const ts = history.timestampsSec[idx];
  if (ts === undefined) return null;
  const latestSec = history.timestampsSec[history.timestampsSec.length - 1] ?? ts;
  const utc = fmtUtc(ts, true);
  return {
    index: idx,
    timestampSec: ts,
    utcTimeLabel: utc ? `${utc} UTC` : "--:--:-- UTC",
    relativeLabel: utc ? formatRelativeOffsetSec(latestSec - ts) : "--",
    zebraHeight: history.zebraHeights[idx] ?? null,
    zainoHeight: history.zainoHeights[idx] ?? null,
    lagBlocks: history.lagBlocks[idx] ?? null,
    zebraRpcMs: history.zebraRpcMs[idx] ?? null,
    zainoGrpcMs: history.zainoGrpcMs[idx] ?? null,
  };
}

function canRenderCanvas2d(): boolean {
  try {
    return Boolean(document.createElement("canvas").getContext?.("2d"));
  } catch {
    return false;
  }
}

function drawAnomalyBands(u: uPlot, history: ColumnarHistoryView): void {
  const { ctx, bbox } = u;
  const ts = history.timestampsSec;
  if (ts.length < 2) return;
  const scaleMin = u.scales.x?.min;
  const scaleMax = u.scales.x?.max;

  ctx.save();
  for (let i = 0; i < ts.length; i += 1) {
    const zh = history.zebraHeights[i];
    const ih = history.zainoHeights[i];
    const lag = history.lagBlocks[i];
    const isOffline = zh === null || ih === null;
    const isHighLag = !isOffline && typeof lag === "number" && lag > 2;
    if (!isOffline && !isHighLag) continue;

    const prevTs = i > 0 ? (ts[i - 1] ?? ts[i]!) : ts[i]!;
    const nextTs = i + 1 < ts.length ? (ts[i + 1] ?? ts[i]!) : ts[i]!;
    const leftVal = (prevTs + ts[i]!) / 2;
    const rightVal = (ts[i]! + nextTs) / 2;
    if (typeof scaleMin === "number" && rightVal < scaleMin) continue;
    if (typeof scaleMax === "number" && leftVal > scaleMax) continue;

    const x0 = Math.max(bbox.left, u.valToPos(leftVal, "x", true));
    const x1 = Math.min(bbox.left + bbox.width, u.valToPos(rightVal, "x", true));
    if (x1 <= bbox.left || x0 >= bbox.left + bbox.width) continue;
    const w = Math.max(2, x1 - x0);

    ctx.fillStyle = isOffline ? "rgba(244, 63, 94, 0.14)" : "rgba(244, 183, 40, 0.11)";
    ctx.fillRect(x0, bbox.top, w, bbox.height);
  }
  ctx.restore();
}

export function UPlotTelemetryCharts({
  history,
  activeWindow,
  onSelectWindow,
}: UPlotTelemetryChartsProps) {
  const heightChartElRef = useRef<HTMLDivElement | null>(null);
  const latencyChartElRef = useRef<HTMLDivElement | null>(null);
  const heightPlotRef = useRef<uPlot | null>(null);
  const latencyPlotRef = useRef<uPlot | null>(null);
  const historyRef = useRef<ColumnarHistoryView>(history);
  historyRef.current = history;
  const syncingScaleRef = useRef(false);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);

  const resetZoom = useCallback(() => {
    const ts = historyRef.current.timestampsSec;
    if (ts.length < 2) return;
    const min = ts[0]!;
    const max = ts[ts.length - 1]!;
    syncingScaleRef.current = true;
    try {
      heightPlotRef.current?.setScale("x", { min, max });
      latencyPlotRef.current?.setScale("x", { min, max });
    } finally {
      syncingScaleRef.current = false;
    }
    setIsZoomed(false);
  }, []);

  useEffect(() => {
    void activeWindow;
    setIsZoomed(false);
    setHoveredIdx(null);
  }, [activeWindow]);

  useEffect(() => {
    if (!canRenderCanvas2d()) return;
    const heightEl = heightChartElRef.current;
    const latencyEl = latencyChartElRef.current;
    if (!heightEl || !latencyEl || history.timestampsSec.length < 2) {
      heightPlotRef.current?.destroy();
      heightPlotRef.current = null;
      latencyPlotRef.current?.destroy();
      latencyPlotRef.current = null;
      return;
    }

    const syncCursor = uPlot.sync("z3-probe-telemetry");
    const initialWidth = Math.max(320, heightEl.clientWidth || 520);

    const commonAxes: uPlot.Axis = {
      stroke: "#a1a1aa",
      grid: { stroke: "#23232b", width: 1 },
      ticks: { stroke: "#27272a", width: 1 },
      font: '11px "JetBrains Mono Variable", monospace',
    };

    const heightData: uPlot.AlignedData = [
      history.timestampsSec,
      history.zebraHeights,
      history.zainoHeights,
      history.lagBlocks,
    ];

    const latencyData: uPlot.AlignedData = [
      history.timestampsSec,
      history.zebraRpcMs,
      history.zainoGrpcMs,
    ];

    const onCursorMove = (u: uPlot) => {
      const idx = u.cursor.idx;
      setHoveredIdx(typeof idx === "number" && idx >= 0 ? idx : null);
    };
    const syncPlot = (
      ref: { current: uPlot | null },
      el: HTMLDivElement,
      peerRef: { current: uPlot | null },
      data: uPlot.AlignedData,
      scales: uPlot.Scales,
      axes: uPlot.Axis[],
      series: uPlot.Series[],
    ) => {
      if (!ref.current) {
        ref.current = new uPlot(
          {
            width: Math.max(320, el.clientWidth || initialWidth),
            height: 220,
            cursor: { sync: { key: syncCursor.key }, drag: { x: true, y: false, setScale: true } },
            legend: { show: true },
            hooks: {
              drawAxes: [(u) => drawAnomalyBands(u, historyRef.current)],
              setCursor: [onCursorMove],
              setScale: [makeScaleHook(peerRef)],
            },
            scales,
            axes,
            series,
          },
          data,
          el,
        );
      } else {
        ref.current.setData(data, !isZoomed);
      }
    };

    const makeScaleHook = (peerRef: { current: uPlot | null }) => (u: uPlot, key: string) => {
      if (key !== "x" || syncingScaleRef.current) return;
      const scale = u.scales.x;
      if (!scale || typeof scale.min !== "number" || typeof scale.max !== "number") return;
      const ts = historyRef.current.timestampsSec;
      const fullMin = ts[0] ?? scale.min;
      const fullMax = ts[ts.length - 1] ?? scale.max;
      const zoomed = scale.min > fullMin + 1 || scale.max < fullMax - 1;
      setIsZoomed(zoomed);

      if (peerRef.current) {
        syncingScaleRef.current = true;
        try {
          peerRef.current.setScale("x", { min: scale.min, max: scale.max });
        } finally {
          syncingScaleRef.current = false;
        }
      }
    };

    const fmtAxis =
      (fmt: (n: number) => string): uPlot.Axis.Values =>
      (_u, vals) =>
        vals.map((v) => (v == null ? "" : fmt(Math.round(v))));
    const mkSeries = (
      label: string,
      scale: string,
      stroke: string,
      width: number,
      fill?: string,
      dash?: number[],
    ): uPlot.Series => ({
      label,
      scale,
      stroke,
      width,
      spanGaps: false,
      ...(fill ? { fill } : {}),
      ...(dash ? { dash } : {}),
    });

    const UTC_TIME_INCRS = [
      1, 5, 10, 15, 30, 60, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400,
    ];
    const xAxisUtc: uPlot.Axis = {
      ...commonAxes,
      incrs: UTC_TIME_INCRS,
      values: (_u, vals, _axisIdx, _foundSpace, foundIncr) =>
        vals.map((v) => (v == null ? "" : fmtUtc(v, foundIncr < 60))),
    };
    const xSeriesTime: uPlot.Series = {
      label: "Time",
      value: (_u, v) => {
        const utc = v == null ? "" : fmtUtc(v, true);
        return utc ? `${utc} UTC` : "--";
      },
    };

    const posMax = (m: number | undefined | null) =>
      typeof m === "number" && Number.isFinite(m) && m > 0 ? m : 0;
    syncPlot(
      heightPlotRef,
      heightEl,
      latencyPlotRef,
      heightData,
      {
        x: { time: false },
        height: {
          auto: true,
          range: (_u, min, max) => {
            const lo = typeof min === "number" && Number.isFinite(min) ? min : 0;
            const hi = typeof max === "number" && Number.isFinite(max) ? max : 100;
            return lo === hi ? [Math.max(0, lo - 2), hi + 2] : [lo, hi];
          },
        },
        lag: {
          auto: true,
          range: (_u, _min, max) => [0, Math.max(4, posMax(max) + 1)],
        },
      },
      [
        xAxisUtc,
        { ...commonAxes, scale: "height", size: 76, values: fmtAxis((n) => `#${n}`) },
        {
          ...commonAxes,
          scale: "lag",
          side: 1,
          size: 46,
          grid: { show: false },
          values: fmtAxis((n) => `${n}b`),
        },
      ],
      [
        xSeriesTime,
        mkSeries("Zebra Tip", "height", "#F4B728", 2),
        mkSeries("Zaino Indexed", "height", "#10B981", 1.75, undefined, [4, 3]),
        mkSeries("Lag (blocks)", "lag", "#F43F5E", 1.5, "rgba(244, 63, 94, 0.14)"),
      ],
    );
    syncPlot(
      latencyPlotRef,
      latencyEl,
      heightPlotRef,
      latencyData,
      {
        x: { time: false },
        ms: {
          auto: true,
          range: (_u, _min, max) => [0, Math.max(15, Math.ceil((posMax(max) || 10) * 1.15))],
        },
      },
      [xAxisUtc, { ...commonAxes, scale: "ms", size: 56, values: fmtAxis((n) => `${n}ms`) }],
      [
        xSeriesTime,
        mkSeries("Zebra RPC (ms)", "ms", "#F4B728", 2, "rgba(244, 183, 40, 0.10)"),
        mkSeries("Zaino gRPC (ms)", "ms", "#38BDF8", 1.75, "rgba(56, 189, 248, 0.10)"),
      ],
    );

    const plotPairs = [
      [heightPlotRef, heightEl],
      [latencyPlotRef, latencyEl],
    ] as const;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            for (const [plotRef, el] of plotPairs) {
              if (plotRef.current && el.clientWidth > 0) {
                plotRef.current.setSize({ width: el.clientWidth, height: 220 });
              }
            }
          })
        : null;

    for (const [, el] of plotPairs) {
      observer?.observe(el);
      el.addEventListener("dblclick", resetZoom);
    }

    return () => {
      observer?.disconnect();
      for (const [, el] of plotPairs) {
        el.removeEventListener("dblclick", resetZoom);
      }
    };
  }, [history, isZoomed, resetZoom]);

  useEffect(() => {
    return () => {
      heightPlotRef.current?.destroy();
      heightPlotRef.current = null;
      latencyPlotRef.current?.destroy();
      latencyPlotRef.current = null;
    };
  }, []);

  const hudSample = useMemo(() => {
    if (hoveredIdx === null) return null;
    return formatFloatingHudPoint(history, hoveredIdx);
  }, [history, hoveredIdx]);

  const noPts = history.timestampsSec.length < 2;
  const waitMsg = noPts && (
    <div className="flex min-h-[220px] items-center justify-center font-mono text-xs text-zinc-500">
      Waiting for &ge; 2 samples...
    </div>
  );
  const chartCls = noPts ? "hidden" : "min-h-[220px] w-full overflow-hidden";

  return (
    <section
      aria-label="Synchronized uPlot Telemetry Charts"
      className="space-y-4 rounded-xl border border-[#23232B] bg-[#111115] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-100">Synchronized Rolling Telemetry</h3>
          <p className="text-xs text-zinc-400">
            Tip alignment, lag, and RPC/gRPC latency ({history.timestampsSec.length} samples ·{" "}
            {activeWindow} · drag to zoom)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isZoomed && (
            <button
              type="button"
              onClick={resetZoom}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#F4B728]/45 bg-[#F4B728]/12 px-2.5 py-1.5 font-mono text-xs font-medium text-[#F4B728] transition-colors hover:bg-[#F4B728]/20"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Reset Zoom</span>
            </button>
          )}

          <fieldset
            aria-label="Telemetry time window"
            className="inline-flex rounded-lg border border-[#27272A] bg-[#0B0B0E] p-1"
          >
            {TELEMETRY_WINDOWS.map((win) => {
              const active = win.id === activeWindow;
              return (
                <button
                  key={win.id}
                  type="button"
                  onClick={() => onSelectWindow(win.id)}
                  aria-pressed={active}
                  className={`rounded-md px-3 py-1 font-mono text-xs font-medium transition-colors ${active ? "bg-[#F4B728] text-zinc-950" : "text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100"}`}
                >
                  {win.label}
                </button>
              );
            })}
          </fieldset>
        </div>
      </div>

      {/* Floating Synchronized Crosshair HUD Bar */}
      <div
        data-testid="uplot-floating-hud"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#23232B] bg-[#0B0B0E] px-3.5 py-2 font-mono text-xs tabular-nums"
      >
        {hudSample ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-semibold text-[#F4B728]">{hudSample.utcTimeLabel}</span>
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-300">
                {hudSample.relativeLabel}
              </span>
              <span className="text-zinc-300">
                Zebra:{" "}
                <strong className="text-zinc-100">
                  {hudSample.zebraHeight !== null ? `#${fmtNum(hudSample.zebraHeight)}` : "OFFLINE"}
                </strong>
              </span>
              <span className="text-zinc-300">
                Zaino:{" "}
                <strong className="text-emerald-400">
                  {hudSample.zainoHeight !== null ? `#${fmtNum(hudSample.zainoHeight)}` : "OFFLINE"}
                </strong>
              </span>
              <span className="text-zinc-300">
                Lag:{" "}
                <strong
                  className={
                    hudSample.lagBlocks === null
                      ? "text-rose-400"
                      : hudSample.lagBlocks > 2
                        ? "text-[#F4B728]"
                        : "text-emerald-400"
                  }
                >
                  {hudSample.lagBlocks !== null ? `${hudSample.lagBlocks}b` : "N/A"}
                </strong>
              </span>
            </div>
            <div className="flex items-center gap-3 text-zinc-400">
              <span>
                RPC:{" "}
                <strong className="text-[#F4B728]">
                  {hudSample.zebraRpcMs !== null ? `${hudSample.zebraRpcMs}ms` : "—"}
                </strong>
              </span>
              <span>
                gRPC:{" "}
                <strong className="text-sky-400">
                  {hudSample.zainoGrpcMs !== null ? `${hudSample.zainoGrpcMs}ms` : "—"}
                </strong>
              </span>
            </div>
          </>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
            <span>Hover charts to inspect UTC tick, heights, lag, and latency</span>
            <span className="inline-flex items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-[#F4B728]/50" /> Lag &gt; 2b band
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-rose-500/50" /> Offline gap band
              </span>
            </span>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <div className="rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-xs font-semibold text-zinc-200">
              1 · Chain Tip Height &amp; Indexer Lag
            </span>
            <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
              Peak Lag ({activeWindow}):{" "}
              <strong className="text-[#F4B728]">{history.stats.maxLagBlocks} blocks</strong>
            </span>
          </div>
          {waitMsg}
          <div ref={heightChartElRef} className={chartCls} />
        </div>

        <div className="rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-xs font-semibold text-zinc-200">
              2 · Zebra JSON-RPC &amp; Zaino gRPC Latency
            </span>
            <div className="flex items-center gap-3 font-mono text-[11px] text-zinc-400 tabular-nums">
              <span>
                Zebra p50/p95:{" "}
                <strong className="text-[#F4B728]">
                  {history.stats.zebraRpcP50Ms}/{history.stats.zebraRpcP95Ms}ms
                </strong>
              </span>
              <span>
                Zaino p50/p95:{" "}
                <strong className="text-sky-400">
                  {history.stats.zainoGrpcP50Ms}/{history.stats.zainoGrpcP95Ms}ms
                </strong>
              </span>
            </div>
          </div>
          {waitMsg}
          <div ref={latencyChartElRef} className={chartCls} />
        </div>
      </div>
    </section>
  );
}
