/// <reference types="vite/client" />

import { Activity, Download, FileJson, RefreshCw, Search, Sparkles, Upload } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { SchemaDiffNodeStatus, SchemaDiffTarget } from "../../../shared/contracts.ts";
import {
  buildSampleOpenRpcDocument,
  detectOpenRpcTargetService,
  diffOpenRpcAgainstCatalog,
  formatOpenRpcDiffJson,
  formatOpenRpcDiffMarkdown,
  formatParamSignature,
  type OpenRpcDiffCategory,
  type OpenRpcDiffReport,
  type OpenRpcParamSummary,
  type OpenRpcTargetService,
  parseOpenRpcDocument,
} from "../../../shared/migration/openRpcDiff.ts";
import {
  type DroppedWorkspaceFile,
  onDropFiles,
  readDroppedTextFile,
  triggerBrowserDownload,
} from "../../lib/fileDrop.ts";
import { CopyBtn } from "../../ui/Badge.tsx";

export interface LiveSchemaDiffNodeItem {
  readonly service: OpenRpcTargetService;
  readonly method: "rpc.discover";
  readonly status: SchemaDiffNodeStatus;
  readonly latencyMs?: number;
  readonly errorMessage?: string;
  readonly report?: OpenRpcDiffReport;
}

interface LiveSchemaDiffApiPayload {
  readonly error?: string;
  readonly cached?: boolean;
  readonly nodes?: readonly LiveSchemaDiffNodeItem[];
}

export interface LiveSchemaDiffPanelProps {
  readonly isStaticDemo?: boolean;
}

interface UnifiedDiffRow {
  readonly key: string;
  readonly category: OpenRpcDiffCategory;
  readonly method: string;
  readonly signature: string;
  readonly paramLabel?: string;
  readonly statusBadge: string;
  readonly pillClass: string;
  readonly summary: string;
  readonly warning?: string;
}

const ENV_STATIC_DEMO =
  typeof import.meta.env !== "undefined" && import.meta.env.VITE_STATIC_DEMO === "true";

function statusPillClass(status: SchemaDiffNodeStatus): string {
  if (status === "ok") {
    return "border-emerald-500/35 bg-emerald-500/10 text-emerald-300";
  }
  if (status === "degraded" || status === "unsupported_method") {
    return "border-amber-500/40 bg-amber-500/15 text-amber-200";
  }
  if (status === "not_configured") {
    return "border-zinc-700 bg-zinc-900 text-zinc-400";
  }
  return "border-rose-500/40 bg-rose-500/15 text-rose-300";
}

function toUnifiedRows(report: OpenRpcDiffReport): UnifiedDiffRow[] {
  const fmtParamLabel = (count: number, req: number, params: readonly OpenRpcParamSummary[]) => {
    if (count === 0) return "0 params";
    const types = params
      .map((p) => p.schemaType)
      .filter((t): t is string => Boolean(t))
      .slice(0, 3);
    return `${count} param${count === 1 ? "" : "s"} (${req} req${types.length ? ` · ${types.join(", ")}` : ""})`;
  };

  const plannedRows: UnifiedDiffRow[] = report.planned_now_live.map((item) => ({
    key: `planned:${item.method}`,
    category: "planned_now_live",
    method: item.method,
    signature: formatParamSignature(item),
    paramLabel: fmtParamLabel(item.paramCount, item.requiredParamCount, item.params),
    statusBadge: `Planned -> Live (was ${item.catalogStatus})`,
    pillClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
    summary: item.liveSummary ?? item.catalogSummary,
    ...(item.fieldDiffWarning ? { warning: item.fieldDiffWarning } : {}),
  }));

  const undocRows: UnifiedDiffRow[] = report.undocumented_live.map((item) => ({
    key: `undoc:${item.method}`,
    category: "undocumented_live",
    method: item.method,
    signature: formatParamSignature(item),
    paramLabel: fmtParamLabel(item.paramCount, item.requiredParamCount, item.params),
    statusBadge: "Undocumented on Live",
    pillClass: "border-[#F4B728]/45 bg-[#F4B728]/15 text-[#F4B728]",
    summary: item.liveSummary ?? "Exposed by daemon rpc.discover; not yet in static catalog.",
  }));

  const missingRows: UnifiedDiffRow[] = report.missing_on_live.map((item) => ({
    key: `missing:${item.method}`,
    category: "missing_on_live",
    method: item.method,
    signature: "",
    statusBadge: `Missing on Live (catalog ${item.catalogStatus})`,
    pillClass: "border-rose-500/40 bg-rose-500/15 text-rose-300",
    summary: item.catalogSummary,
  }));

  const matchedRows: UnifiedDiffRow[] = report.matched.map((item) => ({
    key: `matched:${item.method}`,
    category: "matched",
    method: item.method,
    signature: formatParamSignature(item),
    paramLabel: fmtParamLabel(item.paramCount, item.requiredParamCount, item.params),
    statusBadge: `Matched · ${item.catalogStatus}`,
    pillClass: "border-emerald-500/35 bg-emerald-500/10 text-emerald-300",
    summary: item.liveSummary ?? item.catalogSummary,
    ...(item.fieldDiffWarning ? { warning: item.fieldDiffWarning } : {}),
  }));

  return [...plannedRows, ...undocRows, ...missingRows, ...matchedRows];
}

