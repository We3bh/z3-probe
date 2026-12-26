import type { Z3HealthSnapshot } from "../contracts.ts";
import { BIP39_ENGLISH_WORDS, VALID_BIP39_WORD_COUNTS } from "./bip39Words.ts";

export interface SupportBundleSnapshotSource {
  latest(): Z3HealthSnapshot | null;
  recent(limit: number): readonly Z3HealthSnapshot[];
}

export interface SanitizerOptions {
  redactNetworkAddresses?: boolean;
  redactLocalPaths?: boolean;
  cockpitVersion?: string;
}

export interface SanitizeCallOptions {
  redactNetworkAddresses?: boolean;
  redactLocalPaths?: boolean;
}

export interface RedactionResult {
  sanitizedText: string;
  redactions: number;
  countsByCategory: Record<string, number>;
}

type RuleResult = readonly [string, number, Record<string, number>?, string?];

const RULE_GUARD_QUOTED_KV = 1;
const RULE_GUARD_AUTH_HEADER = 2;
type RuleGuardMode = typeof RULE_GUARD_QUOTED_KV | typeof RULE_GUARD_AUTH_HEADER;

type SanitizerRule =
  | {
      readonly category: string;
      readonly hint?: (text: string) => boolean;
      readonly regex: RegExp;
      readonly replace: (match: string, ...groups: string[]) => string;
      readonly guard?: RuleGuardMode;
    }
  | {
      readonly apply: (text: string, countsByCategory: Record<string, number>) => RuleResult;
    };

const PEM_BEGIN_TAG = "-----BEGIN";
const PEM_END_TAG = "-----END";
export const PEM_BEGIN_PREFIX = `${PEM_BEGIN_TAG} `;
export const PEM_END_PREFIX = `${PEM_END_TAG} `;
const PEM_SUFFIX = "-----";

/**
 * Internal sentinel terminating unclosed masked JSON string placeholders (`"__Z3MASK_<n><SENTINEL_CHAR>`).
 * Uses U+0008 so unclosed placeholders act as key/word boundaries alongside decoded JSON `\b` escapes
 * without altering quote parity in `LineQuoteTracker`.
 */
const SENTINEL_CHAR = "\u0008";

const CAT_PEM = "PEM / AGE Encrypted Block";
const CAT_AGE = "Zallet Age Secret Key";
const CAT_COOKIE = "RPC Cookie Credential";
const CAT_AUTH = "HTTP Auth Header";
const CAT_RPCAUTH = "RPC Auth Salted Hash";
const CAT_ZIP32 = "ZIP-32 Seed Fingerprint";
const CAT_ZKEY = "Zcash Viewing / Spending Key or Address";
const CAT_ZADDR = "Transparent / Sprout / Extended Key";
const CAT_BIP39 = "BIP-39 Mnemonic Seed Phrase";
const CAT_SECRET = "Quoted Config Secret / pwhash";
const CAT_USER = "RPC Username Credential";
const CAT_ONION = "Tor v3 Hidden Service";
const CAT_UNQ = "Unquoted Config Secret / CLI Flag";

export const RED_PEM = "[REDACTED_PEM_KEY]";
const RED_AUTH = "[REDACTED_AUTH]";
const RED_RPCAUTH = "[REDACTED_RPCAUTH]";
const RED_MNEM = "[REDACTED_MNEMONIC]";
const RED_SECRET = "[REDACTED_SECRET]";
const RED_USER = "[REDACTED_USER]";

export function incCat(counts: Record<string, number>, cat: string, n = 1): void {
  counts[cat] = (counts[cat] ?? 0) + n;
}

function isJsonWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

const isHws = (c: number) => c === 32 || c === 9;

function skipHws(s: string, i: number, end = s.length): number {
  while (i < end && isHws(s.charCodeAt(i))) i += 1;
  return i;
}

function skipHwsBack(s: string, i: number, min: number): number {
  while (i >= min && isHws(s.charCodeAt(i))) i -= 1;
  return i;
}

function parseHexAt(s: string, p: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i += 1) {
    const c = s.charCodeAt(p + i);
    const d = c >= 48 && c <= 57 ? c - 48 : (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : -1;
    if (d < 0) return -1;
    v = (v << 4) | d;
  }
  return v;
}

function scanTailKeyAssign(s: string, start: number, end: number, allowColon = false): number {
  let k = skipHwsBack(s, end - 1, start);
  const c = k >= start ? s.charCodeAt(k) : 0;
  if (c !== 61 && !(allowColon && c === 58)) return -1;
  k = skipHwsBack(s, k - 1, start) + 1;
  const keyEnd = k;
  while (k > start) {
    k = scanKeyIdStart(s, k, start, true);
    if (k > start && s.charCodeAt(k - 1) === 92 && hasOddPrecedingBackslashes(s, k, start)) {
      const ch = s.charCodeAt(k);
      const hn = ch === 117 ? 4 : ch === 120 ? 2 : 0;
      const hx = hn && k + hn < keyEnd ? parseHexAt(s, k + 1, hn) : -1;
      if (hx >= 0) {
        if (hn === 4 && isKeyIdChar(hx, true)) {
          k -= 1;
          continue;
        }
        k += hn + 1;
        break;
      }
      if ("bfnrt".includes(s[k]!)) k += 1;
    }
    break;
  }
  if (k >= keyEnd) return -1;
  if (!allowColon) {
    while (k > start && " \t,;".includes(s[k - 1]!)) k -= 1;
  }
  return k;
}

function endOfRedactedTriple(text: string, pos: number, delim: string, limit: number): number {
  if (pos + 16 >= limit || !text.startsWith("[REDACTED_", pos + 3)) return -1;
  const ce = text.indexOf(`]${delim}`, pos + 13);
  return ce !== -1 &&
    ce + 4 <= limit &&
    ce - pos < 35 &&
    !/[^A-Z0-9_]/.test(text.slice(pos + 13, ce)) &&
    (ce + 4 >= limit || text.charCodeAt(ce + 4) !== delim.charCodeAt(0))
    ? ce + 4
    : -1;
}

const quotedKvRepl =
  (tok: string) =>
  (_m: string, prefix: string, dbl?: string, sgl?: string, esc?: string, uncl?: string): string => {
    const e = esc ?? uncl!;
    const q = dbl ? '"' : sgl ? "'" : e[0] === "\\" ? e.slice(0, 2) : e[0]!;
    const cq = esc && !hasOddPrecedingBackslashes(esc, esc.length - 1, 2) ? q[1]! : q;
    return `${prefix}${q}${tok}${cq}`;
  };

const prefixRepl =
  (tok: string) =>
  (_m: string, prefix: string): string =>
    `${prefix}${tok}`;

function readArmorTag(s: string, pos: number, lim = s.length): string | null {
  const ts = pos + 11;
  const cd = s.indexOf(PEM_SUFFIX, ts);
  return cd !== -1 && cd < lim && cd > ts && /^[A-Za-z0-9 ./+#_-]+$/.test(s.slice(ts, cd))
    ? s.slice(ts, cd)
    : null;
}

const PEM_HDR_CONT_RE =
  /^(?:(?:Proc-Type|DEK-Info|Cipher|Hash|Version|Comment|Charset|MessageID):[ \t]*\S.*|Bag Attributes(?:[ \t]*$|[ \t]*:.*)|->[ \t]+\S.*|---(?:[ \t]+\S.*|$)|\[REDACTED_[A-Z0-9_]+\][A-Za-z0-9][A-Za-z0-9+/]{3,}={0,2}|=[A-Za-z0-9+/]{4})$/i;
const PEM_B64_CONT_RE =
  /^(?:(?:MII|MHc|MC4|MFk|lQ|b3BlbnNzaC|YWdl)[A-Za-z0-9+/]*={0,2}|(?=[A-Za-z0-9+/]*[A-Z0-9+/])[A-Za-z0-9+/]{2,}==|(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])(?:(?=(?:[A-Za-z0-9+/]*[+/0-9]|[A-Za-z0-9+/]*[A-Z]{2}))(?:(?:[A-Za-z0-9+/]{4})+[A-Za-z0-9+/]{3}=|(?![A-Z]?[a-z]+=$)(?=[A-Za-z0-9+/]*[A-Z]{2})[A-Za-z0-9+/]{6,}=)|(?:[A-Za-z0-9+/]{4}){7,}[A-Za-z0-9+/]{3}=|(?=[A-Za-z0-9+/]*[+/])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{12,}={0,2}|(?![\da-fA-F]+$)[A-Za-z0-9+/]{40,}={0,2}))$/;
const PEM_PROSE_CONT_RE =
  /^(?!(?:INFO|WARN(?:ING)?|ERR(?:OR)?|DEBUG|TRACE|FATAL|CRITICAL|NOTICE)\b)[a-z][a-z0-9]*(?:[ \t]+[a-z0-9]+)+$/i;
const PEM_BAG_ATTR_KV_RE = /^(?:localKeyID|friendlyName|Key Attributes|subject|issuer)[ \t]*[:=]/i;
const ARMOR_SKIP_PAYLOAD_RE = /^(?:\\{1,2}(?:[nrt]|[ \t]*(?=\r?\n|$))|\[REDACTED_[A-Z0-9_]+\])/;
const PEM_SENSITIVE_TAG_RE = /PRIVATE KEY|AGE ENCRYPTED FILE/i;

function scrubPemBlocks(text: string, countsByCategory: Record<string, number>): RuleResult {
  const firstBegin = text.indexOf(PEM_BEGIN_PREFIX);
  if (firstBegin === -1) {
    return [text, 0];
  }

  const hasEndPrefix = text.indexOf(PEM_END_PREFIX, firstBegin) !== -1;
  const lastEndByTag = new Map<string, number>();

  let triDqOk = text.includes('"""');
  let triSqOk = text.includes("'''");
  let qScanPos = 0;
  let lineStart = 0;
  let nextNl = text.indexOf("\n", 0);
  let tok = "";
  let triClose = -1;
  let crossOk = false;
  let crossedNl = false;
  let escDq = false;
  let escCrossOk = false;
  let innerTok = "";
  let cachedClose = -2;
  let lastLine1Cont = false;
  let lastHasEnd = false;

  const resetQ = (): void => {
    tok = innerTok = "";
    crossOk = crossedNl = escDq = escCrossOk = false;
    cachedClose = -2;
  };

  const skipArmorPrefix = (p: number, lim: number): number => {
    while (p < lim) {
      const ch = text.charCodeAt(p);
      if (isJsonWs(ch)) p += 1;
      else {
        const m =
          ch === 92 || (ch === 91 && !text.startsWith(RED_PEM, p))
            ? ARMOR_SKIP_PAYLOAD_RE.exec(text.slice(p, Math.min(lim, p + 48)))
            : null;
        if (!m) break;
        p += m[0].length;
      }
    }
    return p;
  };

  const hasBody = (p: number, lim: number): boolean =>
    p < lim && !text.startsWith(PEM_BEGIN_PREFIX, p) && !text.startsWith(PEM_END_PREFIX, p);

  const hasUnclosedPayload = (startPos: number, limit: number): boolean =>
    hasBody(skipArmorPrefix(startPos, limit), limit);

  const scanPemCont = (
    from: number,
    limit: number,
    stopOnBad: boolean,
    hasEnd: boolean,
  ): number => {
    let pos = from;
    let lastGood = from;
    let sawBag = false;
    let sawStrict = false;
    const isStrict = (ln: string): boolean =>
      !ln.startsWith(RED_PEM) &&
      (PEM_HDR_CONT_RE.test(ln) ||
        PEM_B64_CONT_RE.test(ln) ||
        (sawBag && PEM_BAG_ATTR_KV_RE.test(ln)));
    const ret = (ok = false) =>
      stopOnBad ? (hasEnd || sawStrict ? lastGood : from) : ok && (hasEnd || sawStrict) ? 1 : -1;
    while (pos < limit) {
      const eol = text.indexOf("\n", pos);
      const le = eol === -1 || eol > limit ? limit : eol;
      const rawLine = text.slice(pos, le);
      const line = rawLine.trim();
      if (line) {
        if (line.startsWith(PEM_BEGIN_PREFIX) || line.startsWith(PEM_END_PREFIX)) return ret();
        const strict = isStrict(line);
        if (
          !strict &&
          !PEM_PROSE_CONT_RE.test(line) &&
          !(hasEnd && /^[A-Za-z0-9+/]{2,}={0,2}$/.test(line))
        ) {
          if (stopOnBad) {
            const dq = rawLine.indexOf('"'),
              sq = rawLine.indexOf("'");
            const qIdx = dq !== -1 && (sq === -1 || dq < sq) ? dq : sq;
            const q = hasOddPrecedingBackslashes(rawLine, qIdx) ? qIdx - 1 : qIdx;
            const pfx = q > 0 ? rawLine.slice(0, q).trim() : "";
            const nc = rawLine[qIdx + 1];
            if (
              pfx &&
              isStrict(pfx) &&
              !(
                pfx.endsWith("=") &&
                !pfx.endsWith("==") &&
                (classifySensitiveJsonKey(pfx.slice(0, -1)) !== 0 || nc === ":" || nc === "=")
              )
            ) {
              return pos + q;
            }
          }
          return ret();
        }
        if (strict) {
          sawStrict = true;
          if (!hasEnd && !stopOnBad) return 1;
        }
        if (/^Bag Attributes/i.test(line)) sawBag = true;
        lastGood = le > pos && text.charCodeAt(le - 1) === 13 ? le - 1 : le;
      }
      if (eol === -1 || le >= limit) break;
      pos = eol + 1;
    }
    return ret(true);
  };

  const findClose = (
    headerEnd: number,
    delim: string,
    allowCross: boolean,
    nextEnd: number,
    endTagLen = 0,
  ): number => {
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    let p = headerEnd;
    while ((p = text.indexOf(delim, p)) !== -1) {
      if (!allowCross && p >= lineEnd) return -1;
      if (delim[0] !== "'" && hasOddPrecedingBackslashes(text, p)) {
        p += 1;
        continue;
      }
      if (delim.length === 3) return p;
      if (p < lineEnd) {
        if (hasUnclosedPayload(headerEnd, p)) return p;
        if (hasNonWsOnLineAfter(text, p + delim.length)) return p;
        const q = skipJsonWs(text, p + delim.length);
        if (!hasBody(q, text.length)) return p;
        let hasMatchingEnd = false;
        if (nextEnd >= q) {
          const nb = text.indexOf(PEM_BEGIN_PREFIX, q);
          const endLineStart = text.lastIndexOf("\n", nextEnd - 1) + 1;
          const endAfter = nextEnd + PEM_END_PREFIX.length + endTagLen + PEM_SUFFIX.length;
          hasMatchingEnd =
            (nb === -1 || nb > nextEnd) &&
            !text.slice(q, nextEnd).includes(RED_PEM) &&
            !text.slice(endLineStart, nextEnd).trim() &&
            (endAfter >= text.length || !isAlnumAscii(text.charCodeAt(endAfter)));
          if (hasMatchingEnd && scanPemCont(q, endLineStart, false, true) === 1) {
            return -2;
          }
        }
        const eol = text.indexOf("\n", q);
        if (
          scanPemCont(
            q,
            hasMatchingEnd && eol !== -1 ? eol : text.length,
            false,
            hasMatchingEnd,
          ) === 1
        ) {
          lastHasEnd = hasMatchingEnd;
          return -3;
        }
        return p;
      }
      const k0 = p + delim.length;
      const k = skipHws(text, k0);
      if (k >= text.length || ",}];)\n\r+".includes(text[k]!)) return p;
      const wsAfter = k > k0;
      const sol = text.lastIndexOf("\n", p - 1) + 1;
      const kb = skipHwsBack(text, p - 1, sol);
      const kbc = kb >= sol ? text.charCodeAt(kb) : -1;
      const nextUnesc = (from: number, end: number): number => {
        let q = from;
        while ((q = text.indexOf(delim, q)) !== -1 && q < end) {
          if (delim[0] === "'" || !hasOddPrecedingBackslashes(text, q)) return q;
          q += 1;
        }
        return -1;
      };
      let b64PadEnd = false;
      if (kbc === 61) {
        const solTok = text.slice(sol, kb + 1).trim();
        const nq = nextUnesc(k0, lineEndFrom(text, k0));
        const pc = nq > k0 ? text.charCodeAt(nq - 1) : 0;
        b64PadEnd =
          !":=".includes(text[k]!) &&
          PEM_B64_CONT_RE.test(solTok) &&
          (solTok.endsWith("==") ||
            ((!(solTok.length & 3) ||
              wsAfter ||
              text[k] === "#" ||
              nq === -1 ||
              isHws(pc) ||
              pc === 34 ||
              pc === 39 ||
              isQuoteOpenerChar(pc)) &&
              !classifySensitiveJsonKey(solTok.slice(0, -1))));
      }
      if (
        text[k] === "#"
          ? wsAfter || (kbc !== -1 && (!isQuoteOpenerChar(kbc) || b64PadEnd))
          : kbc === -1
            ? wsAfter
            : (!isQuoteOpenerChar(kbc) ||
                b64PadEnd ||
                (wsAfter && kb === p - 1 && (kbc === 61 || kbc === 43))) &&
              ((text[k] !== ":" && text[k] !== "=") || nextUnesc(sol, p) === -1)
      ) {
        return p;
      }
      p += delim.length;
    }
    return -1;
  };

  const getClosePos = (
    beginPos: number,
    headerEnd: number,
    nextEnd: number,
    endTagLen: number,
  ): number => {
    lastLine1Cont = false;
    lastHasEnd = false;
    while (qScanPos < beginPos) {
      if (tok.length === 3) {
        if (triClose >= beginPos) break;
        qScanPos = triClose + 3;
        resetQ();
        triClose = -1;
        if (nextNl !== -1 && qScanPos > nextNl) {
          lineStart = text.lastIndexOf("\n", qScanPos - 1) + 1;
          nextNl = text.indexOf("\n", lineStart);
        }
        continue;
      }
      const c = text.charCodeAt(qScanPos);
      if (c === 10) {
        if (crossOk || (!tok && escCrossOk)) {
          crossedNl = Boolean(tok);
          if (!escCrossOk) {
            if (escDq) cachedClose = -2;
            escDq = false;
          }
        } else {
          resetQ();
        }
        qScanPos += 1;
        lineStart = qScanPos;
        nextNl = text.indexOf("\n", lineStart);
        continue;
      }
      if ((tok === "" || tok === '"') && c === 92 && qScanPos + 1 < beginPos) {
        const nc = text.charCodeAt(qScanPos + 1);
        if (nc === 10) {
          qScanPos += 1;
          continue;
        }
        if (nc === 34) {
          const k = skipHwsBack(text, qScanPos - 1, lineStart);
          escCrossOk = !escDq && (k < lineStart || isQuoteOpenerChar(text.charCodeAt(k)));
          escDq = !escDq;
          cachedClose = -2;
        }
        qScanPos += 2;
        continue;
      }
      if (tok === "" && c === 35) {
        qScanPos = nextNl !== -1 && nextNl < beginPos ? nextNl : beginPos;
        continue;
      }
      if ((c === 34 || c === 39) && (c === 34 || !isWordAposAt(text, lineStart, qScanPos))) {
        const qCh = text[qScanPos]!;
        if (tok === "" || crossedNl) {
          const k = skipHwsBack(text, qScanPos - 1, lineStart);
          const opener = k < lineStart || isQuoteOpenerChar(text.charCodeAt(k));
          const tri = c === 34 ? '"""' : "'''";
          if (
            (c === 34 ? triDqOk : triSqOk) &&
            (tok === "" || (k >= lineStart && opener)) &&
            text.startsWith(tri, qScanPos)
          ) {
            const tc = findClose(qScanPos + 3, tri, true, -1);
            if (tc !== -1) {
              let ex = 0;
              while (ex < 2 && text[tc + 3 + ex] === tri[0]) ex += 1;
              tok = tri;
              innerTok = "";
              triClose = tc + ex;
              crossOk = crossedNl = escDq = escCrossOk = false;
              qScanPos += 3;
              continue;
            }
            if (c === 34) triDqOk = false;
            else triSqOk = false;
          }
          if (tok === "") {
            tok = qCh;
            innerTok = "";
            crossOk = k >= lineStart && opener;
            crossedNl = false;
          } else if (qCh === innerTok) {
            innerTok = "";
          } else {
            let a = qScanPos + 1;
            if (qCh === tok) a = skipHws(text, a);
            if (
              !innerTok &&
              k >= lineStart &&
              opener &&
              (qCh !== tok || (a < text.length && !",}]);\n\r".includes(text[a]!)))
            ) {
              innerTok = qCh;
            } else {
              if (qCh === tok) resetQ();
              qScanPos += 1;
              continue;
            }
          }
          cachedClose = -2;
          qScanPos += 1;
          continue;
        }
        if (qCh === tok) resetQ();
      }
      qScanPos += 1;
    }

    if (tok.length === 3) return triClose;
    if (!escDq && !tok) return -1;
    if (cachedClose === -3) {
      lastLine1Cont = true;
      return -1;
    }
    if (cachedClose === -1 || cachedClose >= headerEnd) return cachedClose;
    const tryClose = (d: string, cr: boolean) => findClose(headerEnd, d, cr, nextEnd, endTagLen);
    let r = tryClose(escDq ? '\\"' : tok, escDq || crossOk);
    const upd = (o: number) => {
      if (o >= 0 ? r === -1 || o < r : r === -1 && o <= -2) r = o;
    };
    if (escDq && r >= -1 && tok) upd(tryClose(tok, crossOk));
    if (innerTok && r >= -1) upd(tryClose(innerTok, true));
    if (r === -3) {
      lastLine1Cont = true;
      cachedClose = -3;
      return -1;
    }
    cachedClose = r < 0 ? -1 : r;
    return cachedClose;
  };

  let out = "",
    outCursor = 0,
    count = 0,
    beginPos = firstBegin;

  while (beginPos !== -1) {
    const tag = readArmorTag(text, beginPos);
    if (!tag) {
      const cd = text.indexOf(PEM_SUFFIX, beginPos + 11);
      if (cd === -1) break;
      beginPos = text.indexOf(PEM_BEGIN_PREFIX, cd);
      continue;
    }
    const headerEnd = beginPos + 16 + tag.length;
    let nextEnd = hasEndPrefix ? (lastEndByTag.get(tag) ?? -2) : -1;
    if (nextEnd === -2 || (nextEnd !== -1 && nextEnd < headerEnd)) {
      nextEnd = text.indexOf(`${PEM_END_PREFIX}${tag}${PEM_SUFFIX}`, headerEnd);
      lastEndByTag.set(tag, nextEnd);
    }
    const closePos = getClosePos(beginPos, headerEnd, nextEnd, tag.length);

    let matchEnd = -1;
    let isClosed = false;
    if (nextEnd !== -1 && !lastLine1Cont) {
      const blockEnd = nextEnd + PEM_END_PREFIX.length + tag.length + PEM_SUFFIX.length;
      if (closePos === -1 || blockEnd <= closePos) {
        matchEnd = blockEnd;
        isClosed = true;
      }
    }
    if (matchEnd === -1) {
      if (PEM_SENSITIVE_TAG_RE.test(tag)) {
        const limit = closePos !== -1 ? closePos : text.length;
        let unclosedEnd = limit;
        let payloadStart = headerEnd;
        const firstNl = text.indexOf("\n", headerEnd);
        const scanFrom = (ps: number, hasEnd = false) => {
          payloadStart = ps;
          unclosedEnd = scanPemCont(ps, limit, true, hasEnd);
        };
        if (closePos === -1 || (firstNl !== -1 && closePos > firstNl)) {
          if (lastLine1Cont) {
            if (firstNl !== -1) scanFrom(firstNl + 1, lastHasEnd);
          } else {
            const p = skipArmorPrefix(headerEnd, limit);
            if (p < limit && (firstNl === -1 || p < firstNl)) {
              const qLen =
                beginPos >= 2 && text.startsWith('\\"', beginPos - 2) && text.startsWith('\\"', p)
                  ? 2
                  : text.charCodeAt(p) === 34 || text.charCodeAt(p) === 39
                    ? 1
                    : 0;
              if (qLen > 0) {
                let r = skipHws(text, p + qLen, limit);
                if (r < limit && text.charCodeAt(r) === 13) r += 1;
                if (r < limit && text.charCodeAt(r) === 10) scanFrom(r + 1);
                else unclosedEnd = payloadStart;
              }
            } else if (firstNl !== -1 && firstNl < limit) {
              scanFrom(firstNl + 1);
            }
          }
        }
        if (unclosedEnd > payloadStart && hasUnclosedPayload(payloadStart, unclosedEnd)) {
          let ok = true;
          if (payloadStart === headerEnd) {
            const singleLine = firstNl === -1 || firstNl >= unclosedEnd;
            if (singleLine || closePos === -1) {
              const l1 = text.slice(headerEnd, singleLine ? unclosedEnd : firstNl).trim();
              if (
                l1 &&
                !l1.includes("\\n") &&
                !PEM_HDR_CONT_RE.test(l1) &&
                !PEM_B64_CONT_RE.test(l1)
              ) {
                if (singleLine) ok = false;
                else {
                  scanFrom(firstNl + 1);
                  ok = unclosedEnd > payloadStart && hasUnclosedPayload(payloadStart, unclosedEnd);
                }
              }
            }
          }
          if (ok) matchEnd = unclosedEnd;
        }
      }
    }
    if (matchEnd !== -1) {
      let pemTrail = "";
      if (isClosed) {
        const nlPos = text.indexOf("\n", beginPos);
        if (tok.length === 1 && !crossedNl && nlPos !== -1 && nlPos < nextEnd) {
          const le = lineEndFrom(text, matchEnd);
          let bad = closePos === -1 || closePos > le;
          for (
            let u = matchEnd;
            !bad && (u = text.indexOf(tok, u)) !== -1 && u < closePos;
            u += 1
          ) {
            if (tok === "'" || !hasOddPrecedingBackslashes(text, u, matchEnd)) bad = true;
          }
          if (bad && hasNonWsOnLineAfter(text, matchEnd)) pemTrail = "\n";
        }
      }
      out += text.slice(outCursor, beginPos) + RED_PEM + pemTrail;
      outCursor = matchEnd;
      count += 1;
      beginPos = text.indexOf(PEM_BEGIN_PREFIX, matchEnd);
      continue;
    }

    beginPos = text.indexOf(PEM_BEGIN_PREFIX, headerEnd - 5);
  }

  if (!count) return [text, 0];
  incCat(countsByCategory, CAT_PEM, count);
  return [out + text.slice(outCursor), count];
}

