import { fileURLToPath } from "node:url";

// Every env var the backend reads. Keep in sync with .env.example.
// This is the ONLY place JWT_SECRET is read.
export interface AuthConfig {
  jwtSecret: string;
  tokenTtlSeconds: number;
  bcryptCost: number;
}

export interface Config {
  databaseUrl: string;
  auth: AuthConfig;
  geminiApiKey: string;
  answerModel: string;
  frontendUrl: string;
  port: number;
}

const MIN_JWT_SECRET_LENGTH = 32;
/** Tokens live 24h. No refresh tokens: after expiry the user logs in again. */
export const TOKEN_TTL_SECONDS = 24 * 60 * 60;
/** bcrypt work factor (bcryptjs, pure JS: roughly 250-400 ms per hash/compare). */
export const BCRYPT_COST = 12;
/**
 * Where uploaded PDFs live: <backend>/uploads locally (gitignored), /app/uploads in the container
 * (a named volume). Resolves the same from src/ and dist/. Not an env var on purpose.
 */
export const UPLOADS_DIR = fileURLToPath(new URL("../uploads/", import.meta.url));

// ---------- ingestion: constants on purpose, NOT env vars ----------
/** Where @xenova/transformers caches the model: <backend>/.model-cache locally (gitignored), /app/.model-cache in the container. */
export const MODEL_CACHE_DIR = fileURLToPath(new URL("../.model-cache/", import.meta.url));
/** Local embedding model. Quantized (q8, 32 MB): cosine >= 0.994 vs fp32 in the step-4 spike. */
export const EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
export const EMBEDDING_DIMS = 384;
/** bge-small's real input limit (tokenizer.model_max_length), incl. [CLS]/[SEP]. The model truncates past it SILENTLY. */
export const MODEL_MAX_TOKENS = 512;
/** Chunk budget, counted with the model's own tokenizer incl. special tokens. */
export const CHUNK_MAX_TOKENS = 400;
/** Approximate prose overlap between consecutive chunks on the same page. */
export const OVERLAP_TOKENS = 50;
/** PDFs with more pages end in status 'error'. */
export const MAX_PAGES = 300;
/** Text items pdfjs returns for one page. Dense real pages have a few thousand; more is refused (layout cost). */
export const MAX_TEXT_ITEMS_PER_PAGE = 20_000;
/** Chunks per document (300 dense pages ~ 3,000). More is refused rather than embedded for minutes. */
export const MAX_CHUNKS_PER_DOCUMENT = 5_000;
/** Wall-clock budget for one ingestion job; checked between steps and raced against every awaited step. */
export const JOB_DEADLINE_MS = 15 * 60_000;

// ---------- retrieval: constants on purpose, NOT env vars ----------
/** bge-small's instruction for short queries -> passages. Queries only; documents are embedded as-is. */
export const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
/** Reciprocal rank fusion constant: score = sum over searches of 1 / (RRF_K + rank). */
export const RRF_K = 60;
/** Candidates taken from EACH search (vector, keyword) before fusion. */
export const SEARCH_CANDIDATES = 30;
/** Fused chunks returned to the caller. */
export const SEARCH_TOP_K = 8;
/** Longest accepted question, in code points. */
export const MAX_QUERY_CHARS = 500;

// ---------- answers (step 6): constants on purpose, NOT env vars ----------
/** One budget for ALL Gemini attempts + backoff sleeps. A timed-out attempt is not retried. */
export const ANSWER_TIMEOUT_MS = 30_000;
/** Tries on 429 / 5xx / network error, including the first. */
export const ANSWER_MAX_ATTEMPTS = 3;
/** Sleep before retry 2, retry 3. Skipped (-> busy) if it would not fit in the remaining budget. */
export const ANSWER_BACKOFF_MS: readonly number[] = [500, 1500];

/**
 * "Confident enough to ask the model": ANY of the top results has vectorSimilarity >= SIMILARITY_MIN
 * OR keywordScore >= KEYWORD_MIN. Never the RRF score (rank-based). Below both: "not found", no LLM call.
 * Measured with the real model on a small test corpus (step 6 spike): off-topic questions topped out at
 * 0.493, the weakest answerable paraphrase scored 0.611; 0.55 is the midpoint. Near-miss questions
 * (same topic, fact absent) pass this gate: the model's NOT_FOUND + citation checks catch those.
 * Re-tune on a real table-heavy PDF (CLAUDE.md).
 */
export const SIMILARITY_MIN = 0.55;
/** ts_rank_cd (normalization 0). One occurrence of one query term scores 0.1: 0.2 needs more. Off-topic: 0 in the spike. */
export const KEYWORD_MIN = 0.2;
/** Citation snippet: the first N code points of the chunk. */
export const SNIPPET_CHARS = 200;
/** Longest answer accepted from the model, in code points. Longer -> "not found" (never truncated). */
export const ANSWER_MAX_CHARS = 1500;
/** A filename goes into the prompt as at most this many code points (one line, controls removed). */
export const PROMPT_FILENAME_CHARS = 120;
/** An answer containing this many consecutive words of the system instruction is a prompt leak. */
export const LEAK_SHINGLE_WORDS = 8;
/** GET /chat returns at most this many exchanges (the newest). */
export const HISTORY_LIMIT = 100;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing: string[] = [];
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) {
      missing.push(name);
      return "";
    }
    return value;
  };

  const databaseUrl = read("DATABASE_URL");
  const jwtSecret = read("JWT_SECRET");
  const geminiApiKey = read("GEMINI_API_KEY");
  const answerModel = read("ANSWER_MODEL");
  const frontendUrl = read("FRONTEND_URL");
  const portRaw = read("BACKEND_PORT");

  if (missing.length > 0) {
    throw new Error(
      `Missing required env vars: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }

  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (try: openssl rand -hex 32).`,
    );
  }

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`BACKEND_PORT must be an integer between 1 and 65535, got "${portRaw}".`);
  }

  return {
    databaseUrl,
    auth: { jwtSecret, tokenTtlSeconds: TOKEN_TTL_SECONDS, bcryptCost: BCRYPT_COST },
    geminiApiKey,
    answerModel,
    frontendUrl,
    port,
  };
}
