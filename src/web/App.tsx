/// <reference types="vite/client" />

import { Activity, FileCode2, Lock, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ColumnarHistoryResponse,
  MigrationAuditReport,
  SanitizedSupportBundle,
  Z3HealthSnapshot,
} from "../shared/contracts.ts";
import { CmdkPalette } from "./components/CmdkPalette.tsx";
import { ShortcutHelpModal } from "./components/ShortcutHelpModal.tsx";
import {
  Z3_ALL_154_RPC_METHODS,
  Z3_FULL_CATALOG,
  type Z3CatalogEntry,
} from "./data/z3RpcCatalog.ts";
import type { ConfigTabId } from "./lib/clientBundleSanitizer.ts";
import {
  buildColumnarHistory,
  buildColumnarHistoryFromApi,
  buildSyntheticTestnetTick,
  createStaticDemoHistory,
  type TelemetryWindow,
} from "./lib/telemetryAdapter.ts";
import {
  type CockpitMigrationView,
  formatCockpitHash,
  isEditableKeyboardTarget,
  parseCockpitHash,
} from "./lib/urlHashState.ts";
import { DiagnosticsScreen } from "./screens/DiagnosticsScreen.tsx";
import { MigrationVerifierScreen } from "./screens/MigrationVerifierScreen.tsx";
import { OverviewScreen } from "./screens/OverviewScreen.tsx";

export type CockpitTab = "overview" | "migration" | "diagnostics";

export interface CockpitViewModel {
  activeTab: CockpitTab;
  latestSnapshot: Z3HealthSnapshot | null;
  migrationReport: MigrationAuditReport | null;
  bundlePreview: SanitizedSupportBundle | null;
}

export type HealthBannerTone = "neutral" | "healthy" | "warning" | "error";

export interface AppHealthBannerState {
  tone: HealthBannerTone;
  message: string;
  isStaticDemo: boolean;
}

/**
 * Offline-first UI state presenter for the three z3-probe screens:
 * 1. Overview (Zebra + Zaino + Zallet health & indexerLagBlocks)
 * 2. Migration Verifier (135 zcashd 6.20.0 -> Z3 rules + 19 new Z3 RPCs + replacement snippets)
 * 3. Diagnostics (pre-download diff & JSON preview of SanitizedSupportBundle)
 */
function resolveHealthBanner(snapshot: Z3HealthSnapshot | null): {
  tone: HealthBannerTone;
  message: string;
} {
  if (!snapshot) {
    return { tone: "neutral", message: "Waiting for initial Z3 telemetry tick..." };
  }
  const { zebra, zaino, zallet, indexerLagBlocks } = snapshot;
  if (zebra.connectivity === "offline") {
    return {
      tone: "error",
      message: `Zebra node offline (${zebra.errorMessage ?? "unreachable"})`,
    };
  }
  if (zebra.connectivity === "not_configured") {
    return {
      tone: "neutral",
      message: zebra.errorMessage
        ? `Zebra not configured (${zebra.errorMessage})`
        : "Zebra RPC not configured (set ZEBRA_RPC_URL)",
    };
  }
  if (zebra.connectivity === "degraded") {
    return {
      tone: "warning",
      message: `Zebra degraded (${zebra.errorMessage ?? "health check failed"})`,
    };
  }
  if (zebra.connectivity === "syncing") {
    return {
      tone: "warning",
      message: `Zebra syncing · #${zebra.blocks}${indexerLagBlocks > 2 ? ` | Lag: ${indexerLagBlocks} blocks` : ""}`,
    };
  }
  if (zaino?.connectivity === "offline") {
    return {
      tone: "warning",
      message: `Zaino indexer offline (${zaino.errorMessage ?? "unreachable"})`,
    };
  }
  if (zaino?.connectivity === "degraded") {
    return {
      tone: "warning",
      message: `Zaino degraded (${zaino.errorMessage ?? "check indexer"})`,
    };
  }
  if (zaino?.connectivity === "syncing") {
    return {
      tone: "warning",
      message: `Zaino syncing · Zebra #${zebra.blocks} | Lag: ${indexerLagBlocks} blocks`,
    };
  }
  if (zaino?.connectivity !== "not_configured" && indexerLagBlocks > 2) {
    return {
      tone: "warning",
      message: `Warning: Zaino lags Zebra by ${indexerLagBlocks} blocks`,
    };
  }
  if (zallet?.connectivity === "degraded" || zallet?.connectivity === "offline") {
    return {
      tone: "warning",
      message: `Zebra #${zebra.blocks} · Zallet ${zallet.connectivity} (${zallet.errorMessage ?? "check wallet RPC"})`,
    };
  }
  if (zaino?.connectivity === "not_configured") {
    return {
      tone: "neutral",
      message: `Zebra #${zebra.blocks} · Zaino indexer not configured`,
    };
  }
  return {
    tone: "healthy",
    message: `Z3 Healthy · Zebra #${zebra.blocks} | Lag: ${indexerLagBlocks} blocks`,
  };
}

