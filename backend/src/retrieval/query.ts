// Shared query checks for every route that embeds a user question (/search and /chat).
import { z } from "zod";
import { BGE_QUERY_PREFIX, MAX_QUERY_CHARS, MODEL_MAX_TOKENS } from "../config.js";
import type { Tokenizer } from "../embedding/types.js";

/** Fixed 400 message for a query over the model's token limit. The query is never echoed. */
export function tooLongMessage(field: string): string {
  return `${field} is too long`;
}

/** Kept for /search. */
export const QUERY_TOO_LONG = tooLongMessage("q");

/**
 * A user question: trimmed, non-empty, at most MAX_QUERY_CHARS code points. Fixed messages only,
 * the text is never echoed back or logged. Token length is checked separately (queryFitsModel),
 * because it needs the loaded tokenizer.
 */
export function questionText(field: string) {
  const required = `${field} is required`;
  return z
    .string(required)
    .trim()
    .refine((q) => q.length > 0, required)
    .refine((q) => [...q].length <= MAX_QUERY_CHARS, `${field} must be at most ${MAX_QUERY_CHARS} characters`);
}

/**
 * The character cap (MAX_QUERY_CHARS) is not enough: some scripts tokenize to several tokens per
 * code point, and embedQuery refuses > MODEL_MAX_TOKENS (it would otherwise truncate silently).
 * Counts exactly what embedQuery sends: prefix + text, incl. [CLS]/[SEP].
 */
export function queryFitsModel(tokenizer: Tokenizer, text: string): boolean {
  return tokenizer.countTokens(BGE_QUERY_PREFIX + text) <= MODEL_MAX_TOKENS;
}
