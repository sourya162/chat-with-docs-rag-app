"use client";
import { useEffect, useRef } from "react";
import type { Citation } from "@/lib/types";

export function CitationList({ citations, activeN }: { citations: readonly Citation[]; activeN: number | null }) {
  const activeRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (activeN !== null) activeRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [activeN]);

  return (
    <ol className="mt-3 space-y-2" aria-label="Sources">
      {citations.map((c) => {
        const active = activeN === c.n;
        const isTable = c.snippet.trimStart().startsWith("|");
        return (
          <li
            key={c.n}
            ref={active ? activeRef : undefined}
            aria-current={active ? "true" : undefined}
            className={`rounded-lg border px-3 py-2 text-xs motion-safe:transition-colors ${
              active ? "border-accent bg-accent-soft ring-1 ring-accent" : "border-stone-200 bg-stone-50"
            }`}
          >
            <p className="flex flex-wrap items-baseline gap-x-2 text-stone-600">
              <span className="font-semibold text-accent-strong">[{c.n}]</span>
              <span className="min-w-0 break-all font-medium text-stone-800">{c.filename}</span>
              <span>v{c.version}</span>
              <span>page {c.page}</span>
            </p>
            <p
              className={`mt-1 whitespace-pre-wrap text-stone-700 ${isTable ? "overflow-x-auto font-mono text-[11px]" : "break-words"}`}
            >
              {c.snippet}
            </p>
          </li>
        );
      })}
    </ol>
  );
}
