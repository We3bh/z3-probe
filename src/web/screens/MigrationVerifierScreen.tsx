import {
  Activity,
  BookOpen,
  Download,
  FileCode2,
  FileJson,
  Filter,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { MigrationRuleStatus } from "../../shared/contracts.ts";
import {
  type SidecarCompatMode,
  Z3_19_NEW_RPCS,
  Z3_ALL_154_RPC_METHODS,
  Z3_FULL_CATALOG,
  type Z3CatalogEntry,
  ZCASHD_135_LEGACY_RPCS,
} from "../data/z3RpcCatalog.ts";
import { LiveSchemaDiffPanel } from "../features/migration/LiveSchemaDiffPanel.tsx";
import { MigrationCatalogMatrix } from "../features/migration/MigrationCatalogMatrix.tsx";
import {
  MigrationDistributionBar,
  MigrationFindingsList,
} from "../features/migration/MigrationFindingsList.tsx";
import {
  MultiFileWorkspace,
  type WorkspaceSourceFile,
} from "../features/migration/MultiFileWorkspace.tsx";
import {
  analyzeMigrationFiles,
  analyzeMigrationSource,
  buildSarifReport,
  filterMigrationFindings,
  formatMigrationJsonReport,
  MIGRATION_PRESETS,
  matchesEntryCriteria,
} from "../lib/clientMigrationVerifier.ts";
import {
  type DroppedWorkspaceFile,
  readDroppedTextFile,
  triggerBrowserDownload,
} from "../lib/fileDrop.ts";
import { CopyBtn } from "../ui/Badge.tsx";

export interface LiveSmokeCheckItem {
  readonly service: "zebra" | "zaino" | "zallet";
  readonly method: string;
  readonly status: "ok" | "degraded" | "offline" | "not_configured" | "skipped";
  readonly latencyMs?: number;
}

export type MigrationViewMode = "audit" | "catalog" | "schema-diff";

export interface MigrationVerifierScreenProps {
  readonly focusedCatalogEntry: Z3CatalogEntry | null;
  readonly onClearFocusedEntry: () => void;
  readonly isStaticDemo?: boolean;
  readonly initialPresetId?: string;
  readonly initialViewMode?: MigrationViewMode;
  readonly onRouteParamsChange?: (params: {
    preset?: string;
    rpc?: string;
    view?: MigrationViewMode;
  }) => void;
}

const BINARY_EXT_RE =
  /\.(?:png|jpg|jpeg|gif|webp|ico|woff2?|ttf|otf|eot|pdf|zip|gz|tar|tgz|7z|xz|wasm|exe|dll|so|dylib|bin|dat|db|sqlite|mp3|mp4|mov)$/i;

const IGNORED_PATH_SEG_RE =
  /(?:^|\/)(?:\.[^/]+|node_modules|dist|build|target|coverage|__pycache__|venv)\//;

const findPreset = (id?: string) => MIGRATION_PRESETS.find((p) => p.id === id);

function FilterSelect<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  readonly label: string;
  readonly value: T;
  readonly onChange: (val: T) => void;
  readonly options: ReadonlyArray<readonly [T, string]>;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className="rounded-lg border border-[#23232B] bg-[#0C0C0F] px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-[#F4B728]/50 focus:outline-none"
    >
      {options.map(([optVal, optLabel]) => (
        <option key={optVal} value={optVal}>
          {optLabel}
        </option>
      ))}
    </select>
  );
}

