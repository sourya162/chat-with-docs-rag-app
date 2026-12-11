// Real DB test: schema shape, idempotent migrations, cascades, the re-upload unique rule,
// cross-user FKs, the chat-cleanup trigger, and /health.
//
// Fixture INSERTs live here because the queries.ts insert functions don't exist yet
// (step 1 has no auth/upload/chat). Later steps should switch fixtures to queries.ts.
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { TEST_AUTH, fakeSearch, unusedGenerator, recordingIngestion } from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);

const USER_TABLES = ["documents", "chunks", "chat_messages", "message_citations"] as const;
type UserTable = (typeof USER_TABLES)[number];
const EMBEDDING = `[${Array.from({ length: 384 }, () => "0.1").join(",")}]`;

// ---------- fixture helpers ----------
async function one<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await pool.query<T>(sql, params);
  const row = rows[0];
  if (row === undefined) throw new Error(`expected a row from: ${sql}`);
  return row;
}

async function insertUser(email: string): Promise<string> {
  return (await one<{ id: string }>(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email],
  )).id;
}

async function insertDoc(
  userId: string, filename: string, status: "processing" | "ready" | "error" = "ready", version = 1,
): Promise<string> {
  return (await one<{ id: string }>(
    `INSERT INTO documents (user_id, filename, version, status, storage_path, size_bytes)
     VALUES ($1, $2, $3, $4, 'uploads/x.pdf', 100) RETURNING id`,
    [userId, filename, version, status],
  )).id;
}

async function insertChunk(documentId: string, userId: string, index = 0): Promise<void> {
  await pool.query(
    `INSERT INTO chunks (document_id, user_id, chunk_index, page_number, kind, content, token_count, embedding)
     VALUES ($1, $2, $3, 1, 'text', 'Revenue grew 12% in Q3 2024.', 9, $4)`,
    [documentId, userId, index, EMBEDDING],
  );
}

async function insertQuestion(userId: string): Promise<string> {
  return (await one<{ id: string }>(
    "INSERT INTO chat_messages (user_id, role, content) VALUES ($1, 'user', 'q?') RETURNING id", [userId],
  )).id;
}

/** A question + an answer citing every doc in citedDocIds. */
async function insertQA(userId: string, citedDocIds: string[]): Promise<{ q: string; a: string }> {
  const q = await insertQuestion(userId);
  const a = (await one<{ id: string }>(
    `INSERT INTO chat_messages (user_id, role, content, question_id)
     VALUES ($1, 'assistant', 'answer', $2) RETURNING id`,
    [userId, q],
  )).id;
  for (const [i, docId] of citedDocIds.entries()) await insertCitation(a, docId, userId, i + 1);
  return { q, a };
}

async function insertCitation(messageId: string, documentId: string, userId: string, sourceNumber = 1): Promise<void> {
  await pool.query(
    `INSERT INTO message_citations (message_id, document_id, user_id, page_number, quote, source_number)
     VALUES ($1, $2, $3, 1, 'Revenue grew 12%', $4)`,
    [messageId, documentId, userId, sourceNumber],
  );
}

async function count(table: UserTable | "users", where = "TRUE", params: unknown[] = []): Promise<number> {
  return Number((await one<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)).n);
}

const messageExists = async (id: string): Promise<boolean> => (await count("chat_messages", "id = $1", [id])) === 1;

async function countsForUser(userId: string): Promise<Record<UserTable, number>> {
  const entries = await Promise.all(
    USER_TABLES.map(async (t) => [t, await count(t, "user_id = $1", [userId])] as const),
  );
  return Object.fromEntries(entries) as Record<UserTable, number>;
}

async function resetData(): Promise<void> {
  await pool.query("TRUNCATE users, documents, chunks, chat_messages, message_citations RESTART IDENTITY CASCADE");
}

// ---------- setup ----------
let secondRun: Awaited<ReturnType<typeof runMigrations>>;

beforeAll(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const first = await runMigrations(pool);
  expect(first.applied).toEqual(["001_init.sql", "002_citation_number.sql"]);
  secondRun = await runMigrations(pool); // must not error
});

afterAll(async () => {
  await pool.end();
});

// ---------- tests ----------
describe("migrations", () => {
  it("are idempotent: second run applies nothing", async () => {
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toEqual(["001_init.sql", "002_citation_number.sql"]);
    expect(await one<{ n: string }>("SELECT count(*) AS n FROM schema_migrations")).toEqual({ n: "2" });
  });
});

