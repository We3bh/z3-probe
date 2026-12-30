/**
 * Migration report formatters for Markdown, JSON, and SARIF v2.1.0 output.
 * Dual-licensed under MIT OR Apache-2.0.
 */
import {
  entryToRpcRule,
  type SidecarCompatMode,
  Z3_FULL_CATALOG,
  type Z3CatalogEntry,
} from "../catalog/z3RpcCatalog.ts";
import type {
  MigrationAuditReport,
  MigrationFinding,
  MigrationRuleStatus,
  RpcMigrationRule,
  SmokeTestReport,
} from "../contracts.ts";

export interface EnrichedMigrationFinding {
  readonly id: string;
  readonly lineNumber: number;
  readonly column?: number;
  readonly filePath?: string;
  readonly lineSnippet: string;
  readonly matchedToken: string;
  readonly entry: Z3CatalogEntry;
  readonly parameterHazard?: string;
}

export interface PerFileMigrationSummary {
  readonly filePath: string;
  readonly scannedLines: number;
  readonly totalFindings: number;
  readonly countsByStatus: Record<MigrationRuleStatus, number>;
}

const SARIF_210_SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";

function normalizeSarifUri(rawUri: string): string {
  const posix = rawUri.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[A-Za-z]:\//.test(posix)) {
    const idx = posix.lastIndexOf("/");
    return idx >= 0 ? posix.slice(idx + 1) : posix;
  }
  return posix;
}

export function getRuleSarifLevel(rule: RpcMigrationRule): "error" | "warning" | "note" {
  const st = rule.status;
  return st === "removed"
    ? "error"
    : st !== "supported_zebra" || (rule.partialWarnings?.length ?? 0) > 0
      ? "warning"
      : "note";
}

export function getFindingSarifLevel(finding: MigrationFinding): "error" | "warning" | "note" {
  if (finding.hazards?.some((h) => h.severity === "error")) return "error";
  const base = getRuleSarifLevel(finding.rule);
  if (base === "note" && finding.hazards?.some((h) => h.severity === "warning")) return "warning";
  return base;
}

export function buildSarifReport(
  report: MigrationAuditReport,
  fallbackUri: string,
  options?: {
    toolVersion?: string;
    catalog?: readonly RpcMigrationRule[];
  },
): Record<string, unknown> {
  const catalog = options?.catalog ?? Z3_FULL_CATALOG.map(entryToRpcRule);
  const toolVersion = options?.toolVersion ?? "0.2.0";
  const ruleIndexById = new Map<string, number>();

  const fullDesc = (r: RpcMigrationRule) => `${r.summary} Replacement: ${r.replacementExample}`;
  const driverRules = catalog.map((rule, idx) => {
    const id = rule.id ?? `legacy:${rule.legacyMethod}`;
    ruleIndexById.set(id, idx);
    return {
      id,
      name: rule.legacyMethod,
      shortDescription: { text: rule.summary },
      fullDescription: { text: fullDesc(rule) },
      defaultConfiguration: {
        level: getRuleSarifLevel(rule),
      },
      properties: {
        category: rule.category,
        status: rule.status,
        targetService: rule.targetService,
        owner: rule.owner ?? rule.targetService,
        upstreamStatus: rule.upstreamStatus ?? rule.status,
        zcashdCompat: rule.zcashdCompat ?? "supported",
        sinceVersion: rule.sinceVersion ?? "unknown",
      },
    };
  });

  const results = report.findings.map((finding) => {
    const ruleId = finding.ruleId ?? finding.rule.id ?? `legacy:${finding.token}`;
    const ruleIndex = ruleIndexById.get(ruleId);
    const extra = finding.hazards?.length
      ? finding.hazards.map((h) => `[${h.severity.toUpperCase()}] ${h.message}`)
      : (finding.rule.partialWarnings ?? []);
    const uri = normalizeSarifUri(finding.filePath ?? fallbackUri);

    return {
      ruleId,
      ...(ruleIndex !== undefined ? { ruleIndex } : {}),
      level: getFindingSarifLevel(finding),
      message: { text: [fullDesc(finding.rule), ...extra].join(" ") },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri,
              uriBaseId: "%SRCROOT%",
            },
            region: {
              startLine: finding.lineNumber,
              startColumn: finding.column ?? 1,
            },
          },
        },
      ],
    };
  });

  return {
    $schema: SARIF_210_SCHEMA_URI,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "z3-probe",
            semanticVersion: toolVersion,
            rules: driverRules,
          },
        },
        results,
        invocations: [
          {
            executionSuccessful: true,
          },
        ],
      },
    ],
  };
}

