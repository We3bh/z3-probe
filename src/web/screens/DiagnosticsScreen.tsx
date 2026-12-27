import {
  ClipboardCheck,
  Download,
  Eye,
  EyeOff,
  FileJson,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Z3HealthSnapshot } from "../../shared/contracts.ts";
import { buildGitHubIssueMarkdown } from "../features/diagnostics/IncidentMarkdownBuilder.ts";
import {
  MaskedSplitDiff,
  renderHighlightedSanitizedLine,
} from "../features/diagnostics/MaskedSplitDiff.tsx";
import {
  buildClientSanitizedBundle,
  buildSyntheticSampleConfigs,
  CONFIG_TAB_IDS,
  type ConfigTabId,
  maskConfigForScreenShare,
} from "../lib/clientBundleSanitizer.ts";
import {
  type DroppedWorkspaceFile,
  normalizeFileList,
  onDropFiles,
  readDroppedTextFile,
  triggerBrowserDownload,
} from "../lib/fileDrop.ts";
import { CopyBtn } from "../ui/Badge.tsx";

export interface DiagnosticsScreenProps {
  readonly latestSnapshot: Z3HealthSnapshot | null;
  readonly recentSnapshots: readonly Z3HealthSnapshot[];
  readonly initialActiveTab?: ConfigTabId;
  readonly initialConfigs?: Partial<Record<ConfigTabId, string>>;
  readonly onConfigTabChange?: (tab: ConfigTabId) => void;
}

export function routeConfigFileNameToTab(fileName: string, fallbackTab: ConfigTabId): ConfigTabId {
  const lower = fileName.toLowerCase();
  return (
    CONFIG_TAB_IDS.find((t) => lower.includes(t.split(".")[0]!)) ??
    (lower.endsWith(".conf") ? "zcash.conf" : fallbackTab)
  );
}

