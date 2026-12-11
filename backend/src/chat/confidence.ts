// The "not found" gate before any LLM call. Pure. Reads ONLY the per-search fields: the RRF `score`
// is rank-based (the top hit always scores ~1/61), so it says nothing about how good a match is.
import { KEYWORD_MIN, SIMILARITY_MIN } from "../config.js";
import type { SearchResult } from "../retrieval/rrf.js";

export type Evidence = Pick<SearchResult, "vectorSimilarity" | "keywordScore">;

export interface Thresholds {
  similarityMin: number;
  keywordMin: number;
}

const DEFAULT_THRESHOLDS: Thresholds = { similarityMin: SIMILARITY_MIN, keywordMin: KEYWORD_MIN };

/** True if any result is a strong vector match or a strong keyword match. Empty -> false. */
export function isConfident(results: readonly Evidence[], t: Thresholds = DEFAULT_THRESHOLDS): boolean {
  return results.some(
    (r) =>
      (r.vectorSimilarity !== null && r.vectorSimilarity >= t.similarityMin) ||
      (r.keywordScore !== null && r.keywordScore >= t.keywordMin),
  );
}
