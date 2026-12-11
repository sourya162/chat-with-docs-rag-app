// Reciprocal rank fusion of the vector and keyword candidate lists. Pure: no I/O, no SQL.
import { RRF_K } from "../config.js";

/** A chunk of one of the caller's READY documents. `content` is untrusted PDF text: data only. */
export interface ChunkHit {
  /** chunks.id (bigint, as pg returns it: a decimal string). */
  id: string;
  documentId: string;
  filename: string;
  version: number;
  page: number;
  kind: "text" | "table";
  content: string;
}

/** Vector candidates, best first. similarity = 1 - cosine distance. */
export interface VectorHit extends ChunkHit {
  similarity: number;
}

/** Keyword candidates, best first. keywordScore = ts_rank_cd. */
export interface KeywordHit extends ChunkHit {
  keywordScore: number;
}

/**
 * One fused result. Every per-search field is null when that search did not return the chunk,
 * so a caller can tell "weak vector match" from "found only by keyword". `score` is rank-based
 * (the top hit is always ~1/61 or ~2/61): it orders results, it does NOT say how good a match is.
 */
export interface SearchResult extends ChunkHit {
  vectorSimilarity: number | null;
  vectorRank: number | null;
  keywordRank: number | null;
  keywordScore: number | null;
  score: number;
}

/** Numeric order for bigint ids given as decimal strings. */
function compareIds(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * score = sum over the searches that found the chunk of 1 / (rrfK + rank), rank starting at 1.
 * Order: score desc, then vector rank (found by vector beats keyword-only), then id. Top `k` returned.
 */
export function fuseRrf(vectorHits: VectorHit[], keywordHits: KeywordHit[], k: number, rrfK: number = RRF_K): SearchResult[] {
  const byId = new Map<string, SearchResult>();
  const entry = (hit: ChunkHit): SearchResult => {
    let r = byId.get(hit.id);
    if (!r) {
      r = {
        id: hit.id,
        documentId: hit.documentId,
        filename: hit.filename,
        version: hit.version,
        page: hit.page,
        kind: hit.kind,
        content: hit.content,
        vectorSimilarity: null,
        vectorRank: null,
        keywordRank: null,
        keywordScore: null,
        score: 0,
      };
      byId.set(hit.id, r);
    }
    return r;
  };

  vectorHits.forEach((hit, i) => {
    const r = entry(hit);
    if (r.vectorRank !== null) return; // duplicate id: keep the first (best) rank
    r.vectorRank = i + 1;
    r.vectorSimilarity = hit.similarity;
    r.score += 1 / (rrfK + i + 1);
  });
  keywordHits.forEach((hit, i) => {
    const r = entry(hit);
    if (r.keywordRank !== null) return;
    r.keywordRank = i + 1;
    r.keywordScore = hit.keywordScore;
    r.score += 1 / (rrfK + i + 1);
  });

  const rankOrLast = (rank: number | null): number => rank ?? Number.POSITIVE_INFINITY;
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || rankOrLast(a.vectorRank) - rankOrLast(b.vectorRank) || compareIds(a.id, b.id))
    .slice(0, k);
}