export function DiagnosticsScreen({
  latestSnapshot,
  recentSnapshots,
  initialActiveTab = "zallet.toml",
  initialConfigs,
  onConfigTabChange,
}: DiagnosticsScreenProps) {
  const [configs, setConfigs] = useState<Record<ConfigTabId, string>>(() => ({
    ...buildSyntheticSampleConfigs(),
    ...initialConfigs,
  }));
  const [activeTab, setActiveTab] = useState<ConfigTabId>(initialActiveTab);
  const [redactNetworkAddresses, setRedactNetworkAddresses] = useState(true);
  const [screenShareSafe, setScreenShareSafe] = useState(false);
  const [previewMode, setPreviewMode] = useState<"diff" | "json">("diff");
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setActiveTab(initialActiveTab);
  }, [initialActiveTab]);

  const recentLagHistory = useMemo(
    () =>
      recentSnapshots.slice(-60).map((item) => ({
        timestampMs: item.timestampMs,
        ...(item.timestampSec !== undefined ? { timestampSec: item.timestampSec } : {}),
        indexerLagBlocks: item.indexerLagBlocks,
        zebraRpcMs: item.zebra.rpcLatencyMs,
        zainoGrpcMs: item.zaino.grpcLatencyMs,
      })),
    [recentSnapshots],
  );

  const preview = useMemo(() => {
    const nonEmptyConfigs = Object.fromEntries(
      Object.entries(configs).filter(([, content]) => content.trim().length > 0),
    );
    return buildClientSanitizedBundle({
      rawConfigs: nonEmptyConfigs,
      redactNetworkAddresses,
      latestSnapshot,
      recentLagHistory,
    });
  }, [configs, redactNetworkAddresses, latestSnapshot, recentLagHistory]);

  const activeReport = preview.fileReports[activeTab];
  const bundleJson = useMemo(() => JSON.stringify(preview.bundle, null, 2), [preview.bundle]);
  const issueMarkdown = useMemo(() => buildGitHubIssueMarkdown(preview.bundle), [preview.bundle]);
  const maskedInputText = useMemo(() => maskConfigForScreenShare(activeReport), [activeReport]);

  const handleBatchFilesUpload = async (incoming: readonly DroppedWorkspaceFile[]) => {
    if (incoming.length === 0) return;

    const updates: Partial<Record<ConfigTabId, string>> = {};
    let firstMatchedTab: ConfigTabId | null = null;
    const unassignedTabs = [...CONFIG_TAB_IDS];

    for (const item of incoming) {
      const content = await readDroppedTextFile(item.file);
      if (content === null) continue;
      const baseName = item.relativePath.split("/").pop() || item.file.name;
      const guessed = routeConfigFileNameToTab(baseName, activeTab);
      const targetTab =
        incoming.length > 1 &&
        guessed === activeTab &&
        !baseName.toLowerCase().includes(activeTab.split(".")[0]!)
          ? (unassignedTabs.shift() ?? activeTab)
          : guessed;
      updates[targetTab] = content;
      const idx = unassignedTabs.indexOf(targetTab);
      if (idx >= 0) unassignedTabs.splice(idx, 1);
      if (firstMatchedTab === null) firstMatchedTab = targetTab;
    }

    if (Object.keys(updates).length === 0) return;
    setConfigs((prev) => ({ ...prev, ...updates }));
    if (firstMatchedTab) {
      setActiveTab(firstMatchedTab);
      onConfigTabChange?.(firstMatchedTab);
    }
  };

  const handleDownloadBundle = () =>
    triggerBrowserDownload(
      bundleJson,
      `z3-support-bundle-sanitized-${Date.now()}.json`,
      "application/json;charset=utf-8",
    );

  return (
    <div className="space-y-5">
      {/* Top Sanitizer Controls, Redaction Counter Badge, Screen-Share Safe Toggle & IP/Tor Toggle */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#23232B] bg-[#111115] p-5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Z3-Aware Support Bundle Sanitizer
            </h2>
            <span
              data-testid="redaction-counter-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#F4B728]/40 bg-[#F4B728]/15 px-3 py-0.5 font-mono text-xs font-semibold text-[#F4B728] tabular-nums"
            >
              <Lock className="h-3 w-3" />
              {preview.bundle.redactedFieldCount} secrets &amp; endpoints scrubbed
            </span>
          </div>
          <p className="text-xs text-zinc-400">
            Scrubs AGE-SECRET-KEY-1, .cookie tokens, [[rpc.auth]] pwhash, zip32seedfp1, Zcash
            viewing/spending keys, PEM/PGP keys, and optional peer IPs/.onion before export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Screen-Share Safe Input Toggle */}
          <button
            type="button"
            aria-pressed={screenShareSafe}
            onClick={() => setScreenShareSafe((safe) => !safe)}
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 font-mono text-xs transition-colors ${screenShareSafe ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-200" : "border-[#27272A] bg-[#0C0C0F] text-zinc-300 hover:border-[#F4B728]/40"}`}
          >
            {screenShareSafe ? (
              <EyeOff className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Eye className="h-3.5 w-3.5 text-zinc-400" />
            )}
            <span>
              Screen-Share Safe Input <strong>({screenShareSafe ? "ON" : "OFF"})</strong>
            </span>
          </button>

          {/* IP / Tor Redaction Toggle */}
          <label className="inline-flex cursor-pointer items-center gap-2.5 rounded-lg border border-[#27272A] bg-[#0C0C0F] px-3 py-2 text-xs text-zinc-200 select-none">
            <input
              type="checkbox"
              checked={redactNetworkAddresses}
              onChange={(e) => setRedactNetworkAddresses(e.target.checked)}
              className="h-3.5 w-3.5 accent-[#F4B728]"
            />
            <span className="font-mono">
              Redact External Peer IPs &amp; Tor .onion{" "}
              <strong className={redactNetworkAddresses ? "text-emerald-400" : "text-amber-300"}>
                ({redactNetworkAddresses ? "ON" : "OFF"})
              </strong>
            </span>
          </label>

          <button
            type="button"
            onClick={() => setConfigs(buildSyntheticSampleConfigs())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-200 hover:border-[#F4B728]/50 hover:text-[#F4B728]"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#F4B728]" />
            Load Synthetic Z3 Samples
          </button>

          <button
            type="button"
            onClick={() =>
              setConfigs(
                Object.fromEntries(CONFIG_TAB_IDS.map((id) => [id, ""])) as Record<
                  ConfigTabId,
                  string
                >,
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#0C0C0F] px-2.5 py-2 font-mono text-xs text-zinc-400 hover:text-zinc-200"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Clear
          </button>
        </div>
      </section>

      {/* Category Breakdown Pills */}
      {Object.keys(preview.countsByCategory).length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {Object.entries(preview.countsByCategory).map(([category, count]) => (
            <span
              key={category}
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] text-emerald-300 tabular-nums"
            >
              <span>{category}:</span>
              <strong>{count}</strong>
            </span>
          ))}
        </div>
      )}

      {/* Two-Column Config Input & Sanitized Diff / JSON Preview */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Batch Config Paste / Multi-File Drop Tabs */}
        <div className="flex flex-col rounded-xl border border-[#23232B] bg-[#111115] p-4 xl:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23232B] pb-3">
            <div className="flex flex-wrap gap-1" role="tablist" aria-label="Z3 Config Files">
              {CONFIG_TAB_IDS.map((tabId) => {
                const selected = activeTab === tabId;
                const count = preview.fileReports[tabId]?.redactionCount ?? 0;
                return (
                  <button
                    key={tabId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setActiveTab(tabId);
                      onConfigTabChange?.(tabId);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-mono text-xs transition-colors ${selected ? "bg-[#F4B728] font-semibold text-zinc-950" : "bg-[#0C0C0F] text-zinc-400 hover:text-zinc-100"}`}
                  >
                    <span>{tabId}</span>
                    {count > 0 && (
                      <span
                        className={`rounded px-1 text-[10px] tabular-nums ${selected ? "bg-zinc-950/20 text-zinc-950" : "bg-amber-500/20 text-amber-300"}`}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <section
            aria-label="Batch Z3 configuration file dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => onDropFiles(e, setIsDragOver, (d) => void handleBatchFilesUpload(d))}
            className={`mt-3 flex items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2 text-xs transition-colors ${isDragOver ? "border-[#F4B728] bg-[#F4B728]/10 text-[#F4B728]" : "border-zinc-700 bg-[#0C0C0F] text-zinc-400"}`}
          >
            <span className="inline-flex items-center gap-2">
              <Upload className="h-3.5 w-3.5 shrink-0 text-[#F4B728]" />
              <span>Batch drop zebrad.toml, zaino.toml, zallet.toml &amp; zcash.conf</span>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".toml,.conf,.txt,.log"
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleBatchFilesUpload(normalizeFileList(e.target.files));
                }
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200 hover:border-[#F4B728]/40"
            >
              Load Files
            </button>
          </section>

          {screenShareSafe ? (
            <section
              data-testid="screen-share-masked-input"
              aria-label={`Masked ${activeTab} preview (Screen-Share Safe)`}
              className="mt-3 flex flex-1 flex-col justify-between rounded-lg border border-emerald-500/35 bg-[#0C0C0F] p-3 font-mono text-xs"
            >
              <div>
                <div className="mb-2 flex items-center justify-between border-b border-zinc-800 pb-1.5 text-[11px] text-emerald-300">
                  <span className="inline-flex items-center gap-1.5">
                    <EyeOff className="h-3.5 w-3.5" />
                    Screen-Share Safe Structural Mask Active
                  </span>
                  <button
                    type="button"
                    onClick={() => setScreenShareSafe(false)}
                    className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] text-zinc-200 hover:border-[#F4B728]/40"
                  >
                    Edit Raw Input
                  </button>
                </div>
                <pre className="max-h-[330px] overflow-auto leading-relaxed whitespace-pre-wrap text-zinc-300">
                  {maskedInputText || `No content in ${activeTab}.`}
                </pre>
              </div>
            </section>
          ) : (
            <textarea
              aria-label={`Raw ${activeTab} input`}
              value={configs[activeTab]}
              onChange={(e) =>
                setConfigs((prev) => ({
                  ...prev,
                  [activeTab]: e.target.value,
                }))
              }
              spellCheck={false}
              rows={15}
              placeholder={`Paste ${activeTab} contents here to preview redactions...`}
              className="mt-3 w-full flex-1 rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3 font-mono text-xs leading-relaxed text-zinc-100 placeholder-zinc-600 focus:border-[#F4B728]/60 focus:outline-none"
            />
          )}
        </div>

        {/* Right: Interactive [REDACTED_*] Diff, GitHub Issue Markdown & Full JSON Bundle Preview */}
        <div className="flex flex-col justify-between rounded-xl border border-[#23232B] bg-[#111115] p-4 xl:col-span-7">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23232B] pb-3">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setPreviewMode("diff")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-xs font-medium transition-colors ${previewMode === "diff" ? "bg-[#F4B728] text-zinc-950" : "bg-[#0C0C0F] text-zinc-400 hover:text-zinc-100"}`}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Interactive [REDACTED_*] Diff ({activeTab})
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode("json")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-xs font-medium transition-colors ${previewMode === "json" ? "bg-[#F4B728] text-zinc-950" : "bg-[#0C0C0F] text-zinc-400 hover:text-zinc-100"}`}
                >
                  <FileJson className="h-3.5 w-3.5" />
                  Full JSON Bundle Preview
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <CopyBtn
                  text={issueMarkdown}
                  label="Copy GitHub Issue Markdown"
                  copiedLabel="Issue MD Copied"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-200 hover:border-[#F4B728]/50 hover:text-[#F4B728]"
                  icon={<ClipboardCheck className="h-3.5 w-3.5 text-sky-400" />}
                />
                <CopyBtn
                  text={bundleJson}
                  label="Copy JSON"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-200 hover:border-[#F4B728]/50"
                />
                <button
                  type="button"
                  onClick={handleDownloadBundle}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#F4B728] px-3.5 py-1.5 font-mono text-xs font-semibold text-zinc-950 transition-colors hover:bg-[#f7c548]"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Download Sanitized .json</span>
                </button>
              </div>
            </div>

            {previewMode === "diff" ? (
              <MaskedSplitDiff
                activeTab={activeTab}
                report={activeReport}
                screenShareSafe={screenShareSafe}
              />
            ) : (
              <pre className="mt-3 max-h-[420px] overflow-auto rounded-lg border border-[#23232B] bg-[#0C0C0F] p-3.5 font-mono text-xs leading-relaxed text-zinc-200">
                <code>{renderHighlightedSanitizedLine(bundleJson)}</code>
              </pre>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E1E26] pt-3 font-mono text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1.5 text-amber-300">
              <ShieldAlert className="h-3.5 w-3.5" />
              Review custom comments for sensitive context before sharing publicly.
            </span>
            <span>Loopback 127.0.0.1 / ::1 preserved for local port diagnostics</span>
          </div>
        </div>
      </section>
    </div>
  );
}
