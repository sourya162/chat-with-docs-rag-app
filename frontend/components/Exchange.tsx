"use client";
import { useState } from "react";
import type { Citation } from "@/lib/types";
import { AnswerText } from "./AnswerText";
import { CitationList } from "./CitationList";

interface Props {
  question: string;
  answer: string;
  found: boolean;
  citations: readonly Citation[];
}

/** One question and its answer. Every server string is rendered as a text node. */
export function Exchange({ question, answer, found, citations }: Props) {
  const [activeN, setActiveN] = useState<number | null>(null);
  return (
    <li className="space-y-3">
      <div className="anim-slide-in ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-stone-100 px-4 py-2.5">
        <p className="sr-only">You asked:</p>
        <p className="whitespace-pre-wrap break-words text-sm text-stone-900">{question}</p>
      </div>
      {found ? (
        <div className="anim-slide-in max-w-[95%] rounded-2xl rounded-bl-md border border-stone-200 bg-white px-4 py-3">
          <p className="sr-only">Answer:</p>
          <AnswerText
            text={answer}
            citationNumbers={citations.map((c) => c.n)}
            activeN={activeN}
            onSelect={(n) => setActiveN((cur) => (cur === n ? null : n))}
          />
          {citations.length > 0 && <CitationList citations={citations} activeN={activeN} />}
        </div>
      ) : (
        <div className="anim-slide-in max-w-[95%] rounded-2xl rounded-bl-md border border-dashed border-stone-300 bg-stone-50 px-4 py-3" data-not-found="true">
          <p className="text-xs font-medium uppercase tracking-wide text-stone-500">Not in your documents</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm text-stone-600">{answer}</p>
        </div>
      )}
    </li>
  );
}
