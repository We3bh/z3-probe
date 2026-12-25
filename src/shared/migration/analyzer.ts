import {
  LEGACY_SCAN_RULES,
  RPC_MIGRATION_CATALOG,
  Z3_FULL_CATALOG,
  Z3_MIGRATION_SCAN_RULES,
  type Z3CatalogEntry,
} from "../catalog/z3RpcCatalog.ts";
import type {
  MigrationAuditReport,
  MigrationCatalogResponse,
  MigrationFinding,
  MigrationRuleStatus,
  MigrationSourceLanguage,
  ParameterHazard,
  RpcMigrationRule,
} from "../contracts.ts";
import {
  type EnrichedMigrationFinding,
  formatRichMigrationMarkdown,
  type PerFileMigrationSummary,
} from "./formatters.ts";

export interface AnalyzeOptions {
  fileName?: string;
  filePath?: string;
  language?: MigrationSourceLanguage;
  includeNewZ3Rules?: boolean;
}

export interface FileAnalysisInput {
  filePath: string;
  sourceText: string;
  language?: MigrationSourceLanguage;
}

export interface MigrationCatalogSummary extends MigrationCatalogResponse {
  catalogTotal: number;
  countsByOwner: Record<string, number>;
  countsByZcashdCompat: Record<string, number>;
}

const NEW_Z3_ENTRY_KINDS = new Set(["new_zebra_rpc", "new_zallet_rpc", "zebra_new", "zallet_new"]);

const AMBIGUOUS_GENERIC_RPCS = new Set(["stop", "help", "ping", "generate"]);
const HAZARD_METHODS = new Set([
  "getblock",
  "getrawtransaction",
  "sendrawtransaction",
  "z_shieldcoinbase",
  "z_sendmany",
  "z_mergetoaddress",
  "z_gettotalbalance",
]);