// Disjoint backslash-parity bodies for escaped strings (`\"...\"`, `\'...\'`)
const KV_EQ = "[ \\t]*[:=][ \\t]*";
const AUTH_HDR = "(?:Proxy-)?Authorization";
const RED_GUARD = "\\[REDACTED_";
const Q_DELIM_STOP = String.raw`[ \t]*(?:[,;}\]]\s*(?:(?:[\w.-]+|"(?:\\.|[^"\\\r\n])+"|'[^'\r\n]+')${KV_EQ}|[,;{}\[\]#\r\n]|$)|[#\r\n]|$)`;
const escBody = (q: string) => {
  const b = String.raw`${q}(?!${Q_DELIM_STOP})|[^${q}\\\r\n]`;
  return String.raw`(?:\\\\(?:\\[^\r\n]|${b})|\\[^${q}\\\r\n]|${b})`;
};
const ESCAPED_DQ_BODY = escBody('"');
const ESCAPED_SQ_BODY = escBody("'");
const digQ = (q: string, e: string) =>
  String.raw`${q}(?:\\[^\r\n]|[^${q}\\\r\n])*${q}|\\${q}${e}*(?:\\${q}|(?:\\\\)?${q}(?=[,;\r\n]|$))`;
const unclAll = (g = "") =>
  `${['"', "'"].map((q) => String.raw`${q}${g}[ \t]*(?=\S)(?:\\[^\r\n]|[^${q}\\\r\n])*`).join("|")}|${['"', "'"].map((q) => String.raw`\\${q}${g}[ \t]*(?=\S)(?!\\?${q})(?:\\\\\\${q}|\\\\|\\[^${q}\\\r\n]|[^\\\r\n])*`).join("|")}`;
const AUTH_SCHEME = "(?:Basic|Bearer|Digest)[ \\t]+";
const AUTH_HDR_U = "(?:(?:\\\\u00[57]0|P)roxy-)?(?:\\\\u00[46]1|A)uthorization";
const AUTH_GLUED_NEG = `(?!${AUTH_HDR_U}${KV_EQ}(?:["']|\\\\")?${AUTH_SCHEME})`;
const DIGEST_VAL = `(?:${digQ('"', ESCAPED_DQ_BODY)}|${digQ("'", ESCAPED_SQ_BODY)}|(?:${AUTH_GLUED_NEG}[^\\s"'\\\\,;})\\[\\]])+)`;
const DIGEST_KEY = String.raw`[\w.-]+[ \t]*=[ \t]*`;
const DIGEST_KV = DIGEST_KEY + DIGEST_VAL;
const DIGEST_UNCL_VAL = `(?:${unclAll()})\\\\?(?=\\r|\\n|$)`;
const DIGEST_PARAM_NAME_CORE =
  "(?:[a-z0-9_]*realm|nonce|response|uri|username|userhash|opaque|cnonce|nc|qop|algorithm|stale|domain|charset)";
const DIGEST_CONT_PFX = `(?:[ \\t]*,[ \\t]*(?:(${DIGEST_PARAM_NAME_CORE})|[\\w.-]+)|(?:[ \\t]*;[ \\t]*|[ \\t]+)(${DIGEST_PARAM_NAME_CORE}))[ \\t]*=[ \\t]*`;
const DIGEST_PARAMS = `${DIGEST_KV}(?:${DIGEST_CONT_PFX}${DIGEST_VAL})*`;

const ODD_BS_NL_ESC = String.raw`(?<!\\)(?:\\\\)*\\[bfnrt]`;
const WORD_OR_ESC_START = `(?<=^|\\W|${ODD_BS_NL_ESC})`;
const PFX_BOUNDARY = String.raw`(?:^|[\s${SENTINEL_CHAR}{,;([}"'\]]|${ODD_BS_NL_ESC})`;
const KEY_BOUNDARY = `(?<=${PFX_BOUNDARY})`;
const OPT_KEY_QUOTE = String.raw`(?:\\"|["'])?`;
const SGL_ESC_BODY = String.raw`(?:\\'(?!${Q_DELIM_STOP})|\\[^'\r\n]|[^'\\\r\n])+`;

const quotedValAlts = (guard: string): string => {
  const g = `(?!${guard})`;
  return `(?:("${g}(?:\\\\.|[^"\\\\\\r\\n])+")|('${g}(?:(?:${SGL_ESC_BODY})'|[^'\\r\\n]+'))|(\\\\"${g}${ESCAPED_DQ_BODY}+(?:\\\\"|(?:\\\\\\\\)?"(?=${Q_DELIM_STOP}))|\\\\'${g}${ESCAPED_SQ_BODY}+(?:\\\\'|(?:\\\\\\\\)?'(?=${Q_DELIM_STOP})))|((?:${unclAll(g)})\\\\?(?=\\r|\\n|$)))`;
};
const QUOTED_SECRET_ALTS = quotedValAlts(`${RED_GUARD}|__cookie__:${RED_GUARD}`);
const QUOTED_USER_ALTS = quotedValAlts(RED_GUARD);
const mkUnqTail = (extra: string, neg = "") =>
  `(?:${neg}${String.raw`(?:\\[^"'fnrt\\\r\n]|\\\\(?![\\"'fnrt])|[^\s"'\\\r\n`}${extra}${String.raw`,;})\]\[])`})+`;
const UNQUOTED_TAIL_SEMI = mkUnqTail("");
const UNQUOTED_TAIL_HASH = mkUnqTail("#");
const ZCASH_KEY_CORE =
  "(?:u(?:view|ivk|sk)?(?:regtest|test)?1|u(?:reg)?testview1|zxview(?:(?:reg)?testsapling|s)1?|z(?:(?:reg)?testsapling1?|s1)|tex(?:regtest|test)?1|secret-extended-key-(?:regtest|test|main)1?)[a-z0-9]{16,}";
const ZCASH_ADDR_CORE =
  "(?:(?:xprv|tprv)[A-Za-z0-9]{40,120}|(?:zc|zt)[A-Za-z0-9]{93}|SK[1-9A-HJ-NP-Za-km-z]{48,55}|(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51}|[9c][1-9A-HJ-NP-Za-km-z]{50,51})|t[123m][A-Za-z0-9]{25,38})";

const KEY_PREFIX_PART = "(?:[_-]?(?:[a-z0-9]+[_-]+)*)";
const UNQUOTED_SECRET_KEYS = `${KEY_PREFIX_PART}(?:rpc[_-]?password|pwhash|password|passphrase|cookie|secret|api[_-]?key|private[_-]?key|encryption[_-]?key|token)`;
const MNEM_KEYS = `${KEY_PREFIX_PART}(?:mnemonic|(?:seed|recovery)[_-]?(?:phrase|words)|backup[_-]?phrase)`;
const SECRET_KEYS = `(?:${UNQUOTED_SECRET_KEYS}|${MNEM_KEYS})`;
const CAMEL_WORDS =
  "Password|Passphrase|Pwhash|Cookie|Secret|ApiKey|APIKey|PrivateKey|EncryptionKey|Token";
const CAMEL_SECRET_HINT_RE = new RegExp(`[\\w-](?:${CAMEL_WORDS})`);
const CAMEL_SECRET_SUFFIX =
  "(?:Key|Hash|Str(?:ing)?|Val(?:ue)?|Id|Hex|Bytes|Salt|Raw|B64|Text|Pass|Data|Material|Encoded|Encrypted|[0-9])*";
const CAMEL_SECRET_KEY_CORE = `(?:[\\w-]+(?:${CAMEL_WORDS})${CAMEL_SECRET_SUFFIX})`;
const CAMEL_SECRET_KEY_FULL_RE = new RegExp(`^${CAMEL_SECRET_KEY_CORE}$`);
const USER_KEYS = "(?:rpc[_-]?user|validator[_-]?user|db[_-]?user|user)";

const mkSep = (w: string) => `(?:,${w}*|${w}+(?:,${w}*)?)`;
const BIP39_WS = `(?:[\\s${SENTINEL_CHAR}]|\\\\+[bfrnt])`;
const BIP39_SEP = mkSep(BIP39_WS);
const BIP39_WORD_CORE = "(?:\\d{1,2}[.)][ \\t]*)?[a-zA-Z]{3,8}\\b(?!\\s*[:=])";

const hasColonOrEq = (s: string): boolean => s.includes("=") || s.includes(":");
const IPV6_HINT_RE = /:[\da-fA-F]{1,4}:/;
const hasNChars = (s: string, ch: string, n: number): boolean => {
  for (let i = 0, p = -1; i < n; i += 1) if ((p = s.indexOf(ch, p + 1)) === -1) return false;
  return true;
};
const hasIpv6Colons = (s: string): boolean =>
  s.includes("::") || (IPV6_HINT_RE.test(s) && hasNChars(s, ":", 6));
const hasThreeDots = (s: string): boolean => hasNChars(s, ".", 3);

const UNIX_HOME_PREFIX = "/home/";
const MAC_HOME_PREFIX = "/Users/";
const WIN_USERS_SEG = "Users";

const SHORT_RULE_KEY_RE =
  /user|pass|token|secret|pwhash|cookie|key|rpcauth|mnemonic|phrase|words|authorization/i;
const WIN_USERS_HINT_RE = new RegExp(`${WIN_USERS_SEG}\\\\`, "i");

function mightMatchAnyRule(s: string): boolean {
  const len = s.length;
  if (len < 6) return len >= 3 && s.includes("::");
  return (
    len >= 27 ||
    s.includes("\\") ||
    s.includes("::") ||
    IPV6_HINT_RE.test(s) ||
    (len >= 7 && hasThreeDots(s)) ||
    s.includes(UNIX_HOME_PREFIX) ||
    s.includes(MAC_HOME_PREFIX) ||
    (s.includes("://") && s.includes("@")) ||
    (hasColonOrEq(s) && (SHORT_RULE_KEY_RE.test(s) || /[|>]/.test(s))) ||
    (len >= 18 && (ZCASH_KEY_HINT_RE.test(s) || /zip32seedfp1|\.onion/i.test(s)))
  );
}

const POSIX_USER_PATH_RE = new RegExp(
  `(?:(?<![a-zA-Z0-9._\\-\\]])|(?<=${ODD_BS_NL_ESC}))(?:${UNIX_HOME_PREFIX}|${MAC_HOME_PREFIX})[a-zA-Z0-9._-]+(?:/[^\\s"'\\\\\\r\\n,;}\\]]*)?`,
  "g",
);

const WIN_SEG = String.raw`[^\\\s${SENTINEL_CHAR}"'\r\n,;}\]]`;
const winTail = (s: string) =>
  `${s}${WIN_USERS_SEG}${s}${WIN_SEG}+(?:${s}${WIN_SEG}+)*(?:${s}(?![\\\\"']))?`;
const WIN_USER_PATH_RE = new RegExp(
  `[A-Za-z]:(?:${winTail("(?:\\\\\\\\)+")}|${winTail("\\\\")})`,
  "gi",
);

// BIP-39 dictionary imported from ./bip39Words.ts

const CANON_BIP39_WS = `[\\s${SENTINEL_CHAR}]`;
const CANON_BIP39_SEP = mkSep(CANON_BIP39_WS);
const CANON_BIP39_WORD = "(?:\\d{1,2}[.)][ \\t]*)?[a-zA-Z]{3,8}";
const CANON_BIP39_RE = new RegExp(
  `^${CANON_BIP39_WORD}(?:${CANON_BIP39_SEP}${CANON_BIP39_WORD}){11,23}$`,
);
const BIP39_EDGE_WS_RE = new RegExp(`^${CANON_BIP39_WS}+|${CANON_BIP39_WS}+$`, "g");

const bip39Ok = (w: RegExpMatchArray | null): boolean =>
  !!(
    w &&
    VALID_BIP39_WORD_COUNTS.has(w.length) &&
    w.every((x) => BIP39_ENGLISH_WORDS.has(x.toLowerCase()))
  );

function isCanonicalBip39Text(cleaned: string): boolean {
  let end = cleaned.length;
  while (end > 0 && ".,;!?".includes(cleaned[end - 1]!)) end -= 1;
  const s = end === cleaned.length ? cleaned : cleaned.slice(0, end);
  return s.length >= 47 && CANON_BIP39_RE.test(s) && bip39Ok(s.match(/[a-zA-Z]{3,8}/g));
}

const TOML_KEY_BEFORE_MULTILINE_RE = new RegExp(
  `${PFX_BOUNDARY}(?:(["'])([\\w.-]+)\\1|(\\\\")([\\w.-]+)\\\\"|([\\w.-]+))[ \\t]*[:=][ \\t]*$`,
);
const TOML_SECRET_KEY_RE = new RegExp(`^${SECRET_KEYS}$`, "i");
const TOML_USER_KEY_RE = new RegExp(`^${USER_KEYS}$`, "i");
const TOML_PLACEHOLDER_ONLY_RE =
  /^\s*(?:(?:Basic|Bearer|Digest)\s+)?(?:__cookie__:)?\[REDACTED_[A-Z0-9_]+\]\s*$/;

const YAML_IND_BODY = "[|>](?:[+-]?([1-9])?|([1-9])[+-]?)";
const YAML_IND_RE = new RegExp(`^${YAML_IND_BODY}$`);
const YAML_BLOCK_HDR_RE = new RegExp(
  `(?:^|(?<=[\\s${SENTINEL_CHAR}{,;(["'\\]]|\\\\"))((?:-[ \\t]+)?(?:(["'])([\\w.-]+)\\2|([\\w.-]+))[ \\t]*:[ \\t]*)${YAML_IND_BODY}(?:[ \\t]+(?:#[^\\r\\n]*)?)?\\r?$`,
  "gm",
);

function classifyMultilineKeyBody(
  keyName: string,
  body: string,
  isBasicToml: boolean,
): [string, string] | null {
  if (body.includes("[REDACTED_") && TOML_PLACEHOLDER_ONLY_RE.test(body)) return null;
  const k = classifySensitiveJsonKey(keyName);
  if (k === 2) {
    const am = /^\s*(Basic|Bearer|Digest)(\s+)\S/i.exec(body);
    return !am ? null : [CAT_AUTH, `${am[1]}${/[\r\n]/.test(am[2]!) ? " " : am[2]!}${RED_AUTH}`];
  }
  return k === 1
    ? [CAT_RPCAUTH, RED_RPCAUTH]
    : body.length >= 47 &&
        isCanonicalBip39Text(
          (isBasicToml && body.includes("\\") ? body.replace(/\\\r?\n[ \t]*/g, " ") : body).trim(),
        )
      ? [CAT_BIP39, RED_MNEM]
      : k === 3
        ? [CAT_SECRET, RED_SECRET]
        : k === 4
          ? [CAT_USER, RED_USER]
          : null;
}

function scrubYamlBlockScalars(text: string, countsByCategory: Record<string, number>): RuleResult {
  if ((!text.includes("|") && !text.includes(">")) || !text.includes(":")) {
    return [text, 0];
  }
  let total = 0;
  if (text.includes("\\n")) {
    text = text.replace(/^[^\n]*\\n[^\n]*/gm, (ln) => {
      if (!ln.includes(":") || (!ln.includes("|") && !ln.includes(">"))) return ln;
      const [rt, rc] = scrubYamlBlockScalars(ln.replaceAll("\\n", "\n"), countsByCategory);
      if (rc === 0) return ln;
      total += rc;
      return rt.replaceAll("\n", "\\n");
    });
  }
  if (!text.includes("\n")) return [text, total];
  let out = "",
    outCursor = 0,
    count = 0;
  const len = text.length;
  YAML_BLOCK_HDR_RE.lastIndex = 0;
  for (let hm: RegExpExecArray | null; (hm = YAML_BLOCK_HDR_RE.exec(text)) !== null; ) {
    const nl = text.indexOf("\n", YAML_BLOCK_HDR_RE.lastIndex);
    if (nl === -1) break;
    const sol = text.lastIndexOf("\n", hm.index - 1) + 1;
    const hwsEnd = skipHws(text, sol, hm.index + hm[1]!.length);
    const dashIndent = hm.index > hwsEnd ? 0 : hwsEnd - sol;
    const hasSeq = hm.index === hwsEnd && hm[1]![0] === "-";
    const keyIndent = hasSeq ? dashIndent + hm[1]!.search(/[^ \t-]/) : dashIndent;
    const exp = hm[5] ?? hm[6];
    let blockIndent = exp ? dashIndent + +exp : -1,
      scan = nl + 1,
      lastEnd = -1;
    while (scan < len) {
      const bNl = text.indexOf("\n", scan),
        bRawEnd = bNl === -1 ? len : bNl;
      const bEnd = bRawEnd > scan && text.charCodeAt(bRawEnd - 1) === 13 ? bRawEnd - 1 : bRawEnd;
      const ws = skipHws(text, scan, bEnd) - scan;
      if (scan + ws < bEnd) {
        if (
          ws < keyIndent ||
          (ws === keyIndent &&
            (hasSeq
              ? /^(?:-[ \t]+|(?:["'][^"'\r\n]+["']|[\w.-]+)[ \t]*:(?:[ \t]|$))/.test(
                  text.slice(scan + ws, bEnd),
                )
              : blockIndent === -1)) ||
          (blockIndent !== -1 && ws < blockIndent)
        )
          break;
        if (blockIndent === -1) blockIndent = ws;
        lastEnd = bEnd;
      }
      if (bNl === -1) {
        scan = len;
        break;
      }
      scan = bNl + 1;
    }
    const hit =
      lastEnd !== -1
        ? classifyMultilineKeyBody(hm[3] ?? hm[4] ?? "", text.slice(nl + 1, lastEnd), false)
        : null;
    if (hit) {
      out += text.slice(outCursor, hm.index + hm[1]!.length) + hit[1];
      outCursor = lastEnd;
      count += 1;
      incCat(countsByCategory, hit[0]);
      YAML_BLOCK_HDR_RE.lastIndex = scan;
    }
  }
  YAML_BLOCK_HDR_RE.lastIndex = 0;
  return count ? [out + text.slice(outCursor), total + count] : [text, total];
}