describe("schema", () => {
  it("has pgvector enabled", async () => {
    const { rows } = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(rows).toHaveLength(1);
  });

  it("stores embeddings as vector(384) with an hnsw cosine index", async () => {
    const col = await one<{ type: string }>(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
       WHERE attrelid = 'chunks'::regclass AND attname = 'embedding'`,
    );
    expect(col.type).toBe("vector(384)");
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'chunks'",
    );
    const defs = rows.map((r) => r.indexdef);
    expect(defs.some((d) => /USING hnsw \(embedding vector_cosine_ops\)/.test(d))).toBe(true);
  });

  it("has a stored generated tsvector column with a GIN index", async () => {
    const col = await one<{ attgenerated: string; type: string }>(
      `SELECT attgenerated, format_type(atttypid, atttypmod) AS type FROM pg_attribute
       WHERE attrelid = 'chunks'::regclass AND attname = 'content_tsv'`,
    );
    expect(col).toEqual({ attgenerated: "s", type: "tsvector" });
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'chunks'",
    );
    expect(rows.some((r) => /USING gin \(content_tsv\)/.test(r.indexdef))).toBe(true);
  });

  it("carries a NOT NULL user_id on every user-data table", async () => {
    for (const table of USER_TABLES) {
      const col = await one<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'user_id'`,
        [table],
      );
      expect(col.is_nullable, table).toBe("NO");
    }
  });

  it("uses ON DELETE CASCADE on every foreign key", async () => {
    const { rows } = await pool.query<{ name: string; deltype: string }>(
      `SELECT conname AS name, confdeltype AS deltype FROM pg_constraint
       WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    );
    // documents.user_id; chunks.user_id + (document_id,user_id); chat_messages.user_id +
    // (question_id,user_id); message_citations (message_id,user_id) + (document_id,user_id)
    expect(rows).toHaveLength(7);
    for (const fk of rows) expect(fk.deltype, fk.name).toBe("c");
  });
});

describe("hard delete cascades", () => {
  beforeEach(resetData);

  it("deleting a document removes its chunks, citations and the Q&A citing it; deleting the user removes the rest", async () => {
    const u = await insertUser("cascade@test");
    const doc = await insertDoc(u, "report.pdf");
    await insertChunk(doc, u, 0);
    await insertChunk(doc, u, 1);
    const qa = await insertQA(u, [doc]);
    const lone = await insertQuestion(u);

    expect(await count("chunks", "document_id = $1", [doc])).toBe(2);
    await pool.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [doc, u]);

    expect(await count("chunks", "document_id = $1", [doc])).toBe(0);
    expect(await count("message_citations", "document_id = $1", [doc])).toBe(0);
    expect(await messageExists(qa.q)).toBe(false);
    expect(await messageExists(qa.a)).toBe(false);
    expect(await messageExists(lone)).toBe(true);

    await pool.query("DELETE FROM users WHERE id = $1", [u]);
    expect(await countsForUser(u)).toEqual({ documents: 0, chunks: 0, chat_messages: 0, message_citations: 0 });
  });
});

describe("re-upload: one ready version per (user, filename)", () => {
  beforeEach(resetData);

  it("lets a processing version coexist with the ready one, but never two ready", async () => {
    const u = await insertUser("reupload@test");
    await insertDoc(u, "a.pdf", "ready", 1);
    await insertDoc(u, "a.pdf", "processing", 2); // allowed alongside the ready row
    await expect(insertDoc(u, "a.pdf", "ready", 3)).rejects.toMatchObject({ code: "23505" });
    await expect(insertDoc(u, "a.pdf", "processing", 2)).rejects.toMatchObject({ code: "23505" }); // same version
  });

  it("swap transaction: delete the current ready row, promote the new one; old chunks are gone", async () => {
    const u = await insertUser("swap@test");
    const oldDoc = await insertDoc(u, "a.pdf", "ready", 1);
    await insertChunk(oldDoc, u);
    const newDoc = await insertDoc(u, "a.pdf", "processing", 2);
    await insertChunk(newDoc, u);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "DELETE FROM documents WHERE user_id = $1 AND filename = $2 AND status = 'ready'", [u, "a.pdf"],
      );
      await client.query("UPDATE documents SET status = 'ready' WHERE id = $1 AND user_id = $2", [newDoc, u]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    expect(await count("documents", "user_id = $1 AND status = 'ready'", [u])).toBe(1);
    expect(await count("chunks", "document_id = $1", [oldDoc])).toBe(0);
    expect(await count("chunks", "document_id = $1", [newDoc])).toBe(1);
  });

  it("lets another user upload the same filename", async () => {
    const a = await insertUser("a@test");
    const b = await insertUser("b@test");
    await insertDoc(a, "same.pdf");
    await expect(insertDoc(b, "same.pdf")).resolves.toBeTypeOf("string");
  });
});

describe("cross-user integrity (composite FKs)", () => {
  beforeEach(resetData);

  it("rejects a chunk whose user_id differs from its document's", async () => {
    const a = await insertUser("a@test");
    const b = await insertUser("b@test");
    const docA = await insertDoc(a, "a.pdf");
    await expect(insertChunk(docA, b)).rejects.toMatchObject({ code: "23503" });
  });
});

describe("chat-cleanup trigger on document delete", () => {
  // User A has docs X and Y; user B has doc Z.
  let A: string, B: string, X: string, Y: string, Z: string;
  let qa1: { q: string; a: string }; // cites X
  let qa2: { q: string; a: string }; // cites Y
  let q3: string;                    // unanswered question
  let qa4: { q: string; a: string }; // cites X and Y
  let qa5: { q: string; a: string }; // user B, cites Z

  beforeEach(async () => {
    await resetData();
    A = await insertUser("a@test");
    B = await insertUser("b@test");
    X = await insertDoc(A, "x.pdf");
    Y = await insertDoc(A, "y.pdf");
    Z = await insertDoc(B, "z.pdf");
    await insertChunk(X, A);
    await insertChunk(Y, A);
    await insertChunk(Z, B);
    qa1 = await insertQA(A, [X]);
    qa2 = await insertQA(A, [Y]);
    q3 = await insertQuestion(A);
    qa4 = await insertQA(A, [X, Y]);
    qa5 = await insertQA(B, [Z]);
  });

  const deleteDoc = (id: string, userId: string) =>
    pool.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [id, userId]);

  it("a. removes the Q&A that cited the deleted doc and leaves unrelated messages", async () => {
    await deleteDoc(X, A);
    expect(await messageExists(qa1.q)).toBe(false);
    expect(await messageExists(qa1.a)).toBe(false);
    expect(await messageExists(qa2.q)).toBe(true);
    expect(await messageExists(qa2.a)).toBe(true);
    expect(await messageExists(q3)).toBe(true);
    expect(await count("message_citations", "message_id = $1 AND document_id = $2", [qa2.a, Y])).toBe(1);
  });

  it("b. removes an answer that cited both X and Y when X is deleted; Y survives", async () => {
    await deleteDoc(X, A);
    expect(await messageExists(qa4.q)).toBe(false);
    expect(await messageExists(qa4.a)).toBe(false);
    expect(await count("message_citations", "message_id = $1", [qa4.a])).toBe(0); // incl. its Y citation
    expect(await count("documents", "id = $1", [Y])).toBe(1);
    expect(await count("chunks", "document_id = $1", [Y])).toBe(1);
    expect(await messageExists(qa2.a)).toBe(true);
  });

  it("c. never touches another user's messages, and cross-user citations can't exist", async () => {
    const before = await countsForUser(B);
    await deleteDoc(X, A);
    await deleteDoc(Y, A);
    expect(await countsForUser(B)).toEqual(before);
    expect(await messageExists(qa5.q)).toBe(true);
    expect(await messageExists(qa5.a)).toBe(true);

    // B's message citing A's doc, and A's message citing B's doc: both rejected by composite FKs.
    await expect(insertCitation(qa5.a, X, B, 9)).rejects.toMatchObject({ code: "23503" });
    await expect(insertCitation(qa2.a, Z, A, 9)).rejects.toMatchObject({ code: "23503" });
  });

  it("d. deleting a whole user still works with the trigger in place", async () => {
    const before = await countsForUser(B);
    await expect(pool.query("DELETE FROM users WHERE id = $1", [A])).resolves.toBeDefined();
    expect(await countsForUser(A)).toEqual({ documents: 0, chunks: 0, chat_messages: 0, message_citations: 0 });
    expect(await count("users")).toBe(1);
    expect(await countsForUser(B)).toEqual(before);
  });
});

describe("GET /health", () => {
  async function getHealth(p: pg.Pool): Promise<{ status: number; type: string | null; body: unknown }> {
    const server = createApp({ pool: p, auth: TEST_AUTH, uploadsDir: tmpdir(), ingestion: recordingIngestion(), search: fakeSearch(), generator: unusedGenerator() }).listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      return { status: res.status, type: res.headers.get("content-type"), body: await res.json() };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("returns 200 JSON when the db is up", async () => {
    const res = await getHealth(pool);
    expect(res.status).toBe(200);
    expect(res.type).toMatch(/application\/json/);
    expect(res.body).toEqual({ status: "ok", db: "ok" });
  });

  it("returns 503 JSON when the db is unreachable", async () => {
    const deadPool = createPool("postgres://ragapp:ragapp@127.0.0.1:1/ragapp_test");
    try {
      const res = await getHealth(deadPool);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: "error", db: "down" });
    } finally {
      await deadPool.end();
    }
  });
});
