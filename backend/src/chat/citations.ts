// Validates the model's [n] markers against the sources we actually sent. Pure.
// Only the NUMBERS are taken from model text; every citation field comes from our own search results.
import { NOT_FOUND_TOKEN } from "./prompt.js";

/** [3] or [1, 2]. Anything else in brackets is not a citation marker. */
const MARKER = /\[\s*(\d+(?:\s*,\s*\d+)*)\s*\]/g;

export type AnswerCheck = { found: false } | { found: true; cited: number[] };

/**
 * Not found if: the answer contains NOT_FOUND, has no marker, or ANY marker number is outside
 * 1..sourceCount (one bad number rejects the whole answer: wrong is worse than none).
 * Otherwise the distinct cited numbers, in order of first use.
 */
export function validateAnswer(text: string, sourceCount: number): AnswerCheck {
  if (text.includes(NOT_FOUND_TOKEN)) return { found: false };
  const cited: number[] = [];
  for (const match of text.matchAll(MARKER)) {
    for (const part of (match[1] ?? "").split(",")) {
      const n = Number(part.trim());
      if (!Number.isSafeInteger(n) || n < 1 || n > sourceCount) return { found: false };
      if (!cited.includes(n)) cited.push(n);
    }
  }
  return cited.length > 0 ? { found: true, cited } : { found: false };
}

/** The answer with its citation markers removed (for checks on the remaining text). */
export function stripMarkers(text: string): string {
  return text.replace(MARKER, " ");
}
