// Real tokenizer + embedder: Xenova/bge-small-en-v1.5 via @xenova/transformers (quantized), fully local.
// Locally the model downloads on first use into MODEL_CACHE_DIR; the Docker image bakes it in (embedding/prefetch.ts).
import { AutoTokenizer, env, pipeline } from "@xenova/transformers";
import { BGE_QUERY_PREFIX, EMBEDDING_DIMS, EMBEDDING_MODEL, MODEL_CACHE_DIR, MODEL_MAX_TOKENS } from "../config.js";
import type { Embedder, Tokenizer } from "./types.js";

env.cacheDir = MODEL_CACHE_DIR;
env.allowLocalModels = false; // only the hub id above, cached locally after the first download

/** What we need from the feature-extraction pipeline. */
export type Extractor = (
  texts: string[],
  options: { pooling: "cls"; normalize: true },
) => Promise<{ dims: number[]; tolist(): unknown }>;

let tokenizerPromise: Promise<Tokenizer> | null = null;

/** The model's own WordPiece tokenizer; counts include [CLS]/[SEP]. Loaded once. */
export function loadBgeTokenizer(): Promise<Tokenizer> {
  tokenizerPromise ??= AutoTokenizer.from_pretrained(EMBEDDING_MODEL).then((tok) => ({
    countTokens: (text: string): number => tok.encode(text).length,
  }));
  tokenizerPromise.catch(() => {
    tokenizerPromise = null; // let a later call retry (e.g. the network was down)
  });
  return tokenizerPromise;
}

let extractorPromise: Promise<Extractor> | null = null;

function loadExtractor(): Promise<Extractor> {
  extractorPromise ??= pipeline("feature-extraction", EMBEDDING_MODEL, { quantized: true }).then(
    (pipe) => (texts, options) => pipe(texts, options),
  );
  extractorPromise.catch(() => {
    extractorPromise = null;
  });
  return extractorPromise;
}

function isVectorList(value: unknown): value is number[][] {
  return Array.isArray(value) && value.every((v) => Array.isArray(v) && v.every((x) => typeof x === "number"));
}

/**
 * bge-small uses CLS pooling. Inputs over the model's 512-token limit are REFUSED: the pipeline would
 * otherwise truncate silently (confirmed in the spike), and a truncated chunk is a wrong embedding.
 */
export function createBgeEmbedder(
  tokenizer: Tokenizer,
  getExtractor: () => Promise<Extractor> = loadExtractor,
): Embedder {
  const embedder: Embedder = {
    async embed(texts) {
      if (texts.length === 0) return [];
      for (const text of texts) {
        const n = tokenizer.countTokens(text);
        if (n > MODEL_MAX_TOKENS) throw new Error(`embed: input of ${n} tokens exceeds the model limit (${MODEL_MAX_TOKENS})`);
      }
      const extractor = await getExtractor();
      const output = await extractor(texts, { pooling: "cls", normalize: true });
      const vectors = output.tolist();
      if (!isVectorList(vectors) || vectors.length !== texts.length || vectors.some((v) => v.length !== EMBEDDING_DIMS)) {
        throw new Error(`embed: expected ${texts.length} x ${EMBEDDING_DIMS} vectors`);
      }
      return vectors;
    },
    async embedQuery(text) {
      const [vector] = await embedder.embed([BGE_QUERY_PREFIX + text]);
      if (!vector) throw new Error("embedQuery: no vector returned");
      return vector;
    },
  };
  return embedder;
}

/** Start loading the model in the background (server boot), so the first upload doesn't pay for it. */
export function warmBgeModel(): Promise<void> {
  return Promise.all([loadBgeTokenizer(), loadExtractor()]).then(() => undefined);
}