function scrubTomlMultilineStrings(
  text: string,
  countsByCategory: Record<string, number>,
): RuleResult {
  const hasTripleDq = text.includes('"""');
  const hasTripleSq = text.includes("'''");
  const hasEscTripleDq = text.includes('\\"\\"\\"');
  if (!hasTripleDq && !hasTripleSq && !hasEscTripleDq) {
    return [text, 0];
  }

  let out = "",
    outCursor = 0,
    scanPos = 0,
    count = 0;

  let curLineStart = 0,
    nextNewline = text.indexOf("\n", 0),
    lexPos = 0,
    inDq = false,
    inSq = false,
    lineHasComment = false,
    dqClosesOnLine = -2;

  const advanceLineTo = (pos: number): void => {
    while (nextNewline !== -1 && pos > nextNewline) {
      curLineStart = lexPos = nextNewline + 1;
      nextNewline = text.indexOf("\n", curLineStart);
      inDq = inSq = lineHasComment = false;
      dqClosesOnLine = -2;
    }
  };

  const syncLexerAfter = (pos: number): void => {
    advanceLineTo(pos);
    if (pos > lexPos) {
      const d = inDq && dqClosesOnLine >= pos;
      lexPos = pos;
      inDq = d;
      inSq = lineHasComment = false;
      if (!d) dqClosesOnLine = -2;
    }
  };

  const isInsideCommentOrSingleLineQuote = (openIdx: number, delim: string): boolean => {
    if (lineHasComment) return true;
    while (lexPos < openIdx) {
      const c = text.charCodeAt(lexPos);
      if (!inDq && !inSq) {
        if (c === 35) return (lineHasComment = true);
        if (c === 92) {
          lexPos += lexPos + 1 < openIdx ? 2 : 1;
          continue;
        }
        if (c === 34 || (c === 39 && !isWordAposAt(text, curLineStart, lexPos))) {
          if (text.startsWith(c === 34 ? '"""' : "'''", lexPos) && lexPos + 3 <= openIdx) {
            lexPos += 3;
          } else {
            if (c === 34) {
              inDq = true;
              dqClosesOnLine = -2;
            } else if (hasQuoteOpenerBefore(text, curLineStart, lexPos)) inSq = true;
            lexPos += 1;
          }
          continue;
        }
        lexPos += 1;
      } else if (inDq) {
        if (c === 92) lexPos += lexPos + 1 < openIdx ? 2 : 1;
        else {
          if (c === 34) {
            inDq = false;
            dqClosesOnLine = -2;
          }
          lexPos += 1;
        }
      } else {
        let ap: number;
        if (
          c === 92 &&
          lexPos + 2 < openIdx &&
          text.charCodeAt(lexPos + 1) === 39 &&
          (ap = skipHws(text, lexPos + 2, openIdx)) < openIdx &&
          !",;|})]".includes(text[ap]!)
        ) {
          lexPos += 2;
          continue;
        }
        if (c === 39) inSq = false;
        lexPos += 1;
      }
    }

    if (lineHasComment) return true;
    if (inSq || inDq) {
      if (delim !== "'''") return inSq || delim === '"""';
      const lineEnd = nextNewline === -1 ? text.length : nextNewline;
      let cl = inDq ? dqClosesOnLine : -2;
      if (cl === -2) {
        cl = -1;
        for (let k = openIdx + 3; k < lineEnd; k += 1) {
          const kc = text.charCodeAt(k);
          if (inDq && kc === 92) k += 1;
          else if (kc === (inDq ? 34 : 39)) {
            cl = k;
            break;
          }
        }
        if (inDq) dqClosesOnLine = cl;
      }
      if (cl < openIdx + 3) return false;
      const nextClose = text.indexOf("'''", openIdx + 3);
      return nextClose === -1 || nextClose + 3 > cl;
    }
    return false;
  };

  let nextDq = hasTripleDq ? text.indexOf('"""') : -1;
  let nextSq = hasTripleSq ? text.indexOf("'''") : -1;
  let nextEscDq = hasEscTripleDq ? text.indexOf('\\"\\"\\"') : -1;

  while (scanPos < text.length) {
    let openIdx = -1;
    let delim = "";
    const chk = (p: number, d: string): number => {
      if (p !== -1 && p < scanPos) p = text.indexOf(d, scanPos);
      if (p !== -1 && (openIdx === -1 || p < openIdx)) {
        openIdx = p;
        delim = d;
      }
      return p;
    };
    nextDq = chk(nextDq, '"""');
    nextSq = chk(nextSq, "'''");
    nextEscDq = chk(nextEscDq, '\\"\\"\\"');
    if (openIdx === -1) break;

    advanceLineTo(openIdx);
    if (isInsideCommentOrSingleLineQuote(openIdx, delim)) {
      scanPos = openIdx + delim.length;
      continue;
    }
    const ce =
      delim === '"""' || delim === "'''"
        ? endOfRedactedTriple(text, openIdx, delim, text.length)
        : -1;
    if (ce !== -1) {
      syncLexerAfter(ce);
      scanPos = ce;
      continue;
    }

    const prevPos = skipHwsBack(text, openIdx - 1, curLineStart);
    const prevCh = prevPos >= curLineStart ? text.charCodeAt(prevPos) : -1;
    if (prevPos >= curLineStart && !"=:[,;".includes(text[prevPos]!)) {
      if ((prevCh === 34 && delim === '"""') || (prevCh === 39 && delim === "'''")) {
        let skip = openIdx + 3;
        while (skip < text.length && text.charCodeAt(skip) === prevCh) skip += 1;
        scanPos = skip;
      } else {
        scanPos = openIdx + delim.length;
      }
      continue;
    }

    const bodyStart = openIdx + delim.length;
    let keyName = "";
    if (prevCh === 61 || prevCh === 58) {
      let kj = skipHwsBack(text, prevPos - 1, curLineStart);
      const postKeyEnd = kj + 1;
      const qc0 = kj >= curLineStart ? text.charCodeAt(kj) : 0;
      if (qc0 === 34 || qc0 === 39) {
        kj -= text.charCodeAt(kj - 1) === 92 ? 2 : 1;
      }
      let prefixStart = scanKeyIdStart(text, kj + 1, curLineStart, true);
      const pb = prefixStart > curLineStart ? text.charCodeAt(prefixStart - 1) : 32;
      if (
        qc0 !== 34 &&
        qc0 !== 39 &&
        prefixStart <= kj &&
        (isHws(pb) || pb === 123 || pb === 44 || pb === 59 || pb === 91)
      ) {
        keyName = text.slice(prefixStart, postKeyEnd);
      } else {
        while (prefixStart > curLineStart && `"'\\`.includes(text[prefixStart - 1]!)) {
          prefixStart -= 1;
        }
        prefixStart = Math.max(curLineStart, prefixStart - 2);
        const keyMatch = TOML_KEY_BEFORE_MULTILINE_RE.exec(
          `${text.slice(prefixStart, postKeyEnd)}=`,
        );
        if (!keyMatch) {
          scanPos = bodyStart;
          continue;
        }
        keyName = keyMatch[2] ?? keyMatch[4] ?? keyMatch[5] ?? "";
      }
      if (!SHORT_RULE_KEY_RE.test(keyName)) {
        const qc = text.indexOf(delim, bodyStart);
        if (qc === -1 || (qc - bodyStart < 47 && text.charCodeAt(qc - 1) !== 92)) {
          scanPos = bodyStart;
          continue;
        }
      }
    }

    let closeIdx = -1;
    let closeEnd = -1;
    let searchFrom = bodyStart;
    while (searchFrom < text.length) {
      const cand = text.indexOf(delim, searchFrom);
      if (cand === -1) break;
      if (delim !== "'''" && hasOddPrecedingBackslashes(text, cand, bodyStart)) {
        searchFrom = cand + (delim.length === 3 ? 1 : 2);
        continue;
      }
      let extra = 0;
      if (delim.length === 3) {
        const qc = delim.charCodeAt(0);
        while (extra < 2 && text.charCodeAt(cand + 3 + extra) === qc) extra += 1;
      }
      closeIdx = cand + extra;
      closeEnd = closeIdx + delim.length;
      break;
    }
    if (closeIdx === -1) {
      scanPos = bodyStart;
      continue;
    }

    const bodyLen = closeIdx - bodyStart;
    if ((!keyName && bodyLen < 47) || skipJsonWs(text, bodyStart, closeIdx) >= closeIdx) {
      syncLexerAfter(closeEnd);
      scanPos = closeEnd;
      continue;
    }

    const hit = classifyMultilineKeyBody(keyName, text.slice(bodyStart, closeIdx), delim !== "'''");
    if (hit) {
      out += text.slice(outCursor, bodyStart) + hit[1] + delim;
      outCursor = closeEnd;
      count += 1;
      incCat(countsByCategory, hit[0]);
    }

    syncLexerAfter(closeEnd);
    scanPos = closeEnd;
  }

  return count ? [out + text.slice(outCursor), count] : [text, 0];
}

function isLoopbackOrUnspecifiedIpv6(raw: string): boolean {
  let a = (raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw).split("%")[0]!;
  const lc = a.lastIndexOf(":");
  const t = a.slice(lc + 1);
  const v4 = t.includes(".");
  if (v4) {
    if (t !== "127.0.0.1" && t !== "0.0.0.0") return false;
    a = a.slice(0, lc + (a[lc - 1] === ":" ? 1 : 0));
  }
  const p = a.split("::");
  const l = p[0] ? p[0].split(":") : [];
  const r = p[1] ? p[1].split(":") : [];
  const n = v4 ? 6 : 8;
  if (p.length > 2 || (p.length === 2 ? l.length + r.length > n : l.length !== n)) return false;
  const last = p.length === 2 && !r.length ? "0" : (r.length ? r : l).pop()!;
  return (
    [...l, ...r].every((x) => /^0{1,4}$/.test(x)) &&
    (v4 ? /^(?:0{1,4}|[fF]{4})$/ : /^0{0,3}[01]$/).test(last)
  );
}

const IPV4_OCTET_PART = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_BODY_PART = `(?:${IPV4_OCTET_PART}\\.){3}${IPV4_OCTET_PART}`;
const IPV6_HEX_PART = "[\\da-fA-F]{1,4}";
const IPV6_CORE_PART =
  `(?:${IPV6_HEX_PART}:){7}${IPV6_HEX_PART}` +
  `|(?:${IPV6_HEX_PART}:){6}${IPV4_BODY_PART}` +
  `|(?:${IPV6_HEX_PART}(?::${IPV6_HEX_PART}){0,6})?::(?:(?:${IPV6_HEX_PART}:){0,5}${IPV4_BODY_PART}|${IPV6_HEX_PART}(?::${IPV6_HEX_PART}){0,6})?`;
const IPV6_Z = `(?:${IPV6_CORE_PART})(?:%[\\w.-]+)?`;
const IPV6_NETWORK_RE = new RegExp(
  `\\[${IPV6_Z}\\]|(?:(?<![:\\w\\[])|(?<=${ODD_BS_NL_ESC}))${IPV6_Z}(?![:\\w\\]]|\\.\\d)`,
  "g",
);

const AUTH_HEADER_HINT_RE = /authorization/i;
const RPCAUTH_HINT_RE = /rpcauth/i;
const ZCASH_KEY_HINT_RE =
  /(?:uview|utest|uregtest|uivk|usk|zxview|zregtestsapling|ztestsapling|zs1|u1|tex|secret-extended-key-)/i;
const ZCASH_ADDR_HINT_RE = /(?:xprv|tprv|zc|zt|SK|5[HJK]|[KL9c]|t[123m])[A-Za-z0-9]{25}/;
const UNQ_BAD_START = "[\"'{\\[#]|\\\\+[\"'fnrt]";
const SECRET_KW = "password|passphrase|pwhash|cookie|secret|key|token";
const SECRET_Q_HINT_RE = new RegExp(
  `(?:${SECRET_KW}|mnemonic|phrase|words)${OPT_KEY_QUOTE}${KV_EQ}(?:\\\\["']|["'])(?!["']{0,2}${RED_GUARD}|__cookie__:${RED_GUARD})`,
  "i",
);
const SECRET_U_HINT_RE = new RegExp(
  `(?:${SECRET_KW})${KV_EQ}(?!${RED_GUARD}|__cookie__:${RED_GUARD}|["'{[#\\r\\n]|\\\\+["'fnrt])`,
  "i",
);
const USER_KEY_HINT_RE = /user/i;
const kvHint =
  (minLen: number, hintRe: RegExp) =>
  (s: string): boolean =>
    s.length >= minLen && hasColonOrEq(s) && hintRe.test(s);

const quotedKvRule = (
  category: string,
  hintRe: RegExp,
  minLen: number,
  keys: string,
  alts: string,
  tok: string,
  flags: string,
): SanitizerRule => ({
  category,
  hint: kvHint(minLen, hintRe),
  regex: new RegExp(
    `(${KEY_BOUNDARY}${OPT_KEY_QUOTE}${keys}${OPT_KEY_QUOTE}${KV_EQ})${alts}`,
    flags,
  ),
  replace: quotedKvRepl(tok),
  guard: RULE_GUARD_QUOTED_KV,
});

const unquotedKvRule = (
  category: string,
  hintRe: RegExp,
  minLen: number,
  keys: string,
  negExtra: string,
  tail: string,
  tok: string,
  flags = "gim",
): SanitizerRule => ({
  category,
  hint: kvHint(minLen, hintRe),
  regex: new RegExp(
    `(${KEY_BOUNDARY}${keys}${KV_EQ})(?!${RED_GUARD}${negExtra}|${UNQ_BAD_START})(?!true\\b|false\\b|null\\b)${tail}`,
    flags,
  ),
  replace: (m, prefix) =>
    /:[ \t]*$/.test(prefix) && YAML_IND_RE.test(m.slice(prefix.length)) ? m : `${prefix}${tok}`,
});

const cliFlagRule = (
  category: string,
  minLen: number,
  flag: string,
  tok: string,
): SanitizerRule => ({
  category,
  hint: kvHint(minLen, new RegExp(`-rpc_?${flag}`, "i")),
  regex: new RegExp(
    `(-rpc_?${flag}[ \\t]*=[ \\t]*)(?!${RED_GUARD}|${UNQ_BAD_START})${UNQUOTED_TAIL_HASH}`,
    "gi",
  ),
  replace: prefixRepl(tok),
});

const authHint = kvHint(21, AUTH_HEADER_HINT_RE);

const tokRule = (
  category: string,
  minLen: number,
  test: RegExp | ((s: string) => boolean),
  pattern: RegExp | string,
  tok: string,
  flags = "g",
): SanitizerRule => ({
  category,
  hint: (s) => s.length >= minLen && (test instanceof RegExp ? test.test(s) : test(s)),
  regex:
    typeof pattern === "string" ? new RegExp(`${WORD_OR_ESC_START}${pattern}\\b`, flags) : pattern,
  replace: () => tok,
});

const AUTH_SCHEME_UNRED = `(${AUTH_SCHEME})(?!${RED_GUARD})`;
const PFX_BOUNDARY_RE = new RegExp(`${PFX_BOUNDARY}$`);
const isPfxBoundaryAt = (text: string, idx: number): boolean =>
  PFX_BOUNDARY_RE.test(text.slice(Math.max(0, idx - 64), idx));
const BIP39_PAIR_HINT_RE = new RegExp(
  String.raw`[a-z]{3}(?:[,\s${SENTINEL_CHAR}]|\\+[bfrnt])+[0-9.)\s]*[a-z]{3}`,
  "i",
);
const TOK_SPECS: ReadonlyArray<
  readonly [string, RegExp | string, string, string, number, RegExp | ((s: string) => boolean)]
