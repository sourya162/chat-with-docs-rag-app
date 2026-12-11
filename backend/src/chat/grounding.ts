// Numeric grounding: every number with 2+ digits in an answer must appear in a chunk the answer
// CITES, or in the question. Pure. Small models and LLMs both get figures wrong; a wrong figure with
// a valid citation looks trustworthy, so it is treated as "not found".
//
// Rejects, on purpose (accepted false not-founds): numbers the model computes (sums, differences,
// percentages, averages), conversions and reformatting (3.5 vs 3.50, "1.2 million" vs 1,200,000),
// and numbers that are only in a source the answer didn't cite. Single-digit numbers are not checked.
import { stripMarkers } from "./citations.js";

/** "1,250,000" -> "1250000". Only commas between a digit and exactly three digits are thousands separators. */
export function removeThousandsSeparators(text: string): string {
  return text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
}

const NUMBER = /\d+(?:\.\d+)?/g;

/** Numbers with 2+ digits in an answer (markers removed, separators normalized): the ones grounding checks. */
export function significantNumbers(answer: string): string[] {
  return (removeThousandsSeparators(stripMarkers(answer)).match(NUMBER) ?? []).filter((n) => n.replace(".", "").length >= 2);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The number as a whole token: "12" is not found inside "120", "3.12" or "12.5". */
export function containsNumber(haystack: string, n: string): boolean {
  return new RegExp(`(?<![\\d.])${escapeRegExp(n)}(?![\\d]|\\.\\d)`).test(haystack);
}

export function numbersAreGrounded(answer: string, citedContents: readonly string[], question: string): boolean {
  const haystack = removeThousandsSeparators([...citedContents, question].join("\n"));
  return significantNumbers(answer).every((n) => containsNumber(haystack, n));
}
