"use client";
// Answers are PLAIN TEXT: string children and chip buttons only. Never dangerouslySetInnerHTML,
// never a markdown renderer (the model's output is attacker-influenced via document text).
import { useMemo } from "react";
import { splitMarkers } from "@/lib/citations";

interface Props {
  text: string;
  citationNumbers: readonly number[];
  activeN: number | null;
  onSelect: (n: number) => void;
}

export function AnswerText({ text, citationNumbers, activeN, onSelect }: Props) {
  const segments = useMemo(() => splitMarkers(text, new Set(citationNumbers)), [text, citationNumbers]);
  return (
    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-stone-900">
      {segments.map((s, i) =>
        s.kind === "text" ? (
          s.text
        ) : (
          <button
            key={i}
            type="button"
            onClick={() => onSelect(s.n)}
            aria-pressed={activeN === s.n}
            aria-label={`Source ${s.n}`}
            className={`mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-md px-1 align-baseline text-xs font-semibold ${
              activeN === s.n ? "bg-accent text-white" : "bg-accent-soft text-accent-strong hover:bg-teal-100"
            }`}
          >
            {s.n}
          </button>
        ),
      )}
    </p>
  );
}