> = [
  [CAT_AGE, "AGE-SECRET-KEY-1[A-Z0-9]{12,}", "[REDACTED_AGE_KEY]", "i", 28, /age-secret-key-1/i],
  [
    CAT_COOKIE,
    /__cookie__:[A-Za-z0-9+/=._-]+/g,
    "__cookie__:[REDACTED_COOKIE]",
    "",
    12,
    /__cookie__:/,
  ],
  [CAT_ZIP32, "zip32seedfp1[a-z0-9]{12,}", "[REDACTED_SEED_FP]", "i", 24, /zip32seedfp1/i],
  [CAT_ZKEY, ZCASH_KEY_CORE, "[REDACTED_ZCASH_KEY]", "i", 18, ZCASH_KEY_HINT_RE],
  [CAT_ZADDR, ZCASH_ADDR_CORE, "[REDACTED_ZCASH_ADDR]", "", 27, ZCASH_ADDR_HINT_RE],
];
const tokAt = (idx: number) => {
  const [category, pattern, tok, flags, minLen, hint] = TOK_SPECS[idx]!;
  return tokRule(category, minLen, hint, pattern, tok, `g${flags}`);
};
const SECRET_RULES: readonly SanitizerRule[] = [
  // PEM / AGE / PGP armored key or certificate blocks
  { apply: scrubPemBlocks },
  // Zallet age secret keys
  tokAt(0),
  // Bitcoind / Zebra / Zaino / Zallet cookie credentials
  tokAt(1),
  // URL Basic-Auth credentials (http/https/postgres/socks5/etc.)
  {
    category: "URL Basic-Auth Credential",
    hint: (s) => s.length >= 8 && s.includes("://") && s.includes("@"),
    regex: new RegExp(
      `(${WORD_OR_ESC_START}[a-z][a-z0-9+.-]{0,31}:\\/\\/)(?!${RED_GUARD})([^/?#\\s:@"']+:[^/?#\\s@"']+)@`,
      "gi",
    ),
    replace: (_m, scheme) => `${scheme}[REDACTED_URL_AUTH]@`,
  },
  // TOML multiline basic ("""..."""), literal ('''...'''), and JSON-escaped strings
  { apply: scrubTomlMultilineStrings },
  // YAML multiline block scalars (| / >)
  { apply: scrubYamlBlockScalars },
  // Quoted HTTP Authorization headers (JSON / TOML / conf)
  {
    category: CAT_AUTH,
    hint: authHint,
    regex: new RegExp(
      `(${KEY_BOUNDARY}["']?${AUTH_HDR}["']?${KV_EQ})(?:"${AUTH_SCHEME_UNRED}(?:\\\\.|[^"\\\\\\r\\n])+"|'${AUTH_SCHEME_UNRED}[^'\\r\\n]+')`,
      "gim",
    ),
    replace: (match, prefix, dqScheme, sqScheme) => {
      const q = match[prefix.length]!;
      return `${prefix}${q}${dqScheme ?? sqScheme!}${RED_AUTH}${q}`;
    },
  },
  // Escaped-quote HTTP Authorization inside JSON strings / errorMessage
  {
    category: CAT_AUTH,
    hint: authHint,
    regex: new RegExp(
      `((?:${PFX_BOUNDARY}|\\\\")(?:\\\\")?${AUTH_HDR}(?:\\\\")?${KV_EQ}\\\\")${AUTH_SCHEME_UNRED}${ESCAPED_DQ_BODY}+\\\\"`,
      "gim",
    ),
    replace: (_m, prefix, scheme) => `${prefix}${scheme}${RED_AUTH}\\"`,
  },
  // Unquoted HTTP Authorization: Basic | Bearer | Digest
  {
    category: CAT_AUTH,
    hint: authHint,
    regex: new RegExp(
      `(${AUTH_HDR}${KV_EQ})(?:((?:Basic|Bearer)[ \\t]+)(?!${RED_GUARD}|${UNQ_BAD_START}|\\r|\\n)${mkUnqTail("", AUTH_GLUED_NEG)}|(Digest[ \\t]+)(?:` +
        `${DIGEST_KEY}(?:${DIGEST_VAL}(?:${DIGEST_CONT_PFX}${DIGEST_VAL})*(?:${DIGEST_CONT_PFX}${DIGEST_UNCL_VAL})?|${DIGEST_UNCL_VAL})|` +
        String.raw`(?!${RED_GUARD}|${UNQ_BAD_START}|\r|\n|${DIGEST_KEY}(?:$|[\s"'\\,;})\[]))(?:${AUTH_GLUED_NEG}[^\s"'\\,;})\[\]])+))`,
      "gim",
    ),
    replace: prefixRepl(RED_AUTH),
    guard: RULE_GUARD_AUTH_HEADER,
  },
  // Quoted / escaped-quote zcash.conf / TOML / JSON rpcauth salted hash
  quotedKvRule(CAT_RPCAUTH, RPCAUTH_HINT_RE, 9, "rpcauth", QUOTED_SECRET_ALTS, RED_RPCAUTH, "gi"),
  // Unquoted zcash.conf / log rpcauth salted hash
  unquotedKvRule(CAT_RPCAUTH, RPCAUTH_HINT_RE, 9, "rpcauth", "", UNQUOTED_TAIL_SEMI, RED_RPCAUTH),
  // ZIP-32 seed fingerprints
  tokAt(2),
  // Zcash viewing / spending keys & shielded / unified / TEX addresses
  tokAt(3),
  // Extended private keys (xprv/tprv), Sprout keys, WIF keys, and transparent addresses
  tokAt(4),
  // Quoted BIP-39 mnemonic seed phrases
  {
    category: CAT_BIP39,
    hint: (s) => s.length >= 49 && (s.includes('"') || s.includes("'")),
    regex: new RegExp(
      `(["'])(${CANON_BIP39_WS}*${CANON_BIP39_WORD}(?:${CANON_BIP39_SEP}${CANON_BIP39_WORD}){11,23}[\\s${SENTINEL_CHAR}.,;!?]*)\\1`,
      "g",
    ),
    replace: (match, quote, phrase) =>
      isCanonicalBip39Text(phrase.replace(BIP39_EDGE_WS_RE, ""))
        ? `${quote}${RED_MNEM}${quote}`
        : match,
  },
  // TOML / JSON arrays of 12-24 quoted BIP-39 words
  {
    category: CAT_BIP39,
    hint: (s) => s.length >= 60 && /\[\s*["']/.test(s),
    regex: /\[\s*(?:["'][a-zA-Z]{3,8}["']\s*,\s*){11,23}["'][a-zA-Z]{3,8}["']\s*,?\s*\]/g,
    replace: (match) => (bip39Ok(match.match(/[a-zA-Z]{3,8}/g)) ? `["${RED_MNEM}"]` : match),
  },
  // Key-prefixed unquoted BIP-39 mnemonic seed phrases
  {
    category: CAT_BIP39,
    hint: kvHint(50, /mnemonic|phrase|words/i),
    regex: new RegExp(
      `${KEY_BOUNDARY}(["']?${MNEM_KEYS}["']?[ \\t]*[:=][ \\t]*)(?!\\[REDACTED_|["'])${BIP39_WORD_CORE}(?:${BIP39_SEP}${BIP39_WORD_CORE}){11,23}`,
      "gim",
    ),
    replace: prefixRepl(RED_MNEM),
  },
  // Standalone unquoted BIP-39 mnemonic seed phrases in logs or error strings
  {
    category: CAT_BIP39,
    hint: (s) => s.length >= 47 && BIP39_PAIR_HINT_RE.test(s),
    regex: new RegExp(
      `(?<=^|[^\\w\\\\]|${ODD_BS_NL_ESC})${BIP39_WORD_CORE}(?:${BIP39_SEP}${BIP39_WORD_CORE}){11,}\\b`,
      "g",
    ),
    replace: (match) => {
      let out = "";
      let cursor = 0;
      let runStart = -1;
      let runEnd = 0;
      let runLen = 0;
      const flush = () => {
        if (runLen >= 12) {
          out += match.slice(cursor, runStart) + RED_MNEM;
          cursor = runEnd;
        }
        runLen = 0;
      };
      for (const tm of match.matchAll(
        /(?:\\+r\\+n|\\+[bfrnt])|(?:\b\d{1,2}[.)][ \t]*)?([a-zA-Z]{3,8})/g,
      )) {
        if (!tm[1]) continue;
        if (BIP39_ENGLISH_WORDS.has(tm[1].toLowerCase())) {
          if (!runLen) runStart = tm.index;
          runEnd = tm.index + tm[0].length;
          runLen += 1;
        } else flush();
      }
      flush();
      return out ? out + match.slice(cursor) : match;
    },
  },
  // Quoted config secrets / [[rpc.auth]] pwhash / escaped JSON error strings
  quotedKvRule(CAT_SECRET, SECRET_Q_HINT_RE, 9, SECRET_KEYS, QUOTED_SECRET_ALTS, RED_SECRET, "gim"),
  // Quoted camelCase config secrets
  quotedKvRule(
    CAT_SECRET,
    CAMEL_SECRET_HINT_RE,
    10,
    CAMEL_SECRET_KEY_CORE,
    QUOTED_SECRET_ALTS,
    RED_SECRET,
    "gm",
  ),
  // Unquoted config secrets / rpcpassword
  unquotedKvRule(
    CAT_UNQ,
    SECRET_U_HINT_RE,
    7,
    UNQUOTED_SECRET_KEYS,
    "|__cookie__:\\[REDACTED_",
    UNQUOTED_TAIL_SEMI,
    RED_SECRET,
  ),
  // Inline CLI -rpcpassword=... flags
  cliFlagRule(CAT_UNQ, 13, "password", RED_SECRET),
  // Unquoted camelCase config secrets
  unquotedKvRule(
    CAT_UNQ,
    CAMEL_SECRET_HINT_RE,
    8,
    CAMEL_SECRET_KEY_CORE,
    "|__cookie__:\\[REDACTED_",
    UNQUOTED_TAIL_SEMI,
    RED_SECRET,
    "gm",
  ),
  // Quoted RPC / validator / DB username credentials
  quotedKvRule(CAT_USER, USER_KEY_HINT_RE, 8, USER_KEYS, QUOTED_USER_ALTS, RED_USER, "gim"),
  // Unquoted RPC / validator / DB username credentials
  unquotedKvRule(CAT_USER, USER_KEY_HINT_RE, 6, USER_KEYS, "", UNQUOTED_TAIL_HASH, RED_USER),
  // Inline CLI -rpcuser=... flags
  cliFlagRule(CAT_USER, 10, "user", RED_USER),
];

const LOCAL_PATH_RULES: readonly SanitizerRule[] = [
  // POSIX workstation user-home paths (container paths like /var/run/auth/.cookie are preserved)
  tokRule(
    "Local Workstation Path",
    7,
    (s) => s.includes(UNIX_HOME_PREFIX) || s.includes(MAC_HOME_PREFIX),
    POSIX_USER_PATH_RE,
    "[REDACTED_PATH]",
  ),
  // Windows workstation user-home paths
  tokRule(
    "Local Workstation Path",
    10,
    (s) => s.includes(":\\") && WIN_USERS_HINT_RE.test(s),
    WIN_USER_PATH_RE,
    "[REDACTED_PATH]",
  ),
];

const NETWORK_RULES: readonly SanitizerRule[] = [
  // Tor v2/v3 hidden services
  {
    apply: (text, countsByCategory) => {
      if (text.length < 22 || !/\.onion/i.test(text)) return [text, 0];
      const suffixRe = /\.onion\b/gi;
      let out = "",
        cursor = 0,
        count = 0,
        sm: RegExpExecArray | null;
      const escShift = (p: number) =>
        p > cursor && "bfnrt".includes(text[p]!) && hasOddPrecedingBackslashes(text, p) ? p + 1 : p;
      while ((sm = suffixRe.exec(text))) {
        const dotIdx = sm.index,
          winEnd = dotIdx + 6;
        let w = Math.max(cursor, dotIdx - 65);
        while (w > cursor && w < dotIdx - 15 && /\w/.test(text[w - 1]!)) w += 1;
        if (w < dotIdx - 15) w = escShift(w);
        const m =
          w < dotIdx - 15 ? /\b[a-z0-9-]{16,64}\.onion\b/i.exec(text.slice(w, winEnd)) : null;
        const ms = m ? escShift(w + m.index) : dotIdx;
        if (dotIdx - ms >= 16) {
          out += `${text.slice(cursor, ms)}[REDACTED_ONION]`;
          cursor = winEnd;
          count += 1;
        }
      }
      if (!count) return [text, 0];
      incCat(countsByCategory, CAT_ONION, count);
      return [out + text.slice(cursor), count];
    },
  },
  // External IPv6 peers (preserves ::1, [::1], ::, [::], zero-padded 0000:...:0001, and ::ffff:127.0.0.1)
  {
    category: "External IPv6 Peer",
    hint: (s) => s.length >= 3 && hasIpv6Colons(s),
    regex: IPV6_NETWORK_RE,
    replace: (match) =>
      isLoopbackOrUnspecifiedIpv6(match)
        ? match
        : match.startsWith("[") && match.endsWith("]")
          ? "[[REDACTED_IPV6]]"
          : "[REDACTED_IPV6]",
  },
  // External IPv4 peers (preserves 127.0.0.1 and 0.0.0.0)
  tokRule(
    "External IPv4 Peer",
    7,
    hasThreeDots,
    new RegExp(
      `(?<!\\.)${WORD_OR_ESC_START}(?!127\\.0\\.0\\.1\\b)(?!0\\.0\\.0\\.0\\b)${IPV4_BODY_PART}\\b(?!\\.)`,
      "g",
    ),
    "[REDACTED_IP]",
  ),
];

const QUOTE_ACTIVE_DBL = 1 << 0;
const QUOTE_ACTIVE_SGL = 1 << 1;
const QUOTE_ACTIVE_UNESCAPED_MASK = QUOTE_ACTIVE_DBL | QUOTE_ACTIVE_SGL;
const QUOTE_ACTIVE_ESC_DBL = 1 << 2;
const QUOTE_SEEN_DBL = 1 << 3;
const QUOTE_SEEN_SGL = 1 << 4;
const QUOTE_SEEN_ESC_DBL = 1 << 5;
const QUOTE_RAW_DBL_OPEN = 1 << 6;
const QUOTE_RAW_SGL_OPEN = 1 << 7;
const QUOTE_UNESCAPED_ACTIVITY_MASK = QUOTE_ACTIVE_UNESCAPED_MASK | QUOTE_SEEN_DBL | QUOTE_SEEN_SGL;
const QUOTE_RESTORE_PARITY_MASK =
  QUOTE_ACTIVE_UNESCAPED_MASK | QUOTE_RAW_DBL_OPEN | QUOTE_RAW_SGL_OPEN;

interface LineQuoteTracker {
  getStateAt(offset: number): number;
  restoreStateAt(offset: number, state: number): void;
  hasClosingQuoteAfter(offset: number, kind: 0 | 1 | 2, oppMode?: 0 | 1 | 2 | 3 | 4): boolean;
  getLastScanEnd(): number;
  lastScanSawQuote(): boolean;
}

const isKeyIdChar = (c: number, allowDot: boolean): boolean =>
  isAlnumAscii(c) || c === 95 || c === 45 || (allowDot && c === 46);

function scanKeyIdStart(text: string, j: number, minPos: number, allowDot: boolean): number {
  while (j > minPos && isKeyIdChar(text.charCodeAt(j - 1), allowDot)) {
    j -= 1;
  }
  return j;
}

const isAlphaAscii = (c: number): boolean => (c | 32) >= 97 && (c | 32) <= 122;
const isAlnumAscii = (c: number): boolean => (c >= 48 && c <= 57) || isAlphaAscii(c);

function isWordAposAt(text: string, lineStart: number, pos: number): boolean {
  return (
    pos > lineStart &&
    pos + 1 < text.length &&
    isAlnumAscii(text.charCodeAt(pos - 1)) &&
    isAlphaAscii(text.charCodeAt(pos + 1))
  );
}

const isQuoteOpenerChar = (c: number): boolean =>
  c === 91 || c === 123 || c === 40 || c === 44 || c === 58 || c === 61 || c === 59 || c === 43;

function hasQuoteOpenerBefore(text: string, lineStart: number, pos: number): boolean {
  const k = skipHwsBack(text, pos - 1, lineStart);
  return k < lineStart || isQuoteOpenerChar(text.charCodeAt(k));
}

function createLineQuoteTracker(text: string): LineQuoteTracker {
  let pos = 0;
  let lineStart = 0;
  let dblOpen = false;
  let dblOpenerOk = false;
  let sglOpen = false;
  let sglOpenerOk = false;
  let escDblOpen = false;
  let escDblOpenerOk = false;
  let innerDblOpen = false;
  let innerSglOpen = false;
  let seenMask = 0;
  let cqKind = -1;
  let cqStart = -1;
  let cqEnd = -1;
  let cqQPos = -1;
  let cqStrict = false;
  let cqLastNonWs = -1;
  let cqSawOpp = false;
  let cqHasTrailOnLine = false;
  let cqRawHasQ = false;

  const resetLine = (nextPos: number): void => {
    dblOpen =
      dblOpenerOk =
      sglOpen =
      sglOpenerOk =
      escDblOpen =
      escDblOpenerOk =
      innerDblOpen =
      innerSglOpen =
        false;
    seenMask = 0;
    pos = nextPos;
    lineStart = nextPos;
  };

  const stepTo = (offset: number): void => {
    while (pos < offset) {
      const c = text.charCodeAt(pos);
      if (c > 92 || (c !== 34 && c !== 39 && c !== 92 && c !== 10 && c !== 13)) {
        pos += 1;
        continue;
      }
      if (c === 10 || c === 13) {
        resetLine(pos + 1);
        continue;
      }
      if (c === 92) {
        if (pos + 1 < offset) {
          const next = text.charCodeAt(pos + 1);
          if (
            next === 34 &&
            ((dblOpen && !innerSglOpen) || (sglOpen && innerDblOpen) || (!dblOpen && !sglOpen))
          ) {
            escDblOpenerOk =
              (escDblOpen = !escDblOpen) &&
              (dblOpen || sglOpen || hasQuoteOpenerBefore(text, lineStart, pos));
            if (escDblOpen) seenMask |= QUOTE_SEEN_ESC_DBL;
          }
          if (next === 10 || next === 13) resetLine(pos + 2);
          else pos += 2;
          continue;
        }
        break;
      }
      if (c === 34 || (c === 39 && !isWordAposAt(text, lineStart, pos))) {
        const isD = c === 34;
        const op = hasQuoteOpenerBefore(text, lineStart, pos);
        if (isD) {
          if (
            !sglOpen &&
            (!dblOpen || !innerSglOpen || (!op && !(text.charCodeAt(pos + 1) > 32)))
          ) {
            dblOpenerOk = (dblOpen = !dblOpen) && op;
            if (dblOpen) seenMask |= QUOTE_SEEN_DBL;
            else escDblOpen = escDblOpenerOk = false;
            innerSglOpen = false;
          } else if (sglOpen) {
            if (!innerDblOpen) {
              if (op) {
                innerDblOpen = true;
                seenMask |= QUOTE_SEEN_DBL;
              }
            } else {
              innerDblOpen = escDblOpen = escDblOpenerOk = false;
            }
          }
        } else if (
          !dblOpen &&
          (!sglOpen || !innerDblOpen || (!op && !(text.charCodeAt(pos + 1) > 32)))
        ) {
          sglOpenerOk = (sglOpen = !sglOpen) && op;
          if (sglOpen) seenMask |= QUOTE_SEEN_SGL;
          else escDblOpen = escDblOpenerOk = false;
          innerDblOpen = false;
        } else if (dblOpen) {
          if (!innerSglOpen) {
            if (op) {
              innerSglOpen = true;
              seenMask |= QUOTE_SEEN_SGL;
            }
          } else {
            innerSglOpen = false;
          }
        }
      }
      pos += 1;
    }
  };

  return {
    restoreStateAt(offset: number, state: number) {
      dblOpen = (state & QUOTE_RAW_DBL_OPEN) !== 0;
      sglOpen = (state & QUOTE_RAW_SGL_OPEN) !== 0;
      dblOpenerOk = (state & QUOTE_ACTIVE_DBL) !== 0;
      sglOpenerOk = (state & QUOTE_ACTIVE_SGL) !== 0;
      escDblOpen = escDblOpenerOk = innerDblOpen = innerSglOpen = false;
      pos = offset;
    },
    getStateAt(offset: number) {
      stepTo(offset);
      return (
        ((dblOpen && dblOpenerOk) || (sglOpen && innerDblOpen) ? QUOTE_ACTIVE_DBL : 0) |
        ((sglOpen && sglOpenerOk) || (dblOpen && innerSglOpen) ? QUOTE_ACTIVE_SGL : 0) |
        (escDblOpen && escDblOpenerOk ? QUOTE_ACTIVE_ESC_DBL : 0) |
        (dblOpen ? QUOTE_RAW_DBL_OPEN : 0) |
        (sglOpen ? QUOTE_RAW_SGL_OPEN : 0) |
        seenMask
      );
    },
    getLastScanEnd() {
      return cqEnd;
    },
    lastScanSawQuote() {
      return cqRawHasQ;
    },
    hasClosingQuoteAfter(offset: number, kind: 0 | 1 | 2, oppMode: 0 | 1 | 2 | 3 | 4 = 0): boolean {
      if (oppMode === 2 || cqKind !== kind || offset < cqStart || offset >= cqEnd || cqSawOpp) {
        const qCh = kind === 0 ? 34 : 39;
        const oppCh = kind === 0 ? 39 : 34;
        let inOpp = false;
        let sawOpp = false;
        let sawAnyQ = false;
        let lastNonWs = -1;
        let qPos = -1;
        let q = offset;
        while (q < text.length) {
          const c = text.charCodeAt(q);
          if (c === 10 || c === 13) break;
          if (c === 92) {
            if (q + 1 < text.length) {
              const next = text.charCodeAt(q + 1);
              if (kind === 2 && next === 34) {
                qPos = q;
                q += 2;
                break;
              }
              if (next === 10 || next === 13) break;
              lastNonWs = q + 1;
              q += 2;
              continue;
            }
            break;
          }
          if (kind === 2) {
            if (c === 34) break;
          } else {
            if (c === qCh) {
              sawAnyQ = true;
              if (!inOpp) {
                qPos = q;
                q += 1;
                break;
              }
            }
            if (oppMode !== 2 && c === oppCh && (oppCh === 34 || !isWordAposAt(text, offset, q))) {
              inOpp = !inOpp;
              sawOpp = true;
            }
          }
          if (c !== 32 && c !== 9) lastNonWs = q;
          q += 1;
        }
        if (oppMode === 2) return qPos !== -1;
        cqKind = kind;
        cqStart = offset;
        cqEnd = q;
        cqRawHasQ = qPos !== -1 || (sawAnyQ && !inOpp);
        let strictOk = false;
        let hasTrailOnLine = false;
        const nextCh = q < text.length ? text.charCodeAt(q) : -1;
        if (qPos !== -1) {
          const tk = skipHws(text, q);
          const kc = tk < text.length ? text.charCodeAt(tk) : -1;
          hasTrailOnLine = kc !== -1 && kc !== 10 && kc !== 13;
          strictOk =
            (kind === 2 ? nextCh === 34 || nextCh === 92 : nextCh === (kind ? 34 : 39)) ||
            kc === -1 ||
            kc === 10 ||
            kc === 13 ||
            (kc !== 43 && isEscCloseDelim(kc)) ||
            (tk > q && kc === 35);
        }
        const looseOk =
          strictOk || nextCh === -1 || (!isAlnumAscii(nextCh) && nextCh !== 95 && nextCh !== 36);
        cqStrict = strictOk;
        cqQPos = qPos !== -1 && looseOk ? qPos : -1;
        cqLastNonWs = lastNonWs;
        cqSawOpp = sawOpp;
        cqHasTrailOnLine = hasTrailOnLine;
      }
      if (cqQPos === -1) return false;
      if (oppMode === 1) return cqStrict && cqLastNonWs < offset;
      if (cqLastNonWs < offset || classifyCrossConnector(text.slice(offset, cqQPos)) !== 0) {
        return false;
      }
      if ((text[offset] !== " " && text[offset] !== "\t") || cqHasTrailOnLine || oppMode === 3) {
        return true;
      }
      return oppMode === 4 && !cqSawOpp;
    },
  };
}

const PURE_CROSS_DELIM_RE = /^[ \t]*[,;:}\])+][ \t,;:{}[\]()+]*$/;
const SCALAR_CROSS_CONN_RE =
  /^[ \t]*[,;:}\])+][ \t,;:{}[\]()+]*(?:(?:true|false|null|True|False|None|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[ \t]*[,+][ \t]*)+[,;:{}[\]()+ \t]*$/;
const JS_ID = "[a-zA-Z_$][\\w$.]*";
const CROSS_ASSIGN_TAIL = `(?:(?:let|const|var|export)[ \\t]+|${AUTH_HDR}[ \\t]*:[ \\t]*Digest[ \\t]+)?${JS_ID}(?:\\[[^\\]]*\\])?(?:[ \\t]*=[ \\t]*${JS_ID}|[ \\t]*[=:][ \\t]*\\{[ \\t]*${JS_ID})?[ \\t]*(?:[:=(]|[=:][ \\t]*[[{(])[ \\t]*$`;
const ASSIGN_CROSS_CONN_RE = new RegExp(
  `^[ \\t]*[,;:}\\])][ \\t,;:{}[\\]()+]*${CROSS_ASSIGN_TAIL}`,
);
const UNCL_CROSS_KV_RE = /^[,;][ \t]*[\w.-]+[ \t]*[:=][ \t]*(?:"|'|\\["'])/;
const SPACE_SENS_CROSS_RE = /^[ \t]+(?:["']|\\")?[\w.-]+(?:["']|\\")?[ \t]*[:=][ \t]*$/;
const AFTER_QUOTE_ASSIGN_RE = new RegExp(
  `^(?:[ \\t]*[,;:}\\])][ \\t,;:{}[\\]()+]*|[ \\t]+)${CROSS_ASSIGN_TAIL}`,
);
const DIGEST_PARAM_EQ_RE = new RegExp(`(?:^|[,;\\s])${DIGEST_PARAM_NAME_CORE}[ \\t]*=`, "i");
const DIGEST_PARAM_CROSS_RE = new RegExp(`${DIGEST_PARAM_EQ_RE.source}[ \\t]*$`, "i");
const DIGEST_MULTI_PARAM_CROSS_RE = new RegExp(
  `^(?:[ \\t]*[,;][ \\t]*|[ \\t]+)(?:${DIGEST_KV}(?:[ \\t]*[,;][ \\t]*|[ \\t]+))*${DIGEST_KEY}$`,
  "i",
);
const isMultiDig = (s: string): boolean =>
  DIGEST_MULTI_PARAM_CROSS_RE.test(s) && DIGEST_PARAM_EQ_RE.test(s);
const DIGEST_CONT_RE = new RegExp(`${DIGEST_CONT_PFX}(?:(${DIGEST_VAL})|(\\\\"|["']))`, "iy");
const DIGEST_TRAIL_VAL_Y = new RegExp(`${DIGEST_PARAMS}[,; \\t]*$`, "iy");
const DIGEST_TRAIL_OPEN_Y = new RegExp(
  `(?:${DIGEST_PARAMS}${DIGEST_CONT_PFX}|${DIGEST_KEY})(?:\\\\"|["'])?[ \\t]*$`,
  "iy",
);
const CAMEL_SECRET_KEY_END_RE = new RegExp(
  `${PFX_BOUNDARY}["']?${CAMEL_SECRET_KEY_CORE}["']?[ \\t]*[:=][ \\t]*$`,
);

function hasNonWsOnLineAfter(text: string, pos: number): boolean {
  const p = skipHws(text, pos);
  const c = p < text.length ? text.charCodeAt(p) : 10;
  return c !== 10 && c !== 13;
}

function lineEndFrom(text: string, pos: number): number {
  const nl = text.indexOf("\n", pos);
  const cr = text.indexOf("\r", pos);
  if (nl === -1) return cr === -1 ? text.length : cr;
  return cr !== -1 && cr < nl ? cr : nl;
}

function classifyCrossConnector(s: string): 0 | 1 | 2 {
  if (PURE_CROSS_DELIM_RE.test(s)) return 1;
  if (SCALAR_CROSS_CONN_RE.test(s) || ASSIGN_CROSS_CONN_RE.test(s)) return 2;
  return 0;
}

function hasOpposingQuoteCross(
  s: string,
  oppCode: number,
  nextAfterStart = -1,
  forDig?: 0 | 1,
): number {
  const i = skipHws(s, 0);
  if (s.charCodeAt(i) !== oppCode) return forDig !== undefined ? -1 : 0;
  const afterOpen = s.slice(i + 1);
  if (forDig === undefined) {
    const cls = classifyCrossConnector(afterOpen);
    if (cls !== 0) return cls;
  }
  let inOpp = false;
  let segStart = 0;
  let lastOpenPos = -1;
  let firstOpen = -1;
  let firstClose = -1;
  let lastOpenSeg = afterOpen;
  for (let p = 0; p < afterOpen.length; p += 1) {
    const ch = afterOpen.charCodeAt(p);
    if (oppCode === 34 && ch === 92) {
      p += 1;
      continue;
    }
    if (ch === oppCode && (oppCode === 34 || !isWordAposAt(afterOpen, 0, p))) {
      if (!inOpp) {
        if (firstOpen === -1) firstOpen = p;
        lastOpenPos = p;
        lastOpenSeg = afterOpen.slice(segStart, p);
        inOpp = true;
      } else {
        if (firstClose === -1) firstClose = p;
        inOpp = false;
        segStart = p + 1;
      }
    }
  }
  if (forDig !== undefined) {
    const seg = inOpp ? afterOpen.slice(segStart, lastOpenPos) : afterOpen.slice(segStart);
    return isMultiDig(seg)
      ? inOpp
        ? forDig === 0
          ? 1
          : 0
        : forDig
      : firstOpen === -1 && classifyCrossConnector(afterOpen) === 2
        ? -2
        : -1;
  }
  if (firstOpen === -1 || classifyCrossConnector(afterOpen.slice(0, firstOpen)) !== 2) return 0;
  if (
    firstClose > firstOpen &&
    /^(?:__cookie__:)?\[REDACTED_[A-Z0-9_]+\]$/.test(afterOpen.slice(firstOpen + 1, firstClose))
  ) {
    return 1;
  }
  if (!inOpp) {
    const afterClose = afterOpen.slice(segStart);
    return PURE_CROSS_DELIM_RE.test(afterClose)
      ? 1
      : AFTER_QUOTE_ASSIGN_RE.test(afterClose)
        ? 2
        : 0;
  }
  if (segStart > 0 && !AFTER_QUOTE_ASSIGN_RE.test(lastOpenSeg)) return 0;
  let isSens = PRECEDED_SENSITIVE_KEY_RE.test(lastOpenSeg);
  if (!isSens && CAMEL_SECRET_KEY_END_RE.test(lastOpenSeg)) {
    if (nextAfterStart === oppCode || nextAfterStart === -1) return 0;
    isSens = true;
  }
  return isSens ? 4 : segStart === 0 && !afterOpen.slice(lastOpenPos + 1).trim() ? 3 : 0;
}

function isSelfQuotedPrefix(prefix: string, kind: 0 | 1 | 2): boolean {
  const q = kind === 2 ? '\\"' : kind ? "'" : '"';
  return prefix.startsWith(q) && prefix.indexOf(q, q.length) === -1;
}

function hasCrossQuoteTail(
  text: string,
  afterStart: number,
  k: 0 | 1 | 2,
  tr: LineQuoteTracker,
  minLen: 0 | 1 | 2 | 3 | 4 = 3,
): boolean {
  return (
    tr.hasClosingQuoteAfter(afterStart, k, minLen) ||
    (afterStart < text.length && !isJsonWs(text.charCodeAt(afterStart))) ||
    (!tr.lastScanSawQuote() && hasNonWsOnLineAfter(text, afterStart))
  );
}

function crossesQuoteInner(
  inner: string,
  kind: 0 | 1 | 2,
  valStart: number,
  afterStart: number,
  text: string,
  getTracker: () => LineQuoteTracker,
  selfQuoted: boolean,
): boolean {
  const firstCh = inner.charCodeAt(skipHws(inner, 0));
  const clsLead = isEscCloseDelim(firstCh) ? classifyCrossConnector(inner) : 0;
  const oppCls =
    kind !== 2 && firstCh === (kind === 0 ? 39 : 34)
      ? hasOpposingQuoteCross(
          inner,
          firstCh,
          afterStart < text.length ? text.charCodeAt(afterStart) : -1,
        )
      : 0;
  const hasAssign = hasColonOrEq(inner);
  const maySpaceCross =
    clsLead === 0 && isHws(inner.charCodeAt(0)) && hasAssign && SPACE_SENS_CROSS_RE.test(inner);
  if (clsLead !== 0 || oppCls !== 0 || maySpaceCross) {
    const isPrec = hasAssign && PRECEDED_SENSITIVE_KEY_RE.test(inner);
    const isCamel = hasAssign && !isPrec && CAMEL_SECRET_KEY_END_RE.test(inner);
    const spaceCross = maySpaceCross && (isPrec || isCamel);
    if (!spaceCross && clsLead === 0 && oppCls === 0) return false;
    const tr = getTracker();
    const st = tr.getStateAt(valStart);
    const isPrecOrDig = isPrec || (hasAssign && DIGEST_PARAM_CROSS_RE.test(inner));
    const tailOk = (): boolean =>
      tr.hasClosingQuoteAfter(afterStart, kind) ||
      ((isPrecOrDig || isCamel) &&
        hasCrossQuoteTail(text, afterStart, kind, tr, isPrecOrDig ? 3 : 4));
    if (
      (spaceCross && tailOk()) ||
      (clsLead !== 0 &&
        (selfQuoted || (st & (1 << kind)) !== 0 || (clsLead === 2 && (isPrec || isCamel))) &&
        (clsLead === 1 || tailOk())) ||
      (kind !== 2 &&
        (st & (kind === 0 ? QUOTE_ACTIVE_SGL : QUOTE_ACTIVE_DBL)) !== 0 &&
        (oppCls === 1 ||
          (oppCls === 2 && tailOk()) ||
          (oppCls >= 3 &&
            ((oppCls === 4 && hasNonWsOnLineAfter(text, afterStart)) ||
              tr.hasClosingQuoteAfter(afterStart, kind === 0 ? 1 : 0, oppCls === 3 ? 1 : 2)))))
    ) {
      return true;
    }
  }
  return false;
}

function isCrossStringQuotedKv(
  match: string,
  prefix: string,
  dbl: string | undefined,
  sgl: string | undefined,
  esc: string | undefined,
  uncl: string | undefined,
  offset: number,
  text: string,
  getTracker: () => LineQuoteTracker,
): boolean {
  const valStart = offset + prefix.length;
  const afterStart = offset + match.length;
  const qv = dbl || sgl || esc;
  if (qv) {
    const k: 0 | 1 | 2 = dbl ? 0 : sgl ? 1 : 2;
    const pad = k === 2 ? 2 : 1;
    if (qv.length === pad * 2 + 1) {
      const ch = qv.charCodeAt(pad);
      if (isEscCloseDelim(ch)) {
        return (
          isSelfQuotedPrefix(prefix, k) || (getTracker().getStateAt(valStart) & (1 << k)) !== 0
        );
      }
      if (ch !== 39 && ch !== 34) return false;
    }
    const inner = qv.slice(pad, -pad);
    const i0 = inner.charCodeAt(0);
    if (
      (i0 === 44 || i0 === 59) &&
      UNCL_CROSS_KV_RE.test(inner) &&
      ((getTracker().getStateAt(valStart) & (1 << k)) !== 0 ||
        (/[ \t][\w.-]+[ \t]*[:=][ \t]*$/.test(inner) &&
          afterStart < text.length &&
          !isJsonWs(text.charCodeAt(afterStart))))
    ) {
      return true;
    }
    const ac = text.charCodeAt(afterStart);
    if (
      (ac === 91 || ac === 95) &&
      hasColonOrEq(inner) &&
      isAlreadyRedactedValue(text.slice(afterStart, afterStart + 32)) &&
      (PRECEDED_SENSITIVE_KEY_RE.test(inner) || CAMEL_SECRET_KEY_END_RE.test(inner))
    ) {
      return true;
    }
    return crossesQuoteInner(
      inner,
      k,
      valStart,
      afterStart,
      text,
      getTracker,
      isSelfQuotedPrefix(prefix, k),
    );
  }
  if (uncl) {
    const k: 0 | 1 | 2 = uncl[0] === "\\" ? 2 : uncl.charCodeAt(0) === 34 ? 0 : 1;
    const st = getTracker().getStateAt(valStart);
    const body = k === 2 ? uncl.slice(2) : uncl.slice(1);
    const b0 = body.charCodeAt(0);
    if ((b0 === 44 || b0 === 59) && UNCL_CROSS_KV_RE.test(body)) {
      return true;
    }
    if (
      (isSelfQuotedPrefix(prefix, k) || (st & (1 << k)) !== 0) &&
      /^[ \t]*[,;:}\])+]/.test(body)
    ) {
      return true;
    }
    if (k !== 2) {
      const oppCode = k === 0 ? 39 : 34;
      if ((st & (k === 0 ? QUOTE_ACTIVE_SGL : QUOTE_ACTIVE_DBL)) !== 0) {
        const oppCh = k === 0 ? "'" : '"';
        let oppIdx = body.indexOf(oppCh);
        while (oppIdx !== -1 && k === 1 && hasOddPrecedingBackslashes(body, oppIdx)) {
          oppIdx = body.indexOf(oppCh, oppIdx + 1);
        }
        if (oppIdx !== -1 && !body.slice(0, oppIdx).trim()) {
          const afterOpp = body.slice(oppIdx + 1);
          if (!afterOpp.trim() || /^[ \t]*[,;:}\])+]/.test(afterOpp)) {
            return true;
          }
        }
      } else if (hasOpposingQuoteCross(body, oppCode) === 1) {
        return true;
      }
    }
  }
  return false;
}

