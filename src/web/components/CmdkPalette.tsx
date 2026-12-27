import { ArrowRight, CornerDownLeft, Search, Terminal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CockpitTab } from "../App.tsx";
import {
  Z3_19_NEW_RPCS,
  Z3_ALL_154_RPC_METHODS,
  Z3_FULL_CATALOG,
  type Z3CatalogEntry,
  ZCASHD_135_LEGACY_RPCS,
} from "../data/z3RpcCatalog.ts";
import { CloseBtn, trapFocusInContainer } from "../ui/Modal.tsx";
import { CodeSnippet } from "./CodeSnippet.tsx";

export interface CmdkPaletteProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSelectMethod: (entry: Z3CatalogEntry) => void;
  readonly onNavigateTab: (tab: CockpitTab) => void;
}

export function scoreCatalogQuery(entry: Z3CatalogEntry, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;
  const method = entry.method.toLowerCase();
  if (method === q) return 1000;
  if (method.startsWith(q)) return 750 - method.length;
  const idx = method.indexOf(q);
  if (idx >= 0) return 500 - idx;

  const meta =
    `${entry.upstreamOwner} ${entry.upstreamStatus} ${entry.category} ${entry.origin} ${entry.summary}`.toLowerCase();
  if (meta.includes(q)) return 200;

  // Subsequence fuzzy match on method name (e.g. "gbi" -> "getblockchaininfo", "gws" -> "getwalletstatus")
  let qi = 0;
  for (let i = 0; i < method.length && qi < q.length; i += 1) {
    if (method[i] === q[qi]) qi += 1;
  }
  if (qi === q.length) return 90;
  return 0;
}

