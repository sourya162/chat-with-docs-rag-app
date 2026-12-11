// Retrieval: searchChunks (vector + keyword, RRF) against ragapp_test, then the debug GET /search route.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_DIMS, MAX_QUERY_CHARS, SEARCH_CANDIDATES, SEARCH_TOP_K } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import {
  SEARCH_SQL,
  createUser,
  deleteDocument,
  insertChunks,
  insertDocumentNextVersion,
  markDocumentError,
  searchChunks,
  swapInReadyVersion,
} from "../src/db/queries.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import { INGEST_REASONS } from "../src/ingest/errors.js";
import type { SearchResult } from "../src/retrieval/rrf.js";
import { createFakeEmbedder, fakeVector } from "./fakeEmbedder.js";
import { TEST_AUTH, type TestApp, recordingIngestion, request, startTestApp, unusedGenerator } from "./helpers.js";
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

// ---------- helpers ----------

let userCounter = 0;
async function newUser(): Promise<string> {
  const user = await createUser(pool, `s${++userCounter}@search.test`, "not-a-real-hash");
  if (!user) throw new Error("user not created");
  return user.id;
}

function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
}

/** A unit vector close to `base` (cosine ~ 1 - eps^2/2), deterministic per seed. */
function near(base: number[], seed: string, eps: number): number[] {
  const noise = fakeVector(seed);
  return normalize(base.map((x, i) => x + eps * (noise[i] ?? 0)));
}

interface SeedChunk {
  content: string;
  embedding?: number[];
  kind?: "text" | "table";
  page?: number;
}

/**
 * A document with chunks through the real ingestion queries: insert (processing) -> chunks ->
 * then 'ready' via swapInReadyVersion (which supersedes an older ready version), 'error', or left 'processing'.
 */
async function seedDoc(
  userId: string,
  filename: string,
  chunks: SeedChunk[],
  status: "ready" | "processing" | "error" = "ready",
): Promise<{ docId: string; chunkIds: string[] }> {
  const docId = randomUUID();
  await insertDocumentNextVersion(pool, { id: docId, userId, filename, storagePath: `${userId}/${docId}.pdf`, sizeBytes: 1 });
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
  if (status === "ready") expect(await swapInReadyVersion(pool, userId, docId, 1)).toMatchObject({ swapped: true });
  if (status === "error") expect(await markDocumentError(pool, userId, docId, INGEST_REASONS.unreadable)).toBe(true);
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id::text AS id FROM chunks WHERE document_id = $1 AND user_id = $2 ORDER BY chunk_index",
    [docId, userId],
  );
  return { docId, chunkIds: rows.map((r) => r.id) };
}

const ids = (results: SearchResult[]): string[] => results.map((r) => r.id).sort();
const search = (db: pg.Pool, userId: string, text: string, embedding: number[] = fakeVector(text), k = SEARCH_CANDIDATES) =>
  searchChunks(db, userId, text, embedding, k);

/**
 * One fresh connection that must take the hnsw index path (where iterative_scan matters). For a user
 * with few rows the planner rightly prefers chunks_user_id_idx + an exact sort, so seq scans AND
 * explicit sorts are disabled: the only way left to produce ORDER BY distance is the hnsw scan.
 */
function indexOnlyPool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1, options: "-c enable_seqscan=off -c enable_sort=off" });
}

/** null until pgvector is loaded in that session (the GUC doesn't exist before). */
async function showIterativeScan(db: pg.Pool): Promise<string | null> {
  const { rows } = await db.query<{ v: string | null }>("SELECT current_setting('hnsw.iterative_scan', true) AS v");
  return rows[0]?.v ?? null;
}

// ---------- user isolation + the iterative_scan case ----------

