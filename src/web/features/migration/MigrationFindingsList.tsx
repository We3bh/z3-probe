import { AlertTriangle } from "lucide-react";
import type { MigrationRuleStatus } from "../../../shared/contracts.ts";
import { CodeSnippet } from "../../components/CodeSnippet.tsx";
import type {
  EnrichedMigrationFinding,
  EnrichedMigrationReport,
} from "../../lib/clientMigrationVerifier.ts";
import { statusMeta } from "../../ui/Badge.tsx";

export interface MigrationFindingsListProps {
  readonly report: EnrichedMigrationReport;
  readonly filteredFindings: readonly EnrichedMigrationFinding[];
  readonly statusFilter: MigrationRuleStatus | "all";
  readonly onSelectStatusFilter: (next: MigrationRuleStatus | "all") => void;
  readonly multiFileMode: boolean;
  readonly onJumpToFinding: (filePath: string | undefined, lineNumber: number) => void;
}

const STATUS_ORDER: readonly MigrationRuleStatus[] = [
  "supported_zebra",
  "moved_zallet",
  "moved_zaino",
  "changed_behavior",
  "removed",
];

export function MigrationDistributionBar({
  report,
  statusFilter,
  onSelectStatusFilter,
}: {
  readonly report: EnrichedMigrationReport;
  readonly statusFilter: MigrationRuleStatus | "all";
  readonly onSelectStatusFilter: (next: MigrationRuleStatus | "all") => void;
}) {
  return (
    <section
      aria-label="Migration Status Distribution"
      className="rounded-xl border border-[#23232B] bg-[#111115] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs font-semibold text-zinc-200">
          Disposition Breakdown ({report.totalFindings} detected calls)
        </span>
        <span className="font-mono text-[11px] text-zinc-400">
          Click pill to filter · Click L# to jump
        </span>
      </div>

      <div className="mt-3 flex h-3 w-full overflow-hidden rounded-full bg-zinc-900">
        {report.totalFindings === 0 ? (
          <div className="h-full w-full bg-zinc-800" />
        ) : (
          STATUS_ORDER.map((st) => {
            const count = report.countsByStatus[st];
            if (count === 0) return null;
            const [label, , barCls] = statusMeta(st);
            return (
              <div
                key={st}
                style={{ width: `${(count / report.totalFindings) * 100}%` }}
                title={`${label}: ${count}`}
                className={`${barCls} transition-all`}
              />
            );
          })
        )}
      </div>

      <fieldset aria-label="Filter findings by disposition" className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          aria-pressed={statusFilter === "all"}
          onClick={() => onSelectStatusFilter("all")}
          className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${statusFilter === "all" ? "border-[#F4B728] bg-[#F4B728]/15 text-[#F4B728]" : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"}`}
        >
          All ({report.totalFindings})
        </button>
        {STATUS_ORDER.map((st) => {
          const count = report.countsByStatus[st];
          const active = statusFilter === st;
          const [, shortLabel, barCls, pillCls] = statusMeta(st);
          return (
            <button
              key={st}
              type="button"
              aria-pressed={active}
              onClick={() => onSelectStatusFilter(active ? "all" : st)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${active ? pillCls : "border-zinc-800 bg-[#0C0C0F] text-zinc-300 hover:border-zinc-700"}`}
            >
              <span className={`h-2 w-2 rounded-full ${barCls}`} />
              <span>{shortLabel}:</span>
              <strong className="tabular-nums">{count}</strong>
            </button>
          );
        })}
      </fieldset>
    </section>
  );
}

export function MigrationFindingsList({
  filteredFindings,
  multiFileMode,
  onJumpToFinding,
}: Pick<MigrationFindingsListProps, "filteredFindings" | "multiFileMode" | "onJumpToFinding">) {
  return (
    <section
      aria-label="Migration Findings Table"
      className="overflow-hidden rounded-xl border border-[#23232B] bg-[#111115]"
    >
      {filteredFindings.length === 0 ? (
        <div className="p-10 text-center font-mono text-xs text-zinc-500">
          No matching findings.
        </div>
      ) : (
        <div className="divide-y divide-[#23232B]">
          {filteredFindings.map((finding) => {
            const [, shortLabel, , pillCls] = statusMeta(finding.entry.status);
            return (
              <article key={finding.id} className="space-y-3 p-4 hover:bg-zinc-900/30">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onJumpToFinding(finding.filePath, finding.lineNumber)}
                      title="Scroll editor to this line and highlight"
                      className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-200 tabular-nums transition-colors hover:border-[#F4B728]/60 hover:bg-[#F4B728]/15 hover:text-[#F4B728]"
                    >
                      {multiFileMode && finding.filePath && (
                        <span className="max-w-[160px] truncate text-zinc-400">
                          {finding.filePath}:
                        </span>
                      )}
                      <span>L{finding.lineNumber}</span>
                    </button>

                    <span className="font-mono text-sm font-semibold text-[#F4B728]">
                      {finding.matchedToken}
                    </span>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${pillCls}`}
                    >
                      {shortLabel}
                    </span>
                    <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                      Owner: {finding.entry.upstreamOwner.toUpperCase()} ·{" "}
                      {finding.entry.upstreamStatus}
                    </span>

                    {finding.entry.isPartial && (
                      <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-200">
                        <AlertTriangle className="h-3 w-3" />
                        Partial Field-Diff
                      </span>
                    )}

                    {finding.entry.sidecarCompat === "pool_restricted" && (
                      <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-300">
                        † Sidecar: Pool-Restricted
                      </span>
                    )}
                    {finding.entry.sidecarCompat === "excluded" && (
                      <span className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 font-mono text-[11px] text-rose-300">
                        * Sidecar: Excluded
                      </span>
                    )}
                    {finding.entry.sidecarCompat === "supported" && (
                      <span className="rounded border border-zinc-700 bg-zinc-900/70 px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                        zcashd-compat: supported
                      </span>
                    )}
                  </div>

                  <code className="max-w-md truncate rounded bg-[#0C0C0F] px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                    {finding.lineSnippet}
                  </code>
                </div>

                <p className="text-xs leading-relaxed text-zinc-300">{finding.entry.summary}</p>

                {finding.parameterHazard && (
                  <div className="flex items-start gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                    <div>
                      <strong className="font-semibold">Call-Site Parameter Hazard: </strong>
                      {finding.parameterHazard}
                    </div>
                  </div>
                )}

                <CodeSnippet
                  code={finding.entry.replacementExample}
                  lang={finding.entry.replacementLang}
                  compact
                />
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
