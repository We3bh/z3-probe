import type { SanitizedSupportBundle } from "../../../shared/contracts.ts";
import { computePercentile } from "../../lib/telemetryAdapter.ts";

/**
 * Builds a sanitized Markdown diagnostic report for Zcash GitHub issues
 * (`ZcashFoundation/zebra`, `zingolabs/zaino`, `zcash/wallet`) and operator channels.
 */
export function buildGitHubIssueMarkdown(bundle: SanitizedSupportBundle): string {
  const snap = bundle.latestSnapshot;
  const fmtMs = (v: number | null | undefined) => (v != null ? `${v}ms` : "—");
  const fmtLat = (
    svc: "zebra" | "zaino",
    cur: number | undefined,
    fn: (h: SanitizedSupportBundle["recentLagHistory"][number]) => number,
  ) => {
    const ms = bundle.recentLagHistory.map(fn);
    const p = (q: 50 | 95) =>
      snap?.latencies?.[svc][`p${q}`] ?? (ms.length > 0 ? computePercentile(ms, q) : null);
    return `${fmtMs(cur)} / ${fmtMs(p(50))} / ${fmtMs(p(95))}`;
  };

  const lines: string[] = [
    "### Z3 Stack Diagnostic Report (Sanitized by `z3-probe`)",
    "",
    `- **Generated (UTC):** \`${bundle.generatedAtIso}\``,
    `- **Cockpit Version:** \`v${bundle.cockpitVersion}\` (read-only)`,
    `- **Redactions Applied:** **${bundle.redactedFieldCount}** sensitive tokens scrubbed (Peer IP/Tor redaction: **${bundle.ipAddressesRedacted ? "ON" : "OFF"}**)`,
    `- **Indexer Lag (\`zebra - zaino\`):** \`${snap ? `${snap.indexerLagBlocks} blocks` : "no live snapshot"}\``,
    "",
    "#### Daemon Telemetry Summary",
    "",
    "| Service | Connectivity | Version / Subversion | Height | Latency (latest / p50 / p95) |",
    "| :--- | :--- | :--- | :--- | :--- |",
    `| **Zebra** | \`${snap?.zebra.connectivity ?? "unknown"}\` | \`${snap?.zebra.subversion || "n/a"}\` | \`${snap ? `#${snap.zebra.blocks} (hdr #${snap.zebra.headers})` : "—"}\` | \`${fmtLat("zebra", snap?.zebra.rpcLatencyMs, (h) => h.zebraRpcMs)}\` |`,
    `| **Zaino** | \`${snap?.zaino.connectivity ?? "unknown"}\` | \`${snap ? `${snap.zaino.vendor || "Zaino"} ${snap.zaino.version}` : "n/a"}\` | \`${snap ? `#${snap.zaino.indexedHeight}` : "—"}\` | \`${fmtLat("zaino", snap?.zaino.grpcLatencyMs, (h) => h.zainoGrpcMs)}\` |`,
    `| **Zallet** | \`${snap?.zallet.connectivity ?? "not_configured"}\` | \`${snap?.zallet.version || "optional"}\` | \`${snap?.zallet.scannedHeight !== undefined ? `#${snap.zallet.scannedHeight}` : "—"}\` | \`${fmtMs(snap?.zallet.rpcLatencyMs)}\` |`,
    "",
  ];

  const breakdownEntries = Object.entries(bundle.redactionBreakdown ?? {});
  if (breakdownEntries.length > 0) {
    lines.push("#### Sanitization Audit Trail", "");
    for (const [category, count] of breakdownEntries) {
      lines.push(`- ${category}: **${count}**`);
    }
    lines.push("");
  }

  const configEntries = Object.entries(bundle.sanitizedConfigs);
  if (configEntries.length > 0) {
    lines.push("#### Sanitized Configuration Files", "");
    for (const [filename, sanitizedText] of configEntries) {
      lines.push(
        `<details>\n<summary><code>${filename}</code> (sanitized)</summary>\n\n\`\`\`${filename.endsWith(".toml") ? "toml" : "ini"}\n${sanitizedText}\n\`\`\`\n</details>\n`,
      );
    }
  }

  return lines.join("\n");
}