const qKindAt = (s: string, p: number): -1 | 0 | 1 | 2 | 3 => {
  const c = s.charCodeAt(p);
  if (c === 34 || c === 39) return c === 34 ? 0 : 1;
  if (c !== 92) return -1;
  const nc = s.charCodeAt(p + 1);
  return nc === 34 ? 2 : nc === 39 ? 3 : -1;
};

function extendDigestCrossEnd(
  text: string,
  afterStart: number,
  kind: 0 | 1 | 2 | 3,
  tr: LineQuoteTracker,
  requireCont = false,
  cut = -1,
): number {
  const quoteEnd = (start: number, k: 0 | 1 | 2 | 3): number => {
    if (k !== 3 && tr.hasClosingQuoteAfter(start, k, 3)) return tr.getLastScanEnd();
    const end = lineEndFrom(text, start);
    const isEsc = k > 1;
    const tgt = k & 1 ? 39 : 34;
    for (let p = start; p < end; p += 1) {
      const c = text.charCodeAt(p);
      if (c === 92 && p + 1 < end) {
        if (isEsc && text.charCodeAt(p + 1) === tgt) return p + 2;
        p += 1;
      } else if (!isEsc && c === tgt) {
        return p + 1;
      }
    }
    return end;
  };
  DIGEST_CONT_RE.lastIndex = afterStart;
  const firstEnd =
    requireCont && DIGEST_CONT_RE.test(text) ? afterStart : quoteEnd(afterStart, kind);
  let endPos = firstEnd;
  let commitEnd = firstEnd;
  while (endPos < text.length) {
    DIGEST_CONT_RE.lastIndex = endPos;
    const dm = DIGEST_CONT_RE.exec(text);
    if (!dm) break;
    const isCore = Boolean(dm[1] || dm[2]);
    const nextPos = DIGEST_CONT_RE.lastIndex;
    if (dm[4]) {
      return isCore && hasNonWsOnLineAfter(text, nextPos) ? lineEndFrom(text, nextPos) : commitEnd;
    }
    const val = dm[3]!;
    const vKind = qKindAt(val, 0);
    if (vKind !== -1) {
      const vInner = val.slice(
        vKind >= 2 ? 2 : 1,
        val.endsWith('\\"') || val.endsWith("\\'") ? -2 : -1,
      );
      const oppVk =
        vKind < 2 ? hasOpposingQuoteCross(vInner, vKind === 0 ? 39 : 34, -1, vKind as 0 | 1) : -1;
      if (oppVk !== -1) {
        endPos = quoteEnd(nextPos, oppVk as 0 | 1);
        if (isCore) commitEnd = endPos;
        continue;
      }
      const isMulti = isMultiDig(vInner);
      if (classifyCrossConnector(vInner) !== 0 || isMulti) {
        if (!isMulti && !DIGEST_PARAM_CROSS_RE.test(vInner)) break;
        endPos = quoteEnd(nextPos, vKind);
        if (isCore) commitEnd = endPos;
        continue;
      }
    }
    endPos = nextPos;
    if (isCore) commitEnd = endPos;
  }
  return requireCont && commitEnd === firstEnd ? cut : commitEnd;
}

const DIGEST_INNER_AUTH_RE = new RegExp(`${AUTH_HDR}${KV_EQ}${AUTH_SCHEME}`, "i");
const ESC_CROSS_KEY_RE = new RegExp(
  `(?:[ \\t]*[,;|][ \\t]*(?:${AUTH_HDR}[ \\t]*:[ \\t]*Digest[ \\t]+)?[\\w.-]+|[ \\t]+(?:${AUTH_HDR}[ \\t]*:[ \\t]*Digest[ \\t]+[\\w.-]+|${SECRET_KEYS}|${USER_KEYS}|rpcauth|${CAMEL_SECRET_KEY_CORE}))[ \\t]*[:=][ \\t]*$`,
  "i",
);

function digestMatchCrossesQuote(
  tail: string,
  valStart: number,
  text: string,
  getTracker: () => LineQuoteTracker,
  selfKind: -1 | 0 | 1 | 2 | 3,
): number {
  let i = 0;
  while (i < tail.length) {
    const k = qKindAt(tail, i);
    if (k === -1) {
      i += tail.charCodeAt(i) === 92 && i + 1 < tail.length ? 2 : 1;
      continue;
    }
    const isEsc = k > 1;
    const pad = isEsc ? 2 : 1;
    let ePad = pad;
    const rawQ = k & 1 ? "'" : '"';
    const qCh = isEsc ? `\\${rawQ}` : rawQ;
    let qEnd = tail.indexOf(qCh, i + pad);
    while (qEnd !== -1 && hasOddPrecedingBackslashes(tail, qEnd, i + pad, isEsc ? 3 : 1)) {
      qEnd = tail.indexOf(qCh, qEnd + 1);
    }
    if (qEnd === -1 && isEsc) {
      qEnd = tail.indexOf(rawQ, i + pad);
      ePad = 1;
    }
    if (qEnd === -1) {
      if (!isEsc) break;
      i += 2;
      continue;
    }
    const inner = tail.slice(i + pad, qEnd);
    const afterStart = valStart + qEnd + ePad;
    const tr = getTracker();
    const cls = classifyCrossConnector(inner);
    const isDig = DIGEST_PARAM_CROSS_RE.test(inner);
    const isMulti = isMultiDig(inner);
    const cut = isMulti && !isDig ? valStart + i + pad + inner.lastIndexOf(",") : -1;
    if (isEsc) {
      const am = DIGEST_INNER_AUTH_RE.exec(inner);
      if (am) return valStart + i + pad + am.index;
      if (!isDig && /=[ \t]*$/.test(inner)) {
        const tm = ESC_CROSS_KEY_RE.exec(inner);
        if (tm && i + tm.index > 0) return valStart + i + pad + tm.index;
      }
      const tk = ePad === 1 ? (k === 2 ? 0 : 1) : k;
      const st = tr.getStateAt(valStart);
      const sameQ = selfKind === k || (k === 2 && (st & QUOTE_ACTIVE_ESC_DBL) !== 0);
      if (
        (sameQ && cls === 1) ||
        (isDig && ePad === 2) ||
        ((sameQ || (cls === 2 && tk !== 3 && tr.hasClosingQuoteAfter(afterStart, tk))
          ? cls === 2 || isMulti
          : isMulti || (isDig && (st & QUOTE_ACTIVE_UNESCAPED_MASK) !== 0)) &&
          (tk === 3 || hasCrossQuoteTail(text, afterStart, tk, tr)))
      ) {
        return extendDigestCrossEnd(text, afterStart, tk, tr, !isDig, cut);
      }
    } else {
      const k01 = k as 0 | 1;
      const oppDk = hasOpposingQuoteCross(inner, k01 === 0 ? 39 : 34, -1, k01);
      const tk = (oppDk >= 0 ? oppDk : k01) as 0 | 1;
      if (
        ((oppDk !== -1 || isMulti) && hasCrossQuoteTail(text, afterStart, tk, tr)) ||
        crossesQuoteInner(
          inner,
          k01,
          valStart,
          afterStart,
          text,
          getTracker,
          selfKind === k01 || cls === 2,
        )
      ) {
        return extendDigestCrossEnd(
          text,
          afterStart,
          tk,
          tr,
          !isDig && oppDk < 0,
          oppDk === -2 ? 0 : cut,
        );
      }
    }
    i = qEnd + ePad;
  }
  let am = valStart + tail.length;
  for (
    let c: number;
    am < text.length && ((c = text.charCodeAt(am)) === 44 || c === 59 || isHws(c));
  ) {
    am += 1;
  }
  const qk = am < text.length ? qKindAt(text, am) : -1;
  return qk !== -1 ? extendDigestCrossEnd(text, am + 1 + (qk >> 1), qk, getTracker(), true, 0) : 0;
}

function applyRule(
  text: string,
  rule: SanitizerRule,
  countsByCategory: Record<string, number>,
  maskPrefix?: string,
): RuleResult {
  if ("apply" in rule) {
    return rule.apply(text, countsByCategory);
  }
  if (rule.hint && !rule.hint(text)) {
    return [text, 0];
  }
  let count = 0;
  let tracker: LineQuoteTracker | null = null;
  const getTracker = (): LineQuoteTracker => (tracker ??= createLineQuoteTracker(text));
  rule.regex.lastIndex = 0;
  if (rule.guard) {
    let parts: string[] | null = null;
    let outCursor = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(text)) !== null) {
      const match = m[0];
      const offset = m.index;
      const isDig = rule.guard === RULE_GUARD_AUTH_HEADER && !m[2];
      const pfx = rule.guard === RULE_GUARD_AUTH_HEADER ? `${m[1]!}${m[2] ?? m[3]!}` : (m[1] ?? "");
      const prefixLen = pfx.length;
      let matchEnd = offset + match.length;
      if (
        rule.guard === RULE_GUARD_AUTH_HEADER &&
        offset > outCursor &&
        !isPfxBoundaryAt(text, offset)
      ) {
        rule.regex.lastIndex = offset + prefixLen;
        continue;
      }
      if (rule.guard === RULE_GUARD_QUOTED_KV) {
        if (isCrossStringQuotedKv(match, pfx, m[2], m[3], m[4], m[5], offset, text, getTracker)) {
          const nextPos = offset + prefixLen + 1;
          if (match.length - prefixLen > 3 && rule.regex.lastIndex > nextPos) {
            rule.regex.lastIndex = nextPos;
          }
          continue;
        }
        const q = m[4]?.slice(0, 2);
        if (q && m[4]!.endsWith(q)) {
          const tm = ESC_CROSS_KEY_RE.exec(m[4]!.slice(2, -2));
          if (tm && tm.index > 0) {
            const mc = matchEnd < text.length ? text.charCodeAt(matchEnd) : -1;
            const nl = text.indexOf("\n", matchEnd);
            const cq = text.indexOf(q, matchEnd);
            if (
              (mc !== -1 && !isJsonWs(mc) && !isEscCloseDelim(mc)) ||
              (cq !== -1 && (nl === -1 || cq < nl))
            ) {
              matchEnd = offset + prefixLen + 2 + tm.index;
              rule.regex.lastIndex = matchEnd;
            }
          }
        }
        if (
          tracker !== null ||
          (text[matchEnd] === '"' && match.endsWith("'")) ||
          (text[matchEnd] === "'" && match.endsWith('"'))
        ) {
          const tr = getTracker();
          const stBefore = tr.getStateAt(offset + prefixLen);
          const openFlip = ~stBefore & tr.getStateAt(matchEnd) & QUOTE_ACTIVE_UNESCAPED_MASK;
          if (
            (((openFlip & QUOTE_ACTIVE_DBL) !== 0 &&
              text[matchEnd] === '"' &&
              match.endsWith("'")) ||
              ((openFlip & QUOTE_ACTIVE_SGL) !== 0 &&
                text[matchEnd] === "'" &&
                match.endsWith('"'))) &&
            !(maskPrefix && text.startsWith(maskPrefix, matchEnd + 1))
          ) {
            rule.regex.lastIndex = matchEnd += 1;
          }
          if (!m[5] && ((tr.getStateAt(matchEnd) ^ stBefore) & QUOTE_RESTORE_PARITY_MASK) !== 0) {
            tr.restoreStateAt(matchEnd, stBefore);
          }
        }
      } else if (isDig) {
        const tail = match.slice(prefixLen);
        const pc = offset > 0 ? text.charCodeAt(offset - 1) : -1;
        const selfKind: -1 | 0 | 1 | 2 | 3 =
          pc === 34 || pc === 39
            ? (((pc === 39 ? 1 : 0) + (hasOddPrecedingBackslashes(text, offset - 1) ? 2 : 0)) as
                | 0
                | 1
                | 2
                | 3)
            : -1;
        let dRes = digestMatchCrossesQuote(tail, offset + prefixLen, text, getTracker, selfKind);
        if (dRes === -1) {
          if (rule.regex.lastIndex > offset + prefixLen) {
            rule.regex.lastIndex = offset + prefixLen;
          }
          continue;
        }
        if (dRes > offset + prefixLen) {
          if (maskPrefix && text[dRes - 1] === '"' && text.startsWith(maskPrefix, dRes)) dRes -= 1;
          if (dRes !== matchEnd) {
            matchEnd = dRes;
            rule.regex.lastIndex = dRes;
          }
        }
      }
      const replacement =
        rule.guard === RULE_GUARD_AUTH_HEADER
          ? `${pfx}${RED_AUTH}`
          : rule.replace(match, ...(m.slice(1) as string[]));
      if (rule.guard === RULE_GUARD_AUTH_HEADER || replacement !== match) {
        let cq = "";
        if (isDig) {
          const tr = getTracker();
          const flip =
            tr.getStateAt(offset + prefixLen) &
            ~tr.getStateAt(matchEnd) &
            QUOTE_ACTIVE_UNESCAPED_MASK;
          cq = flip & QUOTE_ACTIVE_DBL ? '"' : flip & QUOTE_ACTIVE_SGL ? "'" : "";
          const mc = matchEnd < text.length ? text.charCodeAt(matchEnd) : -1;
          if (cq && (text[matchEnd] === cq || (mc !== -1 && !isJsonWs(mc) && !isEscCloseDelim(mc))))
            cq = "";
        }
        (parts ??= []).push(text.slice(outCursor, offset), replacement + cq);
        outCursor = matchEnd;
        count += 1;
      }
      if (match.length === 0) {
        rule.regex.lastIndex += 1;
      }
    }
    if (!parts) return [text, 0];
    incCat(countsByCategory, rule.category, count);
    parts.push(text.slice(outCursor));
    return [parts.join(""), count];
  }
  const nextText = text.replace(rule.regex, (match: string, ...groups: unknown[]) => {
    const replacement = rule.replace(match, ...(groups as string[]));
    if (replacement !== match) {
      count += 1;
      incCat(countsByCategory, rule.category);
    }
    return replacement;
  });
  return [nextText, count];
}

