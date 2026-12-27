import { CodeSnippet } from "../../components/CodeSnippet.tsx";
import type { Z3CatalogEntry } from "../../data/z3RpcCatalog.ts";
import { statusMeta } from "../../ui/Badge.tsx";

export function MigrationCatalogMatrix({
  entries,
}: {
  readonly entries: readonly Z3CatalogEntry[];
}) {
  return (
    <section
      aria-label="Full 154-Method Z3 Reference Matrix"
      className="overflow-hidden rounded-xl border border-[#23232B] bg-[#111115]"
    >
      <div className="divide-y divide-[#23232B]">
        {entries.map((entry) => {
          const [, shortLabel, , pillCls] = statusMeta(entry.status);
          return (
            <article key={entry.id} className="space-y-2.5 p-4 hover:bg-zinc-900/30">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-[#F4B728]">
                    {entry.method}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${pillCls}`}
                  >
                    {shortLabel}
                  </span>
                  <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                    {entry.origin === "zcashd_legacy"
                      ? "Legacy zcashd 6.20"
                      : entry.origin === "zebra_new"
                        ? "New Zebra 7 RPC"
                        : entry.origin === "zallet_new"
                          ? "New Zallet RPC"
                          : "Integration Hook"}
                  </span>
                  <span className="rounded border border-zinc-800 bg-[#0C0C0F] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                    {entry.sinceVersion}
                  </span>
                  {entry.isPartial && (
                    <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-200">
                      Partial
                    </span>
                  )}
                  {entry.sidecarMarker !== "" && (
                    <span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] text-rose-200">
                      Sidecar {entry.sidecarMarker}
                    </span>
                  )}
                </div>
                <span className="font-mono text-[11px] text-zinc-400">
                  {entry.category} · {entry.upstreamOwner.toUpperCase()} ({entry.upstreamStatus})
                </span>
              </div>
              <p className="text-xs text-zinc-300">{entry.summary}</p>
              <CodeSnippet code={entry.replacementExample} lang={entry.replacementLang} compact />
            </article>
          );
        })}
      </div>
    </section>
  );
}