export function summarizeHealthBanner(snapshot: Z3HealthSnapshot | null): string {
  return resolveHealthBanner(snapshot).message;
}

export function buildHealthBannerState(
  snapshot: Z3HealthSnapshot | null,
  isStaticDemo?: boolean,
): AppHealthBannerState {
  if (isStaticDemo && !snapshot) {
    return {
      tone: "healthy",
      message: "Static Demo Mode (Offline) — Z3 Telemetry & Migration Verifier Ready",
      isStaticDemo: true,
    };
  }
  const resolved = resolveHealthBanner(snapshot);
  return {
    tone: resolved.tone,
    message: resolved.message,
    isStaticDemo: Boolean(isStaticDemo),
  };
}

const snapSec = (s: Z3HealthSnapshot) => s.timestampSec ?? Math.floor(s.timestampMs / 1000);

const fetchJson = <T,>(url: string, signal?: AbortSignal): Promise<T | null> =>
  fetch(url, signal ? { signal } : undefined)
    .then((res) => (res.ok ? (res.json() as Promise<T>) : null))
    .catch(() => null);

function findCatalogEntryByMethod(methodQuery: string | undefined): Z3CatalogEntry | null {
  if (!methodQuery) return null;
  const q = methodQuery.trim().toLowerCase();
  return (
    Z3_FULL_CATALOG.find(
      (entry) => entry.method.toLowerCase() === q || entry.id.toLowerCase() === q,
    ) ?? null
  );
}

const IS_STATIC_DEMO = import.meta.env.VITE_STATIC_DEMO === "true";
const MAX_CLIENT_BUFFER = 3_600;

const TABS: ReadonlyArray<readonly [CockpitTab, string, string, string?]> = [
  ["overview", "Overview", "1"],
  ["migration", "Migration Verifier", "2", `${Z3_ALL_154_RPC_METHODS.length} RPCs`],
  ["diagnostics", "Diagnostics", "3"],
];

