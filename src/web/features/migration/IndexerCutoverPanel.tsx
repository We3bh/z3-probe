import { Activity, AlertTriangle, Check, FileCode2, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
  buildSampleIndexerSnapshots,
  compareIndexerSnapshots,
  formatIndexerParityJson,
  formatIndexerParityMarkdown,
  type IndexerParityCheckStatus,
  type IndexerParityReport,
  type IndexerParityVerdict,
  type IndexerProbeSnapshot,
  migrateLightwalletdToZainoToml,
  SAMPLE_LIGHTWALLETD_CONFIG,
  type SampleIndexerPresetId,
} from "../../../shared/migration/indexerParity.ts";
import { triggerBrowserDownload } from "../../lib/fileDrop.ts";
import { ActionBtn as Btn, CopyBtn, PRI_BTN, SEC_BTN } from "../../ui/Badge.tsx";

export type IndexerCutoverSubMode = "parity" | "translator";

export interface IndexerCutoverPanelProps {
  readonly isStaticDemo?: boolean;
  readonly initialSubMode?: IndexerCutoverSubMode;
}

interface LiveParityApiPayload {
  readonly configured?: boolean;
  readonly cached?: boolean;
  readonly error?: string;
  readonly report?: IndexerParityReport;
}

const VERDICT_META: Record<IndexerParityVerdict, readonly [string, string]> = {
  ready: ["READY FOR CUTOVER", "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"],
  lagging: ["TARGET LAGGING", "border-amber-500/40 bg-amber-500/15 text-amber-200"],
  diverged: ["STATE DIVERGED", "border-rose-500/40 bg-rose-500/15 text-rose-300"],
  unreachable: ["UNREACHABLE", "border-zinc-700 bg-zinc-900 text-zinc-300"],
};

const CHECK_CLS: Record<IndexerParityCheckStatus, string> = {
  pass: "border-emerald-500/35 bg-emerald-500/10 text-emerald-300",
  warn: "border-amber-500/40 bg-amber-500/15 text-amber-200",
  fail: "border-rose-500/40 bg-rose-500/15 text-rose-300",
};

const CARD = "rounded-xl border border-[#23232B] bg-[#111115]";
const AREA =
  "w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3 font-mono text-xs text-zinc-100 focus:border-[#F4B728]/50 focus:outline-none";

