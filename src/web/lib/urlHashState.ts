import type { ConfigTabId } from "./clientBundleSanitizer.ts";
import { CONFIG_TAB_IDS } from "./clientBundleSanitizer.ts";
import type { TelemetryWindow } from "./telemetryAdapter.ts";

export type CockpitHashTab = "overview" | "migration" | "diagnostics";
export type CockpitMigrationView = "audit" | "catalog" | "schema-diff" | "cutover";

export interface CockpitHashState {
  readonly tab: CockpitHashTab;
  readonly window?: TelemetryWindow;
  readonly preset?: string;
  readonly rpc?: string;
  readonly view?: CockpitMigrationView;
  readonly configTab?: ConfigTabId;
}

export function parseCockpitHash(rawHash: string): CockpitHashState | null {
  const trimmed = rawHash.trim().replace(/^#\/?/, "");
  if (!trimmed) return null;

  const qIdx = trimmed.indexOf("?");
  const rawTab = (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed).toLowerCase();
  if (rawTab !== "overview" && rawTab !== "migration" && rawTab !== "diagnostics") {
    return null;
  }

  const tab = rawTab as CockpitHashTab;
  const queryStr = qIdx >= 0 ? trimmed.slice(qIdx + 1) : "";
  const params = new URLSearchParams(queryStr);

  const pick = <T extends string>(k: string, ok: readonly T[]): T | undefined => {
    const v = params.get(k);
    return v && ok.includes(v as T) ? (v as T) : undefined;
  };
  const window = pick<TelemetryWindow>("win", ["15m", "1h", "6h", "24h"]);
  const preset = params.get("preset")?.trim() || undefined;
  const rpc = params.get("rpc")?.trim() || undefined;
  const view = pick<CockpitMigrationView>("view", ["audit", "catalog", "schema-diff", "cutover"]);
  const configTab = pick<ConfigTabId>("tab", CONFIG_TAB_IDS);

  return {
    tab,
    ...(window ? { window } : {}),
    ...(preset ? { preset } : {}),
    ...(rpc ? { rpc } : {}),
    ...(view ? { view } : {}),
    ...(configTab ? { configTab } : {}),
  };
}

export function formatCockpitHash(state: CockpitHashState): string {
  const params = new URLSearchParams();
  if (state.tab === "overview" && state.window && state.window !== "15m") {
    params.set("win", state.window);
  }
  if (state.tab === "migration") {
    if (state.rpc) params.set("rpc", state.rpc);
    else if (state.preset) params.set("preset", state.preset);
    if (state.view && state.view !== "audit") {
      params.set("view", state.view);
    }
  }
  if (state.tab === "diagnostics" && state.configTab && state.configTab !== "zallet.toml") {
    params.set("tab", state.configTab);
  }
  const qs = params.toString();
  return qs ? `#${state.tab}?${qs}` : `#${state.tab}`;
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  };
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable)
    return true;
  const ce = el.getAttribute?.("contenteditable");
  return ce === "" || ce === "true";
}