const MAX_JSON_STRING_DEPTH = 16;

const JSON_AUTH_VAL_RE = /^((?:Basic|Bearer|Digest)\s+)(.+)$/is;
const FULL_SECRET_TESTS: ReadonlyArray<[RegExp, string, string]> = TOK_SPECS.map(([c, p, t, f]) => [
  new RegExp(`^${p}$`, f),
  c,
  t,
]);
const PRECEDED_SENSITIVE_KEY_RE = new RegExp(
  `${PFX_BOUNDARY}["']?(?:${SECRET_KEYS}|${USER_KEYS}|rpcauth|${AUTH_HDR})["']?[ \\t]*[:=][ \\t]*$`,
  "i",
);

function skipJsonWs(text: string, i: number, end = text.length): number {
  while (i < end && isJsonWs(text.charCodeAt(i))) i += 1;
  return i;
}

function scanJsonStringEnd(text: string, start: number, end: number): number {
  let i = start + 1;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c < 0x20) return -1;
    if (c === 34) return i + 1;
    if (c === 92) {
      i += 1;
      if (i >= end) return -2;
      const esc = text.charCodeAt(i);
      if ('"\\/bfnrt'.includes(text[i]!)) {
        i += 1;
      } else if (esc === 117) {
        if (i + 4 >= end) return -2;
        if (parseHexAt(text, i + 1, 4) < 0) return -1;
        i += 5;
      } else {
        return -1;
      }
    } else {
      i += 1;
    }
  }
  return -2;
}

function isJsonDelimiterOrEnd(text: string, i: number, end: number): boolean {
  if (i >= end) return true;
  const c = text.charCodeAt(i);
  return isJsonWs(c) || c === 44 || c === 125 || c === 93;
}

const JSON_NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function scanJsonNumberEnd(text: string, start: number, end: number): number {
  JSON_NUM_RE.lastIndex = start;
  const m = JSON_NUM_RE.exec(text);
  if (!m) return -1;
  const numEnd = start + m[0].length;
  return numEnd <= end && isJsonDelimiterOrEnd(text, numEnd, end) ? numEnd : -1;
}

const scanJsonLiteralEnd = (text: string, start: number, end: number): number => {
  const c = text.charCodeAt(start);
  const lit = c === 116 ? "true" : c === 102 ? "false" : c === 110 ? "null" : "";
  return lit && text.startsWith(lit, start) && isJsonDelimiterOrEnd(text, start + lit.length, end)
    ? start + lit.length
    : -1;
};

const isValidArrStart = (text: string, next: number, len: number): boolean => {
  if (next >= len) return false;
  const nc = text.charCodeAt(next);
  return (
    scanJsonLiteralEnd(text, next, len) !== -1 ||
    nc === 93 ||
    nc === 123 ||
    nc === 91 ||
    nc === 34 ||
    nc === 45 ||
    (nc >= 48 && nc <= 57)
  );
};

function findRealJsonArrOpen(text: string, from: number, len: number): number {
  for (let pos = from; (pos = text.indexOf("[", pos)) !== -1; pos += 1) {
    if (isValidArrStart(text, skipJsonWs(text, pos + 1), len)) return pos;
  }
  return -1;
}

function findValidJsonContainerSpans(text: string): number[] {
  const len = text.length;
  if (len < 2) return [];
  let nextObj = text.indexOf("{");
  let nextArr = findRealJsonArrOpen(text, 0, len);
  if (nextObj === -1 && nextArr === -1) return [];
  const lastClose = Math.max(text.lastIndexOf("}"), nextArr !== -1 ? text.lastIndexOf("]") : -1);
  if (lastClose === -1) return [];

  const spans: number[] = [];
  const st: number[] = [];
  let i = 0;

  const closeFrame = () => {
    spans.length = st.pop()!;
    spans.push(st.pop()!, ++i);
    st.length -= 2;
    if (st.length) st[st.length - 3] = 3;
  };
  const openCont = (k: 0 | 1) => {
    const next = skipJsonWs(text, i + 1),
      nc = text.charCodeAt(next);
    if (k ? !isValidArrStart(text, next, len) : nc !== 34 && nc !== 125) {
      st.length = 0;
      i += 1;
    } else {
      st.push(k, 0, i, spans.length);
      i = next;
    }
  };
  const resetSp = (c: number) => {
    st.length = 0;
    if (c !== 123 && c !== 91) i += 1;
  };

  while (i < len) {
    if (!st.length) {
      if (i > lastClose) break;
      if (nextObj !== -1 && nextObj < i) nextObj = text.indexOf("{", i);
      if (nextArr !== -1 && nextArr < i) nextArr = findRealJsonArrOpen(text, i, len);
      if (nextObj === -1 && nextArr === -1) break;
      i = nextObj === -1 ? nextArr : nextArr === -1 ? nextObj : Math.min(nextObj, nextArr);
      if (i > lastClose || skipJsonWs(text, i + 1) >= len) break;
      openCont(text.charCodeAt(i) === 123 ? 0 : 1);
      continue;
    }

    i = skipJsonWs(text, i);
    if (i >= len) break;

    const top = st.length - 4;
    const kind = st[top]!;
    const state = st[top + 1]!;
    const c = text.charCodeAt(i);

    if (kind === 0 && (state === 0 || state === 4)) {
      if (state === 0 && c === 125) closeFrame();
      else if (c === 34) {
        const se = scanJsonStringEnd(text, i, len);
        if (se < 0) resetSp(c);
        else {
          st[top + 1] = 1;
          i = se;
        }
      } else resetSp(c);
    } else if (kind === 0 && state === 1) {
      if (c === 58) {
        st[top + 1] = 2;
        i += 1;
      } else resetSp(c);
    } else if (state === 3) {
      if (c === (kind === 0 ? 125 : 93)) closeFrame();
      else if (c === 44) {
        st[top + 1] = 4;
        i += 1;
      } else resetSp(c);
    } else if (kind === 1 && state === 0 && c === 93) {
      closeFrame();
    } else if (c === 123 || c === 91) {
      openCont(c === 123 ? 0 : 1);
    } else {
      const ve =
        c === 34
          ? scanJsonStringEnd(text, i, len)
          : c === 116 || c === 102 || c === 110
            ? scanJsonLiteralEnd(text, i, len)
            : c === 45 || (c >= 48 && c <= 57)
              ? scanJsonNumberEnd(text, i, len)
              : -3;
      if (ve < 0) resetSp(c);
      else {
        st[top + 1] = 3;
        i = ve;
      }
    }
  }
  return spans;
}

function isAlreadyRedactedValue(val: string): boolean {
  return val.startsWith("[REDACTED_") || val.startsWith("__cookie__:[REDACTED_");
}

function findBip39WordArrayEnd(text: string, arrStart: number, limit: number): number {
  let i = skipJsonWs(text, arrStart + 1, limit);
  if (i >= limit) return -1;
  let wordCount = 0;
  while (i < limit) {
    if (text.charCodeAt(i) === 93) return VALID_BIP39_WORD_COUNTS.has(wordCount) ? i + 1 : -1;
    if (text.charCodeAt(i) !== 34) return -1;
    const strEnd = scanJsonStringEnd(text, i, limit);
    if (strEnd < 0) return -1;
    const rawWord = text.slice(i + 1, strEnd - 1);
    const word = rawWord.includes("\\") ? (JSON.parse(text.slice(i, strEnd)) as string) : rawWord;
    if (!/^[a-zA-Z]{3,8}$/.test(word) || !BIP39_ENGLISH_WORDS.has(word.toLowerCase())) {
      return -1;
    }
    wordCount += 1;
    if (wordCount > 24) return -1;
    i = skipJsonWs(text, strEnd, limit);
    if (i < limit && text.charCodeAt(i) === 44) i = skipJsonWs(text, i + 1, limit);
    else if (i < limit && text.charCodeAt(i) !== 93) return -1;
  }
  return -1;
}

function endsWithColonOrEqWsRange(text: string, start: number, end: number): boolean {
  const k = skipHwsBack(text, end - 1, start);
  const c = k >= start ? text.charCodeAt(k) : 0;
  return c === 58 || c === 61;
}

function hasColonOrEqRange(text: string, start: number, end: number): boolean {
  const eq = text.indexOf("=", start);
  if (eq !== -1 && eq < end) return true;
  const col = text.indexOf(":", start);
  return col !== -1 && col < end;
}

function needsAssignBoundaryIsolation(s: string): boolean {
  return endsWithColonOrEqWsRange(s, 0, s.length) && SHORT_RULE_KEY_RE.test(s);
}

function followedByRiskyDelimQuote(text: string, end: number, rangeEnd = text.length): boolean {
  let p = skipHws(text, end, rangeEnd);
  if (p >= rangeEnd) return false;
  const d = text.charCodeAt(p);
  if (d !== 44 && d !== 125 && d !== 93) return false;
  for (p += 1; p < rangeEnd; p += 1) {
    const c = text.charCodeAt(p);
    if (!isHws(c) && c !== 44 && c !== 125 && c !== 93) break;
  }
  if (p >= rangeEnd) return false;
  const fc = text.charCodeAt(p);
  return (
    fc === 34 ||
    fc === 123 ||
    fc === 91 ||
    (fc === 45 || (fc >= 48 && fc <= 57)
      ? scanJsonNumberEnd(text, p, rangeEnd) !== -1
      : scanJsonLiteralEnd(text, p, rangeEnd) !== -1)
  );
}

const AUTH_DIGEST_TRAIL_ONLY_RE = new RegExp(
  `^${AUTH_HDR}[ \\t]*:[ \\t]*Digest[ \\t]+[\\w.-]+[ \\t]*=$`,
  "i",
);

