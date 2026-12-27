import type { FileSanitizationReport } from "../../lib/clientBundleSanitizer.ts";

export function renderHighlightedSanitizedLine(line: string) {
  const parts = line.split(/(\[REDACTED_[A-Z0-9_]+\])/g);
  return parts.map((part, idx) =>
    part.startsWith("[REDACTED_") ? (
      <span
        key={idx}
        className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1 font-semibold text-emerald-300"
      >
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export interface MaskedSplitDiffProps {
  readonly activeTab: string;
  readonly report: FileSanitizationReport | undefined;
  readonly screenShareSafe: boolean;
}

export function MaskedSplitDiff({ activeTab, report, screenShareSafe }: MaskedSplitDiffProps) {
  return (
    <div className="mt-3 max-h-[420px] overflow-auto rounded-lg border border-[#23232B] bg-[#0C0C0F]">
      {!report || report.rows.length === 0 ? (
        <div className="p-8 text-center font-mono text-xs text-zinc-500">
          No content in {activeTab}. Paste a configuration file or load synthetic Z3 samples to
          inspect line-by-line redactions.
        </div>
      ) : (
        <div className="divide-y divide-[#18181F] font-mono text-xs">
          {report.rows.map((row) => {
            const hasSpan = row.endLineNumber !== undefined && row.endLineNumber > row.lineNumber;
            const rangeLabel = hasSpan
              ? `${row.lineNumber}..${row.endLineNumber}`
              : `${row.lineNumber}`;

            const sanLine = (
              <div className="flex items-start gap-2">
                <span
                  className={
                    screenShareSafe
                      ? "w-10 shrink-0 text-right text-zinc-600 select-none"
                      : "w-12 shrink-0 text-right text-zinc-600 select-none"
                  }
                >
                  {row.changed ? `+${row.lineNumber}` : rangeLabel}
                </span>
                <span className="break-all whitespace-pre-wrap text-zinc-100">
                  {renderHighlightedSanitizedLine(row.sanitized)}
                </span>
              </div>
            );

            return (
              <div
                key={row.lineNumber}
                className={`${screenShareSafe ? "grid grid-cols-1 gap-2 px-3 py-1.5 md:grid-cols-2" : "px-3 py-1.5"} ${
                  row.changed ? "bg-emerald-500/5" : "text-zinc-400"
                }`}
              >
                {screenShareSafe ? (
                  <div className="flex items-start gap-2 border-zinc-800/80 md:border-r md:pr-2">
                    <span className="w-10 shrink-0 text-right text-zinc-600 select-none">
                      {rangeLabel}
                    </span>
                    <span
                      className={`break-all whitespace-pre-wrap ${row.changed ? "text-amber-200/90" : "text-zinc-400"}`}
                    >
                      {row.maskedOriginal}
                    </span>
                  </div>
                ) : (
                  row.changed &&
                  (row.redactionCount > 0 || row.original !== row.sanitized) && (
                    <div className="flex items-start gap-2 text-rose-300/80 line-through">
                      <span className="w-12 shrink-0 text-right text-zinc-600 select-none">
                        -{rangeLabel}
                      </span>
                      <span className="break-all">
                        [SCRUBBED {row.redactionCount} sensitive token
                        {row.redactionCount === 1 ? "" : "s"} on line {row.lineNumber}]
                        {hasSpan ? ` (lines ${row.lineNumber}–${row.endLineNumber})` : ""}
                      </span>
                    </div>
                  )
                )}
                {sanLine}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
