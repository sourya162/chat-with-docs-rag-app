// Shared query checks for every route that embeds a user question (/search now, /chat in step 6).
import { BGE_QUERY_PREFIX, MODEL_MAX_TOKENS } from "../config.js";
import type { Tokenizer } from "../embedding/types.js";

/** Fixed 400 message: the query is never echoed. */
export const QUERY_TOO_LONG = "q is too long";

/**
 * The character cap (MAX_QUERY_CHARS) is not enough: some scripts tokenize to several tokens per
 * code point, and embedQuery refuses > MODEL_MAX_TOKENS (it would otherwise truncate silently).
 * Counts exactly what embedQuery sends: prefix + text, incl. [CLS]/[SEP].
 */
export function queryFitsModel(tokenizer: Tokenizer, text: string): boolean {
  return tokenizer.countTokens(BGE_QUERY_PREFIX + text) <= MODEL_MAX_TOKENS;
}
