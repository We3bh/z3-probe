import { Activity, FileCode2, X } from "lucide-react";
import { useRef } from "react";
import type {
  MigrationOperatorPreset,
  PerFileMigrationSummary,
} from "../../lib/clientMigrationVerifier.ts";
import { type DroppedWorkspaceFile, normalizeFileList, onDropFiles } from "../../lib/fileDrop.ts";
import { LineNumberCodeEditor } from "../../ui/LineNumberCodeEditor.tsx";

export interface WorkspaceSourceFile {
  readonly filePath: string;
  readonly sourceText: string;
}

export interface MultiFileWorkspaceProps {
  readonly presets: readonly MigrationOperatorPreset[];
  readonly activePresetId: string;
  readonly onSelectPreset: (presetId: string) => void;
  readonly files: readonly WorkspaceSourceFile[];
  readonly activeFileIndex: number;
  readonly onSelectFileIndex: (index: number) => void;
  readonly onUpdateActiveSource: (nextText: string) => void;
  readonly onLoadDroppedFiles: (files: readonly DroppedWorkspaceFile[]) => void;
  readonly onAddBlankFile: () => void;
  readonly onRemoveFileIndex: (index: number) => void;
  readonly perFileSummaries?: readonly PerFileMigrationSummary[];
  readonly activeFileFindingLines: ReadonlySet<number>;
  readonly highlightedLine: number | null;
  readonly highlightSeq: number;
  readonly onSelectLine: (lineNumber: number) => void;
  readonly scannedLines: number;
  readonly partialCount: number;
  readonly hazardCount: number;
  readonly isDragOver: boolean;
  readonly onDragOverChange: (over: boolean) => void;
}

