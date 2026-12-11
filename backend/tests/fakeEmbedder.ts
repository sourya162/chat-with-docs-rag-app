import { createHash } from "node:crypto";
import { EMBEDDING_DIMS } from "../src/config.js";
import type { Embedder } from "../src/embedding/types.js";

/** Deterministic, L2-normalized 384-dim vector from a hash of the text. Same text -> same vector. */
export function fakeVector(text: string): number[] {
  let seed = createHash("sha256").update(text).digest().readUInt32LE(0);
  const next = (): number => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
  const v = Array.from({ length: EMBEDDING_DIMS }, next);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

export interface FakeEmbedder extends Embedder {
  calls: number;
  texts: number;
  /** Texts passed to embedQuery, in order. */
  queries: string[];
}

/**
 * Fake embedder for tests. `beforeEmbed(callIndex)` runs before each call; a test can return a
 * promise there to hold ingestion mid-run (e.g. to delete the document while it is processing).
 */
export function createFakeEmbedder(beforeEmbed?: (callIndex: number) => Promise<void>): FakeEmbedder {
  const fake: FakeEmbedder = {
    calls: 0,
    texts: 0,
    queries: [],
    async embed(texts) {
      const index = fake.calls++;
      fake.texts += texts.length;
      if (beforeEmbed) await beforeEmbed(index);
      return texts.map(fakeVector);
    },
    // No prefix: a query equal to a chunk's content gets exactly that chunk's vector (similarity 1).
    async embedQuery(text) {
      fake.queries.push(text);
      return fakeVector(text);
    },
  };
  return fake;
}
