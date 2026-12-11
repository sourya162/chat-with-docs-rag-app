import { describe, expect, it } from "vitest";
import { type ChunkHit, type KeywordHit, type VectorHit, fuseRrf } from "../src/retrieval/rrf.js";

const chunk = (id: string): ChunkHit => ({
  id,
  documentId: "00000000-0000-0000-0000-000000000001",
  filename: "a.pdf",
  version: 1,
  page: 1,
  kind: "text",
  content: `chunk ${id}`,
});
const v = (id: string, similarity: number): VectorHit => ({ ...chunk(id), similarity });
const kw = (id: string, keywordScore: number): KeywordHit => ({ ...chunk(id), keywordScore });

describe("fuseRrf", () => {
  it("scores 1/(60+rank) per search and sums when both found the chunk", () => {
    const out = fuseRrf([v("1", 0.9), v("2", 0.8)], [kw("2", 0.5), kw("3", 0.1)], 10);
    const byId = Object.fromEntries(out.map((r) => [r.id, r]));
    expect(byId["1"]?.score).toBeCloseTo(1 / 61, 12);
    expect(byId["2"]?.score).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(byId["3"]?.score).toBeCloseTo(1 / 62, 12);
    expect(out.map((r) => r.id)).toEqual(["2", "1", "3"]);
  });

  it("keeps per-search fields honest: null when that search missed the chunk", () => {
    const out = fuseRrf([v("1", 0.42)], [kw("9", 0.3)], 10);
    expect(out.find((r) => r.id === "1")).toMatchObject({ vectorSimilarity: 0.42, vectorRank: 1, keywordRank: null, keywordScore: null });
    expect(out.find((r) => r.id === "9")).toMatchObject({ vectorSimilarity: null, vectorRank: null, keywordRank: 1, keywordScore: 0.3 });
  });

  it("equal scores: the chunk the vector search found ranks first", () => {
    expect(fuseRrf([v("5", 0.1)], [kw("4", 9)], 10).map((r) => r.id)).toEqual(["5", "4"]);
    // 1/61 + 1/62 each: vector rank 1 beats vector rank 2
    expect(fuseRrf([v("8", 0.9), v("3", 0.8)], [kw("3", 2), kw("8", 1)], 10).map((r) => r.id)).toEqual(["8", "3"]);
  });

  it("duplicate ids within one list keep the first (best) rank", () => {
    const [only] = fuseRrf([v("7", 0.9), v("7", 0.1)], [], 10);
    expect(only).toMatchObject({ vectorRank: 1, vectorSimilarity: 0.9, score: 1 / 61 });
  });

  it("returns at most k, best first; empty inputs give []", () => {
    const hits = Array.from({ length: 30 }, (_, i) => v(String(i + 1), 1 - i / 100));
    const out = fuseRrf(hits, [], 8);
    expect(out).toHaveLength(8);
    expect(out.map((r) => r.vectorRank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const scores = out.map((r) => r.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(fuseRrf([], [], 8)).toEqual([]);
  });
});