export function formatMigrationJsonReport(
  report: MigrationAuditReport,
  files: readonly PerFileMigrationSummary[] = [],
  smokeTest?: SmokeTestReport,
): string {
  return JSON.stringify(
    {
      ...report,
      files,
      ...(smokeTest ? { smokeTest } : {}),
    },
    null,
    2,
  );
}

export function formatRichMigrationMarkdown(
  findings: readonly EnrichedMigrationFinding[],
  counts: Record<MigrationRuleStatus, number>,
  partialCount: number,
  hazardCount: number,
): string {
  const header = [
    "# `zcashd 6.20.0 -> Z3` Migration Audit Report",
    "",
    `- Supported on Zebra: **${counts.supported_zebra}**`,
    `- Moved to Zallet: **${counts.moved_zallet}**`,
    `- Moved to Zaino (gRPC): **${counts.moved_zaino}**`,
    `- Changed behavior / Partial: **${counts.changed_behavior}** (Partial field diffs: **${partialCount}**, Param hazards: **${hazardCount}**)`,
    `- Removed / Retired (action required): **${counts.removed}**`,
    "",
  ];

  if (findings.length === 0) {
    return [
      ...header,
      "_No legacy `zcashd` RPC, ZMQ, notify hook, or `/rest/` calls detected._",
    ].join("\n");
  }

  const hasMultipleFiles = new Set(findings.map((f) => f.filePath).filter(Boolean)).size > 1;

  const rows = [
    `${hasMultipleFiles ? "| File " : ""}| Line | Legacy Call | Z3 Status | Owner | Upstream | Sidecar | Notes & Replacement |`,
    `${hasMultipleFiles ? "| :--- " : ""}| :--- | :--- | :--- | :--- | :--- | :--- | :--- |`,
    ...findings.map((f) => {
      const mk = f.entry.sidecarMarker;
      const sidecarLabel =
        mk === "†" ? "† Pool-restricted" : mk === "*" ? "* Excluded" : "Supported";
      const hazardNote = f.parameterHazard ? ` **Hazard:** ${f.parameterHazard}` : "";
      const summaryClean = `${f.entry.summary}${hazardNote}`.replace(/\|/g, "\\|");
      const prefix = hasMultipleFiles ? `| \`${f.filePath ?? "source"}\` ` : "";
      return `${prefix}| ${f.lineNumber} | \`${f.matchedToken}\` | \`${f.entry.status}\` | \`${f.entry.upstreamOwner}\` | \`${f.entry.upstreamStatus}\` | ${sidecarLabel} | ${summaryClean} |`;
    }),
  ];

  return [...header, ...rows].join("\n");
}

export interface FindingFilterCriteria {
  readonly statusFilter: MigrationRuleStatus | "all";
  readonly ownerFilter: "all" | "zebra" | "zallet" | "zaino" | "none";
  readonly sidecarFilter: "all" | "partial_only" | SidecarCompatMode;
  readonly searchQuery: string;
}

export function matchesEntryCriteria(
  entry: Z3CatalogEntry,
  criteria: FindingFilterCriteria,
  queryLower: string,
  extraHaystack = "",
): boolean {
  if (criteria.statusFilter !== "all" && entry.status !== criteria.statusFilter) return false;
  if (criteria.ownerFilter !== "all" && entry.upstreamOwner !== criteria.ownerFilter) return false;
  if (
    criteria.sidecarFilter !== "all" &&
    (criteria.sidecarFilter === "partial_only"
      ? !entry.isPartial
      : entry.sidecarCompat !== criteria.sidecarFilter)
  ) {
    return false;
  }
  if (queryLower) {
    const hay =
      `${entry.summary} ${entry.upstreamStatus} ${entry.category} ${extraHaystack}`.toLowerCase();
    if (!hay.includes(queryLower)) return false;
  }
  return true;
}

export function filterMigrationFindings(
  findings: readonly EnrichedMigrationFinding[],
  criteria: FindingFilterCriteria,
): EnrichedMigrationFinding[] {
  const q = criteria.searchQuery.trim().toLowerCase();
  const part = criteria.sidecarFilter === "partial_only";
  const c = part ? { ...criteria, sidecarFilter: "all" as const } : criteria;
  return findings.filter(
    (item) =>
      (!part || item.entry.isPartial || Boolean(item.parameterHazard)) &&
      matchesEntryCriteria(
        item.entry,
        c,
        q,
        `${item.filePath ?? ""} ${item.matchedToken} ${item.lineSnippet}`,
      ),
  );
}
