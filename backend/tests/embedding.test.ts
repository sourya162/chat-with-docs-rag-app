// Default suite: the REAL bge tokenizer (small, cached in .model-cache) + fakes. No model weights loaded.
import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMS, MODEL_MAX_TOKENS } from "../src/config.js";
import { type Extractor, createBgeEmbedder, loadBgeTokenizer } from "../src/embedding/bge.js";
import { createFakeEmbedder, fakeVector } from "./fakeEmbedder.js";

const norm = (v: number[]): number => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

describe("bge tokenizer (real)", () => {
  it("counts tokens including [CLS] and [SEP]", async () => {
    const tok = await loadBgeTokenizer();
    expect(tok.countTokens("hello world")).toBe(4);
    expect(tok.countTokens("")).toBe(2);
  });
});

describe("bge embedder guard", () => {
  it("refuses inputs over the model limit instead of letting the model truncate silently", async () => {
    const tok = await loadBgeTokenizer();
    let extractorCalled = false;
    const extractor: Extractor = async () => {
      extractorCalled = true;
      return { dims: [1, EMBEDDING_DIMS], tolist: () => [fakeVector("x")] };
    };
    const embedder = createBgeEmbedder(tok, async () => extractor);
    const tooLong = "revenue ".repeat(MODEL_MAX_TOKENS);
    expect(tok.countTokens(tooLong)).toBeGreaterThan(MODEL_MAX_TOKENS);
    await expect(embedder.embed(["fine", tooLong])).rejects.toThrow(/exceeds the model limit/);
    expect(extractorCalled).toBe(false);
  });

  it("rejects malformed model output (wrong dims)", async () => {
    const tok = await loadBgeTokenizer();
    const bad: Extractor = async () => ({ dims: [1, 10], tolist: () => [[1, 2, 3]] });
    await expect(createBgeEmbedder(tok, async () => bad).embed(["x"])).rejects.toThrow(/expected 1 x 384/);
  });
});

describe("fake embedder", () => {
  it("is deterministic, 384-dim and normalized", async () => {
    const fake = createFakeEmbedder();
    const [a, b, c] = await fake.embed(["alpha", "alpha", "beta"]);
    expect(a).toHaveLength(EMBEDDING_DIMS);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(norm(a ?? [])).toBeCloseTo(1, 6);
    expect(fake.calls).toBe(1);
  });
});
