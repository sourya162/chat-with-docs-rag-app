// The shared query check (/search now, /chat in step 6), with the REAL bge tokenizer.
import { describe, expect, it } from "vitest";
import { BGE_QUERY_PREFIX, MODEL_MAX_TOKENS } from "../src/config.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import { queryFitsModel } from "../src/retrieval/query.js";

describe("queryFitsModel", () => {
  it("counts prefix + text + [CLS]/[SEP] exactly as embedQuery sends it: 512 fits, 513 does not", async () => {
    const tok = await loadBgeTokenizer();
    // each CJK character is one token; the prefix + specials are 10
    const at = "\u6f22".repeat(502);
    const over = "\u6f22".repeat(503);
    expect(tok.countTokens(BGE_QUERY_PREFIX + at)).toBe(MODEL_MAX_TOKENS);
    expect(queryFitsModel(tok, at)).toBe(true);
    expect(queryFitsModel(tok, over)).toBe(false);
  });

  it("short questions fit", async () => {
    expect(queryFitsModel(await loadBgeTokenizer(), "What was revenue in Q3?")).toBe(true);
  });
});
