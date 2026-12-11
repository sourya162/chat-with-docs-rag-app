// All application SQL lives here (CLAUDE.md hard rule 1).
// Every query on documents, chunks, chat_messages or message_citations MUST filter by user_id.
//
// Exception, by design: the chat-cleanup trigger `delete_chat_citing_document()` in
// migrations/001_init.sql deletes chat messages that cited a document being deleted.
// It is scoped by OLD.user_id AND OLD.id.
import type pg from "pg";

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

/** Partial chunks of a failed job. */
export async function deleteChunksForDocument(db: pg.Pool, userId: string, documentId: string): Promise<void> {
  await db.query("DELETE FROM chunks WHERE document_id = $1 AND user_id = $2", [documentId, userId]);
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

/** processing -> ready. false if the row is gone (deleted mid-run). */
export async function markDocumentReady(db: pg.Pool, userId: string, documentId: string, pageCount: number): Promise<boolean> {
  const result = await db.query(
    `UPDATE documents SET status = 'ready', page_count = $3, error_message = NULL
     WHERE id = $1 AND user_id = $2 AND status = 'processing'`,
    [documentId, userId, pageCount],
  );
  return result.rowCount === 1;
}

/** Case-insensitive lookup (uses the users_email_lower_key index). Includes the hash: never return it to a client. */
export async function getUserByEmail(db: pg.Pool, email: string): Promise<UserWithHash | null> {
  const { rows } = await db.query<UserWithHash>(
    `SELECT id, email, password_hash AS "passwordHash" FROM users WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0] ?? null;
}