describe("searchChunks: user isolation", () => {
  const QUERY = "quarterly revenue northern region";
  const q = fakeVector(QUERY);
  // A's 3 chunks point the opposite way from the query; B's 200 sit right next to it.
  const away = q.map((x) => -x);

  async function seedAB(): Promise<{ a: string; b: string; aIds: string[]; bIds: string[]; bBest: string }> {
    const a = await newUser();
    const b = await newUser();
    const aDoc = await seedDoc(a, "a.pdf", [0, 1, 2].map((i) => ({ content: `alpha notes ${i}`, embedding: near(away, `a${i}`, 0.3) })));
    const bDoc = await seedDoc(
      b,
      "b.pdf",
      Array.from({ length: 200 }, (_, i) => ({
        // every B chunk also matches the query's words, so the keyword search would leak too
        content: i === 0 ? QUERY : `B secret ${QUERY} row ${i}`,
        embedding: i === 0 ? q : near(q, `b${i}`, 0.05),
      })),
    );
    await pool.query("ANALYZE chunks");
    return { a, b, aIds: aDoc.chunkIds, bIds: bDoc.chunkIds, bBest: bDoc.chunkIds[0] ?? "" };
  }

  it("A gets exactly its own 3 chunks although B's 200 are all closer and B has the exact match", async () => {
    const { a, b, aIds, bIds, bBest } = await seedAB();
    const resultsA = await search(pool, a, QUERY, q);
    expect(ids(resultsA)).toEqual([...aIds].sort());
    expect(resultsA.some((r) => bIds.includes(r.id))).toBe(false);
    // sanity: B's exact chunk really is the best match for B
    const resultsB = await search(pool, b, QUERY, q, SEARCH_TOP_K);
    expect(resultsB[0]).toMatchObject({ id: bBest, vectorRank: 1 });
    expect(resultsB[0]?.vectorSimilarity).toBeCloseTo(1, 5);
  });

  it("same on the hnsw index path (seqscan off): iterative_scan keeps scanning past B's rows", async () => {
    const { a, bIds, aIds } = await seedAB();
    const idx = indexOnlyPool();
    try {
      const plan = await idx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${SEARCH_SQL.vector}`, [a, `[${q.join(",")}]`, SEARCH_CANDIDATES]);
      const usesHnsw = plan.rows.some((r) => r["QUERY PLAN"].includes("Index Scan using chunks_embedding_hnsw"));
      expect(usesHnsw).toBe(true);
      const resultsA = await search(idx, a, QUERY, q);
      expect(ids(resultsA)).toEqual([...aIds].sort());
      expect(resultsA.some((r) => bIds.includes(r.id))).toBe(false);
      expect(resultsA.every((r) => r.vectorRank !== null)).toBe(true);
    } finally {
      await idx.end();
    }
  });

  it("keyword search alone never returns another user's chunk", async () => {
    const { a, bIds } = await seedAB();
    // A's embedding is irrelevant here: the text matches 200 of B's chunks and none of A's
    const resultsA = await search(pool, a, QUERY, q);
    expect(resultsA.every((r) => r.keywordRank === null)).toBe(true);
    expect(resultsA.some((r) => bIds.includes(r.id))).toBe(false);
  });

  it("SET LOCAL never leaks onto the pooled connection, after success or after an error mid-transaction", async () => {
    const { a } = await seedAB();
    const one = indexOnlyPool();
    try {
      expect(await showIterativeScan(one)).not.toBe("relaxed_order");
      await search(one, a, QUERY, q);
      expect(await showIterativeScan(one)).toBe("off");
      // a non-uuid user id fails INSIDE the transaction (22P02), after the SET LOCAL
      await expect(search(one, "not-a-uuid", QUERY, q)).rejects.toThrow();
      expect(await showIterativeScan(one)).toBe("off");
      const again = await search(one, a, QUERY, q);
      expect(again).toHaveLength(3);
    } finally {
      await one.end();
    }
  });
});

// ---------- only ready, current versions are searchable ----------

describe("searchChunks: only ready documents", () => {
  it("processing and error documents' chunks are never returned (vector or keyword)", async () => {
    const u = await newUser();
    const ready = await seedDoc(u, "ready.pdf", [{ content: "apple orchard harvest report" }]);
    const processing = await seedDoc(u, "p.pdf", [{ content: "apple orchard secret processing" }], "processing");
    const errored = await seedDoc(u, "e.pdf", [{ content: "apple orchard secret error" }], "error");
    // the query vector IS the processing chunk's vector, and the words match all three
    for (const embedding of [fakeVector("apple orchard secret processing"), fakeVector("apple orchard secret error")]) {
      const results = await search(pool, u, "apple orchard secret", embedding);
      expect(ids(results)).toEqual(ready.chunkIds);
    }
    expect(processing.chunkIds).toHaveLength(1);
    expect(errored.chunkIds).toHaveLength(1);
  });

  it("re-upload: while v2 processes only v1 is searchable; after the swap only v2", async () => {
    const u = await newUser();
    const v1 = await seedDoc(u, "plan.pdf", [{ content: "budget plan version one alpha" }]);
    const v2 = await seedDoc(u, "plan.pdf", [{ content: "budget plan version two beta" }], "processing");
    const before = await search(pool, u, "budget plan version", fakeVector("budget plan version two beta"));
    expect(ids(before)).toEqual(v1.chunkIds);
    expect(before[0]).toMatchObject({ documentId: v1.docId, version: 1, filename: "plan.pdf" });

    expect(await swapInReadyVersion(pool, u, v2.docId, 1)).toMatchObject({ swapped: true });
    const after = await search(pool, u, "budget plan version alpha", fakeVector("budget plan version one alpha"));
    expect(ids(after)).toEqual(v2.chunkIds);
    expect(after[0]).toMatchObject({ documentId: v2.docId, version: 2 });
    expect(after.some((r) => v1.chunkIds.includes(r.id))).toBe(false);
  });

  it("after delete the chunks are gone and nothing is returned", async () => {
    const u = await newUser();
    const doc = await seedDoc(u, "gone.pdf", [{ content: "delete me entirely" }, { content: "second chunk" }]);
    expect(await search(pool, u, "delete me entirely")).toHaveLength(2);
    expect(await deleteDocument(pool, u, doc.docId)).toBe(true);
    expect(await search(pool, u, "delete me entirely")).toEqual([]);
    const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM chunks WHERE document_id = $1", [doc.docId]);
    expect(rows[0]?.n).toBe("0");
  });

  it("covers all of the user's ready documents, not just one", async () => {
    const u = await newUser();
    const d1 = await seedDoc(u, "one.pdf", [{ content: "glacier melt data" }]);
    const d2 = await seedDoc(u, "two.pdf", [{ content: "glacier survey notes" }]);
    const results = await search(pool, u, "glacier");
    expect(new Set(results.map((r) => r.documentId))).toEqual(new Set([d1.docId, d2.docId]));
    expect(results.every((r) => r.keywordRank !== null)).toBe(true);
  });
});

// ---------- keyword search ----------

describe("searchChunks: keyword search", () => {
  const TABLE = "| Region | Revenue |\n| --- | --- |\n| Northern | 4,217,350 |\n| Southern | 3,100,200 |";

  it("finds a specific number in a table chunk by keyword (rank 1), decoys get no keyword rank", async () => {
    const u = await newUser();
    const doc = await seedDoc(u, "t.pdf", [
      { content: "Revenue overview for all regions in 2023.", page: 1 },
      { content: TABLE, kind: "table", page: 2 },
      { content: "| Region | Revenue |\n| --- | --- |\n| Eastern | 4,100,000 |", kind: "table", page: 3 },
    ]);
    // the query vector is unrelated to every chunk: only the keyword search can single the table out
    const results = await search(pool, u, "4,217,350", fakeVector("something else entirely"));
    const table = results.find((r) => r.id === doc.chunkIds[1]);
    expect(table).toMatchObject({ keywordRank: 1, kind: "table", page: 2, content: TABLE });
    expect(table?.keywordScore).toBeGreaterThan(0);
    expect(results.filter((r) => r.keywordRank !== null)).toHaveLength(1);
  });

  it("OR semantics: a natural question matches chunks with only some of its words; more words rank higher", async () => {
    const u = await newUser();
    const doc = await seedDoc(u, "q.pdf", [
      { content: "Total revenue for the Northern region was strong." },
      { content: "The 2023 annual report." },
      { content: "Zebra migration patterns." },
    ]);
    const results = await search(pool, u, "What was the total revenue in 2023 for the Northern region?", fakeVector("unrelated"));
    const rank = (i: number): number | null | undefined => results.find((r) => r.id === doc.chunkIds[i])?.keywordRank;
    expect(rank(0)).toBe(1);
    expect(rank(1)).toBe(2);
    expect(rank(2)).toBeNull();
  });

  it("a leading -word is not a NOT (that would match everything once OR'd)", async () => {
    const u = await newUser();
    const doc = await seedDoc(u, "n.pdf", [{ content: "revenue table" }, { content: "east coast notes" }, { content: "zebra" }]);
    const results = await search(pool, u, "revenue -east", fakeVector("unrelated"));
    const rank = (i: number): number | null | undefined => results.find((r) => r.id === doc.chunkIds[i])?.keywordRank;
    expect(rank(0)).not.toBeNull();
    expect(rank(1)).not.toBeNull();
    expect(rank(2)).toBeNull();
  });

  it("stop words, punctuation and SQL/tsquery syntax never error and never match by keyword", async () => {
    const u = await newUser();
    await seedDoc(u, "s.pdf", [{ content: "the of and" }, { content: "drop table chunks" }]);
    for (const text of ["the of and", "?!?", "-", "  ", "'; DROP TABLE chunks; --", "a & | ! ( <-> ) :* 'x'", "\"unclosed", "\\'\\\\"]) {
      const results = await search(pool, u, text, fakeVector("unrelated"));
      expect(results).toHaveLength(2); // vector search still returns the user's chunks
      if (text !== "'; DROP TABLE chunks; --") expect(results.every((r) => r.keywordRank === null)).toBe(true);
    }
    const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM chunks WHERE user_id = $1", [u]);
    expect(rows[0]?.n).toBe("2");
  });
});

// ---------- result shape + argument checks ----------

describe("searchChunks: results and arguments", () => {
  it("returns at most k results, every field present, best score first", async () => {
    const u = await newUser();
    await seedDoc(u, "many.pdf", Array.from({ length: 20 }, (_, i) => ({ content: `report section ${i}`, page: i + 1 })));
    const results = await search(pool, u, "report section 3", fakeVector("report section 3"), SEARCH_TOP_K);
    expect(results).toHaveLength(SEARCH_TOP_K);
    for (const r of results) {
      expect(Object.keys(r).sort()).toEqual(
        ["content", "documentId", "filename", "id", "keywordRank", "keywordScore", "kind", "page", "score", "vectorRank", "vectorSimilarity", "version"].sort(),
      );
      expect(typeof r.id).toBe("string");
      expect(typeof r.score).toBe("number");
    }
    const scores = results.map((r) => r.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(results[0]).toMatchObject({ content: "report section 3", vectorRank: 1, keywordRank: 1, page: 4 });
    expect(results[0]?.vectorSimilarity).toBeCloseTo(1, 5);
  });

  it("a user with no documents gets []", async () => {
    expect(await search(pool, await newUser(), "anything")).toEqual([]);
  });

  it("refuses a malformed embedding or k before touching the db", async () => {
    const u = await newUser();
    await expect(searchChunks(pool, u, "x", [0.1, 0.2], 8)).rejects.toThrow(/384 finite numbers/);
    const nan = Array.from({ length: EMBEDDING_DIMS }, () => Number.NaN);
    await expect(searchChunks(pool, u, "x", nan, 8)).rejects.toThrow(/finite/);
    for (const k of [0, SEARCH_CANDIDATES + 1, 2.5]) {
      await expect(searchChunks(pool, u, "x", fakeVector("x"), k)).rejects.toThrow(/k must be/);
    }
  });
});

// ---------- GET /search (debug endpoint) ----------

describe("GET /search", () => {
  let app: TestApp;
  let embedder = createFakeEmbedder();
  let modelFails = false;
  const consoleSpies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m));

  beforeEach(async () => {
    embedder = createFakeEmbedder();
    modelFails = false;
    for (const spy of consoleSpies) spy.mockClear();
    app = await startTestApp({
      pool,
      auth: TEST_AUTH,
      uploadsDir: "/nonexistent-uploads-dir",
      ingestion: recordingIngestion(),
      search: {
        loadModels: async () => {
          if (modelFails) throw new Error("model download failed at /secret/cache/path");
          return { tokenizer: await loadBgeTokenizer(), embedder };
        },
      },
      generator: unusedGenerator(),
    });
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(() => {
    for (const spy of consoleSpies) spy.mockRestore();
  });

  let httpUser = 0;
  async function login(): Promise<{ id: string; token: string }> {
    const email = `h${++httpUser}@search.test`;
    const password = "password-123";
    const reg = await request(`${app.url}/auth/register`, { json: { email, password } });
    const res = await request(`${app.url}/auth/login`, { json: { email, password } });
    return { id: (reg.body as { id: string }).id, token: (res.body as { token: string }).token };
  }

  const get = (q: string | null, token?: string, extra = "") =>
    request(`${app.url}/search${q === null ? "" : `?q=${encodeURIComponent(q)}`}${extra}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  function loggedText(): string {
    return consoleSpies.flatMap((s) => s.mock.calls.flat()).map(String).join("\n");
  }

  it("returns the caller's chunks with scores; embeds the query via embedQuery; logs neither query nor content", async () => {
    const user = await login();
    const SECRET = "CONFIDENTIAL-chunk-text-never-logged";
    await seedDoc(user.id, "doc.pdf", [{ content: `${SECRET} northern revenue` }]);
    const QUESTION = "PRIVATE-question northern revenue";
    const res = await get(QUESTION, user.token);
    expect(res.status).toBe(200);
    const { results } = res.body as { results: SearchResult[] };
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ filename: "doc.pdf", page: 1, kind: "text", content: `${SECRET} northern revenue`, keywordRank: 1, vectorRank: 1 });
    expect(embedder.queries).toEqual([QUESTION]);
    expect(embedder.calls).toBe(0); // documents path (embed) not used for queries
    const logs = loggedText();
    expect(logs).not.toContain("PRIVATE-question");
    expect(logs).not.toContain(SECRET);
  });

  it("never returns another user's chunks over HTTP", async () => {
    const a = await login();
    const b = await login();
    await seedDoc(b.id, "b.pdf", [{ content: "b private payroll table" }]);
    const res = await get("b private payroll table", a.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [] });
  });

  it(`${MAX_QUERY_CHARS} characters is fine, ${MAX_QUERY_CHARS + 1} is 400 (code points, input not echoed)`, async () => {
    const { token } = await login();
    expect((await get("é".repeat(MAX_QUERY_CHARS), token)).status).toBe(200);
    expect((await get("😀".repeat(MAX_QUERY_CHARS), token)).status).toBe(200); // 1000 UTF-16 units, 500 code points
    const tooLong = await get("x".repeat(MAX_QUERY_CHARS) + "Z", token);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toEqual({ error: `q must be at most ${MAX_QUERY_CHARS} characters` });
    expect(embedder.queries).toHaveLength(2);
  });

  it("a query within 500 characters but over the model's 512 tokens is 400 'q is too long', never a 500", async () => {
    const { token } = await login();
    // 500 code points, 760 tokens with the prefix (a combining mark is 2 tokens, '.' is 1)
    const dense = "\u09cb.".repeat(250);
    expect([...dense]).toHaveLength(MAX_QUERY_CHARS);
    const res = await get(dense, token);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "q is too long" });
    expect(embedder.queries).toEqual([]); // refused before embedding
    // 500 CJK characters = 510 tokens with the prefix: still fits
    expect((await get("\u6f22".repeat(MAX_QUERY_CHARS), token)).status).toBe(200);
    expect(loggedText()).not.toContain("\u09cb");
  });

  it("missing, empty, whitespace-only or repeated q is 400; stop words and punctuation are 200", async () => {
    const { token } = await login();
    for (const res of [await get(null, token), await get("", token), await get("   ", token), await get("a", token, "&q=b")]) {
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "q is required" });
    }
    for (const q of ["the of and", "?!?", "'; DROP TABLE chunks; --"]) {
      const res = await get(q, token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ results: [] });
    }
  });

  it("no token (or a bad one) is 401 and nothing is embedded", async () => {
    for (const res of [await get("revenue"), await get("revenue", "not.a.jwt")]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "unauthorized" });
    }
    expect(embedder.queries).toEqual([]);
  });

  it("model that can't load -> 503 with a fixed message; the log has the error name only", async () => {
    const { token } = await login();
    modelFails = true;
    const res = await get("revenue", token);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "search is temporarily unavailable" });
    expect(loggedText()).not.toContain("/secret/cache/path");
  });
});
