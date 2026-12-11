// All application SQL lives here (CLAUDE.md hard rule 1).
// Every query on documents, chunks, chat_messages or message_citations MUST filter by user_id.
//
// Exception, by design: the chat-cleanup trigger `delete_chat_citing_document()` in
// migrations/001_init.sql deletes chat messages that cited a document being deleted.
// It is scoped by OLD.user_id AND OLD.id.
// Second exception: recoverInterruptedDocuments() (startup only) sweeps every user's interrupted
// 'processing' rows. Everything else filters by user_id.
import type pg from "pg";
import { EMBEDDING_DIMS, SEARCH_CANDIDATES } from "../config.js";
import { type ChunkHit, type KeywordHit, type SearchResult, type VectorHit, fuseRrf } from "../retrieval/rrf.js";

/** Cheap liveness check for /health. Touches no user data. */
export async function pingDb(db: pg.Pool): Promise<boolean> {
  const result = await db.query<{ ok: number }>("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}

// ---------- users (the users table has no user_id: its id IS the user) ----------

export interface PublicUser {
  id: string;
  email: string;
}

export interface UserWithHash extends PublicUser {
  passwordHash: string;
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  return (
    typeof err === "object" && err !== null &&
    "code" in err && err.code === "23505" &&
    "constraint" in err && err.constraint === constraint
  );
}

/** Insert a user. Returns null if the email (case-insensitive) is already registered. */
export async function createUser(db: pg.Pool, email: string, passwordHash: string): Promise<PublicUser | null> {
  try {
    const { rows } = await db.query<PublicUser>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [email, passwordHash],
    );
    return rows[0] ?? null;
  } catch (err) {
    if (isUniqueViolation(err, "users_email_lower_key")) return null;
    throw err;
  }
}

export async function getUserById(db: pg.Pool, id: string): Promise<PublicUser | null> {
  const { rows } = await db.query<PublicUser>("SELECT id, email FROM users WHERE id = $1", [id]);
  return rows[0] ?? null;
}

// ---------- documents (every query filters by user_id) ----------

export interface DocumentSummary {
  id: string;
  filename: string;
  version: number;
  status: "processing" | "ready" | "error";
}

const VERSION_RACE_RETRIES = 10;

/**
 * Insert a 'processing' row at version = (highest version for this user + filename) + 1.
 * Two concurrent uploads of the same name can compute the same version; the loser hits
 * documents_user_id_filename_version_key and retries with a fresh MAX.
 */
export async function insertDocumentNextVersion(
  db: pg.Pool,
  doc: { id: string; userId: string; filename: string; storagePath: string; sizeBytes: number },
): Promise<DocumentSummary> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { rows } = await db.query<DocumentSummary>(
        `INSERT INTO documents (id, user_id, filename, version, status, storage_path, size_bytes)
         SELECT $1, $2, $3, COALESCE(MAX(version), 0) + 1, 'processing', $4, $5
         FROM documents WHERE user_id = $2 AND filename = $3
         RETURNING id, filename, version, status`,
        [doc.id, doc.userId, doc.filename, doc.storagePath, doc.sizeBytes],
      );
      const row = rows[0];
      if (!row) throw new Error("insertDocumentNextVersion: no row returned");
      return row;
    } catch (err) {
      if (attempt < VERSION_RACE_RETRIES && isUniqueViolation(err, "documents_user_id_filename_version_key")) continue;
      throw err;
    }
  }
}

export interface DocumentListItem extends DocumentSummary {
  /** One of the fixed INGEST_REASONS strings when status is 'error', else null. */
  error: string | null;
  size: number;
  created_at: Date;
}

/** The caller's documents, newest first. Never selects storage_path. */
export async function listDocuments(db: pg.Pool, userId: string): Promise<DocumentListItem[]> {
  const { rows } = await db.query<DocumentListItem>(
    `SELECT id, filename, version, status, error_message AS error, size_bytes::integer AS size, created_at
     FROM documents
     WHERE user_id = $1
     ORDER BY created_at DESC, version DESC`,
    [userId],
  );
  return rows;
}

