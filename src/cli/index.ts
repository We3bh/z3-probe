#!/usr/bin/env node
import { type Dirent, realpathSync, type Stats } from "node:fs";
import { open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCliIndexerComparison } from "../server/api/indexerParityRunner.ts";
import { runPinnedSchemaDiff, type SchemaDiffResult } from "../server/api/schemaDiffRunner.ts";
import { ZainoGrpcClient } from "../server/clients/zainoClient.ts";
import { ZalletRpcClient } from "../server/clients/zalletClient.ts";
import { ZebraRpcClient } from "../server/clients/zebraClient.ts";
import { startCockpitServer } from "../server/index.ts";
import {
  type FileAnalysisInput,
  MigrationAnalyzer,
} from "../server/migration/migrationAnalyzer.ts";
import { RPC_MIGRATION_CATALOG } from "../server/migration/rpcCatalog.ts";
import {
  assertReadOnlyMethod,
  type MigrationAuditReport,
  type MigrationFinding,
  type MigrationRuleStatus,
  READ_ONLY_ZAINO_METHODS,
  READ_ONLY_ZAINO_RPC_METHODS,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
  type SmokeCheckStatus,
  type SmokeTestCheck,
  type SmokeTestReport,
} from "../shared/contracts.ts";
import { buildSarifReport } from "../shared/migration/formatters.ts";
import {
  formatIndexerParityJson,
  formatIndexerParityMarkdown,
} from "../shared/migration/indexerParity.ts";
import { formatOpenRpcDiffMarkdown } from "../shared/migration/openRpcDiff.ts";

export const CLI_VERSION = "0.4.1";

export type OutputFormat = "md" | "json" | "sarif";
export type FailOnPolicy = "removed" | "changed" | "deprecated" | "all" | "none";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin?: () => Promise<string>;
}

interface ParsedCheckArgs {
  targetPath?: string;
  format: OutputFormat;
  failOn: FailOnPolicy;
  strict: boolean;
  smokeTest: boolean;
  schemaDiff: boolean;
  zebraUrl?: string;
  zainoTarget?: string;
  zalletUrl?: string;
  zebraCookie?: string;
  zalletCookie?: string;
  outputPath?: string;
  help: boolean;
}

const VALID_FORMATS = new Set<OutputFormat>(["md", "json", "sarif"]);
const VALID_FAIL_ON = new Set<FailOnPolicy>(["removed", "changed", "deprecated", "all", "none"]);

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "coverage",
  "__pycache__",
  "venv",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".svgz",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".7z",
  ".xz",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".dat",
  ".db",
  ".sqlite",
  ".mp3",
  ".mp4",
  ".mov",
]);

const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

const CHECK_USAGE =
  "Usage: z3-probe check [<file-or-dir|->] [--format md|json|sarif] [--fail-on removed|changed|deprecated|all|none] [--fail-on-deprecated] [--strict] [--smoke-test] [--schema-diff] [--zebra-url <url>] [--zaino-target <host:port>] [--zallet-url <url>] [--zebra-cookie <path>] [--zallet-cookie <path>] [-o|--output <path>]";

const COMPARE_INDEXER_USAGE =
  "Usage: z3-probe compare-indexer [--legacy <host:port>] [--zaino|--target <host:port>] [--height <uint>] [--max-lag <uint>] [--timeout-ms <uint>] [--legacy-tls] [--zaino-tls|--target-tls] [--strict] [--format md|json] [-o|--output <path>]";

