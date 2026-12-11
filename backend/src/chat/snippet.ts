// The citation snippet: the part of OUR chunk that best matches the answer. Pure and deterministic.
// The answer is only used to score candidate pieces; the returned text is always a piece of the chunk.
//   table: header row + the data row with the most cited numbers (then most answer words)
//   prose: the SNIPPET_CHARS window (starting at a word) with the most answer numbers / words
//   no overlap at all: the chunk's first SNIPPET_CHARS code points
import { SNIPPET_CHARS } from "../config.js";
import { stripMarkers } from "./citations.js";
import { containsNumber, removeThousandsSeparators, significantNumbers } from "./grounding.js";

const STOPWORDS = new Set([
  "the", "and", "for", "was", "were", "are", "with", "that", "this", "from", "has", "have", "had", "its",
  "per", "not", "but", "which", "into", "than", "there", "their", "they", "been", "also", "about",
]);
/** A shared number counts far more than a shared word: numbers are what grounding checks. */
const NUMBER_WEIGHT = 10;

interface AnswerTerms {
  numbers: string[];
  words: Set<string>;
}

function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
}

function termsOf(answer: string): AnswerTerms {
  return { numbers: [...new Set(significantNumbers(answer))], words: new Set(wordsOf(stripMarkers(answer))) };
}

function score(piece: string, terms: AnswerTerms): number {
  const normalized = removeThousandsSeparators(piece);
  const numbers = terms.numbers.filter((n) => containsNumber(normalized, n)).length;
  const words = new Set(wordsOf(piece).filter((w) => terms.words.has(w))).size;
  return numbers * NUMBER_WEIGHT + words;
}

const cps = (s: string): string[] => [...s];
const head = (s: string, cap: number): string => cps(s).slice(0, cap).join("");

function isTableLine(line: string): boolean {
  return line.trimStart().startsWith("|");
}
function isSeparator(line: string): boolean {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}

/** Header + best row, or null when the chunk isn't a table or no row overlaps the answer. */
function tableSnippet(content: string, terms: AnswerTerms, cap: number): string | null {
  const lines = content.split("\n").filter((l) => isTableLine(l));
  const header = lines[0];
  if (header === undefined) return null;
  const rows = lines.slice(1).filter((l) => !isSeparator(l));
  let best: { row: string; score: number } | null = null;
  for (const row of rows) {
    const s = score(row, terms);
    if (s > 0 && (best === null || s > best.score)) best = { row, score: s };
  }
  if (best === null) return null;
  const withHeader = `${header}\n${best.row}`;
  // The row is the evidence: if header + row don't fit, keep the row.
  return cps(withHeader).length <= cap ? withHeader : head(best.row, cap);
}

/** Best window starting at a word, or null when nothing overlaps. Earliest wins ties. */
function proseSnippet(content: string, terms: AnswerTerms, cap: number): string | null {
  const chars = cps(content);
  if (chars.length <= cap) return score(content, terms) > 0 ? content : null;
  let best: { start: number; score: number } | null = null;
  for (let i = 0; i < chars.length; i++) {
    const startsWord = /[\p{L}\p{N}]/u.test(chars[i] ?? "") && (i === 0 || !/[\p{L}\p{N}]/u.test(chars[i - 1] ?? ""));
    if (!startsWord) continue;
    const s = score(chars.slice(i, i + cap).join(""), terms);
    if (s > 0 && (best === null || s > best.score)) best = { start: i, score: s };
    if (i + cap >= chars.length) break; // later windows are shorter suffixes of this one
  }
  return best === null ? null : chars.slice(best.start, best.start + cap).join("");
}

export function bestSnippet(content: string, kind: "text" | "table", answer: string, cap: number = SNIPPET_CHARS): string {
  const terms = termsOf(answer);
  const picked = kind === "table" ? tableSnippet(content, terms, cap) ?? proseSnippet(content, terms, cap) : proseSnippet(content, terms, cap);
  return picked ?? head(content, cap);
}