export function MultiFileWorkspace({
  presets,
  activePresetId,
  onSelectPreset,
  files,
  activeFileIndex,
  onSelectFileIndex,
  onUpdateActiveSource,
  onLoadDroppedFiles,
  onAddBlankFile,
  onRemoveFileIndex,
  perFileSummaries,
  activeFileFindingLines,
  highlightedLine,
  highlightSeq,
  onSelectLine,
  scannedLines,
  partialCount,
  hazardCount,
  isDragOver,
  onDragOverChange,
}: MultiFileWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const activeFile = files[activeFileIndex] ??
    files[0] ?? { filePath: "untitled.sh", sourceText: "" };
  const summaryByPath = new Map(perFileSummaries?.map((item) => [item.filePath, item]));
  const handleDrop = (event: React.DragEvent) =>
    onDropFiles(event, onDragOverChange, onLoadDroppedFiles);
  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) onLoadDroppedFiles(normalizeFileList(e.target.files));
  };
  const activeLineCount = activeFile.sourceText.split(/\r?\n/).length;

  return (
    <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <div className="space-y-2.5 rounded-xl border border-[#23232B] bg-[#111115] p-4 lg:col-span-4">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wider text-zinc-300 uppercase">
            <Activity className="h-3.5 w-3.5 text-[#F4B728]" />
            Operator Migration Presets
          </h3>
          <span className="font-mono text-[11px] text-zinc-500">4 scenarios</span>
        </div>

        <fieldset aria-label="Operator migration presets" className="space-y-2">
          {presets.map((preset) => {
            const selected = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectPreset(preset.id)}
                className={`w-full rounded-lg border p-3 text-left transition-colors ${selected ? "border-[#F4B728]/60 bg-[#F4B728]/10 text-zinc-100" : "border-[#23232B] bg-[#0C0C0F] text-zinc-300 hover:border-zinc-700"}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{preset.title}</span>
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    {preset.filename}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-zinc-400">{preset.subtitle}</p>
              </button>
            );
          })}
        </fieldset>

        {/* Native HTML5 Multi-File & Folder Dropzone */}
        <section
          aria-label="Local file and folder dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            onDragOverChange(true);
          }}
          onDragLeave={() => onDragOverChange(false)}
          onDrop={handleDrop}
          className={`mt-2 flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-4 text-center transition-colors ${isDragOver ? "border-[#F4B728] bg-[#F4B728]/10 text-[#F4B728]" : "border-zinc-700 bg-[#0C0C0F] text-zinc-400 hover:border-zinc-500"}`}
        >
          <FileCode2 className="h-4 w-4 text-[#F4B728]" />
          <p className="mt-1.5 text-xs font-medium text-zinc-200">
            Drop scripts, folders, or zcash.conf
          </p>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            .sh · .py · .ts · .go · .rs · .conf (local only)
          </p>
          <input
            ref={fileInputRef}
            type="file"
            aria-label="Choose local files to audit"
            multiple
            accept=".sh,.bash,.py,.ts,.tsx,.js,.mjs,.go,.rs,.conf,.toml,.json,.txt"
            className="hidden"
            onChange={onPick}
          />
          <input
            ref={folderInputRef}
            type="file"
            aria-label="Choose local folder to audit"
            multiple
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            className="hidden"
            onChange={onPick}
          />
          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-mono text-[11px] text-zinc-200 hover:border-[#F4B728]/50"
            >
              Browse Local Files
            </button>
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-mono text-[11px] text-zinc-300 hover:border-[#F4B728]/50"
            >
              <FileCode2 className="h-3 w-3 text-[#F4B728]" />
              <span>Audit Folder</span>
            </button>
          </div>
        </section>
      </div>

      <div className="flex flex-col rounded-xl border border-[#23232B] bg-[#111115] p-4 lg:col-span-8">
        {/* Multi-File Workspace Tabs */}
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[#1E1E26] pb-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="tablist"
              aria-label="Audited workspace files"
              className="flex flex-wrap items-center gap-1.5"
            >
              {files.map((file, idx) => {
                const selected = idx === activeFileIndex;
                const fileCount = summaryByPath.get(file.filePath)?.totalFindings ?? 0;
                return (
                  <div
                    key={`${file.filePath}:${idx}`}
                    role="presentation"
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-xs transition-colors ${selected ? "border-[#F4B728]/60 bg-[#F4B728]/15 text-[#F4B728]" : "border-zinc-800 bg-[#0C0C0F] text-zinc-400 hover:text-zinc-200"}`}
                  >
                    <button
                      id={`workspace-tab-${idx}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls="workspace-editor-panel"
                      onClick={() => onSelectFileIndex(idx)}
                      className="inline-flex items-center gap-1.5 text-left"
                    >
                      <span className="max-w-[180px] truncate">{file.filePath}</span>
                      {fileCount > 0 && (
                        <span className="rounded bg-rose-500/20 px-1 text-[10px] text-rose-200 tabular-nums">
                          {fileCount}
                        </span>
                      )}
                    </button>
                    {files.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove ${file.filePath} from workspace`}
                        onClick={() => onRemoveFileIndex(idx)}
                        className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <button
              type="button"
              aria-label="Add blank file to workspace"
              onClick={onAddBlankFile}
              className="inline-flex items-center gap-1 rounded-md border border-dashed border-zinc-700 bg-[#0C0C0F] px-2 py-1 font-mono text-[11px] text-zinc-400 hover:border-[#F4B728]/50 hover:text-zinc-200"
            >
              <FileCode2 className="h-3 w-3 text-[#F4B728]" />
              <span>+ File</span>
            </button>
          </div>

          {files.length > 1 && (
            <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
              Workspace: <strong className="text-zinc-200">{files.length} files</strong> ·{" "}
              {scannedLines} lines
            </span>
          )}
        </div>

        <div
          id="workspace-editor-panel"
          role="tabpanel"
          aria-labelledby={`workspace-tab-${activeFileIndex}`}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold text-[#F4B728]">
                {activeFile.filePath}
              </span>
              <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                ({activeLineCount} lines · comments filtered)
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              {partialCount > 0 && (
                <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-200">
                  {partialCount} Partial field-diffs
                </span>
              )}
              {hazardCount > 0 && (
                <span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-rose-200">
                  {hazardCount} Param hazards
                </span>
              )}
            </div>
          </div>

          <LineNumberCodeEditor
            ariaLabel="Legacy zcashd script or config source"
            value={activeFile.sourceText}
            onChange={onUpdateActiveSource}
            rows={13}
            findingLines={activeFileFindingLines}
            highlightedLine={highlightedLine}
            highlightSeq={highlightSeq}
            onSelectLine={onSelectLine}
            placeholder="Paste script, RPC client code, or zcash.conf..."
          />
        </div>
      </div>
    </section>
  );
}