const HELP_TEXT = `z3-probe v${CLI_VERSION} - Read-only Zcash node/indexer observability & migration CLI (Zebra/Zakura, Zaino/Ztreamer, Zallet)

Commands:
  serve                        Start the read-only observability cockpit HTTP/SSE server
  check [<file-or-dir|->]      Audit legacy zcashd RPC/REST/ZMQ/notify usage or live OpenRPC schemas
  compare-indexer              Compare read-only NU8 ZIP-307 parity between lightwalletd and Zaino/Ztreamer

Check Options:
  --format <md|json|sarif>     Output format (default: md)
  --fail-on <policy>           Exit 1 threshold: removed|changed|deprecated|all|none (default: removed)
  --fail-on-deprecated         Shorthand for --fail-on deprecated
  --strict                     Fail on removed, changed_behavior, moved_*, hazards, or partialWarnings
  --smoke-test                 Probe Zebra/Zaino/Zallet using strict READ_ONLY_* allowlists only
  --schema-diff                Compare live Zebra/Zallet rpc.discover OpenRPC schemas against static catalog
  --zebra-url <url>            Zebra JSON-RPC URL for --smoke-test / --schema-diff
  --zaino-target <host:port>   Zaino gRPC target for --smoke-test
  --zallet-url <url>           Zallet JSON-RPC URL for --smoke-test / --schema-diff
  --zebra-cookie <path>        Zebra .cookie auth path for --smoke-test / --schema-diff
  --zallet-cookie <path>       Zallet .cookie auth path for --smoke-test / --schema-diff
  -o, --output <path>          Write report output to a file
  -h, --help                   Show this help message
  -v, --version                Show CLI version

Compare-Indexer Options:
  --legacy <host:port>         Legacy lightwalletd gRPC endpoint (fallback: LEGACY_LIGHTWALLETD_GRPC_TARGET)
  --zaino, --target <host:port> Target Zaino gRPC endpoint (fallback: ZAINO_GRPC_TARGET or 127.0.0.1:8137)
  --height <uint>              Explicit block height for GetBlock & GetTreeState parity checks
  --max-lag <uint>             Max allowed tip height delta before warning (default: 2)
  --timeout-ms <uint>          Per-RPC gRPC deadline in milliseconds (default: 3500)
  --legacy-tls                 Use TLS credentials for legacy lightwalletd gRPC probe
  --zaino-tls, --target-tls    Use TLS credentials for target Zaino gRPC probe
  --strict                     Exit 1 when target verdict is lagging (in addition to diverged/unreachable)
  --format <md|json>           Output format (default: md)
  -o, --output <path>          Write parity report to a file
`;

function toPosixRelative(baseDir: string, filePath: string): string {
  const rel = path.relative(baseDir, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return path.basename(filePath);
  }
  return rel.split(path.sep).join("/");
}

function parseCheckArgs(
  args: readonly string[],
): { ok: true; value: ParsedCheckArgs } | { ok: false; error: string } {
  const parsed: ParsedCheckArgs = {
    format: "md",
    failOn: "removed",
    strict: false,
    smokeTest: false,
    schemaDiff: false,
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;

    if (raw === "-h" || raw === "--help") {
      parsed.help = true;
      continue;
    }

    if (raw === "--fail-on-deprecated") {
      parsed.failOn = "deprecated";
      continue;
    }

    if (raw === "--strict") {
      parsed.strict = true;
      continue;
    }

    if (raw === "--smoke-test") {
      parsed.smokeTest = true;
      continue;
    }

    if (raw === "--schema-diff") {
      parsed.schemaDiff = true;
      continue;
    }

    if (raw === "-" || !raw.startsWith("-")) {
      if (parsed.targetPath !== undefined) {
        return { ok: false, error: `Unexpected extra argument "${raw}".\n${CHECK_USAGE}` };
      }
      parsed.targetPath = raw;
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    const readValue = (): string | null => {
      if (inlineVal !== undefined) {
        return inlineVal.length > 0 ? inlineVal : null;
      }
      if (i + 1 >= args.length) return null;
      i += 1;
      return args[i]!;
    };

    switch (flag) {
      case "--format": {
        const val = readValue();
        if (!val || !VALID_FORMATS.has(val as OutputFormat)) {
          return {
            ok: false,
            error: `Invalid --format "${val ?? ""}". Expected one of: md, json, sarif.`,
          };
        }
        parsed.format = val as OutputFormat;
        break;
      }
      case "--fail-on": {
        const val = readValue();
        if (!val || !VALID_FAIL_ON.has(val as FailOnPolicy)) {
          return {
            ok: false,
            error: `Invalid --fail-on "${val ?? ""}". Expected one of: removed, changed, deprecated, all, none.`,
          };
        }
        parsed.failOn = val as FailOnPolicy;
        break;
      }
      case "--zebra-url": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --zebra-url." };
        parsed.zebraUrl = val;
        break;
      }
      case "--zaino-target": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --zaino-target." };
        parsed.zainoTarget = val;
        break;
      }
      case "--zallet-url": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --zallet-url." };
        parsed.zalletUrl = val;
        break;
      }
      case "--zebra-cookie": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --zebra-cookie." };
        parsed.zebraCookie = val;
        break;
      }
      case "--zallet-cookie": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --zallet-cookie." };
        parsed.zalletCookie = val;
        break;
      }
      case "-o":
      case "--output": {
        const val = readValue();
        if (val === null) return { ok: false, error: `Missing value for ${flag}.` };
        parsed.outputPath = val;
        break;
      }
      default:
        return { ok: false, error: `Unknown option "${flag}".\n${CHECK_USAGE}` };
    }
  }

  return { ok: true, value: parsed };
}

