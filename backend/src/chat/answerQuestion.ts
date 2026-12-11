// POST /chat orchestration: search -> confidence gate -> prompt (fresh nonce + canary) -> generate ->
// output guard (prompt leak, length) -> validate -> URLs only from cited chunks -> plain text ->
// leak + validate + URLs again on the plain text -> ground -> save.
// Every "not sure" path ends in NOT_FOUND_ANSWER with no citations. Citations are built from OUR
// search results; the model's text only decides WHICH of them it cited.
// Logs: counts, reason codes and ms only. Never the question, the answer or chunk text.
import type pg from "pg";
import { SEARCH_TOP_K } from "../config.js";
import { type ChatCitation, saveExchange, searchChunks } from "../db/queries.js";
import type { Embedder } from "../embedding/types.js";
import type { SearchResult } from "../retrieval/rrf.js";
import type { AnswerGenerator } from "../services/generation.js";
import { validateAnswer } from "./citations.js";
import { isConfident } from "./confidence.js";
import { numbersAreGrounded } from "./grounding.js";
import { isTooLong, leaksPrompt, toPlainText, unlistedUrls } from "./outputGuard.js";
import { NOT_FOUND_ANSWER, buildPrompt } from "./prompt.js";
import { bestSnippet } from "./snippet.js";

export interface ChatAnswer {
  found: boolean;
  answer: string;
  citations: ChatCitation[];
}

type NotFoundReason =
  | "no_results"
  | "weak_evidence"
  | "prompt_leak"
  | "too_long"
  | "no_valid_citation"
  | "unlisted_url"
  | "ungrounded_number"
  | "cited_document_gone";

/** Every field from our search result; the answer only chooses which piece of the chunk is the snippet. */
function toCitation(n: number, r: SearchResult, answer: string): ChatCitation {
  return {
    n,
    documentId: r.documentId,
    filename: r.filename,
    version: r.version,
    page: r.page,
    snippet: bestSnippet(r.content, r.kind, answer),
  };
}

function sourceAt(results: readonly SearchResult[], n: number): SearchResult {
  const r = results[n - 1];
  if (!r) throw new Error("validateAnswer let through a number outside the sources"); // unreachable
  return r;
}

export async function answerQuestion(
  deps: { pool: pg.Pool; generator: AnswerGenerator },
  embedder: Embedder,
  userId: string,
  question: string,
): Promise<ChatAnswer> {
  const started = Date.now();
  const results = await searchChunks(deps.pool, userId, question, await embedder.embedQuery(question), SEARCH_TOP_K);

  const notFound = async (reason: NotFoundReason): Promise<ChatAnswer> => {
    await saveExchange(deps.pool, userId, { question, answer: NOT_FOUND_ANSWER, citations: [] });
    console.log(`[chat] not found reason=${reason} sources=${results.length} ms=${Date.now() - started}`);
    return { found: false, answer: NOT_FOUND_ANSWER, citations: [] };
  };

  if (results.length === 0) return notFound("no_results");
  // Gate BEFORE any LLM call: weak evidence never reaches the model.
  if (!isConfident(results)) return notFound("weak_evidence");

  // AnswerServiceError propagates: the route turns it into 503 and nothing is saved.
  const { prompt, secrets } = buildPrompt(question, results);
  const raw = await deps.generator.generateAnswer(prompt);

  // A compromised model's output: drop it whole, never repair it. Raw text is never logged.
  if (leaksPrompt(raw, prompt.system, secrets)) return notFound("prompt_leak");
  if (isTooLong(raw)) return notFound("too_long");
  const rawCheck = validateAnswer(raw, results.length);
  if (!rawCheck.found) return notFound("no_valid_citation");
  // On the RAW text, before links are reduced to their labels, so a hidden target is still seen.
  if (unlistedUrls(raw, rawCheck.cited.map((n) => sourceAt(results, n).content)).length > 0) return notFound("unlisted_url");

  // Stripping tags/comments can reassemble a split canary or extend a URL ("https://a.co<!-- -->/x?d="):
  // the text the user gets goes through the same checks again.
  const text = toPlainText(raw);
  if (leaksPrompt(text, prompt.system, secrets)) return notFound("prompt_leak");
  const check = validateAnswer(text, results.length);
  if (!check.found) return notFound("no_valid_citation");
  const cited = check.cited.map((n) => ({ n, r: sourceAt(results, n) }));
  if (unlistedUrls(text, cited.map(({ r }) => r.content)).length > 0) return notFound("unlisted_url");
  if (!numbersAreGrounded(text, cited.map(({ r }) => r.content), question)) return notFound("ungrounded_number");

  const citations = cited.map(({ n, r }) => toCitation(n, r, text));
  const saved = await saveExchange(deps.pool, userId, { question, answer: text, citations });
  if (!saved.saved) return notFound(saved.reason);

  console.log(`[chat] answered sources=${results.length} cited=${citations.length} ms=${Date.now() - started}`);
  return { found: true, answer: text, citations };
}