/** storage_path for one of the caller's documents, or null (unknown id and another user's id look the same). */
export async function getDocumentStoragePath(db: pg.Pool, userId: string, documentId: string): Promise<string | null> {
  const { rows } = await db.query<{ storage_path: string }>(
    "SELECT storage_path FROM documents WHERE id = $1 AND user_id = $2",
    [documentId, userId],
  );
  return rows[0]?.storage_path ?? null;
}

/**
 * Hard delete. Cascades remove chunks (and their embeddings) and citations; the
 * delete_chat_citing_document trigger removes the Q&A that cited it. Returns false if nothing was deleted.
 */
export async function deleteDocument(db: pg.Pool, userId: string, documentId: string): Promise<boolean> {
  const result = await db.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [documentId, userId]);
  return result.rowCount === 1;
}

// ---------- ingestion (every query filters by user_id) ----------

/** The row an ingestion job works on, only while it is still 'processing'. null = deleted or already finished. */
export async function getDocumentForIngestion(
  db: pg.Pool,
  userId: string,
  documentId: string,
): Promise<{ storagePath: string } | null> {
  const { rows } = await db.query<{ storagePath: string }>(
    `SELECT storage_path AS "storagePath" FROM documents
     WHERE id = $1 AND user_id = $2 AND status = 'processing'`,
    [documentId, userId],
  );
  return rows[0] ?? null;
}

export interface ChunkRow {
  chunkIndex: number;
  pageNumber: number;
  kind: "text" | "table";
  content: string;
  tokenCount: number;
  embedding: number[];
}

/**
 * One multi-row INSERT for a batch. user_id is on every row, and the composite FK
 * (document_id, user_id) -> documents(id, user_id) means a chunk can only land on the caller's
 * own, still-existing document: if the document was deleted mid-run this throws 23503.
 */
export async function insertChunks(db: pg.Pool, userId: string, documentId: string, chunks: ChunkRow[]): Promise<void> {
  if (chunks.length === 0) return;
  await db.query(
    `INSERT INTO chunks (document_id, user_id, chunk_index, page_number, kind, content, token_count, embedding)
     SELECT $1, $2, t.chunk_index, t.page_number, t.kind, t.content, t.token_count, t.embedding::vector
     FROM unnest($3::int[], $4::int[], $5::text[], $6::text[], $7::int[], $8::text[])
       AS t(chunk_index, page_number, kind, content, token_count, embedding)`,
    [
      documentId,
      userId,
      chunks.map((c) => c.chunkIndex),
      chunks.map((c) => c.pageNumber),
      chunks.map((c) => c.kind),
      chunks.map((c) => c.content),
      chunks.map((c) => c.tokenCount),
      chunks.map((c) => `[${c.embedding.join(",")}]`),
    ],
  );
}

/**
 * Partial chunks of a failed job. Never touches a 'ready' document: if a swap's COMMIT succeeded but the
 * client saw an error, the job's failure path must not wipe the now-searchable version.
 */
export async function deleteChunksForDocument(db: pg.Pool, userId: string, documentId: string): Promise<void> {
  await db.query(
    `DELETE FROM chunks c USING documents d
     WHERE c.document_id = $1 AND c.user_id = $2
       AND d.id = c.document_id AND d.user_id = c.user_id AND d.status <> 'ready'`,
    [documentId, userId],
  );
}

