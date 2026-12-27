import { useEffect, useMemo, useRef } from "react";

export interface LineNumberCodeEditorProps {
  readonly ariaLabel: string;
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly findingLines?: ReadonlySet<number>;
  readonly highlightedLine?: number | null;
  readonly highlightSeq?: number;
  readonly onSelectLine?: (lineNumber: number) => void;
}

const LINE_HEIGHT_PX = 20;

export function LineNumberCodeEditor({
  ariaLabel,
  value,
  onChange,
  placeholder,
  rows = 14,
  findingLines,
  highlightedLine = null,
  highlightSeq = 0,
  onSelectLine,
}: LineNumberCodeEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const valueRef = useRef<string>(value);
  valueRef.current = value;

  const lineCount = useMemo(() => Math.max(1, value.split(/\r?\n/).length), [value]);
  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, idx) => idx + 1),
    [lineCount],
  );

  // Scroll & select ONLY when an explicit line jump is requested (not on every keystroke).
  useEffect(() => {
    if (!highlightedLine || highlightedLine < 1 || highlightSeq < 0) return;
    const ta = textareaRef.current;
    if (!ta) return;

    const targetScrollTop = Math.max(0, (highlightedLine - 3) * LINE_HEIGHT_PX);
    ta.scrollTop = targetScrollTop;
    if (gutterRef.current) {
      gutterRef.current.scrollTop = targetScrollTop;
    }

    const currentText = valueRef.current;
    let lineStart = 0;
    let lineEnd = currentText.length;
    for (let ln = 1; ; ln += 1) {
      const nl = currentText.indexOf("\n", lineStart);
      lineEnd =
        nl === -1
          ? currentText.length
          : nl > lineStart && currentText[nl - 1] === "\r"
            ? nl - 1
            : nl;
      if (ln >= highlightedLine || nl === -1) break;
      lineStart = nl + 1;
    }

    try {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(lineStart, lineEnd);
    } catch {
      // Ignore selection range errors in headless SSR / non-DOM environments
    }
  }, [highlightedLine, highlightSeq]);

  const syncGutterScroll = () => {
    if (textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  const editorHeightPx = rows * LINE_HEIGHT_PX + 24;

  return (
    <div
      data-testid="line-number-editor"
      data-highlighted-line={highlightedLine ?? undefined}
      className="relative flex w-full resize-y overflow-hidden rounded-lg border border-[#23232B] bg-[#0C0C0F] focus-within:border-[#F4B728]/60"
      style={{ height: `${editorHeightPx}px`, minHeight: "160px" }}
    >
      {/* Synchronized L1..LN Line-Number Gutter */}
      <div
        ref={gutterRef}
        aria-hidden="true"
        className="h-full w-12 shrink-0 overflow-hidden border-r border-[#1D1D24] bg-[#09090C] py-3 text-right font-mono text-[11px] select-none"
      >
        {lineNumbers.map((lineNum) => {
          const isFocused = highlightedLine === lineNum;
          const hasFinding = findingLines?.has(lineNum) ?? false;
          return (
            <button
              key={lineNum}
              type="button"
              tabIndex={-1}
              onClick={() => onSelectLine?.(lineNum)}
              style={{ height: `${LINE_HEIGHT_PX}px`, lineHeight: `${LINE_HEIGHT_PX}px` }}
              className={`block w-full cursor-pointer pr-2.5 pl-1 text-right tabular-nums transition-colors ${isFocused ? "bg-[#F4B728]/25 font-bold text-[#F4B728]" : hasFinding ? "bg-rose-500/15 font-semibold text-rose-300" : "text-zinc-600 hover:text-zinc-400"}`}
            >
              {lineNum}
            </button>
          );
        })}
      </div>

      {/* Code Textarea */}
      <textarea
        ref={textareaRef}
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={syncGutterScroll}
        spellCheck={false}
        rows={rows}
        wrap="off"
        placeholder={placeholder}
        style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
        className="h-full w-full flex-1 resize-none overflow-auto bg-transparent px-3.5 py-3 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none"
      />
    </div>
  );
}
