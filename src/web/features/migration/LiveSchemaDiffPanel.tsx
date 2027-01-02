/// <reference types="vite/client" />

import { Activity, FileCode2, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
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
  type OpenRpcTargetService,
  parseOpenRpcDocument,
} from "../../../shared/migration/openRpcDiff.ts";
import { triggerBrowserDownload } from "../../lib/fileDrop.ts";
import { ActionBtn as Btn, CopyBtn, PRI_BTN, SEC_BTN } from "../../ui/Badge.tsx";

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

type DiffRow = readonly [
  key: string,
  cat: OpenRpcDiffCategory,
  title: string,
  paramLbl: string,
  badge: string,
  pillCls: string,
  summary: string,
  warn?: string,
];

const ENV_STATIC =
  typeof import.meta.env !== "undefined" && import.meta.env.VITE_STATIC_DEMO === "true";

const PILL_CLS: Record<SchemaDiffNodeStatus, string> = {
  ok: "border-emerald-500/35 bg-emerald-500/10 text-emerald-300",
  degraded: "border-amber-500/40 bg-amber-500/15 text-amber-200",
  unsupported_method: "border-amber-500/40 bg-amber-500/15 text-amber-200",
  not_configured: "border-zinc-700 bg-zinc-900 text-zinc-400",
  offline: "border-rose-500/40 bg-rose-500/15 text-rose-300",
};

const SEL_CLS =
  "rounded-lg border border-[#23232B] bg-[#0C0C0F] px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-[#F4B728]/50 focus:outline-none";
const PANEL_CLS = "rounded-xl border border-[#23232B] bg-[#131318]";

function buildRows(r: OpenRpcDiffReport): DiffRow[] {
  const fp = (n: number, req: number) => (n ? `${req}/${n}p` : "0p");
  return [
    ...r.planned_now_live.map(
      (i): DiffRow => [
        `p:${i.method}`,
        "planned_now_live",
        `${i.method}${formatParamSignature(i)}`,
        fp(i.paramCount, i.requiredParamCount),
        `Planned -> Live (${i.catalogStatus})`,
        PILL_CLS.degraded,
        i.liveSummary ?? i.catalogSummary,
        i.fieldDiffWarning,
      ],
    ),
    ...r.undocumented_live.map(
      (i): DiffRow => [
        `u:${i.method}`,
        "undocumented_live",
        `${i.method}${formatParamSignature(i)}`,
        fp(i.paramCount, i.requiredParamCount),
        "Undocumented",
        "border-[#F4B728]/45 bg-[#F4B728]/15 text-[#F4B728]",
        i.liveSummary ?? "rpc.discover",
      ],
    ),
    ...r.missing_on_live.map(
      (i): DiffRow => [
        `x:${i.method}`,
        "missing_on_live",
        i.method,
        "",
        `Missing (${i.catalogStatus})`,
        PILL_CLS.offline,
        i.catalogSummary,
      ],
    ),
    ...r.matched.map(
      (i): DiffRow => [
        `m:${i.method}`,
        "matched",
        `${i.method}${formatParamSignature(i)}`,
        fp(i.paramCount, i.requiredParamCount),
        `Matched · ${i.catalogStatus}`,
        PILL_CLS.ok,
        i.liveSummary ?? i.catalogSummary,
        i.fieldDiffWarning,
      ],
    ),
  ];
}