function isPureTrailingAssignString(s: string): boolean {
  if (AUTH_DIGEST_TRAIL_ONLY_RE.test(s)) return true;
  if (s.length >= 18) return false;
  const end = skipHwsBack(s, s.length - 1, 0);
  const last = s.charCodeAt(end);
  return (last === 58 || last === 61) && !/[:=/\\.@"']/.test(s.slice(0, end));
}

function skipJsonWsBack(text: string, k: number, min: number): number {
  while (k >= min && isJsonWs(text.charCodeAt(k))) k -= 1;
  return k;
}

function isJsonStringBoundary(text: string, q: number, end: number, rangeStart: number): boolean {
  const afterWs = skipJsonWs(text, end);
  if (afterWs < text.length) {
    const d = text.charCodeAt(afterWs);
    if (d !== 44 && d !== 125 && d !== 93) return false;
  }
  const k = skipJsonWsBack(text, q - 1, rangeStart);
  if (k < rangeStart) return false;
  const c = text.charCodeAt(k);
  return c === 58 || c === 44 || c === 123 || c === 91;
}

function isJsonObjectKeyContext(text: string, q: number, rangeStart: number): boolean {
  const k = skipJsonWsBack(text, q - 1, rangeStart);
  if (k < rangeStart) return rangeStart === 0;
  const c = text.charCodeAt(k);
  return c === 123 || c === 44 || c === 59;
}

function hasBasicJsonTriggers(s: string): boolean {
  return s.includes("-----") || s.includes("'''") || (s.includes("'") && hasColonOrEq(s));
}

function hasDecodedMaskTriggers(s: string): boolean {
  return s.includes('"') || s.includes("'") || s.includes("-----") || WIN_USERS_HINT_RE.test(s);
}

function rawJsonStringNeedsCheck(text: string, q: number, end: number, firstBs: number): boolean {
  if (end - q - 2 >= 6) return true;
  for (let p = q + 1; p + 1 < firstBs; p += 1) {
    if (text.charCodeAt(p) === 58 && text.charCodeAt(p + 1) === 58) return true;
  }
  let idx = firstBs;
  const limit = end - 1;
  while (idx < limit) {
    const c = text.charCodeAt(idx);
    if (c === 92) {
      const next = text.charCodeAt(idx + 1);
      if (next === 34 || next === 117) return true;
      idx += 2;
    } else {
      if (c === 58 && idx + 1 < limit && text.charCodeAt(idx + 1) === 58) return true;
      idx += 1;
    }
  }
  return false;
}

function rawSliceEscKind(text: string, end: number, firstBs: number): 0 | 1 | 2 | 3 {
  let kind: 0 | 1 | 3 = 0;
  let idx = firstBs;
  const limit = end - 1;
  while (idx < limit) {
    if (text.charCodeAt(idx) === 92) {
      const nc = text.charCodeAt(idx + 1);
      if (nc !== 92) {
        if (nc === 34) {
          if (!kind) kind = 1;
        } else if (nc === 47) {
          if (!kind) kind = 3;
        } else {
          return 2;
        }
      }
      idx += 2;
    } else {
      idx += 1;
    }
  }
  return kind;
}

const ARR_TRIGGERS = ["{", "[", "\\", "'", "-----", "=", ":"] as const;

function classifySensitiveJsonKey(keyStr: string | null): 0 | 1 | 2 | 3 | 4 {
  if (!keyStr || keyStr.length < 4) return 0;
  return keyStr.length === 7 && RPCAUTH_HINT_RE.test(keyStr)
    ? 1
    : (keyStr.length === 13 || keyStr.length === 19) && /^(?:Proxy-)?Authorization$/i.test(keyStr)
      ? 2
      : TOML_SECRET_KEY_RE.test(keyStr) || CAMEL_SECRET_KEY_FULL_RE.test(keyStr)
        ? 3
        : TOML_USER_KEY_RE.test(keyStr)
          ? 4
          : 0;
}

function applySensitiveJsonKeyEdit(
  kind: 1 | 2 | 3 | 4,
  valStr: string,
  editStart: number,
  editEnd: number,
  isClosed: boolean,
  maskPos: number[],
  maskRep: string[],
  countsByCategory: Record<string, number>,
): number {
  const push = (r: string, cat: string, j = false): number => {
    const out = j ? JSON.stringify(r) : isClosed ? `"${r}"` : r;
    maskPos.push(editStart, editEnd);
    maskRep.push(j && !isClosed ? out.slice(1, -1) : out);
    incCat(countsByCategory, cat);
    return 1;
  };
  if (kind === 2) {
    const am = JSON_AUTH_VAL_RE.exec(valStr);
    if (!am) return -1;
    return am[2]!.trim() && !am[2]!.startsWith("[REDACTED_")
      ? push(`${am[1]!.replace(/\s+/, " ")}${RED_AUTH}`, CAT_AUTH, true)
      : 0;
  }
  if (isAlreadyRedactedValue(valStr)) return 0;
  if (kind !== 3) {
    return push(kind === 1 ? RED_RPCAUTH : RED_USER, kind === 1 ? CAT_RPCAUTH : CAT_USER);
  }
  let rep: string | undefined;
  let repCat = CAT_SECRET;
  if (valStr.includes(PEM_BEGIN_PREFIX)) {
    const [pt, pc] = scrubPemBlocks(valStr, {});
    if (pc > 0 && pt.trim() === RED_PEM) {
      repCat = CAT_PEM;
      rep = RED_PEM;
    }
  }
  if (!rep) {
    const tv = valStr.trim();
    for (const [re, cat, tok] of FULL_SECRET_TESTS) {
      if (re.test(tv)) {
        repCat = cat;
        rep = tok;
        break;
      }
    }
    if (!rep) {
      if (isCanonicalBip39Text(tv)) repCat = CAT_BIP39;
      rep = repCat === CAT_BIP39 ? RED_MNEM : RED_SECRET;
    }
  }
  return push(rep, repCat, true);
}

type SubSanitizeCachedFn = (decoded: string) => RuleResult;

type SubMaskFn = (
  decoded: string,
  start: number,
  end: number,
  staticMask: boolean,
  rawSlice?: string | null,
  allowSub?: boolean,
  truncOpen?: boolean,
) => number;

const tryParseStr = (s: string): string | null => {
  try {
    const p: unknown = JSON.parse(s);
    return typeof p === "string" ? p : null;
  } catch {
    return null;
  }
};

function sanitizeJsonContainerEdits(
  text: string,
  spanStart: number,
  spanEnd: number,
  countsByCategory: Record<string, number>,
  maskPos: number[],
  maskRep: string[],
  subMask: SubMaskFn,
  arrCursors?: number[],
  uOut = true,
): number {
  let count = 0;
  const pushBip39Arr = (s: number, e: number): void => {
    incCat(countsByCategory, CAT_BIP39);
    maskPos.push(s, e);
    maskRep.push(`["${RED_MNEM}"]`);
  };
  if (text.charCodeAt(spanStart) === 91) {
    if (spanEnd - spanStart >= 60 && findBip39WordArrayEnd(text, spanStart, spanEnd) === spanEnd) {
      pushBip39Arr(spanStart, spanEnd);
      return 1;
    }
    if (
      !ARR_TRIGGERS.some((t, idx) => {
        const p = initGap(text, arrCursors, idx, t, spanStart + 1);
        return p !== -1 && p < spanEnd;
      })
    ) {
      return 0;
    }
  }

  let nextKeyBs = initGap(text, arrCursors, 2, "\\", spanStart + 1);
  let nextValBs = nextKeyBs;
  const st: number[] = [text.charCodeAt(spanStart) === 123 ? 0 : 1, spanStart + 1, spanEnd - 1];

  const readJsonStr = (s: number, e: number, bs: boolean): string =>
    bs ? (tryParseStr(text.slice(s, e)) as string) : text.slice(s + 1, e - 1);

  while (st.length) {
    const top = st.length - 3;
    const fk = st[top]!;
    const fe = st[top + 2]!;
    let i = skipJsonWs(text, st[top + 1]!, fe);
    if (i < fe && text.charCodeAt(i) === 44) {
      i = skipJsonWs(text, i + 1, fe);
    }
    if (i >= fe) {
      if (top >= 3) st[top - 2] = fe + 1;
      st.length = top;
      continue;
    }
    const c = text.charCodeAt(i);
    if ((fk === 0 && c === 125) || (fk === 1 && c === 93)) {
      if (top >= 3) st[top - 2] = i + 1;
      st.length = top;
      continue;
    }

    let valPos = i;
    let keyStr: string | null = null;
    if (fk === 0) {
      const keyEnd = scanJsonStringEnd(text, i, fe);
      const rawKeyLen = keyEnd - i - 2;
      if (rawKeyLen > 0) {
        if (nextKeyBs !== -1 && nextKeyBs < i + 1) nextKeyBs = text.indexOf("\\", i + 1);
        const keyHasBs = nextKeyBs !== -1 && nextKeyBs < keyEnd - 1;
        const needBsKey = keyHasBs && rawJsonStringNeedsCheck(text, i, keyEnd, nextKeyBs);
        if (needBsKey || rawKeyLen >= 3) {
          const decodedKey = readJsonStr(i, keyEnd, keyHasBs);
          if (rawKeyLen >= 4) keyStr = decodedKey;
          const needAssign = needsAssignBoundaryIsolation(decodedKey);
          const plainTrig = !keyHasBs && (hasBasicJsonTriggers(decodedKey) || needAssign);
          if (needBsKey || plainTrig) {
            count += subMask(
              decodedKey,
              i,
              keyEnd,
              plainTrig ||
                hasDecodedMaskTriggers(decodedKey) ||
                needAssign ||
                /[\x00-\x1f]/.test(decodedKey) ||
                (uOut && rawSliceEscKind(text, keyEnd, nextKeyBs) !== 0),
            );
          }
        }
      }
      const colonPos = skipJsonWs(text, keyEnd, fe);
      valPos = skipJsonWs(text, colonPos + 1, fe);
    }

    const vc = text.charCodeAt(valPos);
    if (vc === 123) {
      st.push(0, valPos + 1, fe);
      continue;
    }
    if (vc === 91) {
      const arrEnd = findBip39WordArrayEnd(text, valPos, fe);
      if (arrEnd !== -1) {
        pushBip39Arr(valPos, arrEnd);
        count += 1;
        st[top + 1] = arrEnd;
        continue;
      }
      st.push(1, valPos + 1, fe);
      continue;
    }

    if (vc === 34) {
      const valEnd = scanJsonStringEnd(text, valPos, fe);
      if (valEnd - valPos > 2) {
        if (nextValBs !== -1 && nextValBs < valPos + 1) {
          nextValBs = text.indexOf("\\", valPos + 1);
        }
        const rawHasBs = nextValBs !== -1 && nextValBs < valEnd - 1;
        const hasBsNeed = rawHasBs && rawJsonStringNeedsCheck(text, valPos, valEnd, nextValBs);
        const keyKind = classifySensitiveJsonKey(keyStr);
        const needTail = (v: string) =>
          needsAssignBoundaryIsolation(v) && followedByRiskyDelimQuote(text, valEnd);
        const escSt = (v: string) =>
          hasDecodedMaskTriggers(v) ||
          needTail(v) ||
          /[\x00-\x1f]/.test(v) ||
          (uOut && rawHasBs && rawSliceEscKind(text, valEnd, nextValBs) !== 0);
        if (keyKind !== 0) {
          const valStr = readJsonStr(valPos, valEnd, rawHasBs);
          const added = applySensitiveJsonKeyEdit(
            keyKind,
            valStr,
            valPos,
            valEnd,
            true,
            maskPos,
            maskRep,
            countsByCategory,
          );
          if (added >= 0) {
            count += added;
          } else if (
            keyKind === 2 &&
            (hasBsNeed || (!rawHasBs && (hasBasicJsonTriggers(valStr) || needTail(valStr))))
          ) {
            count += subMask(valStr, valPos, valEnd, escSt(valStr));
          }
        } else if (hasBsNeed || (!rawHasBs && valEnd - valPos >= 4)) {
          const valStr = readJsonStr(valPos, valEnd, hasBsNeed);
          if (hasBsNeed) {
            count += subMask(valStr, valPos, valEnd, escSt(valStr));
          } else if (hasBasicJsonTriggers(valStr) || needTail(valStr)) {
            count += subMask(
              valStr,
              valPos,
              valEnd,
              true,
              null,
              !isPureTrailingAssignString(valStr),
            );
          }
        }
      }
      st[top + 1] = valEnd;
    } else if (vc === 116 || vc === 102 || vc === 110) {
      st[top + 1] = scanJsonLiteralEnd(text, valPos, fe);
    } else {
      st[top + 1] = scanJsonNumberEnd(text, valPos, fe);
    }
  }
  return count;
}

function tryFastEscapedJson(
  decoded: string,
  countsByCategory: Record<string, number>,
): RuleResult | null {
  const len = decoded.length;
  const hasBrace = decoded.charCodeAt(0) === 123;
  if (len < 6 || (hasBrace ? decoded.charCodeAt(1) !== 34 : decoded.charCodeAt(0) !== 34)) {
    return null;
  }
  if (/[\x00-\x1f'@\\]|-----|:\/\/|\.\.|::/.test(decoded)) return null;
  let out = "";
  let cursor = 0;
  let cnt = 0;
  const isUnsafe = (s: string) => s.length >= 18 || hasColonOrEq(s) || mightMatchAnyRule(s);
  let i = hasBrace ? 1 : 0;
  while (i < len) {
    if (decoded.charCodeAt(i) !== 34) return null;
    const ke = decoded.indexOf('"', i + 1);
    if (ke === -1) return null;
    const key = decoded.slice(i + 1, ke);
    const kind = classifySensitiveJsonKey(key);
    if (kind ? kind !== 3 : isUnsafe(key)) return null;
    let p = skipJsonWs(decoded, ke + 1, len);
    if (p >= len || decoded.charCodeAt(p) !== 58) return null;
    p = skipJsonWs(decoded, p + 1, len);
    if (p >= len) break;
    if (decoded.charCodeAt(p) !== 34) return null;
    const vc = decoded.indexOf('"', p + 1);
    const closed = vc !== -1;
    const val = decoded.slice(p + 1, closed ? vc : len);
    if (kind && val.length > 0) {
      if (val.length >= 24) return null;
      if (!isAlreadyRedactedValue(val)) {
        if (ZCASH_KEY_HINT_RE.test(val) || val.includes("__cookie__:")) return null;
        out +=
          decoded.slice(cursor, closed ? p : p + 1) + (closed ? `"${RED_SECRET}"` : RED_SECRET);
        cursor = closed ? vc + 1 : len;
        cnt += 1;
      }
    } else if (!kind && isUnsafe(val)) return null;
    if (!closed) break;
    p = skipJsonWs(decoded, vc + 1, len);
    if (p === len || (hasBrace && decoded.charCodeAt(p) === 125 && p + 1 === len)) break;
    if (decoded.charCodeAt(p) !== 44) return null;
    p = skipJsonWs(decoded, p + 1, len);
    if (p >= len) break;
    i = p;
  }
  if (cnt) incCat(countsByCategory, CAT_SECRET, cnt);
  return [cnt ? out + decoded.slice(cursor) : decoded, cnt];
}

function isEscCloseDelim(c: number): boolean {
  return c === 44 || c === 59 || c === 125 || c === 93 || c === 41 || c === 43 || c === 58;
}

const SIMPLE_ESC_RAW_RE = /^(?:[^"\x00-\x1f\\]|\\["/])*$/;

function decodeEscSlice(
  text: string,
  segStart: number,
  segEnd: number,
): readonly [string, number] | null {
  const tryParse = (endPos: number): readonly [string, number] | null => {
    let raw = text.slice(segStart, endPos);
    if (SIMPLE_ESC_RAW_RE.test(raw)) {
      const d = raw.includes('\\"') ? raw.replaceAll('\\"', '"') : raw;
      return [d.includes("\\/") ? d.replaceAll("\\/", "/") : d, endPos];
    }
    const hasSq = raw.includes("\\'");
    if (hasSq) raw = raw.replace(/(?<!\\)((?:\\\\)*)\\'/g, "$1'");
    const d =
      endPos - segStart > 4096 ||
      (hasSq
        ? scanJsonStringEnd(raw, -1, raw.length)
        : scanJsonStringEnd(text, segStart - 1, endPos)) === -2
        ? tryParseStr(`"${raw}"`)
        : null;
    return d !== null ? [d, endPos] : null;
  };
  let hit = tryParse(segEnd);
  if (!hit) {
    const lastBs = text.lastIndexOf("\\", segEnd - 1);
    if (lastBs >= segStart && segEnd - lastBs <= 5) hit = tryParse(lastBs);
  }
  return hit;
}

function escDqParity(text: string, from: number, to: number, any = false): boolean {
  let odd = false;
  let idx = from;
  while ((idx = text.indexOf('"', idx)) !== -1 && idx < to) {
    if (hasOddPrecedingBackslashes(text, idx, from)) {
      if (any) return true;
      odd = !odd;
    }
    idx += 1;
  }
  return odd;
}

const TRAILING_DIGEST_RE = new RegExp(
  `(?:^|[\\s${SENTINEL_CHAR}{,;(["'\\]]|\\\\"|(?<!\\\\)(?:\\\\\\\\)*\\\\n)(${AUTH_HDR}[ \\t]*[:=][ \\t]*Digest[ \\t]+)`,
  "gi",
);

const PREC_SENS_BOUNDARY_CHAR_RE = new RegExp(String.raw`[\s${SENTINEL_CHAR}{,;(["'\]]`);
const UNICODE_ESCAPE_SEGMENT_RE = new RegExp(String.raw`(?:\\.|[^\n"\\${SENTINEL_CHAR}])+`, "g");

const GAP_FLAG_HAS_YAML = 1 << 0;
const GAP_FLAG_HAS_YAML_ESCAPED_NL = 1 << 1;
const GAP_FLAG_HAS_AUTH_HEADER = 1 << 2;

function findTrailingDigestStart(s: string, valEnd = false): number {
  if (!valEnd) {
    const c = s.charCodeAt(skipHwsBack(s, s.length - 1, 0));
    if (c !== 61 && c !== 34 && c !== 39) return -1;
  }
  TRAILING_DIGEST_RE.lastIndex = 0;
  let hit = -1;
  let pos = -1;
  let m: RegExpExecArray | null;
  while ((m = TRAILING_DIGEST_RE.exec(s)) !== null) {
    hit = m.index + m[0].length - m[1]!.length;
    pos = TRAILING_DIGEST_RE.lastIndex;
  }
  TRAILING_DIGEST_RE.lastIndex = 0;
  if (hit === -1 || pos >= s.length) return -1;
  const re = valEnd ? DIGEST_TRAIL_VAL_Y : DIGEST_TRAIL_OPEN_Y;
  re.lastIndex = pos;
  return re.test(s) ? hit : -1;
}

function checkTrailingDigest(text: string, from: number, to: number, contFrom: number): number {
  const dc = skipHwsBack(text, to - 1, from);
  const dcc = dc >= from ? text.charCodeAt(dc) : 0;
  let dOpen = dcc === 61;
  if (!dOpen && (dcc === 34 || dcc === 39)) {
    const qs = hasOddPrecedingBackslashes(text, dc, from) ? dc - 1 : dc;
    const eq = skipHwsBack(text, qs - 1, from);
    dOpen = eq >= from && text.charCodeAt(eq) === 61;
  }
  if (!dOpen) {
    DIGEST_CONT_RE.lastIndex = contFrom;
    let dm = DIGEST_CONT_RE.exec(text);
    while (dm && !dm[1] && !dm[2] && !dm[4]) dm = DIGEST_CONT_RE.exec(text);
    if (!dm || !(dm[1] || dm[2])) return -1;
  }
  return findTrailingDigestStart(text.slice(from, to), !dOpen);
}

const initGap = (
  text: string,
  gc: number[] | undefined,
  k: number,
  d: string,
  at: number,
): number => {
  const p = gc ? gc[k]! : -2;
  return p !== -1 && p <= at ? (gc ? (gc[k] = text.indexOf(d, at)) : text.indexOf(d, at)) : p;
};
const advGap = (text: string, p: number, d: string, at: number): number =>
  p !== -1 && p < at ? text.indexOf(d, at) : p;
const isPrecSensScan = (text: string, rangeStart: number, pos: number): boolean => {
  const k = skipHwsBack(text, pos - 1, rangeStart);
  if (k < rangeStart) return false;
  const kc = text.charCodeAt(k);
  if (kc !== 61 && kc !== 58) return false;
  let j = skipHwsBack(text, k - 1, rangeStart);
  if (j >= rangeStart && (text[j] === '"' || text[j] === "'")) j -= 1;
  if (j < rangeStart || !isAlphaAscii(text.charCodeAt(j))) return false;
  const idEnd = j + 1;
  let idStart = scanKeyIdStart(text, j, rangeStart, false);
  if (idStart > rangeStart) {
    const b = text[idStart - 1]!;
    if (b === "\\") {
      if (
        "bfnrt".includes(text[idStart]!) &&
        hasOddPrecedingBackslashes(text, idStart, rangeStart)
      ) {
        idStart += 1;
      } else {
        return false;
      }
    } else if (!PREC_SENS_BOUNDARY_CHAR_RE.test(b)) {
      return false;
    }
  }
  return idEnd - idStart >= 4 && classifySensitiveJsonKey(text.slice(idStart, idEnd)) !== 0;
};

function scanEscapedStringsInRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  countsByCategory: Record<string, number>,
  maskPos: number[],
  maskRep: string[],
  addMask: (s: number, e: number, val: string, trail?: string) => void,
  subMask: SubMaskFn,
  runSub: SubSanitizeCachedFn,
  gc: number[],
  getTr: () => LineQuoteTracker,
  flags: number,
): number {
  let count = 0;
  let i = rangeStart;
  const firstQ = text.indexOf('"', rangeStart);
  if (firstQ === -1 || firstQ >= rangeEnd) return 0;
  let nextBs = initGap(text, gc, 0, "\\", firstQ);
  let nextEscQ = nextBs !== -1 && nextBs < rangeEnd ? initGap(text, gc, 1, '\\"', nextBs) : -1;
  let nextDash = initGap(text, gc, 2, "-----", firstQ);
  let nextTripleSq = initGap(text, gc, 3, "'''", firstQ);
  let nextSq = initGap(text, gc, 4, "'", firstQ);
  let curSol = rangeStart;
  let nextNlScan = initGap(text, gc, 5, "\n", rangeStart);

  while (i < rangeEnd) {
    const q = i === rangeStart ? firstQ : text.indexOf('"', i);
    if (q === -1 || q >= rangeEnd) break;
    if (
      q > rangeStart &&
      text.charCodeAt(q - 1) === 92 &&
      hasOddPrecedingBackslashes(text, q, rangeStart)
    ) {
      i = q + 1;
      continue;
    }
    if (text.startsWith('""', q + 1)) {
      const ce3 = endOfRedactedTriple(text, q, '"""', rangeEnd);
      if (ce3 !== -1) {
        i = ce3;
        continue;
      }
    }
    const end = scanJsonStringEnd(text, q, rangeEnd);
    if (end === -2 || end === -1) {
      nextBs = advGap(text, nextBs, "\\", q + 1);
      nextEscQ = advGap(text, nextEscQ, '\\"', q + 1);
      if (nextEscQ === -1 || nextEscQ >= rangeEnd) {
        let allowNoEscQ = false;
        if (
          end === -2 &&
          (flags & GAP_FLAG_HAS_YAML_ESCAPED_NL) !== 0 &&
          nextBs !== -1 &&
          nextBs < rangeEnd
        ) {
          allowNoEscQ = rawSliceEscKind(text, rangeEnd + 1, nextBs) !== 0;
        } else if (end === -1 && (flags & GAP_FLAG_HAS_YAML_ESCAPED_NL) !== 0) {
          const nl1 = text.indexOf("\n", q + 1);
          const escNl = text.indexOf("\\n", q + 1);
          allowNoEscQ = escNl !== -1 && escNl < (nl1 === -1 ? rangeEnd : Math.min(nl1, rangeEnd));
        }
        if (!allowNoEscQ) {
          if (end === -2) break;
          i = q + 1;
          continue;
        }
      }
      const k = skipHwsBack(text, q - 1, rangeStart);
      const kc = k >= rangeStart ? text.charCodeAt(k) : -1;
      if (
        kc !== -1 &&
        kc !== 10 &&
        kc !== 13 &&
        !isQuoteOpenerChar(kc) &&
        (k === q - 1 || (getTr().getStateAt(q) & QUOTE_ACTIVE_UNESCAPED_MASK) !== 0)
      ) {
        i = q + 1;
        continue;
      }
      const a = skipHws(text, q + 1, rangeEnd);
      const ac = a < rangeEnd ? text.charCodeAt(a) : -1;
      if (isEscCloseDelim(ac) || ac === 39) {
        const st = getTr().getStateAt(q);
        const a2 = ac === 39 ? skipHws(text, a + 1, rangeEnd) : a + 1;
        if (
          (ac !== 39 && (st & QUOTE_ACTIVE_DBL) !== 0) ||
          (ac === 39 &&
            (st & QUOTE_ACTIVE_SGL) !== 0 &&
            (a2 >= rangeEnd || isEscCloseDelim(text.charCodeAt(a2))))
        ) {
          i = q + 1;
          continue;
        }
      }
      if (end === -2) {
        if (isPrecSensScan(text, rangeStart, q)) {
          i = q + 1;
          continue;
        }
        const dec = decodeEscSlice(text, q + 1, rangeEnd);
        if (dec) {
          const [st, sc] = runSub(dec[0]);
          if (sc > 0 || hasDecodedMaskTriggers(dec[0]) || needsAssignBoundaryIsolation(dec[0])) {
            addMask(
              q,
              rangeEnd,
              sc > 0
                ? `${JSON.stringify(st).slice(0, -1)}${text.slice(dec[1], rangeEnd)}`
                : text.slice(q, rangeEnd),
            );
            count += sc;
          }
        }
        break;
      }
      let p = q + 1;
      let segStart = p;
      let hitEscQ = nextEscQ;
      nextDash = advGap(text, nextDash, "-----", segStart);
      let closeQ = -1;
      let armorEnd = "";
      let outerClose = -2;
      let segSimpleEsc = true;
      while (p <= rangeEnd) {
        let atEnd = p === rangeEnd;
        let c = atEnd ? 10 : text.charCodeAt(p);
        if (atEnd || c === 10 || c === 13 || c === 34) {
          let skip = Boolean(armorEnd);
          if (armorEnd) {
            const ae = text.indexOf(armorEnd, segStart);
            if (ae !== -1 && ae < p) {
              segStart = ae + armorEnd.length;
              armorEnd = "";
              skip = false;
              hitEscQ = advGap(text, hitEscQ, '\\"', segStart);
              nextDash = advGap(text, nextDash, "-----", segStart);
            }
          }
          if (!armorEnd && nextDash !== -1 && nextDash < p) {
            const bIdx = text.indexOf(PEM_BEGIN_PREFIX, segStart);
            const tag = bIdx !== -1 && bIdx < p ? readArmorTag(text, bIdx, p) : null;
            if (tag) {
              const hdrAfter = bIdx + 16 + tag.length;
              const endMarker = `${PEM_END_PREFIX}${tag}${PEM_SUFFIX}`;
              const ea = text.indexOf(endMarker, hdrAfter);
              const escOpen = hitEscQ !== -1 && hitEscQ < bIdx && escDqParity(text, segStart, bIdx);
              if (!(escOpen && hitEscQ < p && escDqParity(text, hdrAfter, p, true))) {
                let act = ea !== -1 && ea >= p && ea < rangeEnd;
                if (!act && (ea === -1 || ea >= rangeEnd) && PEM_SENSITIVE_TAG_RE.test(tag)) {
                  if (!escOpen) act = true;
                  else {
                    if (outerClose === -2) {
                      let ck = p;
                      while (
                        (ck = text.indexOf('"', ck)) !== -1 &&
                        ck < rangeEnd &&
                        hasOddPrecedingBackslashes(text, ck, segStart)
                      ) {
                        ck += 1;
                      }
                      outerClose = ck !== -1 && ck < rangeEnd ? ck : -1;
                    }
                    act = outerClose !== -1;
                  }
                }
                if (act) {
                  armorEnd = endMarker;
                  if (bIdx === segStart) skip = true;
                  else {
                    p = bIdx;
                    c = 45;
                    atEnd = false;
                  }
                }
              }
            }
          }
          const nextP1 = c === 34 && p + 1 < rangeEnd ? text.charCodeAt(p + 1) : -1;
          let yn = -1;
          if (
            !skip &&
            !(
              c === 34 &&
              nextP1 !== -1 &&
              !isJsonWs(nextP1) &&
              !isEscCloseDelim(nextP1) &&
              escDqParity(text, segStart, p)
            ) &&
            ((hitEscQ !== -1 && hitEscQ < p) ||
              ((flags & GAP_FLAG_HAS_YAML_ESCAPED_NL) !== 0 &&
                !segSimpleEsc &&
                (yn = text.indexOf("\\n", segStart)) !== -1 &&
                yn < p)) &&
            (p - segStart >= 6 || (p - segStart >= 3 && text.slice(segStart, p).includes("::")))
          ) {
            let skipRedactedTail =
              text.startsWith('"[REDACTED_', p) &&
              scanTailKeyAssign(text, segStart, p, true) !== -1;
            let truncDig = -1;
            if (!skipRedactedTail && (flags & GAP_FLAG_HAS_AUTH_HEADER) !== 0 && c === 34) {
              const td = checkTrailingDigest(text, segStart, p, p + 1);
              if (td === 0) skipRedactedTail = true;
              else if (td > 0) truncDig = segStart + td;
            }
            let segMaskEnd = p;
            if (
              !skipRedactedTail &&
              (flags & GAP_FLAG_HAS_YAML) !== 0 &&
              !atEnd &&
              (c === 10 || c === 13)
            ) {
              const col = text.indexOf(":", segStart);
              if (col !== -1 && col < p) {
                YAML_BLOCK_HDR_RE.lastIndex = 0;
                const hm = YAML_BLOCK_HDR_RE.exec(text.slice(segStart, p));
                YAML_BLOCK_HDR_RE.lastIndex = 0;
                if (hm) {
                  if (hm.index > 0) segMaskEnd = segStart + hm.index;
                  else skipRedactedTail = true;
                }
              }
            }
            if (truncDig !== -1) segMaskEnd = truncDig;
            else if (!skipRedactedTail && c === 34) {
              const tk = scanTailKeyAssign(text, segStart, p);
              if (tk > segStart) segMaskEnd = tk;
            }
            const dec =
              skipRedactedTail || segSimpleEsc ? null : decodeEscSlice(text, segStart, segMaskEnd);
            const decText = skipRedactedTail
              ? undefined
              : segSimpleEsc
                ? text.slice(segStart, segMaskEnd).replaceAll('\\"', '"')
                : dec?.[0];
            if (decText !== undefined && mightMatchAnyRule(decText)) {
              const [st, sc] = runSub(decText);
              if (sc > 0) {
                const escOut = JSON.stringify(st).slice(1, -1);
                addMask(
                  segStart === q + 1 ? q : segStart,
                  segMaskEnd,
                  `${segStart === q + 1 ? '"' : ""}${escOut}${dec ? text.slice(dec[1], segMaskEnd) : ""}`,
                  segStart === q + 1 && !(c === 34 && segMaskEnd === p) ? SENTINEL_CHAR : '"',
                );
                count += sc;
              }
            }
          }
          if (atEnd) break;
          if (c === 34) {
            closeQ = p;
            if (segStart > q + 1) {
              const ck = skipHwsBack(text, p - 1, segStart);
              if (ck < segStart || isQuoteOpenerChar(text.charCodeAt(ck))) closeQ -= 1;
            }
            break;
          }
          if (c === 13 && p + 1 < rangeEnd && text.charCodeAt(p + 1) === 10) p += 1;
          segStart = p + 1;
          segSimpleEsc = true;
          hitEscQ = advGap(text, hitEscQ, '\\"', segStart);
          nextDash = advGap(text, nextDash, "-----", segStart);
          p += 1;
          continue;
        }
        if (c === 92) {
          if (p + 1 >= rangeEnd || text.charCodeAt(p + 1) !== 34) segSimpleEsc = false;
          p += p + 1 < rangeEnd ? 2 : 1;
          continue;
        }
        if (c < 0x20) segSimpleEsc = false;
        p += 1;
      }
      i = closeQ !== -1 ? closeQ + 1 : rangeEnd;
      continue;
    }
    nextBs = advGap(text, nextBs, "\\", q + 1);
    nextDash = advGap(text, nextDash, "-----", q + 1);
    nextTripleSq = advGap(text, nextTripleSq, "'''", q + 1);
    nextSq = advGap(text, nextSq, "'", q + 1);

    const rawHasBs = nextBs !== -1 && nextBs < end - 1;

    const colonPos = skipJsonWs(text, end, rangeEnd);
    if (
      colonPos < rangeEnd &&
      text.charCodeAt(colonPos) === 58 &&
      isJsonObjectKeyContext(text, q, rangeStart)
    ) {
      const hasNonBsEsc = rawHasBs && rawSliceEscKind(text, end, nextBs) !== 0;
      let keyStr: string | null = null;
      if (rawHasBs) {
        if (rawJsonStringNeedsCheck(text, q, end, nextBs)) keyStr = tryParseStr(text.slice(q, end));
      } else {
        keyStr = text.slice(q + 1, end - 1);
      }

      const keyKind = classifySensitiveJsonKey(keyStr);
      if (keyKind !== 0) {
        const valPos = skipJsonWs(text, colonPos + 1, rangeEnd);
        if (valPos < rangeEnd && text.charCodeAt(valPos) === 34) {
          const valEnd = scanJsonStringEnd(text, valPos, rangeEnd);
          let isClosed = false;
          let editStart = -1;
          let editEnd = -1;
          let nextI = -1;
          let valStr: string | null = null;
          nextBs = advGap(text, nextBs, "\\", valPos + 1);
          if (valEnd > valPos + 2) {
            isClosed = true;
            editStart = valPos;
            editEnd = valEnd;
            nextI = valEnd;
            valStr =
              nextBs !== -1 && nextBs < valEnd - 1
                ? tryParseStr(text.slice(valPos, valEnd))
                : text.slice(valPos + 1, valEnd - 1);
          } else if ((valEnd === -2 || valEnd === -1) && valPos + 1 < rangeEnd) {
            let tailEnd = rangeEnd;
            nextI = rangeEnd;
            if (valEnd === -1) {
              for (let vp = valPos + 1; vp < rangeEnd; ) {
                const c = text.charCodeAt(vp);
                if (c === 10 || c === 13 || c === 34) {
                  tailEnd = vp;
                  nextI = c === 34 ? vp + 1 : vp;
                  break;
                }
                vp +=
                  c === 92 &&
                  vp + 1 < rangeEnd &&
                  text.charCodeAt(vp + 1) !== 10 &&
                  text.charCodeAt(vp + 1) !== 13
                    ? 2
                    : 1;
              }
            }
            if (tailEnd > valPos + 1) {
              editStart = valPos + 1;
              editEnd = tailEnd;
              valStr = text.slice(valPos + 1, tailEnd);
              if (nextBs !== -1 && nextBs < tailEnd) valStr = tryParseStr(`"${valStr}"`) ?? valStr;
            }
          }

          if (valStr !== null) {
            if (valEnd === -1 && !valStr.includes(PEM_END_PREFIX)) {
              const bIdx = valStr.indexOf(PEM_BEGIN_PREFIX);
              const tag = bIdx !== -1 ? readArmorTag(valStr, bIdx) : null;
              if (
                tag &&
                (text.includes(`${PEM_END_PREFIX}${tag}${PEM_SUFFIX}`, valPos) ||
                  PEM_SENSITIVE_TAG_RE.test(tag))
              ) {
                i = nextI;
                continue;
              }
            }
            const added = applySensitiveJsonKeyEdit(
              keyKind,
              valStr,
              editStart,
              editEnd,
              isClosed,
              maskPos,
              maskRep,
              countsByCategory,
            );
            if (added >= 0) {
              count += added;
              i = nextI;
              continue;
            }
          }
        }
      }

      if (
        keyStr !== null &&
        (hasNonBsEsc ||
          (nextDash !== -1 && nextDash < end - 1) ||
          (nextTripleSq !== -1 && nextTripleSq < end - 1) ||
          (nextSq !== -1 && nextSq < end - 1) ||
          keyStr.includes('"') ||
          WIN_USERS_HINT_RE.test(keyStr) ||
          endsWithColonOrEqWsRange(keyStr, 0, keyStr.length))
      ) {
        count += subMask(keyStr, q, end, true);
      }
      i = end;
      continue;
    }

    const ec = end < rangeEnd ? text.charCodeAt(end) : -1;
    const endDelim = ec === -1 || isJsonWs(ec) || isEscCloseDelim(ec);
    let advanceToEnd = isJsonStringBoundary(text, q, end, rangeStart);
    let precSens: boolean | undefined;
    if (!advanceToEnd && endDelim && (precSens ??= isPrecSensScan(text, rangeStart, q))) {
      advanceToEnd = true;
    }
    if (rawHasBs && rawJsonStringNeedsCheck(text, q, end, nextBs)) {
      const escKind = rawSliceEscKind(text, end, nextBs);
      const hasNonBsEsc = escKind !== 0;
      if (escKind !== 2 && !advanceToEnd) {
        const inner = text.slice(q + 1, end - 1);
        if (
          inner.length < 47 &&
          (!inner.includes("\\/") || !/[:@]|\\?\/[hU]/.test(inner)) &&
          !/[{']|-----|:\/\/|::|auth/i.test(inner) &&
          !SHORT_RULE_KEY_RE.test(inner) &&
          !WIN_USERS_HINT_RE.test(inner) &&
          !(inner.includes("[") && !inner.includes("[REDACTED_"))
        ) {
          i = q + 1;
          continue;
        }
      }
      let skipEsc = false;
      let truncEnd = -1;
      if (!advanceToEnd) {
        if (
          text.startsWith("[REDACTED_", end) &&
          scanTailKeyAssign(text, q + 1, end - 1, true) !== -1
        ) {
          skipEsc = true;
        } else {
          let handledDigest = false;
          if ((flags & GAP_FLAG_HAS_AUTH_HEADER) !== 0) {
            const td = checkTrailingDigest(text, q + 1, end - 1, end);
            if (td === 0 && !followedByRiskyDelimQuote(text, end, rangeEnd)) {
              skipEsc = advanceToEnd = handledDigest = true;
            } else if (td > 0) truncEnd = q + 1 + td;
          }
          if (!handledDigest) {
            const preTk = !endDelim ? scanTailKeyAssign(text, q + 1, end - 1) : -2;
            if (preTk === q + 1 || (!endDelim && escDqParity(text, q + 1, end - 1))) {
              skipEsc = true;
            } else {
              const st = getTr().getStateAt(q);
              const nz = (st & QUOTE_UNESCAPED_ACTIVITY_MASK) !== 0;
              let wantTail = !endDelim;
              if (nz || endDelim || (st & QUOTE_ACTIVE_ESC_DBL) !== 0) {
                while (nextNlScan !== -1 && nextNlScan < q) {
                  curSol = nextNlScan + 1;
                  nextNlScan = text.indexOf("\n", curSol);
                }
                const p = skipHwsBack(text, q - 1, curSol);
                const pc = p >= curSol ? text.charCodeAt(p) : -1;
                const badOp = p >= curSol && !isQuoteOpenerChar(pc);
                if (nz) {
                  const digBef =
                    (st & QUOTE_ACTIVE_UNESCAPED_MASK) === 0 &&
                    (flags & GAP_FLAG_HAS_AUTH_HEADER) !== 0 &&
                    p >= curSol &&
                    findTrailingDigestStart(text.slice(curSol, q)) !== -1;
                  if ((st & QUOTE_ACTIVE_UNESCAPED_MASK) !== 0 || digBef) {
                    skipEsc =
                      (p < curSol || badOp) &&
                      !(
                        (p < q - 1 ||
                          ((st & QUOTE_ACTIVE_UNESCAPED_MASK) === 0 &&
                            (pc === 34 || pc === 39) &&
                            text.charCodeAt(q + 1) !== pc)) &&
                        escKind === 2 &&
                        (truncEnd < 0 ? endDelim : truncEnd > q + 1)
                      );
                    const sqLim = truncEnd !== -1 ? truncEnd : end - 1;
                    if (
                      !skipEsc &&
                      (st & QUOTE_ACTIVE_SGL) !== 0 &&
                      nextSq !== -1 &&
                      nextSq < sqLim
                    ) {
                      let lastSq = -1;
                      for (
                        let sq = nextSq;
                        sq !== -1 && sq < sqLim;
                        sq = text.indexOf("'", sq + 1)
                      ) {
                        if (!isWordAposAt(text, q, sq)) lastSq = sq;
                      }
                      if (lastSq !== -1) {
                        if (
                          lastSq >= sqLim - 3 &&
                          /[\w.-][ \t]*[:=][ \t]*$/.test(text.slice(lastSq - 8, lastSq))
                        ) {
                          truncEnd = lastSq + 1;
                        } else skipEsc = true;
                      }
                    }
                  } else if (
                    badOp &&
                    p === q - 1 &&
                    ((pc !== 34 && pc !== 39) || text.charCodeAt(q + 1) === pc)
                  ) {
                    skipEsc = true;
                  }
                } else if (badOp && p === q - 1 && (st & QUOTE_ACTIVE_ESC_DBL) !== 0) {
                  skipEsc = true;
                }
                if (!skipEsc && badOp && (p < q - 1 || nz)) wantTail = true;
              }
              if (!skipEsc && truncEnd === -1 && wantTail) {
                const tk = preTk !== -2 ? preTk : scanTailKeyAssign(text, q + 1, end - 1);
                if (tk > q + 1) truncEnd = tk;
                else if (tk === q + 1) skipEsc = true;
              }
            }
          }
        }
      }
      if (!skipEsc) {
        let rawSlice: string | null = null;
        let decoded: string | null = null;
        if (truncEnd !== -1) {
          const dec = decodeEscSlice(text, q + 1, truncEnd);
          if (dec) {
            truncEnd = dec[1];
            decoded = dec[0];
          }
        } else if (!hasNonBsEsc) {
          decoded = text.slice(q + 1, end - 1).replaceAll("\\\\", "\\");
        } else if (escKind === 1 && !(rawSlice = text.slice(q + 1, end - 1)).includes("\\\\")) {
          decoded = rawSlice.replaceAll('\\"', '"');
          if (decoded.includes("\\/")) decoded = decoded.replaceAll("\\/", "/");
          rawSlice = null;
        } else {
          rawSlice = text.slice(q, end);
          decoded = tryParseStr(rawSlice);
        }

        if (decoded !== null) {
          const staticMaskNeeded =
            hasNonBsEsc ||
            hasDecodedMaskTriggers(decoded) ||
            (needsAssignBoundaryIsolation(decoded) && followedByRiskyDelimQuote(text, end));

          if (
            (staticMaskNeeded || mightMatchAnyRule(decoded)) &&
            !(precSens ??= isPrecSensScan(text, rangeStart, q))
          ) {
            const prevEdits = maskRep.length;
            count += subMask(
              decoded,
              q,
              truncEnd !== -1 ? truncEnd : end,
              staticMaskNeeded,
              rawSlice,
              true,
              truncEnd !== -1,
            );
            if (maskRep.length > prevEdits) advanceToEnd = true;
          }
        }
      }
    } else if (
      !rawHasBs &&
      end - q > 3 &&
      (advanceToEnd || (q === rangeStart && text.charCodeAt(end) === 44))
    ) {
      const hasDash = nextDash !== -1 && nextDash < end - 1;
      const hasTripleSq = nextTripleSq !== -1 && nextTripleSq < end - 1;
      const hasSq = nextSq !== -1 && nextSq < end - 1;
      if (
        (hasDash ||
          hasTripleSq ||
          (endsWithColonOrEqWsRange(text, q + 1, end - 1) &&
            followedByRiskyDelimQuote(text, end) &&
            needsAssignBoundaryIsolation(text.slice(q + 1, end - 1))) ||
          (hasSq && hasColonOrEqRange(text, q + 1, end - 1))) &&
        !(precSens ??= isPrecSensScan(text, rangeStart, q))
      ) {
        count += subMask(text.slice(q + 1, end - 1), q, end, true, null, true);
      }
    }
    i = advanceToEnd ? end : q + 1;
  }
  return count;
}

function sanitizeTextInternal(
  rawText: string,
  activeRules: readonly SanitizerRule[],
  countsByCategory: Record<string, number>,
  depth: number,
): RuleResult {
  if (!mightMatchAnyRule(rawText)) {
    return [rawText, 0];
  }

  let text = rawText;
  let totalCount = 0;
  const restoredValues: string[] = [];
  let maskPrefix = "";
  const ensurePrefix = (): string => {
    if (!maskPrefix)
      for (let n = 0; rawText.includes((maskPrefix = `__Z3MASK${n || ""}_`)); n += 1);
    return maskPrefix;
  };
  const subCache = new Map<string, RuleResult>();
  const runSub: SubSanitizeCachedFn = (decoded) => {
    let h = decoded.length <= 256 ? subCache.get(decoded) : undefined;
    if (!h) {
      if (!mightMatchAnyRule(decoded)) return [decoded, 0];
      const long = decoded.length > 256;
      const cats = long ? countsByCategory : {};
      const [rt, rc] =
        tryFastEscapedJson(decoded, cats) ??
        sanitizeTextInternal(decoded, activeRules, cats, depth + 1);
      if (long) return [rt, rc];
      if (subCache.size >= 4096) subCache.clear();
      subCache.set(
        decoded,
        (h = [rt, rc, rc ? cats : undefined, rc ? JSON.stringify(rt) : undefined]),
      );
    }
    if (h[2]) for (const k in h[2]) incCat(countsByCategory, k, h[2][k]!);
    return h;
  };

  let coveredWholeDoc = false;
  let uOut = true;
  if (depth < MAX_JSON_STRING_DEPTH) {
    let jsonSpans: number[] | null = null;
    const wsStart = skipJsonWs(text, 0);
    if (wsStart < text.length) {
      const firstCh = text.charCodeAt(wsStart);
      const wsEnd = skipJsonWsBack(text, text.length - 1, wsStart) + 1;
      const lastCh = wsEnd > wsStart ? text.charCodeAt(wsEnd - 1) : -1;
      if ((firstCh === 123 && lastCh === 125) || (firstCh === 91 && lastCh === 93)) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            coveredWholeDoc = true;
            uOut = false;
            jsonSpans =
              text.includes("\\") ||
              text.includes("'") ||
              text.includes("-----") ||
              SHORT_RULE_KEY_RE.test(text) ||
              (text.includes("[") && /\[\s*"[a-z]{3,8}"/i.test(text))
                ? [wsStart, wsEnd]
                : [];
          }
        } catch {
          // Fall through to partial/embedded JSON scanner
        }
      }
    }

    jsonSpans ??= text.includes("{") || text.includes("[") ? findValidJsonContainerSpans(text) : [];
    if (!coveredWholeDoc && jsonSpans.length && text.includes("\\u")) {
      let gc = 0;
      uOut = false;
      for (let k = 0; k <= jsonSpans.length; k += 2) {
        const lim = k < jsonSpans.length ? jsonSpans[k]! : text.length;
        const u = lim > gc ? text.indexOf("\\u", gc) : -1;
        if (u !== -1 && u < lim) {
          uOut = true;
          break;
        }
        gc = jsonSpans[k + 1] ?? lim;
      }
    }

    const maskPos: number[] = [];
    const maskRep: string[] = [];
    const addMask = (s: number, e: number, val: string, trail = '"'): void => {
      maskPos.push(s, e);
      maskRep.push(`"${ensurePrefix()}${restoredValues.push(val) - 1}${trail}`);
    };
    const subMask: SubMaskFn = (
      decoded,
      start,
      end,
      staticMask,
      rawSlice,
      allowSub = true,
      truncOpen = false,
    ) => {
      const hit = allowSub ? runSub(decoded) : ([decoded, 0] as const);
      const rc = hit[1];
      if ((!staticMask || truncOpen) && !rc) return 0;
      const js = rc ? (hit[3] ?? JSON.stringify(hit[0])) : (rawSlice ?? text.slice(start, end));
      addMask(start, end, rc && truncOpen ? js.slice(0, -1) : js, truncOpen ? SENTINEL_CHAR : '"');
      return rc;
    };
    const scanEscapedGaps =
      !coveredWholeDoc &&
      text.includes('"') &&
      (text.includes("\\") ||
        text.includes("-----") ||
        text.includes("'''") ||
        text.includes(":") ||
        (text.includes("=") &&
          (text.includes("'") || text.includes(",") || text.includes("}") || text.includes("]"))));
    const arrCursors = jsonSpans.length > 2 ? [0, 0, 0, 0, 0, 0, 0] : undefined;
    let gapTr: LineQuoteTracker | null = null;
    const gapGetTr = () => (gapTr ??= createLineQuoteTracker(text));
    const gapCur = scanEscapedGaps ? [0, 0, 0, 0, 0, 0] : undefined;
    const gapYaml =
      scanEscapedGaps && (text.includes("|") || text.includes(">")) && text.includes(":");
    const gapFlags =
      (gapYaml ? GAP_FLAG_HAS_YAML : 0) |
      (gapYaml && text.includes("\\n") ? GAP_FLAG_HAS_YAML_ESCAPED_NL : 0) |
      (scanEscapedGaps && AUTH_HEADER_HINT_RE.test(text) ? GAP_FLAG_HAS_AUTH_HEADER : 0);
    const scanGap = (s: number, e: number): number =>
      scanEscapedStringsInRange(
        text,
        s,
        e,
        countsByCategory,
        maskPos,
        maskRep,
        addMask,
        subMask,
        runSub,
        gapCur!,
        gapGetTr,
        gapFlags,
      );
    let gapCursor = 0;
    for (let k = 0; k < jsonSpans.length; k += 2) {
      const s = jsonSpans[k]!;
      const e = jsonSpans[k + 1]!;
      if (scanEscapedGaps && s - gapCursor > 2) totalCount += scanGap(gapCursor, s);
      if (e - s > 9 || text.charCodeAt(s) !== 123) {
        totalCount += sanitizeJsonContainerEdits(
          text,
          s,
          e,
          countsByCategory,
          maskPos,
          maskRep,
          subMask,
          arrCursors,
          uOut,
        );
      }
      gapCursor = e;
    }
    if (scanEscapedGaps && gapCursor < text.length) totalCount += scanGap(gapCursor, text.length);
    if (maskRep.length) {
      let out = "";
      let ec = 0;
      for (let k = 0; k < maskRep.length; k += 1) {
        out += text.slice(ec, maskPos[k * 2]!) + maskRep[k]!;
        ec = maskPos[k * 2 + 1]!;
      }
      text = out + text.slice(ec);
    }
  }

  let outerCount = 0;
  for (const rule of activeRules) {
    let ac: number;
    [text, ac] = applyRule(text, rule, countsByCategory, maskPrefix);
    outerCount += ac;
  }
  if (uOut && text.includes("\\u")) {
    text = text.replace(UNICODE_ESCAPE_SEGMENT_RE, (m, off: number) => {
      const end = off + m.length;
      const qEnd = text[end] === '"';
      if (
        !m.includes("\\u") ||
        (qEnd && text[off - 1] === '"' && text[skipJsonWs(text, end + 1)] === ":")
      ) {
        return m;
      }
      const tk =
        qEnd && text.charCodeAt(skipHwsBack(text, end - 1, off)) === 61
          ? scanTailKeyAssign(text, off, end)
          : -1;
      const dec = tk === off ? null : decodeEscSlice(text, off, tk > off ? tk : end);
      const hit = dec ? runSub(dec[0]) : null;
      if (!hit?.[1]) return m;
      outerCount += hit[1];
      return JSON.stringify(hit[0]).slice(1, -1) + text.slice(dec![1], end);
    });
    if (text.includes("\\u")) {
      const mpTok = maskPrefix && text.includes(SENTINEL_CHAR) ? `"${maskPrefix}` : "";
      let ls = "";
      let ld = "";
      const decU2 = (seg: string): string => {
        if (!seg.includes("\\u")) return seg;
        const dec =
          seg === ls
            ? ld
            : seg.replace(
                /(?<!\\)((?:\\\\)*)\\u([\da-fA-F]{4})/g,
                (um, bs: string, hex: string) => {
                  const c = parseInt(hex, 16);
                  return c >= 32 && c !== 34 && c !== 92 ? bs + String.fromCharCode(c) : um;
                },
              );
        ls = seg;
        ld = dec;
        const hit = dec !== seg ? runSub(dec) : null;
        if (!hit?.[1]) return seg;
        outerCount += hit[1];
        return hit[0];
      };
      text = text.replace(/^[^\n]*\\u[^\n]*/gm, (ln) => {
        if (!mpTok || !ln.includes(SENTINEL_CHAR)) return decU2(ln);
        let out = "";
        let cur = 0;
        for (let mp: number; (mp = ln.indexOf(mpTok, cur)) !== -1; ) {
          const sentinelPos = ln.indexOf(SENTINEL_CHAR, mp + mpTok.length);
          if (sentinelPos === -1) break;
          out += decU2(ln.slice(cur, mp)) + ln.slice(mp, sentinelPos + 1);
          cur = sentinelPos + 1;
        }
        return out + decU2(ln.slice(cur));
      });
    }
  }
  totalCount += outerCount;

  if (totalCount === 0) {
    return [rawText, 0];
  }

  return [
    restoredValues.length
      ? text.replace(
          new RegExp(`"${maskPrefix}(\\d+)["${SENTINEL_CHAR}]`, "g"),
          (_m, idx: string) => restoredValues[+idx]!,
        )
      : text,
    totalCount,
  ];
}

export function hasOddPrecedingBackslashes(
  text: string,
  idx: number,
  minPos = 0,
  mask = 1,
): boolean {
  let k = idx;
  while (--k >= minPos && text.charCodeAt(k) === 92);
  return ((idx - 1 - k) & mask) !== 0;
}

export function runSanitizeConfigText(
  rawConfig: string,
  redactNetworkAddresses: boolean,
  redactLocalPaths: boolean,
): RedactionResult {
  const countsByCategory: Record<string, number> = {};
  const activeRules = [
    ...SECRET_RULES,
    ...(redactLocalPaths ? LOCAL_PATH_RULES : []),
    ...(redactNetworkAddresses ? NETWORK_RULES : []),
  ];
  const [sanitizedText, redactions] = sanitizeTextInternal(
    rawConfig,
    activeRules,
    countsByCategory,
    0,
  );
  return { sanitizedText, redactions, countsByCategory };
}

export class BundleSanitizer {
  protected readonly redactIps: boolean;
  protected readonly redactPaths: boolean;
  protected readonly cockpitVersion: string;

  constructor(options: SanitizerOptions = {}) {
    this.redactIps = options.redactNetworkAddresses ?? true;
    this.redactPaths = options.redactLocalPaths ?? true;
    this.cockpitVersion = options.cockpitVersion ?? "0.2.0";
  }

  public sanitizeConfigText(rawConfig: string, options?: SanitizeCallOptions): RedactionResult {
    return runSanitizeConfigText(
      rawConfig,
      options?.redactNetworkAddresses ?? this.redactIps,
      options?.redactLocalPaths ?? this.redactPaths,
    );
  }
}

export {
  buildClientSanitizedBundle,
  type ClientBundlePreviewResult,
  type FileSanitizationReport,
  type LineDiffRow,
  maskConfigForScreenShare,
  maskLineForScreenShare,
  type RedactionRuleSpec,
  sanitizeSingleConfig,
} from "./diffPreview.ts";
export {
  buildSyntheticSampleConfigs,
  CONFIG_TAB_IDS,
  type ConfigTabId,
} from "./sampleConfigs.ts";