export function MigrationVerifierScreen({
  focusedCatalogEntry,
  onClearFocusedEntry,
  isStaticDemo = false,
  initialPresetId,
  initialViewMode,
  onRouteParamsChange,
}: MigrationVerifierScreenProps) {
  const resolvedInitialPreset = findPreset(initialPresetId) ?? MIGRATION_PRESETS[0]!;

  const [viewMode, setViewMode] = useState<MigrationViewMode>(initialViewMode ?? "audit");
  const [activePresetId, setActivePresetId] = useState<string>(resolvedInitialPreset.id);
  const [files, setFiles] = useState<WorkspaceSourceFile[]>([
    {
      filePath: resolvedInitialPreset.filename,
      sourceText: resolvedInitialPreset.content,
    },
  ]);
  const [activeFileIndex, setActiveFileIndex] = useState(0);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [highlightSeq, setHighlightSeq] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);

  const [statusFilter, setStatusFilter] = useState<MigrationRuleStatus | "all">("all");
  const [ownerFilter, setOwnerFilter] = useState<"all" | "zebra" | "zallet" | "zaino" | "none">(
    "all",
  );
  const [sidecarFilter, setSidecarFilter] = useState<"all" | "partial_only" | SidecarCompatMode>(
    "all",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [catalogOriginFilter, setCatalogOriginFilter] = useState<
    "all" | "zcashd_legacy" | "new_z3" | "integration"
  >("all");
  const [smokeRunning, setSmokeRunning] = useState(false);
  const [smokeChecks, setSmokeChecks] = useState<readonly LiveSmokeCheckItem[] | null>(null);
  const [smokeError, setSmokeError] = useState<string | null>(null);

  const resetFilters = useCallback(() => {
    setStatusFilter("all");
    setOwnerFilter("all");
    setSidecarFilter("all");
  }, []);

  const applyPresetState = useCallback((preset: (typeof MIGRATION_PRESETS)[number]) => {
    setActivePresetId(preset.id);
    setFiles([{ filePath: preset.filename, sourceText: preset.content }]);
    setActiveFileIndex(0);
    setHighlightedLine(null);
  }, []);

  useEffect(() => {
    const preset = initialPresetId ? findPreset(initialPresetId) : undefined;
    if (!preset || preset.id === activePresetId) return;
    applyPresetState(preset);
  }, [initialPresetId, activePresetId, applyPresetState]);

  useEffect(() => {
    if (!initialViewMode) return;
    setViewMode(initialViewMode);
  }, [initialViewMode]);

  useEffect(() => {
    if (!focusedCatalogEntry) return;
    const rpcKey =
      focusedCatalogEntry.method === "rpc.discover"
        ? focusedCatalogEntry.id
        : focusedCatalogEntry.method;
    const isNew =
      focusedCatalogEntry.origin === "zebra_new" || focusedCatalogEntry.origin === "zallet_new";
    const view = isNew ? "catalog" : "audit";
    resetFilters();
    setViewMode(view);
    if (isNew) {
      setCatalogOriginFilter("new_z3");
      setOwnerFilter(
        focusedCatalogEntry.method === "rpc.discover" ? focusedCatalogEntry.upstreamOwner : "all",
      );
      setSearchQuery(focusedCatalogEntry.method);
    } else {
      const injectedLine =
        focusedCatalogEntry.method === "/rest/"
          ? "curl http://127.0.0.1:8232/rest/block/000000.json"
          : focusedCatalogEntry.origin === "integration"
            ? `${focusedCatalogEntry.method.replace(/^-/, "")}=enabled`
            : `zcash-cli ${focusedCatalogEntry.method}`;
      setActivePresetId("");
      setFiles([
        {
          filePath: `cmdk-${focusedCatalogEntry.method.replace(/[^a-zA-Z0-9._-]+/g, "_")}.sh`,
          sourceText: `# Selected via ⌘K Command Palette: ${focusedCatalogEntry.method}\n${injectedLine}`,
        },
      ]);
      setActiveFileIndex(0);
      setHighlightedLine(2);
      setHighlightSeq((n) => n + 1);
      setSearchQuery("");
    }
    onRouteParamsChange?.({ rpc: rpcKey, view });
    onClearFocusedEntry();
  }, [focusedCatalogEntry, onClearFocusedEntry, onRouteParamsChange, resetFilters]);

  const activeFile = files[activeFileIndex] ??
    files[0] ?? { filePath: "untitled.sh", sourceText: "" };

  const report = useMemo(
    () =>
      files.length <= 1
        ? analyzeMigrationSource(activeFile.sourceText, undefined, {
            filePath: activeFile.filePath,
          })
        : analyzeMigrationFiles(files),
    [files, activeFile],
  );

  const activeFileFindingLines = useMemo(
    () =>
      new Set(
        report.findings
          .filter((f) => !f.filePath || f.filePath === activeFile.filePath || files.length === 1)
          .map((f) => f.lineNumber),
      ),
    [report.findings, activeFile.filePath, files.length],
  );

  const filteredFindings = useMemo(
    () =>
      filterMigrationFindings(report.findings, {
        statusFilter,
        ownerFilter,
        sidecarFilter,
        searchQuery,
      }),
    [report.findings, statusFilter, ownerFilter, sidecarFilter, searchQuery],
  );

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return Z3_FULL_CATALOG.filter((entry) => {
      if (
        catalogOriginFilter !== "all" &&
        (catalogOriginFilter === "new_z3"
          ? entry.origin !== "zebra_new" && entry.origin !== "zallet_new"
          : entry.origin !== catalogOriginFilter)
      ) {
        return false;
      }
      return matchesEntryCriteria(
        entry,
        { statusFilter, ownerFilter, sidecarFilter, searchQuery },
        q,
        `${entry.id} ${entry.method} ${entry.upstreamOwner}`,
      );
    });
  }, [catalogOriginFilter, statusFilter, ownerFilter, sidecarFilter, searchQuery]);

  const loadPreset = (presetId: string) => {
    const preset = findPreset(presetId);
    if (!preset) return;
    applyPresetState(preset);
    resetFilters();
    onRouteParamsChange?.({ preset: preset.id, view: "audit" });
  };

  const handleLoadDroppedFiles = async (incoming: readonly DroppedWorkspaceFile[]) => {
    const loaded: WorkspaceSourceFile[] = [];

    for (const item of incoming) {
      const normalizedPath = item.relativePath.replace(/\\/g, "/");
      if (BINARY_EXT_RE.test(normalizedPath) || IGNORED_PATH_SEG_RE.test(normalizedPath)) continue;
      const text = await readDroppedTextFile(item.file);
      if (text === null) continue;
      loaded.push({ filePath: normalizedPath, sourceText: text });
    }

    if (loaded.length === 0) return;
    loaded.sort((a, b) => a.filePath.localeCompare(b.filePath));
    setActivePresetId("");
    setFiles(loaded);
    setActiveFileIndex(0);
    setHighlightedLine(null);
  };

  const handleUpdateActiveSource = (nextText: string) => {
    setActivePresetId("");
    setFiles((prev) =>
      prev.map((item, idx) => (idx === activeFileIndex ? { ...item, sourceText: nextText } : item)),
    );
  };

  const handleAddBlankFile = () => {
    setActivePresetId("");
    setFiles((prev) => {
      const nextIdx = prev.length + 1;
      const next = [
        ...prev,
        {
          filePath: `script-${nextIdx}.sh`,
          sourceText: "# Paste additional script or zcash.conf here\n",
        },
      ];
      setActiveFileIndex(next.length - 1);
      return next;
    });
    setHighlightedLine(null);
  };

  const handleRemoveFileIndex = (removeIdx: number) => {
    setFiles((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.filter((_, idx) => idx !== removeIdx);
      setActiveFileIndex((cur) => Math.min(cur, next.length - 1));
      return next;
    });
    setHighlightedLine(null);
  };

  const handleJumpToFinding = (filePath: string | undefined, lineNumber: number) => {
    if (filePath) {
      const targetIdx = files.findIndex((f) => f.filePath === filePath);
      if (targetIdx >= 0 && targetIdx !== activeFileIndex) {
        setActiveFileIndex(targetIdx);
      }
    }
    setHighlightedLine(lineNumber);
    setHighlightSeq((n) => n + 1);
  };

  const exportStem =
    files.length > 1
      ? `workspace-${files.length}-files`
      : activeFile.filePath.replace(/[^a-zA-Z0-9._-]+/g, "-");

  const dl = (content: string, ext: string, mime: string) =>
    triggerBrowserDownload(
      content,
      `z3-migration-audit-${exportStem}.${ext}`,
      `${mime};charset=utf-8`,
    );

  const handleRunLiveSmokeTest = () => {
    if (isStaticDemo || smokeRunning) return;
    setSmokeRunning(true);
    setSmokeError(null);
    void fetch("/api/v1/migration/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceText: files
          .map((f) => f.sourceText)
          .join("\n")
          .slice(0, 240_000),
        smokeTest: true,
      }),
    })
      .then((res) =>
        res.json().then((p: { error?: string; smokeTest?: { checks?: LiveSmokeCheckItem[] } }) => {
          setSmokeChecks(res.ok ? (p.smokeTest?.checks ?? []) : null);
          if (!res.ok) setSmokeError(p.error ?? `HTTP ${res.status}`);
        }),
      )
      .catch(() => {
        setSmokeError("Cockpit API server unreachable for live read-only smoke test.");
        setSmokeChecks(null);
      })
      .finally(() => setSmokeRunning(false));
  };

  const selectView = (view: MigrationViewMode) => {
    setViewMode(view);
    onRouteParamsChange?.({
      ...(view === "audit" && activePresetId ? { preset: activePresetId } : {}),
      view,
    });
  };

  return (
    <div className="space-y-5">
      {/* Sub-navigation & Export Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#111115] p-4">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              ["audit", FileCode2, `Code & Config Audit (${report.totalFindings} findings)`],
              [
                "catalog",
                BookOpen,
                `Full 154-RPC + 9-Hook Matrix (${ZCASHD_135_LEGACY_RPCS.length} Legacy + ${Z3_19_NEW_RPCS.length} New Z3)`,
              ],
              ["schema-diff", Activity, "Live OpenRPC Diff (rpc.discover)"],
            ] as const
          ).map(([m, Icon, lbl]) => (
            <button
              key={m}
              type="button"
              onClick={() => selectView(m)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${viewMode === m ? "bg-[#F4B728] text-zinc-950" : "border border-zinc-800 bg-zinc-900 text-zinc-300 hover:text-zinc-100"}`}
            >
              <Icon className="h-3.5 w-3.5" />
              {lbl}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isStaticDemo && (
            <button
              type="button"
              onClick={handleRunLiveSmokeTest}
              disabled={smokeRunning}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-300 transition-colors hover:border-emerald-400/60 hover:bg-emerald-500/15 disabled:opacity-60"
            >
              <Activity className="h-3.5 w-3.5" />
              <span>{smokeRunning ? "Probing Z3..." : "Live Read-Only Smoke Test"}</span>
            </button>
          )}
          <CopyBtn
            text={report.markdownSummary}
            label="Copy Markdown"
            copiedLabel="Markdown Copied"
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-xs text-zinc-200 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]"
          />
          <button
            type="button"
            onClick={() =>
              dl(
                formatMigrationJsonReport(
                  report.auditReport,
                  report.perFileSummaries ?? [
                    {
                      filePath: activeFile.filePath,
                      scannedLines: report.scannedLines,
                      totalFindings: report.totalFindings,
                      countsByStatus: report.countsByStatus,
                    },
                  ],
                ),
                "json",
                "application/json",
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-xs text-zinc-200 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]"
          >
            <FileJson className="h-3.5 w-3.5 text-sky-400" />
            <span>Export .json</span>
          </button>
          <button
            type="button"
            onClick={() =>
              dl(
                `${JSON.stringify(buildSarifReport(report.auditReport, files.length > 1 ? "." : activeFile.filePath), null, 2)}\n`,
                "sarif",
                "application/sarif+json",
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-xs text-zinc-200 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>Export .sarif</span>
          </button>
          <button
            type="button"
            onClick={() => dl(report.markdownSummary, "md", "text/markdown")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F4B728] px-3.5 py-1.5 font-mono text-xs font-semibold text-zinc-950 transition-colors hover:bg-[#f7c548]"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export .md Report</span>
          </button>
        </div>
      </div>

      {(smokeChecks || smokeError) && (
        <section
          aria-label="Live Read-Only Z3 Smoke Test Results"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#0D0D11] px-4 py-3 font-mono text-xs"
        >
          {smokeError ? (
            <span className="text-rose-300">Live Smoke Test failed: {smokeError}</span>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-zinc-400">Configured Daemon Probes (read-only):</span>
              {smokeChecks?.map((chk) => (
                <span
                  key={`${chk.service}:${chk.method}`}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 ${
                    chk.status === "ok"
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                      : chk.status === "degraded"
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : chk.status === "not_configured" || chk.status === "skipped"
                          ? "border-zinc-700 bg-zinc-900 text-zinc-400"
                          : "border-rose-500/40 bg-rose-500/15 text-rose-300"
                  }`}
                >
                  <strong>{chk.service.toUpperCase()}</strong>
                  <span>({chk.method}):</span>
                  <span>{chk.status.toUpperCase()}</span>
                  {chk.latencyMs !== undefined && <span>· {chk.latencyMs}ms</span>}
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      {viewMode === "audit" && (
        <>
          <MultiFileWorkspace
            presets={MIGRATION_PRESETS}
            activePresetId={activePresetId}
            onSelectPreset={loadPreset}
            files={files}
            activeFileIndex={activeFileIndex}
            onSelectFileIndex={(idx) => {
              setActiveFileIndex(idx);
              setHighlightedLine(null);
            }}
            onUpdateActiveSource={handleUpdateActiveSource}
            onLoadDroppedFiles={(fl) => void handleLoadDroppedFiles(fl)}
            onAddBlankFile={handleAddBlankFile}
            onRemoveFileIndex={handleRemoveFileIndex}
            perFileSummaries={report.perFileSummaries}
            activeFileFindingLines={activeFileFindingLines}
            highlightedLine={highlightedLine}
            highlightSeq={highlightSeq}
            onSelectLine={(ln) => handleJumpToFinding(undefined, ln)}
            scannedLines={report.scannedLines}
            partialCount={report.partialCount}
            hazardCount={report.hazardCount}
            isDragOver={isDragOver}
            onDragOverChange={setIsDragOver}
          />

          <MigrationDistributionBar
            report={report}
            statusFilter={statusFilter}
            onSelectStatusFilter={setStatusFilter}
          />
        </>
      )}

      {/* Shared Filter Bar */}
      {viewMode !== "schema-diff" && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#23232B] bg-[#111115] p-4">
          <div className="flex flex-1 flex-wrap items-center gap-2.5">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  viewMode === "audit"
                    ? "Filter detected findings by file, method, note, or line..."
                    : "Filter 154 RPCs + 9 hooks (e.g. pczt_, getwalletstatus, getblock)..."
                }
                className="w-full rounded-lg border border-[#23232B] bg-[#0C0C0F] py-1.5 pr-3 pl-8 font-mono text-xs text-zinc-100 placeholder-zinc-500 focus:border-[#F4B728]/50 focus:outline-none"
              />
            </div>

            {viewMode === "catalog" && (
              <FilterSelect
                label="Filter catalog origin"
                value={catalogOriginFilter}
                onChange={setCatalogOriginFilter}
                options={[
                  ["all", `All 163 Entries (${Z3_ALL_154_RPC_METHODS.length} RPCs + 9 Hooks)`],
                  ["zcashd_legacy", "135 Legacy zcashd 6.20.0 RPCs"],
                  ["new_z3", "19 New Z3 RPCs (5 Zebra + 14 Zallet)"],
                  ["integration", "9 ZMQ / REST / Notify Hooks"],
                ]}
              />
            )}

            <FilterSelect
              label="Filter by Z3 owner"
              value={ownerFilter}
              onChange={setOwnerFilter}
              options={[
                ["all", "Owner: All"],
                ["zebra", "Owner: Zebra"],
                ["zallet", "Owner: Zallet"],
                ["zaino", "Owner: Zaino gRPC"],
                ["none", "Owner: Retired (—)"],
              ]}
            />

            <FilterSelect
              label="Filter by Partial or zcashd-compat sidecar flag"
              value={sidecarFilter}
              onChange={setSidecarFilter}
              options={[
                ["all", "Flags: All"],
                ["partial_only", "Partial Field-Diffs / Hazards"],
                ["pool_restricted", "† Sidecar Pool-Restricted"],
                ["excluded", "* Sidecar Excluded"],
                ["supported", "Sidecar Supported"],
                ["z3_only", "Z3-Only New RPC"],
              ]}
            />
          </div>

          <span className="inline-flex items-center gap-1.5 font-mono text-xs text-zinc-400 tabular-nums">
            <Filter className="h-3.5 w-3.5 text-[#F4B728]" />
            {viewMode === "audit"
              ? `${filteredFindings.length} / ${report.totalFindings} findings`
              : `${filteredCatalog.length} / ${Z3_FULL_CATALOG.length} entries`}
          </span>
        </section>
      )}

      {viewMode === "audit" ? (
        <MigrationFindingsList
          filteredFindings={filteredFindings}
          multiFileMode={files.length > 1}
          onJumpToFinding={handleJumpToFinding}
        />
      ) : viewMode === "catalog" ? (
        <MigrationCatalogMatrix entries={filteredCatalog} />
      ) : (
        <LiveSchemaDiffPanel isStaticDemo={isStaticDemo} />
      )}
    </div>
  );
}