export function searchCatalogForPalette(
  query: string,
  includeIntegrations = true,
  limit = 60,
): Z3CatalogEntry[] {
  const pool = includeIntegrations ? Z3_FULL_CATALOG : Z3_ALL_154_RPC_METHODS;
  const q = query.trim();
  if (!q) {
    return pool.slice(0, limit);
  }
  return pool
    .map((entry) => ({ entry, score: scoreCatalogQuery(entry, q) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.method.localeCompare(b.entry.method))
    .slice(0, limit)
    .map((item) => item.entry);
}

const originBadge = (o: Z3CatalogEntry["origin"]): readonly [string, string] =>
  o === "zcashd_legacy"
    ? ["zcashd 6.20", "border-zinc-700 bg-zinc-800/80 text-zinc-300"]
    : o === "zebra_new"
      ? ["Zebra 7 New", "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"]
      : o === "zallet_new"
        ? ["Zallet New", "border-purple-500/30 bg-purple-500/10 text-purple-300"]
        : ["ZMQ / Hook", "border-sky-500/30 bg-sky-500/10 text-sky-300"];

export type PaletteScope = "all" | "legacy" | "new_z3" | "hooks";

export function filterPaletteResultsByScope(
  entries: readonly Z3CatalogEntry[],
  scope: PaletteScope,
): Z3CatalogEntry[] {
  if (scope === "all") return [...entries];
  return entries.filter((e) =>
    scope === "legacy"
      ? e.origin === "zcashd_legacy"
      : scope === "hooks"
        ? e.origin === "integration"
        : e.origin === "zebra_new" || e.origin === "zallet_new",
  );
}

export function stepPaletteIndex(
  currentIndex: number,
  total: number,
  key: "ArrowDown" | "ArrowUp" | "Home" | "End",
): number {
  if (total <= 0 || key === "Home") return 0;
  if (key === "End") return total - 1;
  const clamped = Math.max(0, Math.min(currentIndex, total - 1));
  return (clamped + (key === "ArrowDown" ? 1 : total - 1)) % total;
}

export interface ScrollableOptionTarget {
  scrollIntoView?: (arg?: ScrollIntoViewOptions) => void;
  offsetTop?: number;
  offsetHeight?: number;
  offsetParent?: unknown;
}

export interface ScrollableListboxTarget {
  scrollTop: number;
  clientHeight: number;
  offsetTop?: number;
}

export function scrollActiveOptionIntoView(
  optionEl: ScrollableOptionTarget | null | undefined,
  listEl?: ScrollableListboxTarget | null,
): void {
  if (!optionEl) return;
  if (typeof optionEl.scrollIntoView === "function") {
    optionEl.scrollIntoView({ block: "nearest" });
    return;
  }
  if (
    listEl &&
    typeof optionEl.offsetTop === "number" &&
    typeof optionEl.offsetHeight === "number" &&
    listEl.clientHeight > 0
  ) {
    const parentAdjust =
      optionEl.offsetParent !== undefined &&
      optionEl.offsetParent !== listEl &&
      typeof listEl.offsetTop === "number"
        ? listEl.offsetTop
        : 0;
    const itemTop = Math.max(0, optionEl.offsetTop - parentAdjust);
    const itemBottom = itemTop + optionEl.offsetHeight;
    if (itemTop < listEl.scrollTop) {
      listEl.scrollTop = itemTop;
    } else if (itemBottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = itemBottom - listEl.clientHeight;
    }
  }
}

const HOOK_ENTRY_COUNT = Z3_FULL_CATALOG.length - Z3_ALL_154_RPC_METHODS.length;

export function CmdkPalette({ open, onClose, onSelectMethod, onNavigateTab }: CmdkPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [scope, setScope] = useState<PaletteScope>("all");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const shouldScrollRef = useRef(true);

  const results = useMemo(() => {
    const base = searchCatalogForPalette(query, true, Z3_FULL_CATALOG.length);
    return filterPaletteResultsByScope(base, scope);
  }, [query, scope]);

  const clampedIndex = results.length === 0 ? 0 : Math.min(activeIndex, results.length - 1);
  const selectedEntry = results[clampedIndex] ?? null;

  useEffect(() => {
    if (!open) return;
    shouldScrollRef.current = true;
    setQuery("");
    setScope("all");
    setActiveIndex(0);
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
    const id = setTimeout(() => inputRef.current?.focus(), 10);
    return () => clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open || !shouldScrollRef.current || results.length === 0) return;
    scrollActiveOptionIntoView(optionRefs.current[clampedIndex] ?? null, listRef.current);
  }, [open, clampedIndex, results.length]);

  if (!open) return null;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "Tab") {
      trapFocusInContainer(dialogRef.current, event);
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      event.preventDefault();
      shouldScrollRef.current = true;
      const navKey = event.key;
      setActiveIndex((prev) => stepPaletteIndex(prev, results.length, navKey));
      return;
    }
    if (event.key === "Enter" && selectedEntry) {
      event.preventDefault();
      onSelectMethod(selectedEntry);
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Z3 RPC Command Palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-4 pt-[8vh] backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        cmdk-root=""
        className="w-full max-w-4xl overflow-hidden rounded-xl border border-[#2A2A35] bg-[#111115] shadow-2xl"
      >
        <div className="flex items-center gap-3 border-b border-[#23232B] bg-[#0D0D11] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[#F4B728]" />
          <input
            ref={inputRef}
            cmdk-input=""
            type="text"
            value={query}
            aria-controls="cmdk-results-listbox"
            aria-activedescendant={selectedEntry ? `cmdk-option-${selectedEntry.id}` : undefined}
            onChange={(e) => {
              shouldScrollRef.current = true;
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Search 154 RPCs (135 zcashd + 5 Zebra + 14 Zallet) + 9 ZMQ/REST hooks..."
            className="min-w-0 flex-1 bg-transparent font-mono text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none"
          />
          <div className="hidden shrink-0 items-center gap-1 sm:flex">
            {(
              [
                ["all", `All (${Z3_FULL_CATALOG.length})`],
                ["legacy", `${ZCASHD_135_LEGACY_RPCS.length} Legacy`],
                ["new_z3", `${Z3_19_NEW_RPCS.length} Z3-New`],
                ["hooks", `${HOOK_ENTRY_COUNT} Hooks`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  shouldScrollRef.current = true;
                  setScope(id);
                  setActiveIndex(0);
                }}
                className={`rounded px-2 py-0.5 font-mono text-[11px] whitespace-nowrap transition-colors ${scope === id ? "bg-[#F4B728]/20 text-[#F4B728] border border-[#F4B728]/40" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <CloseBtn onClick={onClose} label="Close command palette" />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23232B] bg-[#0B0B0E] px-4 py-1.5 text-[11px] text-zinc-400">
          <div className="flex items-center gap-2">
            <span className="text-zinc-500">Quick Jump:</span>
            {(
              [
                ["overview", "1 · Overview"],
                ["migration", "2 · Migration Verifier"],
                ["diagnostics", "3 · Diagnostics"],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => {
                  onNavigateTab(tabId);
                  onClose();
                }}
                className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono hover:border-[#F4B728]/40 hover:text-[#F4B728]"
              >
                {label}
              </button>
            ))}
          </div>
          <span className="font-mono text-zinc-500 tabular-nums">
            {results.length} matching entries
          </span>
        </div>

        <div className="grid max-h-[62vh] grid-cols-1 divide-y divide-[#23232B] md:grid-cols-12 md:divide-x md:divide-y-0">
          <div
            ref={listRef}
            id="cmdk-results-listbox"
            cmdk-list=""
            role="listbox"
            className="relative max-h-[56vh] overflow-y-auto p-2 md:col-span-6"
          >
            {results.length === 0 ? (
              <div className="px-4 py-10 text-center font-mono text-xs text-zinc-500">
                No RPC methods or hooks matched "{query}".
              </div>
            ) : (
              results.map((entry, idx) => {
                const isSelected = idx === clampedIndex;
                const badge = originBadge(entry.origin);
                return (
                  <button
                    key={entry.id}
                    id={`cmdk-option-${entry.id}`}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-active={isSelected ? "true" : undefined}
                    onMouseEnter={() => {
                      shouldScrollRef.current = false;
                      setActiveIndex(idx);
                    }}
                    onClick={() => {
                      onSelectMethod(entry);
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left transition-colors ${isSelected ? "bg-[#F4B728]/15 text-zinc-100 ring-1 ring-[#F4B728]/40" : "text-zinc-300 hover:bg-zinc-800/50"}`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-[#F4B728]" />
                        <span className="truncate font-mono text-xs font-semibold">
                          {entry.method}
                        </span>
                        {entry.sidecarMarker && (
                          <span
                            title="zcashd-compat sidecar restriction"
                            className="rounded border border-amber-500/40 bg-amber-500/15 px-1 font-mono text-[10px] text-amber-300"
                          >
                            {entry.sidecarMarker}
                          </span>
                        )}
                        {entry.isPartial && (
                          <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1 font-mono text-[10px] text-amber-300">
                            Partial
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-zinc-400">
                        {entry.upstreamOwner.toUpperCase()} · {entry.upstreamStatus} ·{" "}
                        {entry.category}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] ${badge[1]}`}
                    >
                      {badge[0]}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="flex max-h-[56vh] flex-col justify-between overflow-y-auto bg-[#0D0D11] p-4 md:col-span-6">
            {selectedEntry ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-mono text-sm font-semibold text-[#F4B728]">
                    {selectedEntry.method}
                  </h3>
                  <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                    Owner: {selectedEntry.upstreamOwner.toUpperCase()} (
                    {selectedEntry.upstreamStatus})
                  </span>
                </div>

                <p className="text-xs leading-relaxed text-zinc-300">{selectedEntry.summary}</p>

                {selectedEntry.fieldDiffWarning && (
                  <div className="rounded border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                    <span className="font-semibold">Partial Field Divergence: </span>
                    {selectedEntry.fieldDiffWarning}
                  </div>
                )}

                {selectedEntry.sidecarMarker !== "" && (
                  <div className="rounded border border-rose-500/30 bg-rose-500/10 p-2 text-[11px] text-rose-200">
                    <span className="font-mono font-semibold">
                      zcashd-compat ({selectedEntry.sidecarMarker}):{" "}
                    </span>
                    {selectedEntry.sidecarMarker === "†"
                      ? "Pool-restricted in sidecar (rejects Ironwood and NU6.3+ Orchard inputs)."
                      : "Excluded from zcashd-compat sidecar build so misconfigured miners/peers fail loudly."}
                  </div>
                )}

                <div>
                  <div className="mb-1 font-mono text-[11px] text-zinc-400">
                    Z3 Target Replacement:
                  </div>
                  <CodeSnippet
                    code={selectedEntry.replacementExample}
                    lang={selectedEntry.replacementLang}
                    compact
                  />
                </div>
              </div>
            ) : (
              <div className="py-10 text-center text-xs text-zinc-500">
                Select an RPC method to inspect its Z3 owner and replacement snippet.
              </div>
            )}

            {selectedEntry && (
              <button
                type="button"
                onClick={() => {
                  onSelectMethod(selectedEntry);
                  onClose();
                }}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md bg-[#F4B728] px-3 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-[#f7c548]"
              >
                <span>Test "{selectedEntry.method}" in Migration Verifier</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[#23232B] bg-[#0A0A0D] px-4 py-2 font-mono text-[11px] text-zinc-500">
          <div className="flex items-center gap-3">
            <span>↑↓ Navigate</span>
            <span className="inline-flex items-center gap-1">
              <CornerDownLeft className="h-3 w-3" /> Inspect in Verifier
            </span>
            <span>ESC Close</span>
          </div>
          <span>Local Catalog · 154 RPCs + 9 Hooks</span>
        </div>
      </div>
    </div>
  );
}