async function isBinaryFile(filePath: string, sizeBytes: number): Promise<boolean> {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  if (sizeBytes === 0) return false;

  const sampleSize = Math.min(sizeBytes, 1024);
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    await fh.close().catch(() => {});
  }
}

function formatFsErrorCode(err: unknown): string {
  if (
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.message : String(err);
}

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

async function collectFilesFromDir(
  rootDir: string,
  currentDir: string,
  out: FileAnalysisInput[],
  stderr?: (text: string) => void,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    const relDir = currentDir === rootDir ? "." : toPosixRelative(rootDir, currentDir);
    stderr?.(`Warning: skipping unreadable directory "${relDir}" (${formatFsErrorCode(err)})\n`);
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    const relPath = toPosixRelative(rootDir, fullPath);

    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      await collectFilesFromDir(rootDir, fullPath, out, stderr);
      continue;
    }

    if (!entry.isFile()) continue;

    let st: Stats;
    try {
      st = await stat(fullPath);
    } catch (err) {
      stderr?.(`Warning: skipping inaccessible file "${relPath}" (${formatFsErrorCode(err)})\n`);
      continue;
    }

    if (!st.isFile()) continue;
    if (st.size > MAX_SCAN_FILE_BYTES) continue;

    let binary: boolean;
    try {
      binary = await isBinaryFile(fullPath, st.size);
    } catch (err) {
      stderr?.(`Warning: skipping unreadable file "${relPath}" (${formatFsErrorCode(err)})\n`);
      continue;
    }
    if (binary) continue;

    let sourceText: string;
    try {
      sourceText = await readFile(fullPath, "utf8");
    } catch (err) {
      stderr?.(`Warning: skipping unreadable file "${relPath}" (${formatFsErrorCode(err)})\n`);
      continue;
    }

    out.push({
      filePath: relPath,
      sourceText,
    });
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function mapConnectivityToSmokeStatus(connectivity: string): SmokeCheckStatus {
  if (connectivity === "not_configured") return "not_configured";
  if (connectivity === "degraded") return "degraded";
  if (connectivity === "online" || connectivity === "syncing") return "ok";
  return "offline";
}

function isAllowlistedReadOnlyMethod(method: string): boolean {
  return (
    (READ_ONLY_ZEBRA_METHODS as readonly string[]).includes(method) ||
    (READ_ONLY_ZAINO_METHODS as readonly string[]).includes(method) ||
    (READ_ONLY_ZAINO_RPC_METHODS as readonly string[]).includes(method) ||
    (READ_ONLY_ZALLET_METHODS as readonly string[]).includes(method)
  );
}

async function runCliSmokeTest(
  parsed: ParsedCheckArgs,
  findings: readonly MigrationFinding[],
): Promise<SmokeTestReport> {
  // Hard invariant: validate every probe method against READ_ONLY_* allowlists before any I/O.
  assertReadOnlyMethod("getblockchaininfo", READ_ONLY_ZEBRA_METHODS, "Zebra");
  assertReadOnlyMethod("GetLightdInfo", READ_ONLY_ZAINO_METHODS, "Zaino");
  assertReadOnlyMethod("getwalletstatus", READ_ONLY_ZALLET_METHODS, "Zallet");

  const zebraUrl = (parsed.zebraUrl ?? process.env.ZEBRA_RPC_URL ?? "").trim();
  const zainoTarget = (parsed.zainoTarget ?? process.env.ZAINO_GRPC_TARGET ?? "").trim();
  const zainoRpcUrl =
    process.env.ZAINO_RPC_URL?.trim() || process.env.ZAINO_JSON_RPC_URL?.trim() || "";
  const zalletUrl = (parsed.zalletUrl ?? process.env.ZALLET_RPC_URL ?? "").trim();
  const zebraCookie = (parsed.zebraCookie ?? process.env.ZEBRA_COOKIE_PATH ?? "").trim();
  const zalletCookie = (parsed.zalletCookie ?? process.env.ZALLET_COOKIE_PATH ?? "").trim();

  const zebra = new ZebraRpcClient({
    rpcUrl: zebraUrl,
    cookiePath: zebraCookie || undefined,
    rpcUser: process.env.ZEBRA_RPC_USER ?? "",
    rpcPassword: process.env.ZEBRA_RPC_PASSWORD ?? "",
    timeoutMs: 2500,
  });
  const zaino = new ZainoGrpcClient({
    grpcTarget: zainoTarget,
    ...(zainoRpcUrl ? { rpcUrl: zainoRpcUrl } : {}),
    useTls: process.env.ZAINO_USE_TLS === "true",
    timeoutMs: 2500,
  });
  const zallet = new ZalletRpcClient({
    rpcUrl: zalletUrl,
    cookiePath: zalletCookie || undefined,
    rpcUser: process.env.ZALLET_RPC_USER ?? "",
    rpcPassword: process.env.ZALLET_RPC_PASSWORD ?? "",
    timeoutMs: 2500,
  });

  const skippedNonReadOnlyMethods = Array.from(
    new Set(
      findings.map((f) => f.rule.legacyMethod).filter((m) => !isAllowlistedReadOnlyMethod(m)),
    ),
  );

  try {
    const [zebraRes, zainoRes, zalletRes] = await Promise.all([
      zebra.pollStatus(),
      zaino.pollStatus(),
      zallet.pollStatus(),
    ]);

    const checks: SmokeTestCheck[] = [
      {
        service: "zebra",
        method: "getblockchaininfo",
        status: mapConnectivityToSmokeStatus(zebraRes.connectivity),
        latencyMs: zebraRes.rpcLatencyMs,
        ...(zebraRes.errorMessage ? { errorMessage: zebraRes.errorMessage } : {}),
      },
      {
        service: "zaino",
        method: "GetLightdInfo",
        status: mapConnectivityToSmokeStatus(zainoRes.connectivity),
        latencyMs: zainoRes.grpcLatencyMs,
        ...(zainoRes.errorMessage ? { errorMessage: zainoRes.errorMessage } : {}),
      },
      {
        service: "zallet",
        method: "getwalletstatus",
        status: mapConnectivityToSmokeStatus(zalletRes.connectivity),
        latencyMs: zalletRes.rpcLatencyMs,
        ...(zalletRes.errorMessage ? { errorMessage: zalletRes.errorMessage } : {}),
      },
    ];

    const anyConfigured = Boolean(zebraUrl || zainoTarget || zalletUrl);
    const anyFailed = checks.some((c) => c.status === "offline" || c.status === "degraded");

    return {
      pinnedTargets: false,
      readOnlyEnforced: true,
      ok: anyConfigured && !anyFailed,
      checks,
      skippedNonReadOnlyMethods,
    };
  } finally {
    try {
      zaino.close();
    } catch {
      // Ignore already-closed channel during smoke-test cleanup
    }
  }
}

function formatCliSarif(
  report: MigrationAuditReport,
  fallbackUri: string,
): Record<string, unknown> {
  return buildSarifReport(report, fallbackUri, {
    toolVersion: CLI_VERSION,
    catalog: RPC_MIGRATION_CATALOG,
  });
}

function formatSmokeTestMarkdown(smokeTest: SmokeTestReport): string {
  const lines = [
    "",
    "## Z3 Read-Only Smoke Test",
    "",
    `- Read-only allowlist enforced: **${smokeTest.readOnlyEnforced}**`,
    `- Result: **${smokeTest.ok ? "PASS" : "FAIL"}**`,
    "",
    "| Service | Method | Status | Latency (ms) |",
    "| :--- | :--- | :--- | :--- |",
    ...smokeTest.checks.map(
      (c) => `| \`${c.service}\` | \`${c.method}\` | \`${c.status}\` | ${c.latencyMs ?? "-"} |`,
    ),
  ];
  return lines.join("\n");
}

async function runCliSchemaDiff(
  parsed: ParsedCheckArgs,
): Promise<{ result: SchemaDiffResult; ok: boolean }> {
  const zebraUrl = (parsed.zebraUrl ?? process.env.ZEBRA_RPC_URL ?? "").trim();
  const zalletUrl = (parsed.zalletUrl ?? process.env.ZALLET_RPC_URL ?? "").trim();
  const zebraCookie = (parsed.zebraCookie ?? process.env.ZEBRA_COOKIE_PATH ?? "").trim();
  const zalletCookie = (parsed.zalletCookie ?? process.env.ZALLET_COOKIE_PATH ?? "").trim();

  const zebra = new ZebraRpcClient({
    rpcUrl: zebraUrl,
    cookiePath: zebraCookie || undefined,
    rpcUser: process.env.ZEBRA_RPC_USER ?? "",
    rpcPassword: process.env.ZEBRA_RPC_PASSWORD ?? "",
    timeoutMs: 3000,
  });
  const zallet = new ZalletRpcClient({
    rpcUrl: zalletUrl,
    cookiePath: zalletCookie || undefined,
    rpcUser: process.env.ZALLET_RPC_USER ?? "",
    rpcPassword: process.env.ZALLET_RPC_PASSWORD ?? "",
    timeoutMs: 3000,
  });

  const result = await runPinnedSchemaDiff({
    smokeTestClients: { zebra, zallet },
    target: "all",
  });

  const anyConfigured = Boolean(zebraUrl || zalletUrl);
  const anyHardFailed = result.nodes.some((n) => n.status === "offline" || n.status === "degraded");
  return {
    result,
    ok: anyConfigured && !anyHardFailed,
  };
}

function formatSchemaDiffMarkdown(schemaDiff: SchemaDiffResult): string {
  const sections: string[] = [
    "# Z3 Live OpenRPC Schema Diff (`rpc.discover`)",
    "",
    "| Service | Status | Latency (ms) | Details |",
    "| :--- | :--- | :--- | :--- |",
    ...schemaDiff.nodes.map((node) => {
      const detail = node.report
        ? `${node.report.liveMethodCount} live (${node.report.counts.matched} matched, ${node.report.counts.planned_now_live} planned->live, ${node.report.counts.undocumented_live} undocumented, ${node.report.counts.missing_on_live} missing)`
        : (node.errorMessage ?? "-");
      return `| \`${node.service}\` | \`${node.status}\` | ${node.latencyMs ?? "-"} | ${detail.replace(/\|/g, "\\|")} |`;
    }),
  ];

  for (const node of schemaDiff.nodes) {
    if (node.report) {
      sections.push("", formatOpenRpcDiffMarkdown(node.report));
    }
  }
  return sections.join("\n");
}

function shouldFailAudit(
  report: MigrationAuditReport,
  failOn: FailOnPolicy,
  strict: boolean,
): boolean {
  const { countsByStatus, findings, hazardCount = 0, totalFindings } = report;

  if (strict) {
    return (
      countsByStatus.removed > 0 ||
      countsByStatus.changed_behavior > 0 ||
      countsByStatus.moved_zallet > 0 ||
      countsByStatus.moved_zaino > 0 ||
      hazardCount > 0 ||
      findings.some((f) => (f.rule.partialWarnings?.length ?? 0) > 0)
    );
  }

  switch (failOn) {
    case "none":
      return false;
    case "removed":
      return countsByStatus.removed > 0;
    case "changed":
      return countsByStatus.removed > 0 || countsByStatus.changed_behavior > 0 || hazardCount > 0;
    case "deprecated":
      return (
        countsByStatus.removed > 0 ||
        countsByStatus.changed_behavior > 0 ||
        countsByStatus.moved_zallet > 0 ||
        countsByStatus.moved_zaino > 0 ||
        hazardCount > 0
      );
    case "all":
      return totalFindings > 0;
  }
}

interface ParsedCompareIndexerArgs {
  legacyTarget?: string;
  zainoTarget?: string;
  checkHeight?: number;
  maxAllowedLagBlocks?: number;
  timeoutMs?: number;
  legacyUseTls: boolean;
  zainoUseTls: boolean;
  strict: boolean;
  format: "md" | "json";
  outputPath?: string;
  help: boolean;
}

function parseNonNegativeUint(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseCompareIndexerArgs(
  args: readonly string[],
): { ok: true; value: ParsedCompareIndexerArgs } | { ok: false; error: string } {
  const parsed: ParsedCompareIndexerArgs = {
    legacyUseTls: false,
    zainoUseTls: false,
    strict: false,
    format: "md",
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (raw === "-h" || raw === "--help") {
      parsed.help = true;
      continue;
    }
    if (raw === "--legacy-tls") {
      parsed.legacyUseTls = true;
      continue;
    }
    if (raw === "--zaino-tls" || raw === "--target-tls") {
      parsed.zainoUseTls = true;
      continue;
    }
    if (raw === "--strict") {
      parsed.strict = true;
      continue;
    }
    if (!raw.startsWith("-")) {
      return {
        ok: false,
        error: `Unexpected positional argument "${raw}".\n${COMPARE_INDEXER_USAGE}`,
      };
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    const readValue = (): string | null => {
      if (inlineVal !== undefined) {
        return inlineVal.length > 0 ? inlineVal : null;
      }
      if (i + 1 >= args.length) return null;
      i += 1;
      return args[i]!;
    };

    switch (flag) {
      case "--legacy": {
        const val = readValue();
        if (val === null) return { ok: false, error: "Missing value for --legacy." };
        parsed.legacyTarget = val;
        break;
      }
      case "--zaino":
      case "--target": {
        const val = readValue();
        if (val === null) return { ok: false, error: `Missing value for ${flag}.` };
        parsed.zainoTarget = val;
        break;
      }
      case "--height": {
        const val = parseNonNegativeUint(readValue());
        if (val === null) {
          return { ok: false, error: "Invalid --height; expected a non-negative integer." };
        }
        parsed.checkHeight = val;
        break;
      }
      case "--max-lag": {
        const val = parseNonNegativeUint(readValue());
        if (val === null) {
          return { ok: false, error: "Invalid --max-lag; expected a non-negative integer." };
        }
        parsed.maxAllowedLagBlocks = val;
        break;
      }
      case "--timeout-ms": {
        const val = parseNonNegativeUint(readValue());
        if (val === null || val <= 0) {
          return { ok: false, error: "Invalid --timeout-ms; expected a positive integer." };
        }
        parsed.timeoutMs = val;
        break;
      }
      case "--format": {
        const val = readValue();
        if (val !== "md" && val !== "json") {
          return {
            ok: false,
            error: `Invalid --format "${val ?? ""}" for compare-indexer. Expected: md or json.`,
          };
        }
        parsed.format = val;
        break;
      }
      case "-o":
      case "--output": {
        const val = readValue();
        if (val === null) return { ok: false, error: `Missing value for ${flag}.` };
        parsed.outputPath = val;
        break;
      }
      default:
        return { ok: false, error: `Unknown option "${flag}".\n${COMPARE_INDEXER_USAGE}` };
    }
  }

  return { ok: true, value: parsed };
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  const [command = "serve", ...rest] = argv;

  if (command === "--help" || command === "-h" || command === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (command === "--version" || command === "-v" || command === "version") {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }

  if (command === "serve") {
    if (rest.includes("-h") || rest.includes("--help")) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (rest.length > 0) {
      io.stderr(
        `Unknown arguments for "serve": ${rest.join(" ")}.\nCommands: serve | check <file-or-dir|-> | compare-indexer\n`,
      );
      return 2;
    }
    startCockpitServer();
    return 0;
  }

  if (command === "compare-indexer") {
    const cmpParsed = parseCompareIndexerArgs(rest);
    if (!cmpParsed.ok) {
      io.stderr(`${cmpParsed.error}\n`);
      return 2;
    }
    const cmpOpts = cmpParsed.value;
    if (cmpOpts.help) {
      io.stdout(`${COMPARE_INDEXER_USAGE}\n`);
      return 0;
    }

    const legacyTarget = (
      cmpOpts.legacyTarget ??
      process.env.LEGACY_LIGHTWALLETD_GRPC_TARGET ??
      ""
    ).trim();
    const zainoTarget = (
      cmpOpts.zainoTarget ??
      process.env.ZAINO_GRPC_TARGET ??
      "127.0.0.1:8137"
    ).trim();
    const legacyUseTls = cmpOpts.legacyUseTls || process.env.LEGACY_LIGHTWALLETD_USE_TLS === "true";
    const zainoUseTls = cmpOpts.zainoUseTls || process.env.ZAINO_USE_TLS === "true";

    const parityReport = await runCliIndexerComparison({
      legacyTarget,
      zainoTarget,
      checkHeight: cmpOpts.checkHeight,
      maxAllowedLagBlocks: cmpOpts.maxAllowedLagBlocks,
      timeoutMs: cmpOpts.timeoutMs,
      legacyUseTls,
      zainoUseTls,
    });

    const formatted =
      cmpOpts.format === "json"
        ? formatIndexerParityJson(parityReport)
        : formatIndexerParityMarkdown(parityReport);

    if (cmpOpts.outputPath) {
      try {
        await writeFile(cmpOpts.outputPath, formatted, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        io.stderr(`Cannot write output file "${cmpOpts.outputPath}": ${msg}\n`);
        return 2;
      }
    }

    io.stdout(formatted);
    if (parityReport.verdict === "ready") return 0;
    if (parityReport.verdict === "lagging" && !cmpOpts.strict) return 0;
    return 1;
  }

  if (command !== "check") {
    io.stderr(
      `Unknown command "${command}".\nCommands: serve | check <file-or-dir|-> | compare-indexer\n`,
    );
    return 2;
  }

  const parsedResult = parseCheckArgs(rest);
  if (!parsedResult.ok) {
    io.stderr(`${parsedResult.error}\n`);
    return 2;
  }

  const parsed = parsedResult.value;
  if (parsed.help) {
    io.stdout(`${CHECK_USAGE}\n`);
    return 0;
  }

  if (!parsed.targetPath && !parsed.schemaDiff) {
    io.stderr(`${CHECK_USAGE}\n`);
    return 2;
  }

  if (!parsed.targetPath) {
    if (parsed.format === "sarif") {
      io.stderr("Standalone --schema-diff supports --format md or --format json.\n");
      return 2;
    }
    const { result, ok } = await runCliSchemaDiff(parsed);
    const standaloneOut =
      parsed.format === "json"
        ? `${JSON.stringify(result, null, 2)}\n`
        : `${formatSchemaDiffMarkdown(result)}\n`;
    if (parsed.outputPath) {
      try {
        await writeFile(parsed.outputPath, standaloneOut, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        io.stderr(`Cannot write output file "${parsed.outputPath}": ${msg}\n`);
        return 2;
      }
    }
    io.stdout(standaloneOut);
    return ok ? 0 : 1;
  }

  const analyzer = new MigrationAnalyzer();
  let report: MigrationAuditReport;
  let perFileSummary: Array<{
    filePath: string;
    scannedLines: number;
    totalFindings: number;
    countsByStatus: Record<MigrationRuleStatus, number>;
  }> = [];
  let fallbackUri = "stdin";

  if (parsed.targetPath === "-") {
    const stdinText = io.readStdin ? await io.readStdin() : await readAllStdin();
    report = analyzer.analyzeLegacyInput(stdinText, { filePath: "stdin" });
    perFileSummary = [
      {
        filePath: "stdin",
        scannedLines: report.scannedLines,
        totalFindings: report.totalFindings,
        countsByStatus: report.countsByStatus,
      },
    ];
  } else {
    let targetStat: Stats;
    try {
      targetStat = await stat(parsed.targetPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`Cannot access "${parsed.targetPath}": ${msg}\n`);
      return 2;
    }

    if (targetStat.isDirectory()) {
      const files: FileAnalysisInput[] = [];
      await collectFilesFromDir(parsed.targetPath, parsed.targetPath, files, io.stderr);
      report = analyzer.analyzeFiles(files);
      if (parsed.format === "json") {
        const countsByFile = new Map<
          string,
          { totalFindings: number; countsByStatus: Record<MigrationRuleStatus, number> }
        >();
        for (const file of files) {
          countsByFile.set(file.filePath, {
            totalFindings: 0,
            countsByStatus: {
              supported_zebra: 0,
              moved_zallet: 0,
              moved_zaino: 0,
              changed_behavior: 0,
              removed: 0,
            },
          });
        }
        for (const finding of report.findings) {
          const entry = finding.filePath ? countsByFile.get(finding.filePath) : undefined;
          if (entry) {
            entry.totalFindings += 1;
            entry.countsByStatus[finding.rule.status] += 1;
          }
        }
        perFileSummary = files.map((file) => {
          const counts = countsByFile.get(file.filePath)!;
          return {
            filePath: file.filePath,
            scannedLines: countLines(file.sourceText),
            totalFindings: counts.totalFindings,
            countsByStatus: counts.countsByStatus,
          };
        });
      }
      fallbackUri = ".";
    } else if (targetStat.isFile()) {
      const rel = toPosixRelative(process.cwd(), path.resolve(parsed.targetPath));
      fallbackUri = rel;
      let sourceText: string;
      try {
        sourceText = await readFile(parsed.targetPath, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        io.stderr(`Cannot read "${parsed.targetPath}": ${msg}\n`);
        return 2;
      }
      report = analyzer.analyzeLegacyInput(sourceText, { filePath: rel });
      perFileSummary = [
        {
          filePath: rel,
          scannedLines: report.scannedLines,
          totalFindings: report.totalFindings,
          countsByStatus: report.countsByStatus,
        },
      ];
    } else {
      io.stderr(`Target "${parsed.targetPath}" is neither a file nor a directory.\n`);
      return 2;
    }
  }

  let smokeTest: SmokeTestReport | undefined;
  if (parsed.smokeTest) {
    smokeTest = await runCliSmokeTest(parsed, report.findings);
  }

  let schemaDiffRun: { result: SchemaDiffResult; ok: boolean } | undefined;
  if (parsed.schemaDiff) {
    schemaDiffRun = await runCliSchemaDiff(parsed);
  }

  let renderedOutput: string;
  if (parsed.format === "md") {
    const extraMd = [
      ...(smokeTest ? [formatSmokeTestMarkdown(smokeTest)] : []),
      ...(schemaDiffRun ? ["", formatSchemaDiffMarkdown(schemaDiffRun.result)] : []),
    ].join("\n");
    renderedOutput = extraMd
      ? `${report.markdownSummary}${extraMd}\n`
      : `${report.markdownSummary}\n`;
  } else if (parsed.format === "json") {
    renderedOutput = `${JSON.stringify(
      {
        ...report,
        files: perFileSummary,
        ...(smokeTest ? { smokeTest } : {}),
        ...(schemaDiffRun ? { schemaDiff: schemaDiffRun.result } : {}),
      },
      null,
      2,
    )}\n`;
  } else {
    renderedOutput = `${JSON.stringify(formatCliSarif(report, fallbackUri), null, 2)}\n`;
  }

  if (parsed.outputPath) {
    try {
      await writeFile(parsed.outputPath, renderedOutput, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`Cannot write output file "${parsed.outputPath}": ${msg}\n`);
      return 2;
    }
  }
  io.stdout(renderedOutput);

  const auditFailed = shouldFailAudit(report, parsed.failOn, parsed.strict);
  const smokeFailed = smokeTest !== undefined && !smokeTest.ok;
  const schemaDiffFailed = schemaDiffRun !== undefined && !schemaDiffRun.ok;
  return auditFailed || smokeFailed || schemaDiffFailed ? 1 : 0;
}

function isCliEntrypoint(): boolean {
  if (import.meta.url === "file:///bundled-server.js") {
    return true;
  }
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const resolvedUrl = pathToFileURL(path.resolve(arg1)).href;
    if (resolvedUrl === import.meta.url) return true;
    const realUrl = pathToFileURL(realpathSync(arg1)).href;
    return realUrl === import.meta.url;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  void runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal CLI error: ${msg}\n`);
      process.exitCode = 2;
    });
}
