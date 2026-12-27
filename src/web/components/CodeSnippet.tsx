import type { SnippetLang } from "../data/z3RpcCatalog.ts";
import { highlightCodeToLines, tokCls } from "../lib/syntaxHighlight.ts";
import { CopyBtn } from "../ui/Badge.tsx";

export interface CodeSnippetProps {
  readonly code: string;
  readonly lang?: SnippetLang | "conf";
  readonly compact?: boolean;
}

export function CodeSnippet({ code, lang = "bash", compact = false }: CodeSnippetProps) {
  const lines = highlightCodeToLines(code, lang);

  return (
    <div className="group relative overflow-hidden rounded-md border border-[#23232B] bg-[#0C0C0F]">
      <div className="flex items-center justify-between border-b border-[#1D1D24] bg-[#0E0E12] px-2.5 py-1">
        <span className="font-mono text-[10px] tracking-wider text-zinc-500 uppercase">{lang}</span>
        <CopyBtn
          text={code}
          label="Copy"
          ariaLabel="Copy replacement snippet"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          checkCls="h-3 w-3 text-emerald-400"
          copyCls="h-3 w-3"
          durationMs={1600}
        />
      </div>
      <pre
        className={`overflow-x-auto font-mono text-xs leading-relaxed ${compact ? "px-2.5 py-2" : "px-3 py-2.5"}`}
      >
        <code>
          {lines.map((tokens, lineIdx) => (
            <div key={lineIdx} className="whitespace-pre">
              {tokens.map((tok, tokIdx) => (
                <span key={tokIdx} className={tokCls(tok.kind)}>
                  {tok.text}
                </span>
              ))}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}
