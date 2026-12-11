// SLOW: loads the real bge-small model (32 MB, downloaded once into .model-cache).
// NOT part of `npm test` (the Stop hook runs that on every stop). Run with: npm run test:real
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHUNK_MAX_TOKENS, EMBEDDING_DIMS, MODEL_MAX_TOKENS } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { createUser, insertDocumentNextVersion } from "../src/db/queries.js";
import { createBgeEmbedder, loadBgeTokenizer } from "../src/embedding/bge.js";
import { ingestDocument } from "../src/ingest/ingestDocument.js";
import { tablePdf } from "./fixtures/pdfs.js";
import { makeUploadsDir, removeDir } from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

describe("SLOW real bge model", () => {
  it("returns normalized 384-dim vectors; a paraphrase is closer than an unrelated sentence", async () => {
    const embedder = createBgeEmbedder(await loadBgeTokenizer());
    const [rev, para, cat] = await embedder.embed([
      "Revenue grew 12% in Q3 2024.",
      "In the third quarter of 2024, sales increased by twelve percent.",
      "The cat sat on the warm windowsill all afternoon.",
    ]);
    for (const v of [rev, para, cat]) {
      expect(v).toHaveLength(EMBEDDING_DIMS);
      expect(Math.sqrt(dot(v ?? [], v ?? []))).toBeCloseTo(1, 4);
    }
    expect(dot(rev ?? [], para ?? [])).toBeGreaterThan(dot(rev ?? [], cat ?? []) + 0.3);
  });

  it("refuses more than 512 tokens", async () => {
    const embedder = createBgeEmbedder(await loadBgeTokenizer());
    await expect(embedder.embed(["revenue ".repeat(MODEL_MAX_TOKENS)])).rejects.toThrow(/exceeds the model limit/);
  });
});

describe("SLOW real bge model: end to end", () => {
  it("ingests the table fixture with the real embedder -> ready, table chunk stored, vectors normalized", async () => {
    assertIsTestDatabase(TEST_DATABASE_URL);
    const pool = createPool(TEST_DATABASE_URL);
    const uploadsDir = await makeUploadsDir();
    try {
      await runMigrations(pool);
      await pool.query("TRUNCATE users CASCADE");
      const user = await createUser(pool, "real@ingest.test", "not-a-real-hash");
      if (!user) throw new Error("user not created");
      const id = randomUUID();
      const rel = `${user.id}/${id}.pdf`;
      await mkdir(path.join(uploadsDir, user.id), { recursive: true });
      await writeFile(path.join(uploadsDir, rel), await tablePdf());
      await insertDocumentNextVersion(pool, { id, userId: user.id, filename: "real.pdf", storagePath: rel, sizeBytes: 1 });

      const tokenizer = await loadBgeTokenizer();
      const outcome = await ingestDocument(
        { pool, uploadsDir, loadModels: async () => ({ tokenizer, embedder: createBgeEmbedder(tokenizer) }) },
        { documentId: id, userId: user.id },
      );
      expect(outcome).toMatchObject({ status: "ready", pages: 2 });
      const { rows } = await pool.query<{ kind: string; token_count: number; norm: number }>(
        `SELECT kind, token_count, sqrt((SELECT sum(x * x) FROM unnest(embedding::real[]) AS x)) AS norm
         FROM chunks WHERE document_id = $1 AND user_id = $2`,
        [id, user.id],
      );
      expect(rows.some((r) => r.kind === "table")).toBe(true);
      for (const r of rows) {
        expect(r.token_count).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
        expect(r.norm).toBeCloseTo(1, 3);
      }
    } finally {
      await pool.query("TRUNCATE users CASCADE");
      await pool.end();
      await removeDir(uploadsDir);
    }
  });
});