/** processing -> error with a fixed, user-facing reason. false if the row is gone or no longer processing. */
export async function markDocumentError(db: pg.Pool, userId: string, documentId: string, reason: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE documents SET status = 'error', error_message = $3
     WHERE id = $1 AND user_id = $2 AND status = 'processing'`,
    [documentId, userId, reason],
  );
  return result.rowCount === 1;
}

export type SwapResult = { swapped: false } | { swapped: true; replacedStoragePaths: string[] };

/** n versions finishing together need up to n-1 retries; 5 covers 5 at once. */
const SWAP_ATTEMPTS = 5;

/**
 * THE re-upload swap, in ONE transaction: lock the new (still processing) row, lock whichever
 * 'ready' row(s) exist for the same (user_id, filename), hard-delete them (cascades remove their
 * chunks, the trigger removes chat that cited them), then mark the new row ready.
 * Last to finish wins. If another swap for the same name committed between our snapshot and our
 * UPDATE, documents_one_ready_per_name raises 23505: retry (up to SWAP_ATTEMPTS), which then sees and replaces it.
 * Returns the replaced rows' storage paths so the caller unlinks the files AFTER commit.
 * { swapped: false } if the new row is gone (deleted mid-run) or no longer processing.
 */
export async function swapInReadyVersion(
  db: pg.Pool,
  userId: string,
  documentId: string,
  pageCount: number,
): Promise<SwapResult> {
  for (let attempt = 1; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const self = await client.query<{ filename: string }>(
        `SELECT filename FROM documents
         WHERE id = $1 AND user_id = $2 AND status = 'processing'
         FOR UPDATE`,
        [documentId, userId],
      );
      const filename = self.rows[0]?.filename;
      if (filename === undefined) {
        await client.query("ROLLBACK");
        return { swapped: false };
      }
      const replaced = await client.query<{ id: string; storage_path: string }>(
        `SELECT id, storage_path FROM documents
         WHERE user_id = $1 AND filename = $2 AND status = 'ready' AND id <> $3
         FOR UPDATE`,
        [userId, filename, documentId],
      );
      if (replaced.rows.length > 0) {
        await client.query("DELETE FROM documents WHERE user_id = $1 AND id = ANY($2::uuid[])", [
          userId,
          replaced.rows.map((r) => r.id),
        ]);
      }
      await client.query(
        `UPDATE documents SET status = 'ready', page_count = $3, error_message = NULL
         WHERE id = $1 AND user_id = $2`,
        [documentId, userId, pageCount],
      );
      await client.query("COMMIT");
      return { swapped: true, replacedStoragePaths: replaced.rows.map((r) => r.storage_path) };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (attempt < SWAP_ATTEMPTS && isUniqueViolation(err, "documents_one_ready_per_name")) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * Startup only, before the server listens: any row still 'processing' was interrupted by a restart
 * (the queue is in memory). Its partial chunks are deleted and it becomes 'error'.
 * DELIBERATE EXCEPTION to "every query filters by user_id": this sweeps all users' interrupted
 * rows. Chunks are matched to their document on (document_id, user_id).
 */
export async function recoverInterruptedDocuments(db: pg.Pool, reason: string): Promise<number> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM chunks c USING documents d
       WHERE d.id = c.document_id AND d.user_id = c.user_id AND d.status = 'processing'`,
    );
    const result = await client.query(
      "UPDATE documents SET status = 'error', error_message = $1 WHERE status = 'processing'",
      [reason],
    );
    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------- retrieval (every query filters by user_id AND joins a 'ready' document) ----------

/** Columns both searches return. d.status = 'ready' is in every WHERE: processing, error and superseded rows never leak. */
const SEARCH_SELECT = `c.id::text AS id, c.document_id AS "documentId", d.filename, d.version,
       c.page_number AS page, c.kind, c.content`;

/**
 * A leading "-word" is websearch syntax for NOT. Once & is turned into | (below), "| !'word'" would
 * match nearly every chunk, so the minus is dropped and the word becomes an ordinary search term.
 */
function stripNegations(text: string): string {
  return text.replace(/(^|\s)-+(?=\S)/g, "$1");
}