export function LiveSchemaDiffPanel({ isStaticDemo }: LiveSchemaDiffPanelProps) {
  const staticMode = Boolean(isStaticDemo || ENV_STATIC);
  const [probeTarget, setProbeTarget] = useState<SchemaDiffTarget>("all");
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [liveNodes, setLiveNodes] = useState<readonly LiveSchemaDiffNodeItem[] | null>(null);
  const [selectedSvc, setSelectedSvc] = useState<OpenRpcTargetService>("zebra");
  const [showEditor, setShowEditor] = useState(staticMode);
  const [srcMode, setSrcMode] = useState<"live" | "local">(staticMode ? "local" : "live");
  const [localSvc, setLocalSvc] = useState<OpenRpcTargetService>("zebra");
  const [rawJson, setRawJson] = useState(() =>
    staticMode ? JSON.stringify(buildSampleOpenRpcDocument("zebra"), null, 2) : "",
  );
  const [catFilter, setCatFilter] = useState<OpenRpcDiffCategory | "all">("all");
  const [query, setQuery] = useState("");

  const localParsed = useMemo(() => {
    const t = rawJson.trim();
    if (!t) return { report: null, error: null };
    try {
      return { report: diffOpenRpcAgainstCatalog(t, localSvc), error: null };
    } catch (err) {
      return { report: null, error: err instanceof Error ? err.message : "Invalid JSON" };
    }
  }, [rawJson, localSvc]);

  const liveReport = useMemo(
    () =>
      liveNodes?.find((n) => n.service === selectedSvc && n.report)?.report ??
      liveNodes?.find((n) => Boolean(n.report))?.report ??
      null,
    [liveNodes, selectedSvc],
  );

  const activeReport =
    srcMode === "local" ? localParsed.report : (liveReport ?? localParsed.report);
  const rows = useMemo(() => (activeReport ? buildRows(activeReport) : []), [activeReport]);
  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(
      (r) =>
        (catFilter === "all" || r[1] === catFilter) &&
        (!q || `${r[2]} ${r[4]} ${r[6]}`.toLowerCase().includes(q)),
    );
  }, [rows, catFilter, query]);

  const mdText = useMemo(
    () => (activeReport ? formatOpenRpcDiffMarkdown(activeReport) : ""),
    [activeReport],
  );

  const loadSample = (svc: OpenRpcTargetService) => {
    setLocalSvc(svc);
    setRawJson(JSON.stringify(buildSampleOpenRpcDocument(svc), null, 2));
    setSrcMode("local");
    setShowEditor(true);
  };

  const probeLive = () => {
    if (staticMode || probing) return;
    setProbing(true);
    setProbeError(null);
    void fetch("/api/v1/migration/schema-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: probeTarget }),
    })
      .then((res) =>
        res.json().then((p: LiveSchemaDiffApiPayload) => {
          if (!res.ok) {
            setProbeError(p.error ?? `HTTP ${res.status}`);
            setLiveNodes(null);
            return;
          }
          const ns = p.nodes ?? [];
          setLiveNodes(ns);
          setSrcMode("live");
          const ok = ns.find((n) => Boolean(n.report));
          if (ok) setSelectedSvc(ok.service);
        }),
      )
      .catch(() => {
        setProbeError("API unreachable.");
        setLiveNodes(null);
      })
      .finally(() => setProbing(false));
  };

  const exportDoc = (ext: "md" | "json") => {
    if (!activeReport) return;
    triggerBrowserDownload(
      ext === "md" ? `${mdText}\n` : `${formatOpenRpcDiffJson(activeReport)}\n`,
      `z3-openrpc-diff-${activeReport.service}.${ext}`,
      ext === "md" ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8",
    );
  };

  return (
    <section aria-label="Live OpenRPC Schema Diff" className="space-y-4">
      <div className={`flex flex-wrap items-center justify-between gap-3 ${PANEL_CLS} p-4`}>
        <div className="flex flex-wrap items-center gap-2">
          {!staticMode && (
            <>
              <select
                aria-label="Select daemon for live rpc.discover probe"
                value={probeTarget}
                onChange={(e) => setProbeTarget(e.target.value as SchemaDiffTarget)}
                className={SEL_CLS}
              >
                <option value="all">Zebra + Zallet</option>
                <option value="zebra">Zebra (:8232)</option>
                <option value="zallet">Zallet (:28232)</option>
              </select>
              <Btn
                onClick={probeLive}
                disabled={probing}
                cls="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-300 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${probing ? "animate-spin" : ""}`} />
                {probing ? "Probing..." : "Probe Live rpc.discover"}
              </Btn>
            </>
          )}
          <Btn
            pressed={showEditor}
            onClick={() => {
              const next = !showEditor;
              setShowEditor(next);
              if (next && !rawJson.trim()) loadSample("zebra");
            }}
            cls={SEC_BTN}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            {staticMode
              ? "Offline rpc.discover.json Inspector"
              : showEditor
                ? "Hide JSON"
                : "Paste rpc.discover.json"}
          </Btn>
        </div>

        {activeReport && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyBtn text={mdText} label="Copy .md" copiedLabel="Copied" className={SEC_BTN} />
            <Btn onClick={() => exportDoc("json")} cls={SEC_BTN}>
              <FileCode2 className="h-3.5 w-3.5 text-sky-400" />
              Export .json
            </Btn>
            <Btn onClick={() => exportDoc("md")} cls={PRI_BTN}>
              <FileCode2 className="h-3.5 w-3.5" />
              Export .md
            </Btn>
          </div>
        )}
      </div>

      {(probeError || liveNodes) && (
        <div
          className={`flex flex-wrap items-center gap-2.5 ${PANEL_CLS} px-4 py-3 font-mono text-xs`}
        >
          {probeError ? (
            <span className="text-rose-300">{probeError}</span>
          ) : (
            liveNodes?.map((n) => (
              <Btn
                key={n.service}
                pressed={selectedSvc === n.service && srcMode === "live"}
                disabled={!n.report}
                onClick={() => {
                  setSelectedSvc(n.service);
                  setSrcMode("live");
                }}
                cls={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 ${PILL_CLS[n.status]}`}
              >
                <strong>{n.service.toUpperCase()}</strong>
                <span>{n.status}</span>
              </Btn>
            ))
          )}
        </div>
      )}

      {showEditor && (
        <div className={`space-y-3 ${PANEL_CLS} p-4`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-3.5 w-3.5 text-[#F4B728]" />
              <select
                aria-label="Compare local OpenRPC JSON against catalog"
                value={localSvc}
                onChange={(e) => {
                  setLocalSvc(e.target.value as OpenRpcTargetService);
                  setSrcMode("local");
                }}
                className={SEL_CLS}
              >
                <option value="zebra">Zebra</option>
                <option value="zallet">Zallet</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(["zebra", "zallet"] as const).map((svc) => (
                <Btn key={svc} onClick={() => loadSample(svc)} cls={SEC_BTN}>
                  Sample {svc === "zebra" ? "Zebra" : "Zallet"}
                </Btn>
              ))}
            </div>
          </div>

          <textarea
            aria-label="Raw rpc.discover JSON payload"
            rows={5}
            value={rawJson}
            onChange={(e) => {
              const txt = e.target.value;
              setRawJson(txt);
              setSrcMode("local");
              try {
                setLocalSvc(detectOpenRpcTargetService(parseOpenRpcDocument(txt), localSvc));
              } catch {}
            }}
            className="w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3 font-mono text-xs text-zinc-200 focus:border-[#F4B728]/50 focus:outline-none"
          />
          {localParsed.error && (
            <p className="font-mono text-xs text-rose-300">{localParsed.error}</p>
          )}
        </div>
      )}

      {activeReport && (
        <div className={`overflow-hidden ${PANEL_CLS}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23232B] p-4">
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span className="text-sm font-semibold text-[#F4B728]">
                {activeReport.daemonTitle}
              </span>
              <span className="text-zinc-400">
                v{activeReport.daemonVersion} · {activeReport.liveMethodCount}/
                {activeReport.catalogExpectedLiveCount}
              </span>
            </div>
            <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-500" />
              <input
                type="text"
                aria-label="Filter OpenRPC schema diff methods"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter method..."
                className="w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] py-1.5 pr-3 pl-8 font-mono text-xs text-zinc-100 placeholder-zinc-500 focus:border-[#F4B728]/50 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23232B] bg-[#111115] px-4 py-3 font-mono text-xs text-zinc-400">
            <fieldset
              aria-label="Filter schema diff categories"
              className="flex flex-wrap items-center gap-2"
            >
              {(
                [
                  ["all", `All (${rows.length})`],
                  ["planned_now_live", `Planned -> Live (${activeReport.counts.planned_now_live})`],
                  ["undocumented_live", `Undocumented (${activeReport.counts.undocumented_live})`],
                  ["missing_on_live", `Missing (${activeReport.counts.missing_on_live})`],
                  ["matched", `Matched (${activeReport.counts.matched})`],
                ] as const
              ).map(([c, lbl]) => (
                <Btn
                  key={c}
                  pressed={catFilter === c}
                  onClick={() => setCatFilter(c)}
                  cls={`rounded-md border px-2.5 py-1 ${
                    catFilter === c
                      ? "border-[#F4B728] bg-[#F4B728]/15 text-[#F4B728]"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300"
                  }`}
                >
                  {lbl}
                </Btn>
              ))}
            </fieldset>
            <span>
              {filteredRows.length}/{rows.length}
            </span>
          </div>

          <div className="divide-y divide-[#23232B]">
            {filteredRows.map(([k, , title, pLbl, badge, pCls, sum, warn]) => (
              <article key={k} className="space-y-1.5 p-4">
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <span className="text-sm font-semibold text-[#F4B728]">{title}</span>
                  <span className={`rounded-full border px-2.5 py-0.5 text-[11px] ${pCls}`}>
                    {badge}
                  </span>
                  {pLbl && <span className="text-[11px] text-zinc-400">{pLbl}</span>}
                </div>
                <p className="text-xs text-zinc-300">{sum}</p>
                {warn && <p className="font-mono text-[11px] text-amber-200">{warn}</p>}
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