export function LiveSchemaDiffPanel({ isStaticDemo }: LiveSchemaDiffPanelProps) {
  const staticMode = Boolean(isStaticDemo || ENV_STATIC_DEMO);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [probeTarget, setProbeTarget] = useState<SchemaDiffTarget>("all");
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeCached, setProbeCached] = useState(false);
  const [liveNodes, setLiveNodes] = useState<readonly LiveSchemaDiffNodeItem[] | null>(null);
  const [selectedLiveService, setSelectedLiveService] = useState<OpenRpcTargetService>("zebra");

  const [showLocalEditor, setShowLocalEditor] = useState(staticMode);
  const [sourceMode, setSourceMode] = useState<"live" | "local">(staticMode ? "local" : "live");
  const [localService, setLocalService] = useState<OpenRpcTargetService>("zebra");
  const [rawJsonInput, setRawJsonInput] = useState<string>(() =>
    staticMode ? JSON.stringify(buildSampleOpenRpcDocument("zebra"), null, 2) : "",
  );
  const [isDragOver, setIsDragOver] = useState(false);

  const [categoryFilter, setCategoryFilter] = useState<OpenRpcDiffCategory | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const localParsed = useMemo((): {
    report: OpenRpcDiffReport | null;
    error: string | null;
  } => {
    const trimmed = rawJsonInput.trim();
    if (!trimmed) return { report: null, error: null };
    try {
      return {
        report: diffOpenRpcAgainstCatalog(trimmed, localService),
        error: null,
      };
    } catch (err) {
      return {
        report: null,
        error: err instanceof Error ? err.message : "Invalid OpenRPC JSON document",
      };
    }
  }, [rawJsonInput, localService]);

  const liveReport = useMemo(() => {
    if (!liveNodes) return null;
    const preferred = liveNodes.find((n) => n.service === selectedLiveService && n.report);
    if (preferred?.report) return preferred.report;
    return liveNodes.find((n) => Boolean(n.report))?.report ?? null;
  }, [liveNodes, selectedLiveService]);

  const activeReport =
    sourceMode === "local" ? localParsed.report : (liveReport ?? localParsed.report);

  const rows = useMemo(() => (activeReport ? toUnifiedRows(activeReport) : []), [activeReport]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((row) => {
      if (categoryFilter !== "all" && row.category !== categoryFilter) return false;
      if (!q) return true;
      return `${row.method} ${row.signature} ${row.statusBadge} ${row.summary}`
        .toLowerCase()
        .includes(q);
    });
  }, [rows, categoryFilter, searchQuery]);

  const markdownText = useMemo(
    () => (activeReport ? formatOpenRpcDiffMarkdown(activeReport) : ""),
    [activeReport],
  );

  const applyLocalJson = (text: string, autoDetectService = true) => {
    setRawJsonInput(text);
    setSourceMode("local");
    setShowLocalEditor(true);
    if (autoDetectService) {
      try {
        const doc = parseOpenRpcDocument(text);
        setLocalService(detectOpenRpcTargetService(doc, localService));
      } catch {
        // Keep current service selection so validation error renders cleanly
      }
    }
  };

  const handleDroppedFiles = async (dropped: readonly DroppedWorkspaceFile[]) => {
    const first = dropped[0];
    if (!first) return;
    const content = await readDroppedTextFile(first.file);
    if (content !== null) {
      applyLocalJson(content, true);
    }
  };

  const handleLoadSample = (svc: OpenRpcTargetService) => {
    setLocalService(svc);
    setRawJsonInput(JSON.stringify(buildSampleOpenRpcDocument(svc), null, 2));
    setSourceMode("local");
    setShowLocalEditor(true);
  };

  const handleProbeLive = () => {
    if (staticMode || probing) return;
    setProbing(true);
    setProbeError(null);
    void fetch("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: probeTarget }),
    })
      .then((res) =>
        res.json().then((payload: LiveSchemaDiffApiPayload) => {
          if (!res.ok) {
            setProbeError(payload.error ?? `HTTP ${res.status}`);
            setLiveNodes(null);
            return;
          }
          const nodes = payload.nodes ?? [];
          setLiveNodes(nodes);
          setProbeCached(Boolean(payload.cached));
          setSourceMode("live");
          const firstOk = nodes.find((n) => Boolean(n.report));
          if (firstOk) setSelectedLiveService(firstOk.service);
        }),
      )
      .catch(() => {
        setProbeError("Cockpit API server unreachable for live rpc.discover diff.");
        setLiveNodes(null);
      })
      .finally(() => setProbing(false));
  };

  const exportFile = (ext: "md" | "json") => {
    if (!activeReport) return;
    const body = ext === "md" ? `${markdownText}\n` : `${formatOpenRpcDiffJson(activeReport)}\n`;
    const mime = ext === "md" ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8";
    triggerBrowserDownload(body, `z3-openrpc-diff-${activeReport.service}.${ext}`, mime);
  };

  const secondaryBtnClass =
    "inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-xs text-zinc-200 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]";

  const selectClass =
    "rounded-lg border border-[#23232B] bg-[#0C0C0F] px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-[#F4B728]/50 focus:outline-none";

  const chipBtnClass =
    "inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 font-mono text-xs text-zinc-300 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]";

  return (
    <section aria-label="Live OpenRPC Schema Diff" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#131318] p-4">
        <div className="flex flex-wrap items-center gap-2">
          {!staticMode && (
            <>
              <select
                aria-label="Select daemon for live rpc.discover probe"
                value={probeTarget}
                onChange={(e) => setProbeTarget(e.target.value as SchemaDiffTarget)}
                className={selectClass}
              >
                <option value="all">Target: Zebra + Zallet</option>
                <option value="zebra">Target: Zebra (:8232)</option>
                <option value="zallet">Target: Zallet (:28232)</option>
              </select>
              <button
                type="button"
                onClick={handleProbeLive}
                disabled={probing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-300 transition-colors hover:border-emerald-400/60 hover:bg-emerald-500/15 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${probing ? "animate-spin" : ""}`} />
                <span>{probing ? "Querying rpc.discover..." : "Probe Live rpc.discover"}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              const next = !showLocalEditor;
              setShowLocalEditor(next);
              if (next && !rawJsonInput.trim()) {
                handleLoadSample("zebra");
              }
            }}
            className={secondaryBtnClass}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>
              {staticMode
                ? "Offline rpc.discover.json Inspector"
                : showLocalEditor
                  ? "Hide Local JSON Input"
                  : "Paste / Drop rpc.discover.json"}
            </span>
          </button>
        </div>

        {activeReport && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyBtn
              text={markdownText}
              label="Copy Markdown"
              copiedLabel="Diff Copied"
              className={secondaryBtnClass}
            />
            <button type="button" onClick={() => exportFile("json")} className={secondaryBtnClass}>
              <FileJson className="h-3.5 w-3.5 text-sky-400" />
              <span>Export .json</span>
            </button>
            <button
              type="button"
              onClick={() => exportFile("md")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#F4B728] px-3.5 py-1.5 font-mono text-xs font-semibold text-zinc-950 transition-colors hover:bg-[#f7c548]"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export .md</span>
            </button>
          </div>
        )}
      </div>

      {(probeError || liveNodes) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#131318] px-4 py-3 font-mono text-xs">
          {probeError ? (
            <span className="text-rose-300">Schema diff probe error: {probeError}</span>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-zinc-400">
                Pinned rpc.discover Probes{probeCached ? " (15s cache)" : ""}:
              </span>
              {liveNodes?.map((node) => (
                <button
                  key={node.service}
                  type="button"
                  disabled={!node.report}
                  onClick={() => {
                    setSelectedLiveService(node.service);
                    setSourceMode("live");
                  }}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 transition-colors disabled:cursor-default ${statusPillClass(node.status)} ${selectedLiveService === node.service && sourceMode === "live" && node.report ? "ring-1 ring-[#F4B728]/60" : ""}`}
                >
                  <strong>{node.service.toUpperCase()}</strong>
                  <span>{node.status.toUpperCase()}</span>
                  {node.latencyMs !== undefined && <span>· {node.latencyMs}ms</span>}
                  {node.errorMessage && <span>({node.errorMessage})</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {(staticMode || showLocalEditor) && (
        <section
          aria-label="Local OpenRPC JSON dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={(e) => onDropFiles(e, setIsDragOver, (fl) => void handleDroppedFiles(fl))}
          className={`space-y-3 rounded-xl border bg-[#131318] p-4 transition-colors ${isDragOver ? "border-[#F4B728]" : "border-[#23232B]"}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-3.5 w-3.5 text-[#F4B728]" />
              <span className="font-mono text-xs font-semibold text-zinc-200">
                Local OpenRPC (`rpc.discover.json`) Diff
              </span>
              <select
                aria-label="Compare local OpenRPC JSON against catalog"
                value={localService}
                onChange={(e) => {
                  setLocalService(e.target.value as OpenRpcTargetService);
                  setSourceMode("local");
                }}
                className={selectClass}
              >
                <option value="zebra">Catalog: Zebra</option>
                <option value="zallet">Catalog: Zallet</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleLoadSample("zebra")}
                className={chipBtnClass}
              >
                <Sparkles className="h-3.5 w-3.5 text-[#F4B728]" />
                <span>Sample Zebra</span>
              </button>
              <button
                type="button"
                onClick={() => handleLoadSample("zallet")}
                className={chipBtnClass}
              >
                <Sparkles className="h-3.5 w-3.5 text-[#F4B728]" />
                <span>Sample Zallet</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    void readDroppedTextFile(file).then((txt) => {
                      if (txt !== null) applyLocalJson(txt, true);
                    });
                  }
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={chipBtnClass}
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Load .json File</span>
              </button>
            </div>
          </div>

          <textarea
            aria-label="Raw rpc.discover JSON payload"
            rows={5}
            value={rawJsonInput}
            onChange={(e) => {
              setRawJsonInput(e.target.value);
              setSourceMode("local");
            }}
            placeholder='Paste or drop a raw rpc.discover response ({"result":{"openrpc":"1.2.6","methods":[...]}})...'
            className="w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3 font-mono text-xs text-zinc-200 placeholder-zinc-500 focus:border-[#F4B728]/50 focus:outline-none"
          />

          {localParsed.error && (
            <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-200">
              {localParsed.error}
            </div>
          )}
        </section>
      )}

      {activeReport && (
        <div className="overflow-hidden rounded-xl border border-[#23232B] bg-[#131318]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23232B] p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-[#F4B728]">
                {activeReport.daemonTitle}
              </span>
              <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                v{activeReport.daemonVersion}
              </span>
              <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                OpenRPC {activeReport.openrpcVersion}
              </span>
              <span className="font-mono text-xs text-zinc-400 tabular-nums">
                {activeReport.liveMethodCount} live vs {activeReport.catalogExpectedLiveCount}{" "}
                expected {activeReport.service.toUpperCase()} RPCs
              </span>
            </div>

            <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-500" />
              <input
                type="text"
                aria-label="Filter OpenRPC schema diff methods"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter method or parameter..."
                className="w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] py-1.5 pr-3 pl-8 font-mono text-xs text-zinc-100 placeholder-zinc-500 focus:border-[#F4B728]/50 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23232B] bg-[#111115] px-4 py-3 font-mono text-xs text-zinc-400">
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  ["all", `All (${rows.length})`],
                  ["planned_now_live", `Planned -> Live (${activeReport.counts.planned_now_live})`],
                  [
                    "undocumented_live",
                    `Undocumented Live (${activeReport.counts.undocumented_live})`,
                  ],
                  ["missing_on_live", `Missing on Live (${activeReport.counts.missing_on_live})`],
                  ["matched", `Matched (${activeReport.counts.matched})`],
                ] as const
              ).map(([cat, label]) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                    categoryFilter === cat
                      ? "border-[#F4B728] bg-[#F4B728]/15 text-[#F4B728]"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="tabular-nums">
              {filteredRows.length} / {rows.length} entries
            </span>
          </div>

          <div className="divide-y divide-[#23232B]">
            {filteredRows.length === 0 ? (
              <div className="p-8 text-center font-mono text-xs text-zinc-500">
                No schema diff entries match the active filter.
              </div>
            ) : (
              filteredRows.map((row) => (
                <article key={row.key} className="space-y-2 p-4 hover:bg-zinc-900/30">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-[#F4B728]">
                        {row.method}
                        {row.signature}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${row.pillClass}`}
                      >
                        {row.statusBadge}
                      </span>
                      {row.paramLabel && (
                        <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                          {row.paramLabel}
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="text-xs leading-relaxed text-zinc-300">{row.summary}</p>
                  {row.warning && (
                    <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 font-mono text-[11px] text-amber-200">
                      {row.warning}
                    </div>
                  )}
                </article>
              ))
            )}
          </div>
        </div>
      )}
    </section>
  );
}
