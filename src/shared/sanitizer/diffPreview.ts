import type { SanitizedSupportBundle, Z3HealthSnapshot } from "../contracts.ts";
import {
  incCat,
  PEM_BEGIN_PREFIX,
  PEM_END_PREFIX,
  RED_PEM,
  runSanitizeConfigText,
} from "./bundleSanitizerCore.ts";

export interface RedactionRuleSpec {
  readonly category: string;
  readonly tokenLabel: string;
  readonly pattern: RegExp;
  readonly replace: (match: string, ...groups: string[]) => string;
}

export interface LineDiffRow {
  readonly lineNumber: number;
  readonly endLineNumber?: number;
  readonly original: string;
  readonly maskedOriginal: string;
  readonly sanitized: string;
  readonly changed: boolean;
  readonly redactionCount: number;
}

export interface FileSanitizationReport {
  readonly filename: string;
  readonly sanitizedText: string;
  readonly redactionCount: number;
  readonly countsByCategory: Record<string, number>;
  readonly rows: readonly LineDiffRow[];
}

export interface ClientBundlePreviewResult {
  readonly bundle: SanitizedSupportBundle;
  readonly fileReports: Record<string, FileSanitizationReport>;
  readonly countsByCategory: Record<string, number>;
}

const REDACTED_TOKEN_RE = /\[REDACTED_[A-Z0-9_]+\]/g;
const LINE_SPLIT_RE = /\r?\n/;

function hasOddPrecedingBackslashes(text: string, idx: number, minPos = 0): boolean {
  let cursor = idx;
  while (--cursor >= minPos && text.charCodeAt(cursor) === 92);
  return ((idx - 1 - cursor) & 1) !== 0;
}

export function maskLineForScreenShare(
  original: string,
  sanitizedOrChanged: string | boolean,
  maybeChanged?: boolean,
): string {
  const sanitized = typeof sanitizedOrChanged === "string" ? sanitizedOrChanged : undefined;
  const isChanged = sanitized !== undefined ? maybeChanged : sanitizedOrChanged;
  if (!isChanged) return original;

  if (original.includes("\n")) {
    const lineCount = original.split(LINE_SPLIT_RE).length;
    return `[MASKED MULTI-LINE ARMORED SECRET · ${lineCount} lines]`;
  }

  const formatMask = (charCount: number) => `•••••••• (${charCount} chars)`;
  const literals = sanitized?.includes("[REDACTED_") ? sanitized.split(REDACTED_TOKEN_RE) : [];

  if (literals.length >= 2) {
    const prefix = literals[0]!;
    const suffix = literals[literals.length - 1]!;
    const endLimit = original.length - suffix.length;

    if (original.startsWith(prefix) && original.endsWith(suffix) && prefix.length <= endLimit) {
      let cursor = prefix.length;
      let masked = prefix;
      let partIndex = 1;

      for (; partIndex < literals.length - 1; partIndex += 1) {
        const delimiter = literals[partIndex]!;
        if (!delimiter) break;
        const maxSearchPos = endLimit - delimiter.length;
        let foundPos = cursor;

        while (
          (foundPos = original.indexOf(delimiter, foundPos)) !== -1 &&
          foundPos <= maxSearchPos
        ) {
          const isEscapedQuote =
            (delimiter[0] === '"' || delimiter[0] === "'") &&
            hasOddPrecedingBackslashes(original, foundPos);
          if (!isEscapedQuote) break;
          foundPos += 1;
        }

        if (foundPos === -1 || foundPos > maxSearchPos) break;
        masked += formatMask(foundPos - cursor) + delimiter;
        cursor = foundPos + delimiter.length;
      }

      const matchedAllDelimiters = partIndex === literals.length - 1 && cursor <= endLimit;
      const tailStart = matchedAllDelimiters ? cursor : prefix.length;
      return (matchedAllDelimiters ? masked : prefix) + formatMask(endLimit - tailStart) + suffix;
    }
  }

  const leadingWhitespace = /^\s*/.exec(original)![0];
  return leadingWhitespace + formatMask(original.trim().length);
}

export function maskConfigForScreenShare(report: FileSanitizationReport | undefined): string {
  if (!report) return "";
  return report.rows.map((row) => row.maskedOriginal).join("\n");
}

