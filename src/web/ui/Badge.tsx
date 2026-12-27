import { Check, Copy } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { DaemonConnectivity, MigrationRuleStatus } from "../../shared/contracts.ts";
import { copyTextWithFlag } from "../lib/fileDrop.ts";

const CONN_META: Record<DaemonConnectivity, readonly [string, string, string]> = {
  online: ["ONLINE", "bg-emerald-400", "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"],
  syncing: ["SYNCING", "bg-sky-400", "border-sky-500/40 bg-sky-500/15 text-sky-300"],
  degraded: [
    "DEGRADED (AUTH / LAG)",
    "bg-amber-400",
    "border-amber-500/40 bg-amber-500/15 text-amber-300",
  ],
  offline: ["OFFLINE", "bg-rose-400", "border-rose-500/40 bg-rose-500/15 text-rose-300"],
  not_configured: [
    "OPTIONAL · DISABLED",
    "bg-zinc-500",
    "border-zinc-700 bg-zinc-800/80 text-zinc-400",
  ],
};

export const statusMeta = (
  s: MigrationRuleStatus,
): readonly [label: string, shortLabel: string, barCls: string, pillCls: string] =>
  s === "supported_zebra"
    ? [
        "Supported on Zebra",
        "Zebra Direct",
        "bg-emerald-500",
        "border-emerald-500/35 bg-emerald-500/10 text-emerald-300",
      ]
    : s === "moved_zallet"
      ? [
          "Moved to Zallet",
          "Zallet (:28232)",
          "bg-purple-500",
          "border-purple-500/35 bg-purple-500/10 text-purple-300",
        ]
      : s === "moved_zaino"
        ? [
            "Moved to Zaino gRPC",
            "Zaino (:8137)",
            "bg-sky-500",
            "border-sky-500/35 bg-sky-500/10 text-sky-300",
          ]
        : s === "changed_behavior"
          ? [
              "Changed / Partial / Deferred",
              "Changed / Partial",
              "bg-[#F4B728]",
              "border-amber-500/40 bg-amber-500/15 text-amber-200",
            ]
          : [
              "Removed / Retired",
              "Retired (Action Req)",
              "bg-rose-500",
              "border-rose-500/40 bg-rose-500/15 text-rose-300",
            ];

export function ConnectivityPill({ status }: { readonly status: DaemonConnectivity }) {
  const [label, dotCls, pillCls] = CONN_META[status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${pillCls}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
      {label}
    </span>
  );
}

export function CopyBtn({
  text,
  label,
  copiedLabel = "Copied",
  className,
  checkCls = "h-3.5 w-3.5 text-emerald-400",
  copyCls = "h-3.5 w-3.5",
  icon,
  durationMs,
  title,
  ariaLabel,
}: {
  readonly text: string;
  readonly label: string;
  readonly copiedLabel?: string;
  readonly className: string;
  readonly checkCls?: string;
  readonly copyCls?: string;
  readonly icon?: ReactNode;
  readonly durationMs?: number;
  readonly title?: string;
  readonly ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => copyTextWithFlag(text, setCopied, durationMs)}
      title={title}
      aria-label={ariaLabel}
      className={className}
    >
      {copied ? (
        <>
          <Check className={checkCls} />
          <span className="text-emerald-400">{copiedLabel}</span>
        </>
      ) : (
        <>
          {icon ?? <Copy className={copyCls} />}
          <span>{label}</span>
        </>
      )}
    </button>
  );
}