export function App() {
  const initialHash = typeof window !== "undefined" ? parseCockpitHash(window.location.hash) : null;

  const [activeTab, setActiveTab] = useState<CockpitTab>(initialHash?.tab ?? "overview");
  const [activeWindow, setActiveWindow] = useState<TelemetryWindow>(initialHash?.window ?? "15m");
  const [migrationPresetId, setMigrationPresetId] = useState<string | undefined>(
    initialHash?.preset,
  );
  const [migrationRpcParam, setMigrationRpcParam] = useState<string | undefined>(initialHash?.rpc);
  const [migrationViewMode, setMigrationViewMode] = useState<CockpitMigrationView | undefined>(
    initialHash?.view,
  );
  const [diagnosticsConfigTab, setDiagnosticsConfigTab] = useState<ConfigTabId>(
    initialHash?.configTab ?? "zallet.toml",
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [focusedCatalogEntry, setFocusedCatalogEntry] = useState<Z3CatalogEntry | null>(() =>
    findCatalogEntryByMethod(initialHash?.rpc),
  );
  const [streamConnected, setStreamConnected] = useState(IS_STATIC_DEMO);
  const [serverHistory, setServerHistory] = useState<ColumnarHistoryResponse | null>(null);
  const [historyRefreshSeq, setHistoryRefreshSeq] = useState(0);
  const [pollingNow, setPollingNow] = useState(false);

  const [snapshots, setSnapshots] = useState<Z3HealthSnapshot[]>(() =>
    IS_STATIC_DEMO ? createStaticDemoHistory() : [],
  );
  const [lastTickReceivedMs, setLastTickReceivedMs] = useState<number | null>(() =>
    IS_STATIC_DEMO ? Date.now() : null,
  );
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
  const staticSimSeqRef = useRef(2_101);

  const appendSnapshot = useCallback((next: Z3HealthSnapshot) => {
    setLastTickReceivedMs(Date.now());
    setSnapshots((prev) => {
      const last = prev[prev.length - 1];
      if (last && (last.timestampMs === next.timestampMs || snapSec(last) === snapSec(next))) {
        return [...prev.slice(0, -1), next];
      }
      const merged = [...prev, next];
      return merged.length > MAX_CLIENT_BUFFER ? merged.slice(-MAX_CLIENT_BUFFER) : merged;
    });
  }, []);

  // 1s clock tick for "Last tick: Xs ago" freshness indicator
  useEffect(() => {
    if (typeof window === "undefined") return;
    const timer = setInterval(() => setClockNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  // Sync incoming hashchange deep-links (#overview?win=24h, #migration?rpc=z_sendmany, etc.)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const parsed = parseCockpitHash(window.location.hash);
      if (!parsed) return;
      setActiveTab(parsed.tab);
      if (parsed.tab === "overview" || parsed.window) setActiveWindow(parsed.window ?? "15m");
      if (parsed.tab === "diagnostics" || parsed.configTab) {
        setDiagnosticsConfigTab(parsed.configTab ?? "zallet.toml");
      }
      if (parsed.tab === "migration") {
        setMigrationViewMode(parsed.view);
        setMigrationRpcParam(parsed.rpc);
        setMigrationPresetId(parsed.rpc ? undefined : parsed.preset);
        const entry = parsed.rpc ? findCatalogEntryByMethod(parsed.rpc) : null;
        if (entry) setFocusedCatalogEntry(entry);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // Keep URL hash synchronized with active screen / window / preset / RPC
  useEffect(() => {
    if (typeof window === "undefined") return;
    const desiredHash = formatCockpitHash({
      tab: activeTab,
      window: activeWindow,
      preset: migrationPresetId,
      rpc: migrationRpcParam,
      view: migrationViewMode,
      configTab: diagnosticsConfigTab,
    });
    if (window.location.hash !== desiredHash) {
      // Preserve clean empty hash on initial default overview load unless user already has a hash or navigated
      if (!window.location.hash && desiredHash === "#overview") return;
      try {
        window.history.replaceState(null, "", desiredHash);
      } catch {
        // Ignore history.replaceState restrictions in sandboxed environments
      }
    }
  }, [
    activeTab,
    activeWindow,
    migrationPresetId,
    migrationRpcParam,
    migrationViewMode,
    diagnosticsConfigTab,
  ]);

  // Global keyboard shortcuts: ⌘K / Ctrl+K, `/`, `?`, and `1` / `2` / `3`
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }

      if (
        paletteOpen ||
        shortcutsOpen ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableKeyboardTarget(event.target)
      )
        return;

      if (event.key === "/") {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }
      const tab = TABS[Number(event.key) - 1];
      if (event.key.length === 1 && tab) {
        event.preventDefault();
        setActiveTab(tab[0]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paletteOpen, shortcutsOpen]);

  // Fetch server columnar history for the active uPlot window (and re-sync across SSE reconnect gaps)
  useEffect(() => {
    if (IS_STATIC_DEMO || historyRefreshSeq < 0) return;
    const controller = new AbortController();
    void fetchJson<ColumnarHistoryResponse>(
      `/api/v1/history?window=${activeWindow}`,
      controller.signal,
    ).then((payload) => {
      if (payload && Array.isArray(payload.timestamps)) setServerHistory(payload);
    });
    return () => controller.abort();
  }, [activeWindow, historyRefreshSeq]);

  // Static Demo 5-second local browser tick OR Live Hono HTTP + SSE stream subscription
  useEffect(() => {
    if (IS_STATIC_DEMO) {
      const timer = setInterval(() => {
        staticSimSeqRef.current += 1;
        appendSnapshot(buildSyntheticTestnetTick(Date.now(), staticSimSeqRef.current));
      }, 5_000);
      return () => clearInterval(timer);
    }

    const controller = new AbortController();

    void fetchJson<Z3HealthSnapshot>("/api/v1/health", controller.signal).then((data) => {
      if (data) appendSnapshot(data);
    });

    if (typeof EventSource === "undefined") {
      return () => controller.abort();
    }

    const stream = new EventSource("/api/v1/stream");
    let hadDisconnect = false;
    let lastSseSec = -1;
    const resync = () => {
      hadDisconnect = false;
      setHistoryRefreshSeq((n) => n + 1);
    };

    const onOpen = () => {
      setStreamConnected(true);
      if (hadDisconnect) resync();
    };
    const onError = () => {
      hadDisconnect = true;
      setStreamConnected(false);
    };
    const onSnapshot = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as Z3HealthSnapshot;
        const sec = snapSec(parsed);
        setStreamConnected(true);
        if (hadDisconnect || (lastSseSec > 0 && sec - lastSseSec > 12)) resync();
        lastSseSec = sec;
        appendSnapshot(parsed);
      } catch {
        // Ignore malformed SSE frame.
      }
    };

    stream.addEventListener("open", onOpen);
    stream.addEventListener("error", onError);
    stream.addEventListener("snapshot", onSnapshot as EventListener);

    return () => {
      controller.abort();
      stream.close();
    };
  }, [appendSnapshot]);

  const handlePollNow = () => {
    if (IS_STATIC_DEMO) {
      staticSimSeqRef.current += 1;
      appendSnapshot(buildSyntheticTestnetTick(Date.now(), staticSimSeqRef.current));
      return;
    }
    if (pollingNow) return;
    setPollingNow(true);
    void fetchJson<Z3HealthSnapshot>("/api/v1/health")
      .then((data) => {
        if (data) {
          appendSnapshot(data);
          setHistoryRefreshSeq((n) => n + 1);
        }
      })
      .finally(() => setPollingNow(false));
  };

  const latestSnapshot = snapshots[snapshots.length - 1] ?? null;
  const banner = buildHealthBannerState(latestSnapshot, IS_STATIC_DEMO);
  const columnarHistory = useMemo(
    () =>
      !IS_STATIC_DEMO && serverHistory
        ? buildColumnarHistoryFromApi(serverHistory, snapshots, activeWindow)
        : buildColumnarHistory(snapshots, activeWindow),
    [serverHistory, snapshots, activeWindow],
  );

  const tickAgeSec =
    lastTickReceivedMs !== null
      ? Math.max(0, Math.floor((clockNowMs - lastTickReceivedMs) / 1000))
      : null;
  const isTickStale = tickAgeSec !== null && tickAgeSec > 15;

  const handleSelectMethodFromPalette = (entry: Z3CatalogEntry) => {
    setFocusedCatalogEntry(entry);
    setMigrationRpcParam(entry.method === "rpc.discover" ? entry.id : entry.method);
    setMigrationPresetId(undefined);
    setActiveTab("migration");
  };

  const clearFocusedEntry = useCallback(() => {
    setFocusedCatalogEntry(null);
  }, []);

  const handleMigrationRouteParamsChange = useCallback(
    (params: { preset?: string; rpc?: string; view?: CockpitMigrationView }) => {
      setMigrationPresetId(params.preset);
      setMigrationRpcParam(params.rpc);
      setMigrationViewMode(params.view);
    },
    [],
  );

  return (
    <div className="min-h-screen bg-[#09090B] font-sans text-zinc-100">
      {/* AppShell Header */}
      <header className="sticky top-0 z-30 border-b border-[#23232B] bg-[#111115]/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[#F4B728]/45 bg-[#F4B728]/12 font-mono text-sm font-bold text-[#F4B728]">
              Z3
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight text-zinc-100">z3-probe</h1>
                <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                  Zebra/Zakura · Zaino/Ztreamer · Zallet
                </span>
              </div>
              <p className="text-xs text-zinc-400">
                Read-only Zcash stack observability &amp; zcashd -&gt; Z3 verifier
              </p>
            </div>
          </div>

          {/* Command Palette Trigger, Keyboard Shortcuts & Status Badges */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={paletteOpen}
              aria-label="Open 154-method Z3 RPC Command Palette"
              className="inline-flex items-center gap-2.5 rounded-lg border border-[#2A2A35] bg-[#0C0C0F] px-3 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:border-[#F4B728]/50 hover:text-zinc-100"
            >
              <Search className="h-3.5 w-3.5 text-[#F4B728]" />
              <span className="hidden sm:inline">Search 154 Z3 &amp; zcashd RPCs...</span>
              <span className="sm:hidden">154 RPCs</span>
              <kbd className="inline-flex items-center gap-0.5 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-[#F4B728]">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setShortcutsOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={shortcutsOpen}
              aria-label="Open keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              className="inline-flex items-center gap-1 rounded-lg border border-[#2A2A35] bg-[#0C0C0F] px-2.5 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728]"
            >
              <FileCode2 className="h-3.5 w-3.5 text-[#F4B728]" />
              <kbd className="text-[10px] text-zinc-400">?</kbd>
            </button>

            {(IS_STATIC_DEMO || latestSnapshot?.demoMode || latestSnapshot?.publicDemoMode) && (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#F4B728]/45 bg-[#F4B728]/12 px-2.5 py-1.5 font-mono text-xs font-semibold text-[#F4B728]">
                {IS_STATIC_DEMO ? "Static Demo Mode (Offline) · TESTNET" : "DEMO / TESTNET"}
              </span>
            )}

            <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-xs text-emerald-300">
              <Lock className="h-3 w-3" />
              READ-ONLY
            </span>
          </div>
        </div>

        {/* Screen Navigation Tabs + Tick Freshness + Health Banner */}
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 border-t border-[#1E1E26] px-4 py-2 sm:px-6">
          <nav className="flex flex-wrap gap-1" aria-label="Cockpit screens">
            {TABS.map(([id, label, hotkey, badge]) => {
              const selected = activeTab === id;
              const Icon = id === "overview" ? Activity : id === "migration" ? FileCode2 : Lock;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  aria-current={selected ? "page" : undefined}
                  className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${selected ? "bg-[#F4B728] text-zinc-950" : "text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100"}`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                  <kbd
                    className={`hidden rounded px-1 py-0.5 font-mono text-[10px] sm:inline-block ${selected ? "bg-zinc-950/15 text-zinc-950" : "bg-zinc-900 text-zinc-500"}`}
                  >
                    {hotkey}
                  </kbd>
                  {badge && (
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${selected ? "bg-zinc-950/20 text-zinc-950" : "bg-zinc-800 text-zinc-300"}`}
                    >
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-400">
              {IS_STATIC_DEMO ? (
                <>
                  <Activity className="h-3 w-3 text-[#F4B728]" />
                  <span>LOCAL SIM (5s)</span>
                </>
              ) : (
                <>
                  <Activity
                    className={`h-3 w-3 ${streamConnected ? "text-emerald-400" : "text-amber-400"}`}
                  />
                  <span>{streamConnected ? "SSE LIVE" : "POLLING"}</span>
                </>
              )}
            </span>

            {tickAgeSec !== null && (
              <span
                data-testid="tick-freshness-indicator"
                className={`rounded border px-2 py-0.5 font-mono text-[11px] tabular-nums ${isTickStale ? "border-amber-500/40 bg-amber-500/15 text-amber-300" : "border-zinc-800 bg-[#0C0C0F] text-zinc-400"}`}
              >
                Last tick: {tickAgeSec}s ago
              </span>
            )}

            <button
              type="button"
              onClick={handlePollNow}
              disabled={pollingNow}
              aria-label="Poll Z3 telemetry now"
              className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200 transition-colors hover:border-[#F4B728]/50 hover:text-[#F4B728] disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${pollingNow ? "animate-spin" : ""}`} />
              <span>Poll Now</span>
            </button>

            <p
              aria-live="polite"
              data-tone={banner.tone}
              className={`font-mono text-xs tabular-nums ${
                banner.tone === "error"
                  ? "text-rose-300"
                  : banner.tone === "warning"
                    ? "text-amber-300"
                    : banner.tone === "healthy"
                      ? "text-emerald-300"
                      : "text-zinc-300"
              }`}
            >
              {banner.message}
            </p>
          </div>
        </div>
      </header>

      {/* Active Screen Viewport */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {activeTab === "overview" && (
          <OverviewScreen
            snapshot={latestSnapshot}
            history={columnarHistory}
            activeWindow={activeWindow}
            onSelectWindow={setActiveWindow}
            isStaticDemo={IS_STATIC_DEMO}
          />
        )}

        {activeTab === "migration" && (
          <MigrationVerifierScreen
            focusedCatalogEntry={focusedCatalogEntry}
            onClearFocusedEntry={clearFocusedEntry}
            isStaticDemo={IS_STATIC_DEMO}
            initialPresetId={migrationPresetId}
            initialViewMode={migrationViewMode}
            onRouteParamsChange={handleMigrationRouteParamsChange}
          />
        )}

        {activeTab === "diagnostics" && (
          <DiagnosticsScreen
            latestSnapshot={latestSnapshot}
            recentSnapshots={snapshots}
            isStaticDemo={IS_STATIC_DEMO}
            initialActiveTab={diagnosticsConfigTab}
            onConfigTabChange={setDiagnosticsConfigTab}
          />
        )}
      </main>

      {/* ⌘K / Ctrl+K RPC Command Palette */}
      <CmdkPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelectMethod={handleSelectMethodFromPalette}
        onNavigateTab={setActiveTab}
      />

      {/* `?` Operator Keyboard Shortcuts Cheat-Sheet */}
      <ShortcutHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}

export default App;