/**
 * The two candidate queries. $1 user_id, $2 query vector literal / query text, $3 candidate count.
 * Exported only so tests can EXPLAIN the exact statements (index use).
 * keyword: websearch_to_tsquery ANDs every word; ' & ' -> ' | ' makes it OR while phrases ('4' <-> '200')
 * stay whole. Lexemes never contain spaces, so ' & ' only ever matches the operator.
 * Same 'english' config as the generated content_tsv column (migrations/001_init.sql).
 */
export const SEARCH_SQL = {
  vector: `SELECT ${SEARCH_SELECT}, c.embedding <=> $2::vector AS distance
       FROM chunks c
       JOIN documents d ON d.id = c.document_id AND d.user_id = c.user_id
       WHERE c.user_id = $1 AND d.user_id = $1 AND d.status = 'ready'
       ORDER BY c.embedding <=> $2::vector
       LIMIT $3`,
  keyword: `SELECT ${SEARCH_SELECT}, ts_rank_cd(c.content_tsv, q.query) AS "keywordScore"
       FROM chunks c
       JOIN documents d ON d.id = c.document_id AND d.user_id = c.user_id
       CROSS JOIN (
         SELECT regexp_replace(websearch_to_tsquery('english', $2)::text, ' & ', ' | ', 'g')::tsquery AS query
       ) q
       WHERE c.user_id = $1 AND d.user_id = $1 AND d.status = 'ready'
         AND c.content_tsv @@ q.query
       ORDER BY "keywordScore" DESC, c.id
       LIMIT $3`,
} as const;

function toVectorLiteral(embedding: number[]): string {
  if (embedding.length !== EMBEDDING_DIMS || !embedding.every((x) => Number.isFinite(x))) {
    throw new Error(`searchChunks: query embedding must be ${EMBEDDING_DIMS} finite numbers`);
  }
  return `[${embedding.join(",")}]`;
}

/**
 * Hybrid search over ALL of the caller's ready documents: vector (cosine, hnsw) + full text, fused with RRF.
 * Returns up to k chunks with every score; no threshold here (step 6 decides "not found").
 * Chunk content is untrusted PDF text: returned as data, never logged. The query text is never logged.
 *
 * Both searches run on one connection inside one transaction, because
 * SET LOCAL hnsw.iterative_scan = relaxed_order must not outlive it on a pooled connection.
 * Without iterative scan, hnsw returns its ef_search nearest rows of ALL users and the user_id filter
 * runs afterwards: a user with few chunks could get none.
 */
export async function searchChunks(
  db: pg.Pool,
  userId: string,
  queryText: string,
  queryEmbedding: number[],
  k: number,
): Promise<SearchResult[]> {
  if (!Number.isInteger(k) || k < 1 || k > SEARCH_CANDIDATES) {
    throw new Error(`searchChunks: k must be an integer in 1..${SEARCH_CANDIDATES}`);
  }
  const vector = toVectorLiteral(queryEmbedding);
  const client = await db.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    const vectorRows = await client.query<ChunkHit & { distance: number }>(
      SEARCH_SQL.vector,
      [userId, vector, SEARCH_CANDIDATES],
    );
    const keywordRows = await client.query<KeywordHit>(
      SEARCH_SQL.keyword,
      [userId, stripNegations(queryText), SEARCH_CANDIDATES],
    );
    await client.query("COMMIT");

    // relaxed_order may return rows slightly out of order: re-sort by exact distance (tie: id).
    const vectorHits: VectorHit[] = vectorRows.rows
      .sort((a, b) => a.distance - b.distance || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .map(({ distance, ...hit }) => ({ ...hit, similarity: 1 - distance }));
    return fuseRrf(vectorHits, keywordRows.rows, k);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      broken = true; // state unknown (maybe still inside the txn): destroy it rather than return it to the pool
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Case-insensitive lookup (uses the users_email_lower_key index). Includes the hash: never return it to a client. */
export async function getUserByEmail(db: pg.Pool, email: string): Promise<UserWithHash | null> {
  const { rows } = await db.query<UserWithHash>(
    `SELECT id, email, password_hash AS "passwordHash" FROM users WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0] ?? null;
}
