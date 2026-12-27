import { Keyboard } from "lucide-react";
import { CloseBtn, Modal } from "../ui/Modal.tsx";

export interface ShortcutHelpModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

const SHORTCUT_GROUPS: ReadonlyArray<
  readonly [string, ReadonlyArray<readonly [readonly string[], string]>]
> = [
  [
    "Global Operator Navigation",
    [
      [["1"], "Switch to Overview (Zebra · Zaino · Zallet telemetry)"],
      [["2"], "Switch to Migration Verifier (154 RPCs + multi-file audit)"],
      [["3"], "Switch to Diagnostics (Z3 support bundle sanitizer)"],
      [["⌘K", "/"], "Open 163-entry Z3 RPC Command Palette"],
      [["?"], "Toggle this keyboard shortcuts reference"],
    ],
  ],
  [
    "Command Palette & Telemetry Inspection",
    [
      [["↑", "↓"], "Move across RPC methods and integration hooks"],
      [["Home", "End"], "Jump to first or last catalog entry"],
      [["Enter"], "Inspect selected RPC method in Migration Verifier"],
      [["Drag X"], "Zoom into uPlot telemetry spike window (double-click to reset)"],
      [["Esc"], "Close active modal or command palette"],
    ],
  ],
];

export function ShortcutHelpModal({ open, onClose }: ShortcutHelpModalProps) {
  return (
    <Modal
      open={open}
      ariaLabel="Operator Keyboard Shortcuts"
      onClose={onClose}
      maxWidthClass="max-w-xl"
    >
      <div className="flex items-center justify-between border-b border-[#23232B] bg-[#0D0D11] px-4 py-3">
        <div className="flex items-center gap-2">
          <Keyboard className="h-4 w-4 text-[#F4B728]" />
          <h2 className="font-mono text-sm font-semibold text-zinc-100">
            Operator Keyboard Shortcuts
          </h2>
        </div>
        <CloseBtn onClick={onClose} label="Close keyboard shortcuts" />
      </div>

      <div className="space-y-4 p-4">
        {SHORTCUT_GROUPS.map(([title, items]) => (
          <div key={title} className="space-y-2">
            <h3 className="font-mono text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
              {title}
            </h3>
            <div className="divide-y divide-[#1E1E26] rounded-lg border border-[#23232B] bg-[#0C0C0F]">
              {items.map(([keys, description]) => (
                <div
                  key={description}
                  className="flex items-center justify-between gap-4 px-3 py-2 text-xs"
                >
                  <span className="text-zinc-300">{description}</span>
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
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between border-t border-[#23232B] bg-[#0A0A0D] px-4 py-2 font-mono text-[11px] text-zinc-500">
        <span>Deep-links: #overview?win=24h · #migration?rpc=z_sendmany · #diagnostics</span>
        <span>Press ESC to close</span>
      </div>
    </Modal>
  );
}