const CLI_PREFIX_RE = /\b(?:zcash-cli|bitcoin-cli|zallet-cli|zallet\s+rpc)\b/g;
const REST_PATH_RE = /\/rest\/[a-z0-9/_.-]*/gi;
const CONF_REST_RE = /(?:^|[\s"'`(=])(rest\s*=\s*(?:1|true)|-rest)(?=$|[\s"'`=]|=1|=true)/gi;
const SHELL_REST_FLAG_RE = /(?:^|[\s"'`(=])(-rest)(?=$|[\s"'`=]|=1|=true)/gi;

const RUST_CHAR_LITERAL_RE =
  /^'(?:[^'\\\r\n]|\\(?:['"\\nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}))'/u;
const RUST_LIFETIME_PREFIX_RE = /^'[a-zA-Z_][a-zA-Z0-9_]*(?=$|[^'a-zA-Z0-9_])/;
const C_PREPROCESSOR_RE =
  /^#(?:include|define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b/;
const RUST_RAW_PREFIX_RE = /^[bc]?r#*$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PROSE_CMD_EXEMPT_RE = /\b(?:zcash-cli|bitcoin-cli|zallet-cli|curl)\b/;
const WORD_SCAN_RE = /[a-zA-Z0-9_-]+/g;
const WORD_SCAN_4_RE = /[a-zA-Z0-9_-]{4,}/g;
const SIMPLE_WORD_RE = /^[a-zA-Z0-9_]+$/;

function isWs(ch: string): boolean {
  const c = ch.charCodeAt(0);
  if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) {
    return true;
  }
  if (c < 128) return false;
  return /\s/.test(ch);
}

function isTokenDelim(ch: string): boolean {
  return isWs(ch) || "\"'`()[]{},;<>".includes(ch);
}

type CompiledMatcher =
  | {
      rule: RpcMigrationRule;
      canonicalKey: string;
      method: string;
      methodLower: string;
      searchKey: string;
      searchKeyLower: string;
      caseInsensitive: boolean;
      kind: "rest";
    }
  | {
      rule: RpcMigrationRule;
      canonicalKey: string;
      method: string;
      methodLower: string;
      searchKey: string;
      searchKeyLower: string;
      caseInsensitive: boolean;
      kind: "notify";
      bareName: string;
      flagRe: RegExp;
      confRe: RegExp;
    }
  | {
      rule: RpcMigrationRule;
      canonicalKey: string;
      method: string;
      methodLower: string;
      searchKey: string;
      searchKeyLower: string;
      caseInsensitive: boolean;
      kind: "zmq";
      zmqRe: RegExp;
    }
  | {
      rule: RpcMigrationRule;
      canonicalKey: string;
      method: string;
      methodLower: string;
      searchKey: string;
      searchKeyLower: string;
      caseInsensitive: boolean;
      kind: "ambiguous";
      cliMethodRe: RegExp;
      contextPatterns: readonly RegExp[];
    }
  | {
      rule: RpcMigrationRule;
      canonicalKey: string;
      method: string;
      methodLower: string;
      searchKey: string;
      searchKeyLower: string;
      caseInsensitive: boolean;
      kind: "standard";
      boundaryRe: RegExp;
    };

interface LineMatch {
  column: number; // 1-based
  startIdx: number; // 0-based
  endIdx: number; // 0-based exclusive
  snippet: string;
}

interface LineProseInterval {
  start: number;
  end: number;
  trimmedLen: number;
}

interface LineScanCache {
  lastSq?: number;
  proseIntervals?: readonly LineProseInterval[];
  prefixIdx?: number;
  prefixQuote?: "'" | '"' | "`" | null;
  prefixDepth?: number;
}

interface EnclosingLineInfo {
  delta: number;
  hasTerminatingSemicolon: boolean;
  deltaAfterLastSemicolon: number;
}

interface QuickFilter {
  minSearchKeyLen: number;
  quickRe: RegExp | null;
}

interface CompiledRuleSet {
  compiled: readonly CompiledMatcher[];
  filter: QuickFilter;
  wordIndex: ReadonlyMap<string, readonly number[]>;
  alwaysIndices: readonly number[];
  hasCaseInsensitive: boolean;
}

function emptyStatusCounts(): Record<MigrationRuleStatus, number> {
  return {
    supported_zebra: 0,
    moved_zallet: 0,
    moved_zaino: 0,
    changed_behavior: 0,
    removed: 0,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectLanguage(
  sourceText: string,
  filePathOrName?: string,
  override?: MigrationSourceLanguage,
): MigrationSourceLanguage {
  if (override) return override;

  if (filePathOrName) {
    const lower = filePathOrName.toLowerCase();
    if (/\.(sh|bash|zsh)$/.test(lower)) return "shell";
    if (/\.(ts|tsx|mts|cts)$/.test(lower)) return "typescript";
    if (/\.(js|jsx|mjs|cjs)$/.test(lower)) return "javascript";
    if (/\.py$/.test(lower)) return "python";
    if (/\.go$/.test(lower)) return "go";
    if (/\.rs$/.test(lower)) return "rust";
    if (/\.(conf|ini|toml|env)$/.test(lower)) return "conf";
    if (/\.json$/.test(lower)) return "jsonrpc";
  }

  if (/\bcurl\b/.test(sourceText)) return "curl";
  if (/\b(?:zcash-cli|bitcoin-cli|zallet-cli)\b/.test(sourceText)) return "shell";
  if (
    /^[ \t]*(?:zmqpub\w+|blocknotify|walletnotify|txexpirynotify|alertnotify)[ \t]*=/m.test(
      sourceText,
    )
  ) {
    return "conf";
  }
  if (/^[ \t]*\{\s*"jsonrpc"[ \t]*:/m.test(sourceText)) return "jsonrpc";
  if (
    /\bfn\s+[a-zA-Z_]\w*\s*[<(]|\blet\s+mut\b|json!\s*\(|\b(?:impl|struct|enum|trait|for)(?:\s+[A-Za-z_]\w*)?\s*<\s*'[a-zA-Z_]\w*|&'[a-zA-Z_]\w*(?!')|<\s*'[a-zA-Z_]\w*\s*[,:>+]/.test(
      sourceText,
    )
  ) {
    return "rust";
  }
  if (/\bfunc\s+\w+|\bpackage\s+\w+/.test(sourceText)) return "go";
  if (/\bdef\s+\w+|\bimport\s+json\b/.test(sourceText)) return "python";
  if (/\binterface\s+\w+|:\s*Promise</.test(sourceText)) return "typescript";
  if (/\b(?:const|let|async\s+function)\b/.test(sourceText)) return "javascript";
  if (/^[ \t]*rest[ \t]*=/m.test(sourceText)) return "conf";
  return "unknown";
}

function findLastUnescapedSingleQuote(line: string): number {
  let last = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "'") {
      last = i;
    }
  }
  return last;
}

function isSingleQuoteOpening(
  line: string,
  startIndex: number,
  language: MigrationSourceLanguage | undefined,
  lastSq: number,
): boolean {
  if (language === "rust") {
    return RUST_CHAR_LITERAL_RE.test(line.slice(startIndex, startIndex + 16));
  }
  const prev = startIndex > 0 ? line[startIndex - 1]! : "";
  if (prev === "<" || prev === "&") {
    const window = line.slice(startIndex, startIndex + 64);
    const m = window.match(RUST_LIFETIME_PREFIX_RE);
    if (m) {
      const after = line[startIndex + m[0].length] ?? "";
      if (prev === "<" && /[,:>+]/.test(after)) return false;
      if (prev === "&" && (after === "" || /[\s,:>)\]]/.test(after))) return false;
    }
  }
  return startIndex < lastSq;
}

function hasHexColorPrefix(line: string, hashIdx: number): boolean {
  let k = hashIdx - 1;
  while (k >= 0 && isWs(line[k]!)) k -= 1;
  if (k < 0) return false;
  const ch = line[k];
  return ch === "=" || ch === ":" || ch === "," || ch === "(";
}

function isHexDigitCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isHexColorAt(line: string, hashIdx: number): boolean {
  let j = hashIdx + 1;
  const limit = Math.min(line.length, hashIdx + 10);
  while (j < limit && isHexDigitCode(line.charCodeAt(j))) {
    j += 1;
  }
  const len = j - (hashIdx + 1);
  if (len !== 3 && len !== 4 && len !== 6 && len !== 8) {
    return false;
  }
  if (j === line.length) return true;
  const ch = line[j]!;
  return isWs(ch) || ch === ";" || ch === "," || ch === ")" || ch === "]" || ch === "}";
}

function isRustRawStart(
  line: string,
  i: number,
  tokenStart: number,
  prev: string,
  next: string,
): boolean {
  return (
    i > tokenStart &&
    (next === '"' || next === "#") &&
    (prev === "r" || prev === "#") &&
    RUST_RAW_PREFIX_RE.test(line.slice(tokenStart, Math.min(i, tokenStart + 16)))
  );
}

function isNonCommentHash(
  line: string,
  i: number,
  tokenStart: number,
  hasNonWhitespaceBefore: boolean,
  sawRustRawStart: boolean,
  lineHasScheme: boolean,
  language?: MigrationSourceLanguage,
): boolean {
  const prev = i > 0 ? line[i - 1]! : "";
  const next = i + 1 < line.length ? line[i + 1]! : "";

  if (language === "rust" && !(i === 0 && next === "!" && line[i + 2] === "/")) return true;
  if (next === "[" || (next === "!" && line[i + 2] === "[")) return true;
  if (isRustRawStart(line, i, tokenStart, prev, next)) return true;
  if (
    sawRustRawStart &&
    (prev === '"' || prev === "#") &&
    (".#;,)]".includes(next) || isWs(next))
  ) {
    return true;
  }
  if (prev === "$" || prev === "{" || prev === ".") return true;
  if (!hasNonWhitespaceBefore && C_PREPROCESSOR_RE.test(line.slice(i, i + 16))) return true;
  if (
    lineHasScheme &&
    i - tokenStart >= 4 &&
    URL_SCHEME_RE.test(line.slice(tokenStart, Math.min(i, tokenStart + 24)))
  ) {
    return true;
  }
  return hasHexColorPrefix(line, i) && isHexColorAt(line, i);
}

/**
 * Language-agnostic, quote-aware comment stripper preserving exact 1-based line
 * numbers and character column offsets for retained tokens.
 */
export function stripCommentsPreservingLines(
  sourceText: string,
  language?: MigrationSourceLanguage,
): string[] {
  const resolvedLang = language ?? detectLanguage(sourceText);
  const rawLines = sourceText.split(/\r?\n/);
  const cleanedLines: string[] = new Array(rawLines.length);
  let inBlockComment = false;
  let inDocstring: '"""' | "'''" | null = null;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const line = rawLines[lineIdx]!;
    if (
      !inBlockComment &&
      inDocstring === null &&
      !line.includes("/*") &&
      !line.includes("//") &&
      !line.includes("#") &&
      !line.includes("--") &&
      !line.includes('"""') &&
      !line.includes("'''")
    ) {
      cleanedLines[lineIdx] = line;
      continue;
    }

    let out = "";
    let copyStart = 0;
    let quoteChar: "'" | '"' | "`" | null = null;
    let i = 0;
    let tokenStart = 0;
    let hasNonWhitespaceBefore = false;
    let sawRustRawStart = false;
    const lastSq = line.includes("'") ? findLastUnescapedSingleQuote(line) : -1;
    const lineHasScheme = line.includes("://");

    const scanDelimClose = (delim: string): boolean => {
      const closeIdx = line.indexOf(delim, i);
      if (closeIdx === -1) {
        out += " ".repeat(line.length - i);
        i = line.length;
        return false;
      }
      out += " ".repeat(closeIdx + delim.length - i);
      i = closeIdx + delim.length;
      copyStart = i;
      tokenStart = i;
      return true;
    };

    while (i < line.length) {
      if (inDocstring !== null) {
        if (!scanDelimClose(inDocstring)) break;
        inDocstring = null;
        continue;
      }

      if (inBlockComment) {
        if (!scanDelimClose("*/")) break;
        inBlockComment = false;
        continue;
      }

      const ch = line[i]!;
      const next = i + 1 < line.length ? line[i + 1]! : "";

      if (quoteChar !== null) {
        if (ch === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (ch === quoteChar) {
          quoteChar = null;
          tokenStart = i + 1;
        }
        i += 1;
        continue;
      }

      // Standalone Python triple-quoted docstrings ("""...""" / '''...''')
      if (!hasNonWhitespaceBefore && (ch === '"' || ch === "'")) {
        const triple = line.slice(i, i + 3);
        if (triple === '"""' || triple === "'''") {
          if (i > copyStart) out += line.slice(copyStart, i);
          i += 3;
          out += "   ";
          if (scanDelimClose(triple)) continue;
          inDocstring = triple;
          copyStart = i;
          break;
        }
      }

      // Rust raw string literals (r#"..."#, br#"..."#, cr#"..."#) where inner " do not close the string
      if (
        (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
        (i === 0 || !/[a-zA-Z0-9_]/.test(line[i - 1]!))
      ) {
        const rPos = ch === "r" ? i : i + 1;
        let hashes = 0;
        while (rPos + 1 + hashes < line.length && line[rPos + 1 + hashes] === "#") {
          hashes += 1;
        }
        if (hashes > 0 && rPos + 1 + hashes < line.length && line[rPos + 1 + hashes] === '"') {
          const closeDelim = `"${"#".repeat(hashes)}`;
          const closeIdx = line.indexOf(closeDelim, rPos + 2 + hashes);
          if (closeIdx !== -1) {
            hasNonWhitespaceBefore = true;
            i = closeIdx + closeDelim.length;
            tokenStart = i;
            continue;
          }
        }
      }

      if (ch === '"' || ch === "`") {
        quoteChar = ch;
        hasNonWhitespaceBefore = true;
        tokenStart = i + 1;
        i += 1;
        continue;
      }

      if (ch === "'" && isSingleQuoteOpening(line, i, resolvedLang, lastSq)) {
        quoteChar = "'";
        hasNonWhitespaceBefore = true;
        tokenStart = i + 1;
        i += 1;
        continue;
      }

      if (ch === "/" && next === "*") {
        if (i > copyStart) {
          out += line.slice(copyStart, i);
        }
        inBlockComment = true;
        out += "  ";
        i += 2;
        copyStart = i;
        continue;
      }

      if (ch === "/" && next === "/") {
        const prev = i > 0 ? line[i - 1] : "";
        // Preserve URL schemes (http://, https://, tcp://, ws://)
        if (prev !== ":") {
          break;
        }
      }

      if (ch === "#") {
        if (
          !isNonCommentHash(
            line,
            i,
            tokenStart,
            hasNonWhitespaceBefore,
            sawRustRawStart,
            lineHasScheme,
            resolvedLang,
          )
        ) {
          break;
        }
        const prev = i > 0 ? line[i - 1]! : "";
        if (isRustRawStart(line, i, tokenStart, prev, next)) {
          sawRustRawStart = true;
        } else if (sawRustRawStart && (prev === '"' || prev === "#") && next !== "#") {
          sawRustRawStart = false;
        }
        hasNonWhitespaceBefore = true;
        i += 1;
        continue;
      }

      if (ch === "-" && next === "-") {
        const prevOk = i === 0 || isWs(line[i - 1]!);
        const after = i + 2 < line.length ? line[i + 2]! : "";
        const nextOk = i + 2 >= line.length || isWs(after) || after === "-";
        // Strip SQL/Ada `-- comment` while preserving CLI flags like `--zebra-url`
        if (prevOk && nextOk) {
          break;
        }
      }

      if (isTokenDelim(ch)) {
        tokenStart = i + 1;
        if (ch === ";" || ch === "," || ch === ")" || ch === "]" || isWs(ch)) {
          sawRustRawStart = false;
        }
      } else if (
        ch === "=" &&
        (!lineHasScheme ||
          !URL_SCHEME_RE.test(line.slice(tokenStart, Math.min(i, tokenStart + 24))))
      ) {
        tokenStart = i + 1;
      }
      if (!isWs(ch)) {
        hasNonWhitespaceBefore = true;
      }
      i += 1;
    }

    if (!inBlockComment && inDocstring === null && i > copyStart) {
      out += copyStart === 0 ? line.slice(0, i) : line.slice(copyStart, i);
    }

    cleanedLines[lineIdx] = out;
  }

  return cleanedLines;
}

function overlapsConsumedSpan(
  startIdx: number,
  endIdx: number,
  consumed: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (consumed.length === 0) return false;
  let lo = 0;
  let hi = consumed.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [s, e] = consumed[mid]!;
    if (endIdx <= s) {
      hi = mid - 1;
    } else if (startIdx >= e) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function insertConsumedSpan(
  consumed: Array<[number, number]>,
  startIdx: number,
  endIdx: number,
): void {
  let lo = 0;
  let hi = consumed.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (consumed[mid]![0] < startIdx) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  consumed.splice(lo, 0, [startIdx, endIdx]);
}

function getLineLastSq(line: string, cache?: LineScanCache): number {
  if (cache && cache.lastSq !== undefined) return cache.lastSq;
  const lastSq = line.includes("'") ? findLastUnescapedSingleQuote(line) : -1;
  if (cache) cache.lastSq = lastSq;
  return lastSq;
}

const EMPTY_PROSE_INTERVALS: readonly LineProseInterval[] = [];

function getProseIntervals(
  line: string,
  language?: MigrationSourceLanguage,
  cache?: LineScanCache,
): readonly LineProseInterval[] {
  if (cache && cache.proseIntervals !== undefined) return cache.proseIntervals;
  if (!line.includes('"') && !line.includes("'") && !line.includes("`")) {
    if (cache) cache.proseIntervals = EMPTY_PROSE_INTERVALS;
    return EMPTY_PROSE_INTERVALS;
  }

  const intervals: LineProseInterval[] = [];
  let quoteChar: "'" | '"' | "`" | null = null;
  let quoteStart = -1;
  const lastSq = getLineLastSq(line, cache);

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoteChar === null) {
      if (ch === '"' || ch === "`") {
        quoteChar = ch;
        quoteStart = i;
      } else if (ch === "'" && isSingleQuoteOpening(line, i, language, lastSq)) {
        quoteChar = "'";
        quoteStart = i;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }

    if (ch === quoteChar) {
      const quoteEnd = i;
      if (quoteEnd - quoteStart >= 4) {
        const inner = line.slice(quoteStart + 1, quoteEnd).trim();
        if (/\s/.test(inner) && !PROSE_CMD_EXEMPT_RE.test(inner) && !inner.includes("/rest/")) {
          intervals.push({ start: quoteStart, end: quoteEnd, trimmedLen: inner.length });
        }
      }
      quoteChar = null;
      quoteStart = -1;
    }
  }

  if (cache) cache.proseIntervals = intervals;
  return intervals;
}

/**
 * Checks whether a match index lies inside a multi-word quoted prose string
 * (e.g., `"Please run getblock later"`), while still allowing exact `"getblock"`
 * literals and shell command strings containing `zcash-cli` / `zallet-cli`.
 */
function isInsideMultiWordProseString(
  line: string,
  matchStart: number,
  matchEnd: number,
  language?: MigrationSourceLanguage,
  cache?: LineScanCache,
): boolean {
  const intervals = getProseIntervals(line, language, cache);
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = intervals[mid]!;
    if (matchStart <= iv.start) {
      hi = mid - 1;
    } else if (matchEnd > iv.end) {
      lo = mid + 1;
    } else {
      if (iv.trimmedLen === matchEnd - matchStart) {
        if (line.slice(iv.start + 1, iv.end).trim() === line.slice(matchStart, matchEnd)) {
          return false;
        }
      }
      return true;
    }
  }

  return false;
}

function compileRuleMatcher(rule: RpcMigrationRule): CompiledMatcher {
  const method = rule.legacyMethod;
  const methodLower = method.toLowerCase();
  const base = {
    rule,
    canonicalKey: rule.id ?? method,
    method,
    methodLower,
    searchKey: method,
    searchKeyLower: methodLower,
    caseInsensitive: false,
  };
  const re = (pat: string, flags = "g") => new RegExp(pat, flags);

  if (method === "/rest/") {
    return {
      ...base,
      searchKey: "rest",
      searchKeyLower: "rest",
      caseInsensitive: true,
      kind: "rest",
    };
  }

  if (rule.entryKind === "notify_hook" || method.startsWith("-")) {
    const bareName = method.replace(/^-/, "");
    const bareEscaped = escapeRegExp(bareName);
    return {
      ...base,
      searchKey: bareName,
      searchKeyLower: bareName.toLowerCase(),
      kind: "notify",
      bareName,
      flagRe: re(`(?:^|[\\s"'\`=])(-${bareEscaped})(?=$|[\\s"'\`=])`),
      confRe: re(`(?:^|[\\s;])(${bareEscaped})\\s*=`),
    };
  }

  const escaped = escapeRegExp(method);
  if (rule.entryKind === "zmq_topic") {
    return {
      ...base,
      kind: "zmq",
      zmqRe: re(`(?:^|[\\s"'\`=])-?(${escaped})(?=$|[\\s"'\`=])`),
    };
  }

  if (AMBIGUOUS_GENERIC_RPCS.has(method)) {
    return {
      ...base,
      caseInsensitive: true,
      kind: "ambiguous",
      cliMethodRe: re(`\\s(${escaped})(?=$|[\\s"'();&|])`),
      contextPatterns: [
        re(`["']?method["']?\\s*:\\s*["'\`](${escaped})["'\`]`),
        re(`\\bMethod\\s*:\\s*["'\`](${escaped})["'\`]`),
        re(
          `(?:\\.\\s*(?:call|request|invoke|send|rpc|execute)[a-zA-Z0-9_]*|\\b(?:rpc_?call|call_?rpc|call|zcash_?rpc|json_?rpc))\\s*\\(\\s*["'\`](${escaped})["'\`]`,
          "gi",
        ),
        re(`\\b(?:rpc|zcash|zebra|zallet|client)[a-zA-Z0-9_]*\\s*\\.\\s*(${escaped})\\s*\\(`, "gi"),
        re(`^\\s*(${escaped})\\s*=`),
      ],
    };
  }

  return {
    ...base,
    kind: "standard",
    boundaryRe: re(`(?:^|[\\s"'\`(\\[{,=:.])(${escaped})(?=$|[\\s"'\`()\\]},;:=?])`),
  };
}

function buildQuickFilter(compiledList: readonly CompiledMatcher[]): QuickFilter {
  if (compiledList.length === 0) return { minSearchKeyLen: 0, quickRe: null };
  let minSearchKeyLen = Infinity;
  const keys = new Set<string>();
  for (let i = 0; i < compiledList.length; i += 1) {
    const sk = compiledList[i]!.searchKey;
    if (sk.length === 0) {
      return { minSearchKeyLen: 0, quickRe: null };
    }
    if (sk.length < minSearchKeyLen) {
      minSearchKeyLen = sk.length;
    }
    keys.add(sk);
  }
  const sorted = [...keys].sort((a, b) => b.length - a.length);
  return {
    minSearchKeyLen,
    quickRe: new RegExp(sorted.map(escapeRegExp).join("|"), "i"),
  };
}

function buildRuleSet(compiled: readonly CompiledMatcher[]): CompiledRuleSet {
  const wordIndex = new Map<string, number[]>();
  const alwaysIndices: number[] = [];
  let hasCaseInsensitive = false;

  for (let i = 0; i < compiled.length; i += 1) {
    const c = compiled[i]!;
    if (c.caseInsensitive) {
      hasCaseInsensitive = true;
    }
    if (c.kind === "standard" && SIMPLE_WORD_RE.test(c.method)) {
      let bucket = wordIndex.get(c.method);
      if (!bucket) {
        bucket = [i];
        wordIndex.set(c.method, bucket);
      } else {
        bucket.push(i);
      }
    } else {
      alwaysIndices.push(i);
    }
  }

  return {
    compiled,
    filter: buildQuickFilter(compiled),
    wordIndex,
    alwaysIndices,
    hasCaseInsensitive,
  };
}

function findFirstUnconsumedMatch(
  re: RegExp,
  text: string,
  consumed: ReadonlyArray<readonly [number, number]>,
  computeSpan: (m: RegExpExecArray) => readonly [number, number],
  lineTrimmed: string,
  filter?: (startIdx: number, endIdx: number) => boolean,
): LineMatch | null {
  re.lastIndex = 0;
  try {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const [startIdx, endIdx] = computeSpan(m);
      if (overlapsConsumedSpan(startIdx, endIdx, consumed)) {
        continue;
      }
      if (filter && !filter(startIdx, endIdx)) {
        continue;
      }
      return {
        column: startIdx + 1,
        startIdx,
        endIdx,
        snippet: lineTrimmed,
      };
    }
    return null;
  } finally {
    re.lastIndex = 0;
  }
}

function createRestPrefixChecker(line: string): (restIdx: number) => boolean {
  let scanPos = 0;
  let lastDelim = -1;
  return (restIdx: number): boolean => {
    if (restIdx === 0) return true;
    const prev = line[restIdx - 1]!;
    if (/[\s"'`(=,:]/.test(prev)) return true;
    while (scanPos < restIdx) {
      const ch = line[scanPos]!;
      if (
        isWs(ch) ||
        ch === '"' ||
        ch === "'" ||
        ch === "`" ||
        ch === "=" ||
        ch === "(" ||
        ch === "," ||
        ch === "<" ||
        ch === ">"
      ) {
        lastDelim = scanPos;
      }
      scanPos += 1;
    }
    const prefixStart = lastDelim + 1;
    const prefixLen = restIdx - prefixStart;
    if (prefixLen <= 0) return false;

    const firstCh = line[prefixStart]!;
    if ((firstCh === "h" || firstCh === "H") && prefixLen >= 7) {
      const head = line.slice(prefixStart, Math.min(restIdx, prefixStart + 8)).toLowerCase();
      if (head.startsWith("http://") || head.startsWith("https://")) {
        return true;
      }
    }

    if (prefixLen > 96) return false;

    if (firstCh === "$" || firstCh === "%" || firstCh === "{") {
      const prefix = line.slice(prefixStart, restIdx);
      return /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]+\}|%[sdv]|\{[A-Za-z0-9_.]*\})$/.test(prefix);
    }

    const lastChCode = line.charCodeAt(restIdx - 1);
    if (prefixLen >= 4 && lastChCode >= 48 && lastChCode <= 57) {
      const prefix = line.slice(prefixStart, restIdx);
      return /^(?:localhost|[a-z0-9.-]+|\[[0-9a-f:]+\]):\d{2,5}$/i.test(prefix);
    }

    return false;
  };
}

const group1Span = (m: RegExpExecArray): [number, number] => {
  const tok = m[1] ?? m[0];
  const startIdx = m.index + Math.max(0, m[0].indexOf(tok));
  return [startIdx, startIdx + tok.length];
};

function findCompiledMethodMatch(
  line: string,
  lineLower: string,
  lineTrimmed: string,
  compiled: CompiledMatcher,
  consumed: ReadonlyArray<readonly [number, number]>,
  seenOnLine: ReadonlySet<string>,
  language: MigrationSourceLanguage,
  lineCache: LineScanCache,
): LineMatch | null {
  if (seenOnLine.has(compiled.canonicalKey)) return null;

  if (compiled.kind === "standard") {
    if (!line.includes(compiled.method)) return null;
    return findFirstUnconsumedMatch(
      compiled.boundaryRe,
      line,
      consumed,
      group1Span,
      lineTrimmed,
      (startIdx, endIdx) =>
        !isInsideMultiWordProseString(line, startIdx, endIdx, language, lineCache),
    );
  }

  if (compiled.kind === "ambiguous") {
    if (!lineLower.includes(compiled.methodLower)) return null;
    if (line.includes("-cli") || line.includes("zallet")) {
      CLI_PREFIX_RE.lastIndex = 0;
      try {
        let cliMatch: RegExpExecArray | null;
        while ((cliMatch = CLI_PREFIX_RE.exec(line)) !== null) {
          const cliEnd = cliMatch.index + cliMatch[0].length;
          let segEnd = line.length;
          for (let k = cliEnd; k < line.length; k += 1) {
            const c = line[k]!;
            if (c === ";" || c === "|" || c === "&") {
              segEnd = k;
              break;
            }
          }
          const segSuffix = line.slice(cliEnd, segEnd);
          const matched = findFirstUnconsumedMatch(
            compiled.cliMethodRe,
            segSuffix,
            consumed,
            (m) => {
              const [s, e] = group1Span(m);
              return [cliEnd + s, cliEnd + e];
            },
            lineTrimmed,
          );
          if (matched) return matched;
          CLI_PREFIX_RE.lastIndex = segEnd + 1;
        }
      } finally {
        CLI_PREFIX_RE.lastIndex = 0;
      }
    }

    for (const re of compiled.contextPatterns) {
      const matched = findFirstUnconsumedMatch(
        re,
        line,
        consumed,
        (m) => {
          const tok = m[1]!;
          const startIdx = m.index + m[0].lastIndexOf(tok);
          return [startIdx, startIdx + tok.length];
        },
        lineTrimmed,
      );
      if (matched) return matched;
    }
    return null;
  }

  if (compiled.kind === "rest") {
    if (!lineLower.includes("rest")) return null;
    if (lineLower.includes("/rest/")) {
      const checkRestPrefix = createRestPrefixChecker(line);
      const match = findFirstUnconsumedMatch(
        REST_PATH_RE,
        line,
        consumed,
        (m) => [m.index, m.index + m[0].length],
        lineTrimmed,
        (startIdx) => checkRestPrefix(startIdx),
      );
      if (match) return match;
    }
    if (language === "conf" || language === "unknown") {
      const confMatch = findFirstUnconsumedMatch(
        CONF_REST_RE,
        line,
        consumed,
        group1Span,
        lineTrimmed,
      );
      if (confMatch) return confMatch;
    }
    if (lineLower.includes("-rest")) {
      return findFirstUnconsumedMatch(SHELL_REST_FLAG_RE, line, consumed, group1Span, lineTrimmed);
    }
    return null;
  }

  if (compiled.kind === "notify") {
    if (!line.includes(compiled.bareName)) return null;
    return (
      findFirstUnconsumedMatch(compiled.flagRe, line, consumed, group1Span, lineTrimmed) ??
      findFirstUnconsumedMatch(compiled.confRe, line, consumed, group1Span, lineTrimmed)
    );
  }

  if (!line.includes(compiled.method)) return null;
  return findFirstUnconsumedMatch(compiled.zmqRe, line, consumed, group1Span, lineTrimmed);
}

function scanBracketSegment(
  line: string,
  startIdx: number,
  endLimit: number,
  initialQuote: "'" | '"' | "`" | null,
  initialDepth: number,
  lastSq: number,
  language: MigrationSourceLanguage | undefined,
  mode: 0 | 1 | 2,
): {
  depth: number;
  truncatedEnd: number;
  hasSemi: boolean;
  depthAfterSemi: number;
  quote: "'" | '"' | "`" | null;
  cursor: number;
} {
  let quote = initialQuote;
  let depth = initialDepth;
  let hasSemi = false;
  let depthAfterSemi = 0;
  let i = startIdx;
  for (; i < endLimit && i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (
      ch === '"' ||
      ch === "`" ||
      (ch === "'" && isSingleQuoteOpening(line, i, language, lastSq))
    ) {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      depthAfterSemi += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      depthAfterSemi -= 1;
      if (mode === 2 && depth < 0) {
        return { depth, truncatedEnd: i + 1, hasSemi, depthAfterSemi, quote, cursor: i };
      }
    } else if (ch === ";" && depth <= 0) {
      if (mode === 2) {
        return { depth, truncatedEnd: i, hasSemi: true, depthAfterSemi: 0, quote, cursor: i };
      }
      hasSemi = true;
      depthAfterSemi = 0;
      if (mode === 1) depth = 0;
    }
  }
  return { depth, truncatedEnd: -1, hasSemi, depthAfterSemi, quote, cursor: i };
}

function analyzeLineForEnclosing(
  segment: string,
  language?: MigrationSourceLanguage,
): {
  delta: number;
  hasTerminatingSemicolon: boolean;
  deltaAfterLastSemicolon: number;
} {
  const lastSq = segment.includes("'") ? findLastUnescapedSingleQuote(segment) : -1;
  const r = scanBracketSegment(segment, 0, segment.length, null, 0, lastSq, language, 0);
  return {
    delta: r.depth,
    hasTerminatingSemicolon: r.hasSemi,
    deltaAfterLastSemicolon: r.depthAfterSemi,
  };
}

function hasPriorEnclosingBracket(
  cleanLines: readonly string[],
  lineIdx: number,
  language?: MigrationSourceLanguage,
  enclosingCache?: Map<number, EnclosingLineInfo>,
): boolean {
  let accDelta = 0;
  const minIdx = Math.max(0, lineIdx - 20);
  for (let k = lineIdx - 1; k >= minIdx; k -= 1) {
    let info = enclosingCache?.get(k);
    if (!info) {
      info = analyzeLineForEnclosing(cleanLines[k] ?? "", language);
      enclosingCache?.set(k, info);
    }
    if (info.hasTerminatingSemicolon) {
      accDelta += info.deltaAfterLastSemicolon;
      return accDelta > 0;
    }
    accDelta += info.delta;
    if (accDelta > 0) {
      return true;
    }
  }
  return false;
}

function buildStatementWindow(
  cleanLines: readonly string[],
  lineIdx: number,
  matchStartIdx: number,
  language?: MigrationSourceLanguage,
  lineCache?: LineScanCache,
  enclosingCache?: Map<number, EnclosingLineInfo>,
): string {
  const firstLine = cleanLines[lineIdx] ?? "";
  const canResume =
    lineCache !== undefined &&
    lineCache.prefixIdx !== undefined &&
    lineCache.prefixIdx <= matchStartIdx;
  const firstLastSq = getLineLastSq(firstLine, lineCache);

  const pre = scanBracketSegment(
    firstLine,
    canResume ? lineCache.prefixIdx! : 0,
    matchStartIdx,
    canResume ? (lineCache.prefixQuote ?? null) : null,
    canResume ? (lineCache.prefixDepth ?? 0) : 0,
    firstLastSq,
    language,
    1,
  );
  const prefixDepth = pre.depth;

  if (lineCache && pre.cursor >= (lineCache.prefixIdx ?? 0)) {
    lineCache.prefixIdx = pre.cursor;
    lineCache.prefixQuote = pre.quote;
    lineCache.prefixDepth = prefixDepth;
  }

  const firstScan = scanBracketSegment(
    firstLine,
    matchStartIdx,
    firstLine.length,
    pre.quote,
    0,
    firstLastSq,
    language,
    2,
  );
  if (firstScan.truncatedEnd !== -1) {
    return firstLine.slice(matchStartIdx, firstScan.truncatedEnd);
  }

  let relativeDepth = firstScan.depth;
  let slice = firstLine.slice(matchStartIdx);
  const endsWithComma = firstLine.trimEnd().endsWith(",");
  const shouldContinue =
    relativeDepth > 0 ||
    (endsWithComma &&
      (prefixDepth > 0 || hasPriorEnclosingBracket(cleanLines, lineIdx, language, enclosingCache)));

  if (!shouldContinue) {
    return slice;
  }

  // Inspect continuation lines while brackets/enclosing object remain open
  for (let offset = 1; offset <= 6; offset += 1) {
    const nextLine = cleanLines[lineIdx + offset];
    if (nextLine === undefined) break;

    const nextLastSq = nextLine.includes("'") ? findLastUnescapedSingleQuote(nextLine) : -1;
    const nextScan = scanBracketSegment(
      nextLine,
      0,
      nextLine.length,
      null,
      relativeDepth,
      nextLastSq,
      language,
      2,
    );
    relativeDepth = nextScan.depth;
    if (nextScan.truncatedEnd !== -1) {
      slice += `\n${nextLine.slice(0, nextScan.truncatedEnd)}`;
      break;
    }
    slice += `\n${nextLine}`;
  }

  return slice;
}

function pushRuleHazard(hazards: ParameterHazard[], rule: RpcMigrationRule, id: string): void {
  const h = rule.parameterHazards?.find((item) => item.id === id);
  if (h) hazards.push(h);
}

function detectParameterHazards(
  cleanLines: readonly string[],
  lineIdx: number,
  matchStartIdx: number,
  rule: RpcMigrationRule,
  language?: MigrationSourceLanguage,
  lineCache?: LineScanCache,
  enclosingCache?: Map<number, EnclosingLineInfo>,
): ParameterHazard[] {
  const method = rule.legacyMethod;
  if (!HAZARD_METHODS.has(method)) {
    return [];
  }

  const hazards: ParameterHazard[] = [];
  const statementWindow = buildStatementWindow(
    cleanLines,
    lineIdx,
    matchStartIdx,
    language,
    lineCache,
    enclosingCache,
  );
  const argsSegment = statementWindow.slice(method.length);

  const addIf = (ok: boolean, id: string) => {
    if (ok) pushRuleHazard(hazards, rule, id);
  };
  const hasBoolArg = (k: string) =>
    /\b(?:true|false)\b/i.test(argsSegment) ||
    new RegExp(`["']?${k}["']?\\s*:\\s*(?:true|false)\\b`, "i").test(argsSegment);
  const feeObjRe = /["']?fee["']?\s*:\s*[0-9]+(?:\.[0-9]+)?\b/;

  if (method === "getblock") {
    addIf(hasBoolArg("verbosity"), "getblock-boolean-verbosity");
  } else if (method === "getrawtransaction") {
    addIf(hasBoolArg("verbose"), "getrawtransaction-boolean-verbose");
    addIf(
      /,\s*(?:0|1|true|false)\s*,\s*["'][0-9a-fA-F]{8,}["']/.test(argsSegment) ||
        /["']?blockhash["']?\s*:\s*["'][0-9a-fA-F]{8,}["']/.test(argsSegment) ||
        /^\s+["']?[0-9a-fA-F]{16,}["']?\s+(?:0|1|true|false)\s+["']?[0-9a-fA-F]{16,}["']?/.test(
          argsSegment,
        ),
      "getrawtransaction-zallet-blockhash",
    );
  } else if (method === "sendrawtransaction") {
    addIf(
      /\btrue\b/i.test(argsSegment) || /["']?allowhighfees["']?\s*:\s*true\b/i.test(argsSegment),
      "sendrawtransaction-allowhighfees",
    );
  } else if (method === "z_shieldcoinbase") {
    addIf(/["'`]\*["'`]|\s\*(?=\s|$|['"`])/.test(argsSegment), "z_shieldcoinbase-wildcard-star");
    addIf(
      /(?:["'`][^"'`]+["'`]\s+){2}[0-9]+(?:\.[0-9]+)?(?:\s|$|;)/.test(argsSegment) ||
        /,\s*["'`][^"'`]+["'`]\s*,\s*[0-9]+(?:\.[0-9]+)?\s*(?:,|\]|\))/.test(argsSegment) ||
        feeObjRe.test(argsSegment),
      "z_shieldcoinbase-explicit-fee",
    );
  } else if (method === "z_sendmany") {
    addIf(
      /(?:\]|\]['"])\s+\d+\s+[0-9]+(?:\.[0-9]+)?\b/.test(argsSegment) ||
        /,\s*\d+\s*,\s*[0-9]+(?:\.[0-9]+)?\s*(?:,|\]|\))/.test(argsSegment) ||
        feeObjRe.test(argsSegment),
      "z_sendmany-explicit-fee",
    );
    addIf(/\bANY_TADDR\b/.test(argsSegment), "z_sendmany-any-taddr");
  } else if (method === "z_mergetoaddress") {
    addIf(/\b(?:ANY_TADDR|ANY_SPROUT)\b/.test(argsSegment), "z_mergetoaddress-wildcard");
  } else if (method === "z_gettotalbalance") {
    addIf(/\bfalse\b/i.test(argsSegment), "z_gettotalbalance-watchonly");
  }

  return hazards;
}

type MdFmt = (
  f: readonly MigrationFinding[],
  c: Record<MigrationRuleStatus, number>,
  n: number,
) => string;

function buildReport(
  findings: MigrationFinding[],
  scannedLines: number,
  scannedFiles: number,
  fmtMd?: MdFmt,
): MigrationAuditReport {
  const countsByStatus = emptyStatusCounts();
  const summaryByUpstreamStatus: Record<string, number> = {};
  let hazardCount = 0;

  for (const f of findings) {
    countsByStatus[f.rule.status] += 1;
    const upKey = f.rule.upstreamStatus ?? f.rule.status;
    summaryByUpstreamStatus[upKey] = (summaryByUpstreamStatus[upKey] ?? 0) + 1;
    hazardCount += f.hazards?.length ?? 0;
  }

  return {
    scannedLines,
    scannedFiles,
    totalFindings: findings.length,
    countsByStatus,
    summaryByUpstreamStatus,
    hazardCount,
    findings,
    markdownSummary: fmtMd ? fmtMd(findings, countsByStatus, scannedFiles) : "",
    generatedAt: new Date().toISOString(),
  };
}

interface MarkdownRuleRowMeta {
  middle: string;
  tokenAndDefaultTail: string;
  replacementCell: string;
}

function formatMarkdownReport(
  findings: readonly MigrationFinding[],
  counts: Record<MigrationRuleStatus, number>,
  scannedFiles: number,
): string {
  const header = [
    "## `zcashd -> Z3` Migration Audit Report",
    "",
    `- Files scanned: **${scannedFiles}**`,
    `- Supported on Zebra: **${counts.supported_zebra}**`,
    `- Moved to Zallet: **${counts.moved_zallet}**`,
    `- Moved to Zaino: **${counts.moved_zaino}**`,
    `- Changed behavior: **${counts.changed_behavior}**`,
    `- Removed (action required): **${counts.removed}**`,
    "",
  ];

  if (findings.length === 0) {
    return [...header, "_No legacy `zcashd` RPC or `/rest/` calls detected._"].join("\n");
  }

  const showFiles = findings.some((f) => Boolean(f.filePath));
  const tableHeader = showFiles
    ? [
        "| File | Line | Call | Status | Upstream | Compat | Target | Notes / Hazards | Replacement |",
        "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
      ]
    : [
        "| Line | Call | Status | Upstream | Compat | Target | Notes / Hazards | Replacement |",
        "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
      ];

  const esc = (s: string): string => (s.includes("|") ? s.replace(/\|/g, "\\|") : s);
  const ruleRowMeta = new Map<RpcMigrationRule, MarkdownRuleRowMeta>();
  const rows = new Array<string>(findings.length);

  for (let i = 0; i < findings.length; i += 1) {
    const f = findings[i]!;
    let meta = ruleRowMeta.get(f.rule);
    if (!meta) {
      const upstream = f.rule.upstreamStatus ?? "-";
      const compat = f.rule.zcashdCompat ?? "supported";
      const defaultNotes = f.rule.partialWarnings?.[0] ?? "-";
      const middle = `\`${f.rule.status}\` | \`${upstream}\` | \`${compat}\` | \`${f.rule.targetService}\``;
      const replacementCell = esc(f.rule.replacementExample);
      meta = {
        middle,
        tokenAndDefaultTail: `\`${f.rule.legacyMethod}\` | ${middle} | ${esc(defaultNotes)} | ${replacementCell} |`,
        replacementCell,
      };
      ruleRowMeta.set(f.rule, meta);
    }

    const col0 = showFiles ? `${f.filePath ?? "-"} | ` : "";
    rows[i] =
      f.hazards && f.hazards.length > 0
        ? `| ${col0}${f.lineNumber} | \`${f.token}\` | ${meta.middle} | ${esc(
            f.hazards.map((h) => `[${h.severity.toUpperCase()}] ${h.message}`).join("; "),
          )} | ${meta.replacementCell} |`
        : `| ${col0}${f.lineNumber} | ${meta.tokenAndDefaultTail}`;
  }

  return [...header, ...tableHeader, ...rows].join("\n");
}

const EMPTY_CONSUMED_SPANS: ReadonlyArray<readonly [number, number]> = [];
const EMPTY_SEEN_SET: ReadonlySet<string> = new Set();

interface CompiledRuleSets {
  allRuleSet: CompiledRuleSet;
  scanRuleSet: CompiledRuleSet;
}

function compileRuleSets(rules: readonly RpcMigrationRule[]): CompiledRuleSets {
  const scanRules =
    rules === RPC_MIGRATION_CATALOG
      ? LEGACY_SCAN_RULES
      : rules.filter(
          (r) => !NEW_Z3_ENTRY_KINDS.has(r.entryKind ?? "") && r.upstreamStatus !== "New",
        );
  const buildSorted = (list: readonly RpcMigrationRule[]) =>
    buildRuleSet(
      [...list]
        .sort((a, b) => b.legacyMethod.length - a.legacyMethod.length)
        .map(compileRuleMatcher),
    );
  return {
    allRuleSet: buildSorted(rules),
    scanRuleSet: buildSorted(scanRules),
  };
}

function runAnalyzeLegacyInput(
  ruleSets: CompiledRuleSets,
  sourceText: string,
  options?: AnalyzeOptions,
  fmtMd?: MdFmt,
): MigrationAuditReport {
  const fileLabel = options?.filePath ?? options?.fileName;
  const language = detectLanguage(sourceText, fileLabel, options?.language);
  const cleanLines = stripCommentsPreservingLines(sourceText, language);
  const activeSet = options?.includeNewZ3Rules ? ruleSets.allRuleSet : ruleSets.scanRuleSet;
  const activeCompiled = activeSet.compiled;

  let smallCompiled: readonly CompiledMatcher[] | null =
    activeCompiled.length <= 8 ? activeCompiled : null;
  let effectiveFilter = activeSet.filter;
  let allowedMask: Uint8Array | null = null;
  let effectiveAlwaysIndices = activeSet.alwaysIndices;
  let needsLower = activeSet.hasCaseInsensitive;

  if (
    (cleanLines.length > 32 || sourceText.length > 4096) &&
    activeSet.filter.minSearchKeyLen > 0
  ) {
    let sourceLower: string | null = null;
    const filtered: CompiledMatcher[] = [];
    const mask = new Uint8Array(activeCompiled.length);
    let filteredHasCaseInsensitive = false;

    for (let i = 0; i < activeCompiled.length; i += 1) {
      const c = activeCompiled[i]!;
      let present = false;
      if (c.caseInsensitive) {
        if (sourceLower === null) sourceLower = sourceText.toLowerCase();
        present = sourceLower.includes(c.searchKeyLower);
      } else {
        present = sourceText.includes(c.searchKey);
      }
      if (present) {
        mask[i] = 1;
        filtered.push(c);
        if (c.caseInsensitive) filteredHasCaseInsensitive = true;
      }
    }

    if (filtered.length === 0) {
      return buildReport([], cleanLines.length, 1, fmtMd);
    }

    needsLower = filteredHasCaseInsensitive;
    let minLen = Infinity;
    for (let i = 0; i < filtered.length; i += 1) {
      if (filtered[i]!.searchKey.length < minLen) {
        minLen = filtered[i]!.searchKey.length;
      }
    }
    if (filtered.length <= 8) {
      smallCompiled = filtered;
      effectiveFilter =
        filtered.length > 4
          ? buildQuickFilter(filtered)
          : { minSearchKeyLen: minLen, quickRe: null };
    } else if (filtered.length !== activeCompiled.length) {
      allowedMask = mask;
      effectiveFilter = { minSearchKeyLen: minLen, quickRe: null };
      const filteredAlways: number[] = [];
      for (let i = 0; i < activeSet.alwaysIndices.length; i += 1) {
        const idx = activeSet.alwaysIndices[i]!;
        if (mask[idx] === 1) filteredAlways.push(idx);
      }
      effectiveAlwaysIndices = filteredAlways;
    }
  } else if (activeCompiled.length === 0) {
    return buildReport([], cleanLines.length, 1, fmtMd);
  }

  const findings: MigrationFinding[] = [];
  const seenOnLine = new Set<string>();
  const enclosingCache = new Map<number, EnclosingLineInfo>();
  const consumedSpans: Array<[number, number]> = [];
  const pendingFindings: Array<{ rule: RpcMigrationRule; matched: LineMatch }> = [];
  const candidateIndices: number[] = [];
  const useWordIndex = smallCompiled === null && activeSet.wordIndex.size > 0;
  const seenCandidateStamp = useWordIndex ? new Int32Array(activeCompiled.length) : null;
  const wordScanRe = effectiveFilter.minSearchKeyLen >= 4 ? WORD_SCAN_4_RE : WORD_SCAN_RE;
  const singleRule =
    smallCompiled !== null && smallCompiled.length === 1 ? smallCompiled[0]! : null;
  const lineCache: LineScanCache = {};

  const pushFinding = (lineIdx: number, rule: RpcMigrationRule, matched: LineMatch): void => {
    const hazards = detectParameterHazards(
      cleanLines,
      lineIdx,
      matched.startIdx,
      rule,
      language,
      lineCache,
      enclosingCache,
    );
    const finding: MigrationFinding = {
      token: rule.legacyMethod,
      lineNumber: lineIdx + 1,
      rule,
      ruleId: rule.id ?? `legacy:${rule.legacyMethod}`,
      column: matched.column,
      snippet: matched.snippet,
      language,
    };
    if (fileLabel) finding.filePath = fileLabel;
    if (hazards.length > 0) finding.hazards = hazards;
    findings.push(finding);
  };

  for (let lineIdx = 0; lineIdx < cleanLines.length; lineIdx += 1) {
    const line = cleanLines[lineIdx]!;
    if (line.length < effectiveFilter.minSearchKeyLen) continue;
    const lineTrimmed = line.trim();
    if (!lineTrimmed) continue;

    lineCache.lastSq = undefined;
    lineCache.proseIntervals = undefined;
    lineCache.prefixIdx = undefined;
    lineCache.prefixQuote = undefined;
    lineCache.prefixDepth = undefined;

    if (singleRule !== null) {
      const lineLower = needsLower ? line.toLowerCase() : "";
      const matched = findCompiledMethodMatch(
        line,
        lineLower,
        lineTrimmed,
        singleRule,
        EMPTY_CONSUMED_SPANS,
        EMPTY_SEEN_SET,
        language,
        lineCache,
      );
      if (matched) pushFinding(lineIdx, singleRule.rule, matched);
      continue;
    }

    if (!useWordIndex && effectiveFilter.quickRe && !effectiveFilter.quickRe.test(line)) {
      continue;
    }

    const lineLower = needsLower ? line.toLowerCase() : "";
    seenOnLine.clear();
    consumedSpans.length = 0;
    pendingFindings.length = 0;

    const recordIfMatched = (compiled: CompiledMatcher): void => {
      const matched = findCompiledMethodMatch(
        line,
        lineLower,
        lineTrimmed,
        compiled,
        consumedSpans,
        seenOnLine,
        language,
        lineCache,
      );
      if (!matched) return;
      seenOnLine.add(compiled.canonicalKey);
      insertConsumedSpan(consumedSpans, matched.startIdx, matched.endIdx);
      pendingFindings.push({ rule: compiled.rule, matched });
    };

    if (smallCompiled !== null) {
      for (let rIdx = 0; rIdx < smallCompiled.length; rIdx += 1) {
        recordIfMatched(smallCompiled[rIdx]!);
      }
    } else if (useWordIndex) {
      candidateIndices.length = 0;
      const stamp = lineIdx + 1;
      for (let i = 0; i < effectiveAlwaysIndices.length; i += 1) {
        const idx = effectiveAlwaysIndices[i]!;
        seenCandidateStamp![idx] = stamp;
        candidateIndices.push(idx);
      }

      wordScanRe.lastIndex = 0;
      let wm: RegExpExecArray | null;
      while ((wm = wordScanRe.exec(line)) !== null) {
        const bucket = activeSet.wordIndex.get(wm[0]);
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b += 1) {
          const idx = bucket[b]!;
          if (seenCandidateStamp![idx] === stamp) continue;
          if (allowedMask !== null && allowedMask[idx] === 0) continue;
          seenCandidateStamp![idx] = stamp;
          candidateIndices.push(idx);
        }
      }
      wordScanRe.lastIndex = 0;

      if (candidateIndices.length > 1) {
        candidateIndices.sort((a, b) => a - b);
      }

      for (let cIdx = 0; cIdx < candidateIndices.length; cIdx += 1) {
        recordIfMatched(activeCompiled[candidateIndices[cIdx]!]!);
      }
    } else {
      for (let rIdx = 0; rIdx < activeCompiled.length; rIdx += 1) {
        if (allowedMask !== null && allowedMask[rIdx] === 0) continue;
        recordIfMatched(activeCompiled[rIdx]!);
      }
    }

    if (pendingFindings.length === 0) continue;
    if (pendingFindings.length > 1) {
      pendingFindings.sort((a, b) => a.matched.startIdx - b.matched.startIdx);
    }

    for (let k = 0; k < pendingFindings.length; k += 1) {
      const { rule, matched } = pendingFindings[k]!;
      pushFinding(lineIdx, rule, matched);
    }
  }

  return buildReport(findings, cleanLines.length, 1, fmtMd);
}

function runAnalyzeFiles(
  ruleSets: CompiledRuleSets,
  files: readonly FileAnalysisInput[],
  options?: { includeNewZ3Rules?: boolean },
  fmtMd?: MdFmt,
): MigrationAuditReport {
  const allFindings: MigrationFinding[] = [];
  let totalLines = 0;

  for (const file of files) {
    const report = runAnalyzeLegacyInput(ruleSets, file.sourceText, {
      filePath: file.filePath,
      language: file.language,
      includeNewZ3Rules: options?.includeNewZ3Rules,
    });
    totalLines += report.scannedLines;
    allFindings.push(...report.findings);
  }

  return buildReport(allFindings, totalLines, files.length, fmtMd);
}

export class MigrationAnalyzer {
  private readonly rules: readonly RpcMigrationRule[];
  private readonly ruleSets: CompiledRuleSets;

  constructor(rules: readonly RpcMigrationRule[] = RPC_MIGRATION_CATALOG) {
    this.rules = rules;
    this.ruleSets = compileRuleSets(rules);
  }

  public analyzeLegacyInput(sourceText: string, options?: AnalyzeOptions): MigrationAuditReport {
    return runAnalyzeLegacyInput(this.ruleSets, sourceText, options, formatMarkdownReport);
  }

  public analyze(sourceText: string, options?: AnalyzeOptions): MigrationAuditReport {
    return runAnalyzeLegacyInput(this.ruleSets, sourceText, options, formatMarkdownReport);
  }

  public analyzeFiles(
    files: readonly FileAnalysisInput[],
    options?: { includeNewZ3Rules?: boolean },
  ): MigrationAuditReport {
    return runAnalyzeFiles(this.ruleSets, files, options, formatMarkdownReport);
  }

  public getCatalogSummary(): MigrationCatalogSummary {
    const countsByUpstreamStatus: Record<string, number> = {};
    const countsByStatus = emptyStatusCounts();
    const countsByOwner: Record<string, number> = {};
    const countsByZcashdCompat: Record<string, number> = {};

    for (const rule of this.rules) {
      const up = rule.upstreamStatus ?? rule.status;
      countsByUpstreamStatus[up] = (countsByUpstreamStatus[up] ?? 0) + 1;
      countsByStatus[rule.status] += 1;

      const owner = rule.owner ?? rule.targetService;
      countsByOwner[owner] = (countsByOwner[owner] ?? 0) + 1;

      const compat = rule.zcashdCompat ?? "supported";
      countsByZcashdCompat[compat] = (countsByZcashdCompat[compat] ?? 0) + 1;
    }

    return {
      total: this.rules.length,
      catalogTotal: this.rules.length,
      rules: [...this.rules],
      countsByUpstreamStatus,
      countsByStatus,
      countsByOwner,
      countsByZcashdCompat,
    };
  }
}

export function stripCommentsFromLines(lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return stripCommentsPreservingLines(lines.join("\n")).map((l) =>
    l.trim().length === 0 ? "" : l,
  );
}

export interface MigrationOperatorPreset {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly filename: string;
  readonly content: string;
}

export const MIGRATION_PRESETS: readonly MigrationOperatorPreset[] = [
  {
    id: "exchange-payout",
    title: "1. Exchange Deposit & Payout Script",
    subtitle: "bash / zcash-cli + boolean verbosity hazard",
    filename: "exchange-settlement.sh",
    content: [
      "#!/usr/bin/env bash",
      "# Legacy zcashd 6.20.0 exchange hot-wallet & tip monitor",
      "TIP_INFO=$(zcash-cli getblockchaininfo)",
      "BLOCK_JSON=$(zcash-cli getblock 0000000000abc true)",
      "RAW_TX=$(zcash-cli getrawtransaction 7e4a9f 1)",
      "HOT_BAL=$(zcash-cli z_getbalance zs1legacyexchangevault)",
      'OP_ID=$(zcash-cli z_sendmany "u1treasury" \'[{"address":"u1user","amount":1.25}]\')',
      'zcash-cli z_getoperationstatus "[\\"$OP_ID\\"]"',
      "# Emergency key export (retired in Z3)",
      "zcash-cli dumpprivkey t1LegacyAddr",
    ].join("\n"),
  },
  {
    id: "explorer-indexer",
    title: "2. Explorer / Light-Wallet Indexer",
    subtitle: "Python / HTTP /rest/* + address index + tree state",
    filename: "explorer_poller.py",
    content: [
      "# Legacy block explorer & address-delta poller",
      "import urllib.request",
      "",
      "def poll_legacy_node():",
      "    block_rest = urllib.request.urlopen('http://127.0.0.1:8232/rest/block/000000.json')",
      "    deltas = rpc_call('getaddressdeltas', [{'addresses': ['t1abc']}])",
      "    utxos = rpc_call('getaddressutxos', [{'addresses': ['t1abc']}])",
      "    tree = rpc_call('z_gettreestate', ['2500000'])",
      "    peers = rpc_call('getpeerinfo', [])",
      "    return block_rest, deltas, utxos, tree, peers",
    ].join("\n"),
  },
  {
    id: "pczt-custody",
    title: "3. Multi-Step Raw TX & Treasury Signing",
    subtitle: "TypeScript / raw tx -> Zallet PCZT pipeline",
    filename: "treasurySigner.ts",
    content: [
      "// Legacy raw-transaction construction & balance audit",
      "export async function buildCustodyPayout(rpc: LegacyZcashRpc) {",
      "  const total = await rpc.call('z_gettotalbalance', [1, false]);",
      "  const unspent = await rpc.call('listunspent', [1, 999999]);",
      "  const rawHex = await rpc.call('createrawtransaction', [unspent, {}]);",
      "  const funded = await rpc.call('fundrawtransaction', [rawHex]);",
      "  const signed = await rpc.call('signrawtransaction', [funded.hex]);",
      "  return rpc.call('sendrawtransaction', [signed.hex, true]);",
      "}",
    ].join("\n"),
  },
  {
    id: "zcash-conf-hooks",
    title: "4. Legacy zcash.conf ZMQ & Notify Hooks",
    subtitle: "zcash.conf / ZMQ topics, -rest, -blocknotify, CPU mining",
    filename: "zcash.conf",
    content: [
      "# Legacy zcashd 6.20.0 daemon configuration",
      "server=1",
      "rest=1",
      "gen=1",
      "setgenerate=true",
      "zmqpubhashblock=tcp://127.0.0.1:28332",
      "zmqpubrawtx=tcp://127.0.0.1:28332",
      "blocknotify=/usr/local/bin/on-block.sh %s",
      "walletnotify=/usr/local/bin/on-wallet.sh %s",
      "alertnotify=/usr/local/bin/on-alert.sh %s",
    ].join("\n"),
  },
];

export interface EnrichedMigrationReport {
  readonly scannedLines: number;
  readonly scannedFiles?: number;
  readonly totalFindings: number;
  readonly countsByStatus: Record<MigrationRuleStatus, number>;
  readonly partialCount: number;
  readonly sidecarRestrictedCount: number;
  readonly hazardCount: number;
  readonly findings: readonly EnrichedMigrationFinding[];
  readonly markdownSummary: string;
  readonly auditReport: MigrationAuditReport;
  readonly perFileSummaries?: readonly PerFileMigrationSummary[];
}

const CATALOG_ENTRY_BY_ID = new Map<string, Z3CatalogEntry>(
  Z3_FULL_CATALOG.map((entry) => [entry.id, entry]),
);

let defaultRuleSets: CompiledRuleSets | null = null;
function getDefaultRuleSets(): CompiledRuleSets {
  if (!defaultRuleSets) {
    defaultRuleSets = compileRuleSets(RPC_MIGRATION_CATALOG);
  }
  return defaultRuleSets;
}

function catalogEntryToRule(e: Z3CatalogEntry): RpcMigrationRule {
  return (
    RPC_MIGRATION_CATALOG.find((r) => r.id === e.id) ?? {
      id: e.id,
      legacyMethod: e.method,
      category:
        e.category === "address_index"
          ? "addressindex"
          : e.category === "pczt"
            ? "wallet"
            : e.category,
      status: e.status,
      targetService: e.upstreamOwner,
      owner: e.upstreamOwner,
      upstreamStatus: e.upstreamStatus,
      zcashdCompat: e.sidecarCompat === "z3_only" ? "not_applicable" : e.sidecarCompat,
      sinceVersion: e.sinceVersion,
      entryKind:
        e.origin === "zebra_new"
          ? "zebra_new"
          : e.origin === "zallet_new"
            ? "zallet_new"
            : "legacy_rpc",
      summary: e.summary,
      replacementExample: e.replacementExample,
    }
  );
}

function enrichAuditReport(
  auditReport: MigrationAuditReport,
  rawLinesByFile: ReadonlyMap<string, readonly string[]>,
  defaultRawLines: readonly string[],
  perFileSummaries?: readonly PerFileMigrationSummary[],
): EnrichedMigrationReport {
  let partialCount = 0;
  let sidecarRestrictedCount = 0;
  let hazardCount = 0;

  const enrichedFindings: EnrichedMigrationFinding[] = auditReport.findings.map((finding, idx) => {
    const ruleId = finding.ruleId ?? finding.rule.id ?? `legacy:${finding.token}`;
    const entry = (CATALOG_ENTRY_BY_ID.get(ruleId) ??
      Z3_FULL_CATALOG.find((e) => e.method === finding.token))!;

    const fileLines =
      (finding.filePath ? rawLinesByFile.get(finding.filePath) : undefined) ?? defaultRawLines;
    const lineSnippet = (fileLines[finding.lineNumber - 1] ?? finding.snippet ?? "").trim();
    const parameterHazard =
      finding.hazards && finding.hazards.length > 0
        ? finding.hazards.map((h) => h.message).join(" ")
        : undefined;

    if (entry.isPartial) partialCount += 1;
    if (entry.sidecarCompat === "pool_restricted" || entry.sidecarCompat === "excluded") {
      sidecarRestrictedCount += 1;
    }
    if (parameterHazard) hazardCount += 1;

    const prefix = finding.filePath ? `${finding.filePath}:` : "";
    return {
      id: `${prefix}${finding.lineNumber}:${finding.column ?? idx}:${entry.id}`,
      lineNumber: finding.lineNumber,
      ...(finding.column !== undefined ? { column: finding.column } : {}),
      ...(finding.filePath ? { filePath: finding.filePath } : {}),
      lineSnippet,
      matchedToken: entry.method,
      entry,
      ...(parameterHazard ? { parameterHazard } : {}),
    };
  });

  return {
    scannedLines: auditReport.scannedLines,
    ...(auditReport.scannedFiles !== undefined ? { scannedFiles: auditReport.scannedFiles } : {}),
    totalFindings: enrichedFindings.length,
    countsByStatus: { ...auditReport.countsByStatus },
    partialCount,
    sidecarRestrictedCount,
    hazardCount,
    findings: enrichedFindings,
    markdownSummary: formatRichMigrationMarkdown(
      enrichedFindings,
      auditReport.countsByStatus,
      partialCount,
      hazardCount,
    ),
    auditReport,
    ...(perFileSummaries ? { perFileSummaries } : {}),
  };
}

export function analyzeMigrationSource(
  sourceText: string,
  rules: readonly Z3CatalogEntry[] = Z3_MIGRATION_SCAN_RULES,
  options?: { fileName?: string; filePath?: string },
): EnrichedMigrationReport {
  const ruleSets =
    rules === Z3_MIGRATION_SCAN_RULES
      ? getDefaultRuleSets()
      : compileRuleSets(rules.map(catalogEntryToRule));
  const includeNewZ3Rules =
    rules !== Z3_MIGRATION_SCAN_RULES &&
    rules.some((r) => r.origin === "zebra_new" || r.origin === "zallet_new");
  const auditReport = runAnalyzeLegacyInput(ruleSets, sourceText, {
    fileName: options?.fileName,
    filePath: options?.filePath,
    includeNewZ3Rules,
  });
  const rawLines = sourceText.split(/\r?\n/);
  const map = new Map<string, readonly string[]>();
  const label = options?.filePath ?? options?.fileName;
  if (label) map.set(label, rawLines);
  return enrichAuditReport(auditReport, map, rawLines);
}

export function analyzeMigrationFiles(
  files: readonly FileAnalysisInput[],
): EnrichedMigrationReport {
  const auditReport = runAnalyzeFiles(getDefaultRuleSets(), files);
  const rawLinesByFile = new Map<string, readonly string[]>();
  const countsByFile = new Map<
    string,
    { totalFindings: number; countsByStatus: Record<MigrationRuleStatus, number> }
  >();

  for (const file of files) {
    rawLinesByFile.set(file.filePath, file.sourceText.split(/\r?\n/));
    countsByFile.set(file.filePath, {
      totalFindings: 0,
      countsByStatus: emptyStatusCounts(),
    });
  }

  for (const finding of auditReport.findings) {
    const entry = finding.filePath ? countsByFile.get(finding.filePath) : undefined;
    if (entry) {
      entry.totalFindings += 1;
      entry.countsByStatus[finding.rule.status] += 1;
    }
  }

  const perFileSummaries: PerFileMigrationSummary[] = files.map((file) => {
    const lines = rawLinesByFile.get(file.filePath) ?? [""];
    const counts = countsByFile.get(file.filePath)!;
    return {
      filePath: file.filePath,
      scannedLines: lines.length,
      totalFindings: counts.totalFindings,
      countsByStatus: counts.countsByStatus,
    };
  });

  return enrichAuditReport(auditReport, rawLinesByFile, [], perFileSummaries);
}
