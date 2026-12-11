// Seed documents + chunks through the real ingestion queries (insert 'processing' -> chunks -> swap / error).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { createUser, insertChunks, insertDocumentNextVersion, markDocumentError, swapInReadyVersion } from "../src/db/queries.js";
import { INGEST_REASONS } from "../src/ingest/errors.js";
import { fakeVector } from "./fakeEmbedder.js";

export interface SeedChunk {
  content: string;
  embedding?: number[];
  kind?: "text" | "table";
  page?: number;
}

let userCounter = 0;
export async function seedUser(pool: pg.Pool, tag = "seed"): Promise<string> {
  const user = await createUser(pool, `${tag}${++userCounter}@seed.test`, "not-a-real-hash");
  if (!user) throw new Error("user not created");
  return user.id;
}

/** A document whose chunks get the fake embedder's vectors unless given. 'ready' supersedes an older ready version. */
export async function seedDoc(
  pool: pg.Pool,
  userId: string,
  filename: string,
  chunks: SeedChunk[],
  status: "ready" | "processing" | "error" = "ready",
): Promise<{ docId: string; version: number }> {
  const docId = randomUUID();
  const doc = await insertDocumentNextVersion(pool, { id: docId, userId, filename, storagePath: `${userId}/${docId}.pdf`, sizeBytes: 1 });
  await insertChunks(
    pool,
    userId,
    docId,
    chunks.map((c, i) => ({
      chunkIndex: i,
      pageNumber: c.page ?? 1,
      kind: c.kind ?? "text",
      content: c.content,
      tokenCount: 1,
      embedding: c.embedding ?? fakeVector(c.content),
    })),
  );
  if (status === "ready") {
    const swap = await swapInReadyVersion(pool, userId, docId, chunks.length);
    if (!swap.swapped) throw new Error("seedDoc: swap failed");
  }
  if (status === "error" && !(await markDocumentError(pool, userId, docId, INGEST_REASONS.unreadable))) {
    throw new Error("seedDoc: markDocumentError failed");
  }
  return { docId, version: doc.version };
}
