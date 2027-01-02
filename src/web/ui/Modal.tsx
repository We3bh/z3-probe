import { X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";

export interface ModalProps {
  readonly open: boolean;
  readonly ariaLabel: string;
  readonly onClose: () => void;
  readonly maxWidthClass?: string;
  readonly panelAttrs?: Readonly<Record<string, string>>;
  readonly children: ReactNode;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function trapFocusInContainer(
  container: HTMLElement | null,
  event: KeyboardEvent<HTMLElement>,
): void {
  if (!container || event.key !== "Tab") return;
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (nodes.length === 0) return;

  const first = nodes[0]!;
  const last = nodes[nodes.length - 1]!;
  const active = typeof document !== "undefined" ? document.activeElement : null;

  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

export function Modal({
  open,
  ariaLabel,
  onClose,
  maxWidthClass = "max-w-2xl",
  panelAttrs,
  children,
  onKeyDown,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const prevActive = document.activeElement as HTMLElement | null;
    const timer = setTimeout(() => {
      const first = dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      first?.focus();
    }, 10);
    return () => {
      clearTimeout(timer);
      prevActive?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    trapFocusInContainer(dialogRef.current, event);
    onKeyDown?.(event);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-4 pt-[8vh] backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        {...panelAttrs}
        className={`w-full overflow-hidden rounded-xl border border-[#2A2A35] bg-[#111115] shadow-2xl ${maxWidthClass}`}
      >
        {children}
      </div>
    </div>
  );
}

export function CloseBtn({
  onClick,
  label,
}: {
  readonly onClick: () => void;
  readonly label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
    >
      <X className="h-4 w-4" />
    </button>
  );
}
