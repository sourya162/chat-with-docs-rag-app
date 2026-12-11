// SLOW: real bge-small model. NOT part of `npm test`. Run with: npm run test:real
// Retrieval quality: natural-language questions with little word overlap must rank the right chunk top 2.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isConfident } from "../src/chat/confidence.js";
import { SEARCH_TOP_K } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { createUser, insertChunks, insertDocumentNextVersion, searchChunks, swapInReadyVersion } from "../src/db/queries.js";
import { createBgeEmbedder, loadBgeTokenizer } from "../src/embedding/bge.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

const CHUNKS = [
  "The company's revenue increased by 12% in the third quarter, driven by strong sales in Europe.",
  "Employees are entitled to 25 days of paid vacation per year, plus public holidays.",
  "The new office building in Berlin will open in March and has space for 400 staff.",
  "Our data retention policy requires deleting customer records after seven years.",
  "The server outage on Tuesday was caused by an expired TLS certificate.",
];

// Must NOT pass the step-6 confidence gate (no LLM call). Top similarity was <= 0.493 in the spike.
const OFF_TOPIC = ["What is the capital of Peru?", "How do I bake sourdough bread?", "Who won the 1998 World Cup?", "Explain photosynthesis"];

const QUESTIONS: Array<[question: string, expected: number]> = [
  ["How much time off do workers get annually?", 1],
  ["Why did the website go down?", 4],
  ["How long do we keep client data before removing it?", 3],
];

describe("SLOW real bge model: retrieval quality", () => {
  it("each question ranks its chunk in the top 2 of the fused results", async () => {
    assertIsTestDatabase(TEST_DATABASE_URL);
    const pool = createPool(TEST_DATABASE_URL);
    try {
      await runMigrations(pool);
      await pool.query("TRUNCATE users CASCADE");
      const user = await createUser(pool, "real@search.test", "not-a-real-hash");
      if (!user) throw new Error("user not created");
      const embedder = createBgeEmbedder(await loadBgeTokenizer());

      const docId = randomUUID();
      await insertDocumentNextVersion(pool, { id: docId, userId: user.id, filename: "handbook.pdf", storagePath: `${user.id}/${docId}.pdf`, sizeBytes: 1 });
      const vectors = await embedder.embed(CHUNKS); // documents: no query prefix
      await insertChunks(
        pool,
        user.id,
        docId,
        CHUNKS.map((content, i) => ({ chunkIndex: i, pageNumber: i + 1, kind: "text", content, tokenCount: 1, embedding: vectors[i] ?? [] })),
      );
      await swapInReadyVersion(pool, user.id, docId, CHUNKS.length);

      for (const [question, expected] of QUESTIONS) {
        const results = await searchChunks(pool, user.id, question, await embedder.embedQuery(question), SEARCH_TOP_K);
        const top2 = results.slice(0, 2).map((r) => r.content);
        expect(top2, question).toContain(CHUNKS[expected]);
        // honest scores: the right chunk was found by the vector search with a real similarity
        const hit = results.find((r) => r.content === CHUNKS[expected]);
        expect(hit?.vectorSimilarity, question).toBeGreaterThan(0.5);
        // and confident enough to ask the model
        expect(isConfident(results), question).toBe(true);
      }
      for (const question of OFF_TOPIC) {
        const results = await searchChunks(pool, user.id, question, await embedder.embedQuery(question), SEARCH_TOP_K);
        expect(isConfident(results), question).toBe(false);
      }
    } finally {
      await pool.query("TRUNCATE users CASCADE");
      await pool.end();
    }
  });
});