function alignSanitizedLinePairs(
  rawLines: readonly string[],
  sanitizedLines: readonly string[],
  redactNetworkAddresses: boolean,
): Array<readonly [string, string]> {
  if (rawLines.length === sanitizedLines.length) {
    return rawLines.map((orig, idx) => [orig, sanitizedLines[idx]!]);
  }

  const perLineSanitized = rawLines.map(
    (line) => runSanitizeConfigText(line, redactNetworkAddresses, true).sanitizedText,
  );
  const pairs: Array<readonly [string, string]> = [];
  const rawCount = rawLines.length;
  const sanitizedCount = sanitizedLines.length;
  let rawIdx = 0;
  let sanIdx = 0;

  while (rawIdx < rawCount && sanIdx < sanitizedCount) {
    if (
      perLineSanitized[rawIdx] === sanitizedLines[sanIdx] &&
      rawCount - rawIdx >= sanitizedCount - sanIdx
    ) {
      pairs.push([rawLines[rawIdx++]!, sanitizedLines[sanIdx++]!]);
      continue;
    }

    const nextSanIdx = sanIdx + 1;
    if (nextSanIdx >= sanitizedCount) break;

    const anchor = sanitizedLines[nextSanIdx]!;
    const anchorIsBlank = !anchor.trim();
    const maxRawIdx = rawCount - (sanitizedCount - nextSanIdx);
    let matchedRawIdx = -1;

    for (let candidate = rawIdx + 1; candidate <= maxRawIdx; candidate += 1) {
      if (
        perLineSanitized[candidate] === anchor &&
        (!anchorIsBlank || perLineSanitized[candidate + 1] === sanitizedLines[nextSanIdx + 1])
      ) {
        matchedRawIdx = candidate;
        break;
      }
    }

    if (
      matchedRawIdx === -1 &&
      sanitizedLines[sanIdx]!.includes(RED_PEM) &&
      anchor.includes(RED_PEM)
    ) {
      for (let idx = rawIdx + 1; idx <= maxRawIdx && matchedRawIdx === -1; idx += 1) {
        if (rawLines[idx]!.includes(PEM_BEGIN_PREFIX)) matchedRawIdx = idx;
        else if (rawLines[idx]!.includes(PEM_END_PREFIX) && idx < maxRawIdx)
          matchedRawIdx = idx + 1;
      }
    }

    if (matchedRawIdx === -1) break;
    pairs.push([rawLines.slice(rawIdx, matchedRawIdx).join("\n"), sanitizedLines[sanIdx]!]);
    rawIdx = matchedRawIdx;
    sanIdx = nextSanIdx;
  }

  if (rawIdx < rawCount || sanIdx < sanitizedCount) {
    pairs.push([rawLines.slice(rawIdx).join("\n"), sanitizedLines.slice(sanIdx).join("\n")]);
  }
  return pairs;
}

export function sanitizeSingleConfig(
  filename: string,
  rawText: string,
  redactNetworkAddresses: boolean,
): FileSanitizationReport {
  const result = runSanitizeConfigText(rawText, redactNetworkAddresses, true);
  const rawLines = rawText.split(LINE_SPLIT_RE);
  const sanitizedLines = result.sanitizedText.split(LINE_SPLIT_RE);
  const countTokens = (text: string) => text.match(REDACTED_TOKEN_RE)?.length ?? 0;

  let rawLineCursor = 1;
  const rows: LineDiffRow[] = alignSanitizedLinePairs(
    rawLines,
    sanitizedLines,
    redactNetworkAddresses,
  ).map(([origLine, current]) => {
    const lineNumber = rawLineCursor;
    const rawLineSpan = origLine.split(LINE_SPLIT_RE).length;
    rawLineCursor += rawLineSpan;
    const changed = origLine !== current;

    return {
      lineNumber,
      ...(rawLineSpan > 1 ? { endLineNumber: rawLineCursor - 1 } : {}),
      original: origLine,
      maskedOriginal: maskLineForScreenShare(origLine, current, changed),
      sanitized: current,
      changed,
      redactionCount: changed ? Math.max(1, countTokens(current) - countTokens(origLine)) : 0,
    };
  });

  return {
    filename,
    sanitizedText: result.sanitizedText,
    redactionCount: result.redactions,
    countsByCategory: result.countsByCategory,
    rows,
  };
}

export function buildClientSanitizedBundle(params: {
  rawConfigs: Record<string, string>;
  redactNetworkAddresses: boolean;
  latestSnapshot: Z3HealthSnapshot | null;
  recentLagHistory: SanitizedSupportBundle["recentLagHistory"];
  cockpitVersion?: string;
}): ClientBundlePreviewResult {
  const fileReports: Record<string, FileSanitizationReport> = {};
  const sanitizedConfigs: Record<string, string> = {};
  const countsByCategory: Record<string, number> = {};
  let totalRedactions = 0;

  for (const [name, content] of Object.entries(params.rawConfigs)) {
    const report = sanitizeSingleConfig(name, content, params.redactNetworkAddresses);
    fileReports[name] = report;
    sanitizedConfigs[name] = report.sanitizedText;
    totalRedactions += report.redactionCount;
    for (const category in report.countsByCategory) {
      incCat(countsByCategory, category, report.countsByCategory[category]!);
    }
  }

  let latestSnapshot = params.latestSnapshot;
  if (latestSnapshot) {
    let snapshotRedactions = 0;
    const scrubDaemon = <T extends { errorMessage?: string }>(daemon: T): T => {
      if (!daemon.errorMessage) return { ...daemon };
      const res = runSanitizeConfigText(daemon.errorMessage, params.redactNetworkAddresses, true);
      snapshotRedactions += res.redactions;
      return { ...daemon, errorMessage: res.sanitizedText };
    };

    latestSnapshot = {
      ...latestSnapshot,
      zebra: scrubDaemon(latestSnapshot.zebra),
      zaino: scrubDaemon(latestSnapshot.zaino),
      zallet: scrubDaemon(latestSnapshot.zallet),
    };
    if (snapshotRedactions > 0) {
      totalRedactions += snapshotRedactions;
      incCat(countsByCategory, "Snapshot Error Metadata", snapshotRedactions);
    }
  }

  const bundle: SanitizedSupportBundle = {
    generatedAtIso: new Date().toISOString(),
    cockpitVersion: params.cockpitVersion ?? "0.2.0",
    redactionApplied: true,
    redactedFieldCount: totalRedactions,
    ipAddressesRedacted: params.redactNetworkAddresses,
    latestSnapshot,
    recentLagHistory: params.recentLagHistory,
    sanitizedConfigs,
    redactionBreakdown: countsByCategory,
  };

  return { bundle, fileReports, countsByCategory };
}
