// saveExchange + listChatHistory against ragapp_test: user scoping, ordering, and the delete races.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { type ChatCitation, deleteDocument, listChatHistory, saveExchange } from "../src/db/queries.js";
import { seedDoc, seedUser } from "./seed.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);

beforeAll(async () => {
  await runMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
});
afterAll(async () => {
  await pool.query("TRUNCATE users CASCADE");
  await pool.end();
});

function citation(documentId: string, n: number, version = 1): ChatCitation {
  return { n, documentId, filename: "a.pdf", version, page: n, snippet: `snippet ${n}` };
}

const countRows = async (sql: string, params: unknown[]): Promise<number> =>
  Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]?.n);

describe("saveExchange + listChatHistory", () => {
  it("round-trips a found and a not-found exchange, newest last, citations joined with filename + version", async () => {
    const a = await seedUser(pool);
    const { docId } = await seedDoc(pool, a, "a.pdf", [{ content: "x" }]);
    expect(await saveExchange(pool, a, { question: "q1", answer: "ans [2] and [1]", citations: [citation(docId, 2), citation(docId, 1)] })).toEqual({ saved: true });
    expect(await saveExchange(pool, a, { question: "q2", answer: "not found", citations: [] })).toEqual({ saved: true });

    const history = await listChatHistory(pool, a, 100);
    expect(history.map((h) => [h.question, h.answer, h.found])).toEqual([
      ["q1", "ans [2] and [1]", true],
      ["q2", "not found", false],
    ]);
    expect(history[0]?.citations).toEqual([citation(docId, 1), citation(docId, 2)]);
    expect(history[1]?.citations).toEqual([]);
  });

  it("returns only the caller's exchanges", async () => {
    const a = await seedUser(pool);
    const b = await seedUser(pool);
    const docB = (await seedDoc(pool, b, "b.pdf", [{ content: "x" }])).docId;
    await saveExchange(pool, a, { question: "A asks", answer: "nf", citations: [] });
    await saveExchange(pool, b, { question: "B asks", answer: "B [1]", citations: [citation(docB, 1)] });
    expect((await listChatHistory(pool, a, 100)).map((h) => h.question)).toEqual(["A asks"]);
    expect((await listChatHistory(pool, b, 100)).map((h) => h.question)).toEqual(["B asks"]);
  });

  it("limit keeps the newest exchanges, still ordered oldest first", async () => {
    const a = await seedUser(pool);
    for (const q of ["1", "2", "3"]) await saveExchange(pool, a, { question: q, answer: "nf", citations: [] });
    expect((await listChatHistory(pool, a, 2)).map((h) => h.question)).toEqual(["2", "3"]);
  });

  it("a citation of another user's document is refused and nothing is saved", async () => {
    const a = await seedUser(pool);
    const b = await seedUser(pool);
    const docB = (await seedDoc(pool, b, "b.pdf", [{ content: "x" }])).docId;
    expect(await saveExchange(pool, a, { question: "q", answer: "a [1]", citations: [citation(docB, 1)] })).toEqual({ saved: false, reason: "cited_document_gone" });
    expect(await countRows("chat_messages WHERE user_id = $1", [a])).toBe(0);
  });

  it("a document deleted before the save: nothing is saved", async () => {
    const a = await seedUser(pool);
    const { docId } = await seedDoc(pool, a, "a.pdf", [{ content: "x" }]);
    expect(await deleteDocument(pool, a, docId)).toBe(true);
    expect(await saveExchange(pool, a, { question: "q", answer: "a [1]", citations: [citation(docId, 1)] })).toEqual({ saved: false, reason: "cited_document_gone" });
    expect(await countRows("chat_messages WHERE user_id = $1", [a])).toBe(0);
  });

  it("a delete that starts while a save is uncommitted waits for it, then its trigger removes that Q&A", async () => {
    const a = await seedUser(pool);
    const { docId } = await seedDoc(pool, a, "a.pdf", [{ content: "x" }]);
    // Same statements as saveExchange, held open on one connection.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const q = await client.query<{ id: string }>(`INSERT INTO chat_messages (user_id, role, content) VALUES ($1, 'user', 'q') RETURNING id`, [a]);
      const ans = await client.query<{ id: string }>(
        `INSERT INTO chat_messages (user_id, role, content, question_id) VALUES ($1, 'assistant', 'a [1]', $2) RETURNING id`,
        [a, q.rows[0]?.id],
      );
      await client.query(
        `INSERT INTO message_citations (message_id, user_id, document_id, page_number, quote, source_number) VALUES ($1, $2, $3, 1, 's', 1)`,
        [ans.rows[0]?.id, a, docId],
      );

      const deleting = deleteDocument(pool, a, docId);
      // Wait (by condition, not by time) until the DELETE is blocked on our row lock.
      for (;;) {
        const waiting = await countRows(
          "pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'DELETE FROM documents%'",
          [],
        );
        if (waiting > 0) break;
        await new Promise((r) => setImmediate(r));
      }
      await client.query("COMMIT");
      expect(await deleting).toBe(true);
    } finally {
      client.release();
    }
    expect(await countRows("chat_messages WHERE user_id = $1", [a])).toBe(0);
    expect(await countRows("message_citations WHERE user_id = $1", [a])).toBe(0);
  });
});
