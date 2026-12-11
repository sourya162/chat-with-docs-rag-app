// SLOW: loads the real bge-small model (32 MB, downloaded once into .model-cache).
// NOT part of `npm test` (the Stop hook runs that on every stop). Run with: npm run test:real
import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMS, MODEL_MAX_TOKENS } from "../src/config.js";
import { createBgeEmbedder, loadBgeTokenizer } from "../src/embedding/bge.js";

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

describe("SLOW real bge model", () => {
  it("returns normalized 384-dim vectors; a paraphrase is closer than an unrelated sentence", async () => {
    const embedder = createBgeEmbedder(await loadBgeTokenizer());
    const [rev, para, cat] = await embedder.embed([
      "Revenue grew 12% in Q3 2024.",
      "In the third quarter of 2024, sales increased by twelve percent.",
      "The cat sat on the warm windowsill all afternoon.",
    ]);
    for (const v of [rev, para, cat]) {
      expect(v).toHaveLength(EMBEDDING_DIMS);
      expect(Math.sqrt(dot(v ?? [], v ?? []))).toBeCloseTo(1, 4);
    }
    expect(dot(rev ?? [], para ?? [])).toBeGreaterThan(dot(rev ?? [], cat ?? []) + 0.3);
  });

  it("refuses more than 512 tokens", async () => {
    const embedder = createBgeEmbedder(await loadBgeTokenizer());
    await expect(embedder.embed(["revenue ".repeat(MODEL_MAX_TOKENS)])).rejects.toThrow(/exceeds the model limit/);
  });
});