const CutoverTable = ({
  headers,
  children,
}: {
  headers: readonly string[];
  children: ReactNode;
}) => (
  <div className={`overflow-x-auto ${CARD}`}>
    <table className="w-full border-collapse text-left font-mono text-xs">
      <thead>
        <tr className="border-b border-[#23232B] bg-[#0C0C0F] text-zinc-400">
          {headers.map((h) => (
            <th key={h} className="px-3.5 py-2.5">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-[#23232B]">{children}</tbody>
    </table>
  </div>
);

const isSnap = (v: unknown): v is IndexerProbeSnapshot =>
  Boolean(v && typeof v === "object" && typeof (v as Record<string, unknown>).label === "string");

export function IndexerCutoverPanel({
  isStaticDemo = false,
  initialSubMode = "parity",
}: IndexerCutoverPanelProps) {
  const [subMode, setSubMode] = useState<IndexerCutoverSubMode>(initialSubMode);
  const [presetId, setPresetId] = useState<SampleIndexerPresetId | "custom" | "live">(
    "synced_ready",
  );
  const [pair, setPair] = useState(() => buildSampleIndexerSnapshots("synced_ready"));
  const [showJson, setShowJson] = useState(false);
  const [jsonDraft, setJsonDraft] = useState(() => JSON.stringify(pair, null, 2));
  const [jsonErr, setJsonErr] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [liveReport, setLiveReport] = useState<IndexerParityReport | null>(null);
  const [liveNote, setLiveNote] = useState<string | null>(null);
  const [lwdText, setLwdText] = useState(SAMPLE_LIGHTWALLETD_CONFIG);

  const localReport = useMemo(() => compareIndexerSnapshots(pair.legacy, pair.target), [pair]);
  const report = presetId === "live" && liveReport ? liveReport : localReport;
  const mdOut = useMemo(() => formatIndexerParityMarkdown(report), [report]);
  const toml = useMemo(() => migrateLightwalletdToZainoToml(lwdText), [lwdText]);

  const pickPreset = (next: SampleIndexerPresetId) => {
    const s = buildSampleIndexerSnapshots(next);
    setPresetId(next);
    setPair(s);
    setJsonDraft(JSON.stringify(s, null, 2));
    setJsonErr(null);
    setLiveNote(null);
  };

  const applyJson = (raw: string) => {
    setJsonDraft(raw);
    try {
      const p = JSON.parse(raw) as { legacy?: unknown; target?: unknown };
      if (!isSnap(p.legacy) || !isSnap(p.target)) {
        setJsonErr("Invalid snapshot pair.");
        return;
      }
      setPair({ legacy: p.legacy, target: p.target });
      setPresetId("custom");
      setJsonErr(null);
    } catch {
      setJsonErr("Invalid JSON.");
    }
  };

  const runLive = () => {
    if (isStaticDemo || probing) return;
    setProbing(true);
    setLiveNote(null);
    void fetch("/api/v1/indexer/parity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })
      .then((res) =>
        res.json().then((p: LiveParityApiPayload) => {
          if (!res.ok || !p.report) {
            setLiveNote(p.error ?? `HTTP ${res.status}`);
            return;
          }
          setLiveReport(p.report);
          setPresetId("live");
          setLiveNote(
            p.configured === false
              ? "LEGACY_LIGHTWALLETD_GRPC_TARGET unset."
              : p.cached
                ? "Cached 15s probe."
                : "Live probe complete.",
          );
        }),
      )
      .catch(() => setLiveNote("API unreachable."))
      .finally(() => setProbing(false));
  };

  const dl = (txt: string, name: string, mime: string) =>
    triggerBrowserDownload(txt, name, `${mime};charset=utf-8`);

  const [verdictLabel, verdictCls] = VERDICT_META[report.verdict];
  const tabCls = (on: boolean) =>
    `inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold ${
      on ? "bg-[#F4B728] text-zinc-950" : "border border-zinc-800 bg-zinc-900 text-zinc-300"
    }`;
  const chipCls = (on: boolean) =>
    `rounded-lg border px-2.5 py-1 ${
      on
        ? "border-[#F4B728]/60 bg-[#F4B728]/15 text-[#F4B728]"
        : "border-zinc-800 bg-zinc-900 text-zinc-300"
    }`;

  return (
    <section aria-label="ZIP-307 Indexer Cutover" className="space-y-4">
      <div className={`flex flex-wrap items-center justify-between gap-3 ${CARD} p-4`}>
        <fieldset aria-label="Indexer cutover views" className="flex flex-wrap items-center gap-2">
          <Btn
            pressed={subMode === "parity"}
            onClick={() => setSubMode("parity")}
            cls={tabCls(subMode === "parity")}
          >
            <Activity className="h-3.5 w-3.5" />
            ZIP-307 Parity
          </Btn>
          <Btn
            pressed={subMode === "translator"}
            onClick={() => setSubMode("translator")}
            cls={tabCls(subMode === "translator")}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            zaino.toml Translator
          </Btn>
        </fieldset>

        {subMode === "parity" ? (
          <div className="flex flex-wrap items-center gap-2">
            {!isStaticDemo && (
              <Btn
                onClick={runLive}
                disabled={probing}
                cls="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-300 disabled:opacity-60"
              >
                <Activity className="h-3.5 w-3.5" />
                {probing ? "Probing..." : "Probe Live Indexers"}
              </Btn>
            )}
            <CopyBtn text={mdOut} label="Copy .md" copiedLabel="Copied" className={SEC_BTN} />
            <Btn
              onClick={() =>
                dl(formatIndexerParityJson(report), "z3-indexer-parity.json", "application/json")
              }
              cls={SEC_BTN}
            >
              <FileCode2 className="h-3.5 w-3.5 text-sky-400" />
              Export .json
            </Btn>
            <Btn onClick={() => dl(mdOut, "z3-indexer-parity.md", "text/markdown")} cls={PRI_BTN}>
              <FileCode2 className="h-3.5 w-3.5" />
              Export .md
            </Btn>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <CopyBtn
              text={toml.zainoToml}
              label="Copy zaino.toml"
              copiedLabel="Copied"
              className={SEC_BTN}
            />
            <Btn onClick={() => dl(toml.zainoToml, "zaino.toml", "application/toml")} cls={PRI_BTN}>
              <FileCode2 className="h-3.5 w-3.5" />
              Download zaino.toml
            </Btn>
          </div>
        )}
      </div>

      {subMode === "parity" ? (
        <div className="space-y-4">
          <div
            className={`flex flex-wrap items-center justify-between gap-3 ${CARD} px-4 py-3 font-mono text-xs`}
          >
            <fieldset
              aria-label="Indexer parity presets"
              className="flex flex-wrap items-center gap-2"
            >
              <Btn
                pressed={presetId === "synced_ready"}
                onClick={() => pickPreset("synced_ready")}
                cls={chipCls(presetId === "synced_ready")}
              >
                Synced Ready
              </Btn>
              <Btn
                pressed={presetId === "tree_diverged"}
                onClick={() => pickPreset("tree_diverged")}
                cls={chipCls(presetId === "tree_diverged")}
              >
                Tree Root Diverged
              </Btn>
              <Btn pressed={showJson} onClick={() => setShowJson((v) => !v)} cls={chipCls(false)}>
                {showJson ? "Hide JSON" : "Paste JSON"}
              </Btn>
            </fieldset>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className={`rounded-full border px-2.5 py-0.5 font-semibold ${verdictCls}`}>
                {verdictLabel}
              </span>
              <span className="text-zinc-400">
                #{report.referenceHeight ?? "n/a"} · {report.summary.pass}P/{report.summary.warn}W/
                {report.summary.fail}F
              </span>
            </div>
          </div>

          {liveNote && <p className="font-mono text-xs text-zinc-300">{liveNote}</p>}

          {showJson && (
            <div className={`space-y-2 ${CARD} p-4`}>
              <textarea
                aria-label="Snapshot pair JSON"
                rows={6}
                value={jsonDraft}
                onChange={(e) => applyJson(e.target.value)}
                spellCheck={false}
                className={AREA}
              />
              {jsonErr && <p className="font-mono text-xs text-rose-300">{jsonErr}</p>}
            </div>
          )}

          <CutoverTable
            headers={[
              "Check",
              "Status",
              `Legacy (${report.legacy.label})`,
              `Target (${report.target.label})`,
              "Detail",
            ]}
          >
            {report.checks.map((c) => (
              <tr key={c.id}>
                <td className="px-3.5 py-2 font-semibold text-zinc-100">{c.label}</td>
                <td className="px-3.5 py-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] uppercase ${CHECK_CLS[c.status]}`}
                  >
                    {c.status === "pass" ? (
                      <Check className="h-3 w-3" />
                    ) : c.status === "warn" ? (
                      <AlertTriangle className="h-3 w-3" />
                    ) : (
                      <X className="h-3 w-3" />
                    )}
                    {c.status}
                  </span>
                </td>
                <td className="px-3.5 py-2 text-zinc-300">{c.legacyValue}</td>
                <td className="px-3.5 py-2 text-zinc-200">{c.targetValue}</td>
                <td className="px-3.5 py-2 font-sans text-zinc-400">{c.detail}</td>
              </tr>
            ))}
          </CutoverTable>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-2">
            <div className={`space-y-2 ${CARD} p-4`}>
              <div className="flex items-center justify-between gap-2 font-mono text-xs">
                <label htmlFor="lwd-src" className="font-semibold text-zinc-200">
                  Legacy lightwalletd Config
                </label>
                <Btn
                  onClick={() => setLwdText(SAMPLE_LIGHTWALLETD_CONFIG)}
                  cls="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300"
                >
                  Reset
                </Btn>
              </div>
              <textarea
                id="lwd-src"
                rows={11}
                value={lwdText}
                onChange={(e) => setLwdText(e.target.value)}
                spellCheck={false}
                className={AREA}
              />
            </div>

            <div className={`space-y-2 ${CARD} p-4`}>
              <span className="block font-mono text-xs font-semibold text-[#F4B728]">
                Generated Z3 zaino.toml
              </span>
              <pre className="overflow-x-auto rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3 font-mono text-xs leading-relaxed text-emerald-200">
                {toml.zainoToml}
              </pre>
            </div>
          </div>

          {toml.warnings.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-xs text-amber-200">
              <div className="flex items-center gap-1.5 font-mono font-semibold">
                <AlertTriangle className="h-3.5 w-3.5" />
                Warnings ({toml.warnings.length})
              </div>
              <ul className="list-disc space-y-1 pl-5">
                {toml.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <CutoverTable headers={["Flag", "Value", "Zaino Key", "Note"]}>
            {toml.mappedFlags.map((m, idx) => (
              <tr key={`${m.flag}-${idx}`}>
                <td className="px-3.5 py-2 text-[#F4B728]">{m.flag}</td>
                <td className="px-3.5 py-2 text-zinc-300">{m.value ?? "(flag)"}</td>
                <td className="px-3.5 py-2 text-emerald-300">{m.zainoKey}</td>
                <td className="px-3.5 py-2 font-sans text-zinc-400">{m.note ?? "-"}</td>
              </tr>
            ))}
          </CutoverTable>
        </div>
      )}
    </section>
  );
}
