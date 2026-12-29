import { FileCode2 } from "lucide-react";
import { CloseBtn, Modal } from "../ui/Modal.tsx";

export interface ShortcutHelpModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

const SHORTCUTS: ReadonlyArray<readonly [readonly string[], string]> = [
  [["1"], "Overview"],
  [["2"], "Migration Verifier"],
  [["3"], "Diagnostics"],
  [["⌘K", "/"], "Z3 RPC Command Palette"],
  [["?"], "Keyboard shortcuts"],
  [["↑", "↓", "Home", "End"], "Navigate catalog"],
  [["Enter"], "Inspect in Verifier"],
  [["Esc"], "Close modal"],
];

export function ShortcutHelpModal({ open, onClose }: ShortcutHelpModalProps) {
  return (
    <Modal
      open={open}
      ariaLabel="Operator Keyboard Shortcuts"
      onClose={onClose}
      maxWidthClass="max-w-lg"
    >
      <div className="flex items-center justify-between border-b border-[#23232B] bg-[#0D0D11] px-4 py-3">
        <div className="flex items-center gap-2">
          <FileCode2 className="h-4 w-4 text-[#F4B728]" />
          <h2 className="font-mono text-sm font-semibold text-zinc-100">
            Operator Keyboard Shortcuts
          </h2>
        </div>
        <CloseBtn onClick={onClose} label="Close keyboard shortcuts" />
      </div>

      <div className="divide-y divide-[#1E1E26] p-4">
        {SHORTCUTS.map(([keys, desc]) => (
          <div key={desc} className="flex items-center justify-between gap-4 py-2 text-xs">
            <span className="text-zinc-300">{desc}</span>
            <div className="flex shrink-0 items-center gap-1">
              {keys.map((k) => (
                <kbd
                  key={k}
                  className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-[#F4B728]"
                >
                  {k}
                </kbd>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
