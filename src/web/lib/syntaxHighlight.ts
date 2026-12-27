/**
 * Lightweight regex tokenizer for Z3 config and CLI snippets (`bash`, `toml`, `json`, `typescript`, `python`, `conf`).
 * Returns typed token arrays rendered directly as React `<span>` elements.
 */
import type { SnippetLang } from "../data/z3RpcCatalog.ts";

export type TokenKind =
  | "plain"
  | "comment"
  | "string"
  | "keyword"
  | "command"
  | "flag"
  | "number"
  | "key"
  | "punctuation";

export interface HighlightToken {
  readonly kind: TokenKind;
  readonly text: string;
}

const kw = (s: string): ReadonlySet<string> => new Set(s.split(" "));
const BOOL = "true false ";
const FLOW = "if else for return import from ";

const keywordsFor = (l: SnippetLang | "conf") =>
  kw(
    l === "bash"
      ? `curl zallet zebrad zainod zcash-cli ${FLOW}then fi do done export echo`
      : l === "json"
        ? `${BOOL}null`
        : l === "typescript"
          ? `const let await async function ${FLOW}export type interface new ${BOOL}null`
          : l === "python"
            ? `${FLOW}def async await in with as True False None`
            : BOOL.trim(),
  );

const createTokenRegex = (lang: SnippetLang | "conf") =>
  new RegExp(
    `${lang === "typescript" ? "((?<!:)\\/\\/[^\\n]*)" : lang === "json" ? "((?!x)x)" : "(#[^\\n]*)"}` +
      String.raw`|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\[[a-zA-Z0-9_.-]+\]|\[\[[a-zA-Z0-9_.-]+\]\])|(--?[a-zA-Z0-9_-]+)|(\b\d+(?:\.\d+)?\b)|(\b[a-zA-Z_][a-zA-Z0-9_.-]*\b)|([{}[\](),:=])`,
    "g",
  );

export function tokenizeLine(line: string, lang: SnippetLang | "conf"): HighlightToken[] {
  if (!line) return [{ kind: "plain", text: "" }];

  const trimmed = line.trimStart();
  if (trimmed.startsWith(lang === "typescript" ? "//" : lang === "json" ? "\0" : "#")) {
    return [{ kind: "comment", text: line }];
  }

  const keywords = keywordsFor(lang);
  const tokens: HighlightToken[] = [];
  let lastIndex = 0;
  const tokenRe = createTokenRegex(lang);
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > lastIndex) tokens.push({ kind: "plain", text: line.slice(lastIndex, m.index) });
    const full = m[0];
    const nextChar = () => line.slice(m!.index + full.length).trimStart()[0];
    const kind: TokenKind = m[1]
      ? "comment"
      : m[2]
        ? lang === "json" && nextChar() === ":"
          ? "key"
          : "string"
        : m[3]
          ? "keyword"
          : m[4]
            ? "flag"
            : m[5]
              ? "number"
              : m[6]
                ? (lang === "toml" || lang === "conf") && nextChar() === "="
                  ? "key"
                  : keywords.has(m[6])
                    ? lang === "bash" && /^(?:curl|zallet|zebrad|zcash-cli)$/.test(m[6])
                      ? "command"
                      : "keyword"
                    : "plain"
                : m[7]
                  ? "punctuation"
                  : "plain";
    tokens.push({ kind, text: full });
    lastIndex = m.index + full.length;
  }

  if (lastIndex < line.length) {
    tokens.push({ kind: "plain", text: line.slice(lastIndex) });
  }

  return tokens;
}

export function highlightCodeToLines(
  code: string,
  lang: SnippetLang | "conf" = "bash",
): HighlightToken[][] {
  return code.split(/\r?\n/).map((line) => tokenizeLine(line, lang));
}

export const tokCls = (k: TokenKind) =>
  k === "comment"
    ? "text-zinc-500 italic"
    : k === "string"
      ? "text-emerald-300"
      : k === "keyword"
        ? "text-[#F4B728] font-medium"
        : k === "command"
          ? "text-amber-300 font-semibold"
          : k === "flag"
            ? "text-sky-300"
            : k === "number"
              ? "text-purple-300"
              : k === "key"
                ? "text-sky-200"
                : k === "punctuation"
                  ? "text-zinc-400"
                  : "text-zinc-200";
