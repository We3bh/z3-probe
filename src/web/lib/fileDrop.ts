export interface DroppedWorkspaceFile {
  readonly file: File;
  readonly relativePath: string;
}

interface FsEntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  readonly fullPath?: string;
}

interface FsFileEntryLike extends FsEntryLike {
  file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface FsDirectoryReaderLike {
  readEntries(success: (entries: FsEntryLike[]) => void, error?: (err: unknown) => void): void;
}

interface FsDirectoryEntryLike extends FsEntryLike {
  createReader(): FsDirectoryReaderLike;
}

const SKIPPED_DROP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "coverage",
  "__pycache__",
  "venv",
]);

const wrapEntryCall = <T>(
  invoke: (ok: (v: T) => void, err: () => void) => void,
  fallback: T,
): Promise<T> =>
  new Promise((resolve) => {
    try {
      invoke(
        (val) => resolve(val ?? fallback),
        () => resolve(fallback),
      );
    } catch {
      resolve(fallback);
    }
  });

async function traverseFsEntry(
  entry: FsEntryLike,
  parentPath: string,
  out: DroppedWorkspaceFile[],
): Promise<void> {
  const name = entry.name;
  if (entry.isDirectory) {
    if (name[0] === "." || SKIPPED_DROP_DIRS.has(name)) return;
    const nextPrefix = parentPath ? `${parentPath}/${name}` : name;
    const reader = (entry as FsDirectoryEntryLike).createReader();
    let batch: FsEntryLike[];
    while (
      (batch = await wrapEntryCall<FsEntryLike[]>((ok, err) => reader.readEntries(ok, err), []))
        .length
    ) {
      for (const child of batch) await traverseFsEntry(child, nextPrefix, out);
    }
  } else if (
    entry.isFile &&
    (name[0] !== "." || name === ".env" || (!parentPath && name !== ".DS_Store"))
  ) {
    const file = await wrapEntryCall<File | null>(
      (ok, err) => (entry as FsFileEntryLike).file(ok, err),
      null,
    );
    if (file) {
      out.push({
        file,
        relativePath: (parentPath ? `${parentPath}/${name}` : file.name).replace(/\\/g, "/"),
      });
    }
  }
}

/**
 * Extracts dropped files and recursively traverses dropped folders via `webkitGetAsEntry`
 * (collecting all root entries synchronously before yielding, as browsers clear DataTransfer
 * items after the synchronous drop handler frame). Falls back cleanly to `dataTransfer.files`.
 */
export async function extractDroppedFiles(
  dataTransfer: DataTransfer | null | undefined,
): Promise<DroppedWorkspaceFile[]> {
  if (!dataTransfer) return [];

  const rawItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const rootEntries: FsEntryLike[] = [];
  for (const item of rawItems) {
    if (item.kind && item.kind !== "file") continue;
    const getEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntryLike | null })
      .webkitGetAsEntry;
    if (typeof getEntry === "function") {
      try {
        const entry = getEntry.call(item);
        if (entry) rootEntries.push(entry);
      } catch {
        // Fallback to dataTransfer.files below
      }
    }
  }

  if (rootEntries.length > 0) {
    const collected: DroppedWorkspaceFile[] = [];
    for (const entry of rootEntries) {
      await traverseFsEntry(entry, "", collected);
    }
    if (collected.length > 0) {
      return collected;
    }
  }

  return dataTransfer.files ? normalizeFileList(dataTransfer.files) : [];
}

export function normalizeFileList(fileList: FileList): DroppedWorkspaceFile[] {
  return Array.from(fileList).map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    return {
      file,
      relativePath: rel.replace(/\\/g, "/"),
    };
  });
}

export function triggerBrowserDownload(content: string, filename: string, mimeType: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function copyTextWithFlag(
  text: string,
  setCopied: (copied: boolean) => void,
  durationMs = 1800,
): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), durationMs);
      })
      .catch(() => {});
  }
}

export function onDropFiles(
  e: { preventDefault(): void; dataTransfer: DataTransfer | null },
  setDrag: (v: boolean) => void,
  onFiles: (f: DroppedWorkspaceFile[]) => void,
): void {
  e.preventDefault();
  setDrag(false);
  void extractDroppedFiles(e.dataTransfer).then((d) => {
    if (d.length > 0) onFiles(d);
  });
}

export const fmtNum = (n: number): string => n.toLocaleString("en-US");

export async function readDroppedTextFile(file: File): Promise<string | null> {
  if (file.size > 2 * 1024 * 1024) return null;
  try {
    const content = await file.text();
    return content.includes("\0") ? null : content;
  } catch {
    return null;
  }
}
