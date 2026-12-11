// Injected into ingestion (and later retrieval) so tests can use a fake embedder with the real tokenizer.

export interface Tokenizer {
  /** Token count as the model sees it, INCLUDING special tokens ([CLS], [SEP]). */
  countTokens(text: string): number;
}

/** The tokenizer and embedder of one model, loaded together (ingestion and search share them). */
export interface EmbeddingModels {
  tokenizer: Tokenizer;
  embedder: Embedder;
}

export interface Embedder {
  /** One L2-normalized 384-dim vector per input, same order. Must refuse (throw) rather than truncate. */
  embed(texts: string[]): Promise<number[][]>;
  /** One vector for a search query. The real model prepends BGE_QUERY_PREFIX; documents never get it. */
  embedQuery(text: string): Promise<number[]>;
}
