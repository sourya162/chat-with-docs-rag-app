// Ingestion end to end: HTTP upload -> real queue -> pdfjs -> chunker (REAL bge tokenizer) -> FAKE embedder -> ragapp_test.
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CHUNK_MAX_TOKENS, EMBEDDING_DIMS } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { deleteChunksForDocument, getDocumentForIngestion, insertChunks, insertDocumentNextVersion, markDocumentError, recoverInterruptedDocuments, swapInReadyVersion } from "../src/db/queries.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import type { Embedder, Tokenizer } from "../src/embedding/types.js";
import { createIngestionQueue } from "../src/ingest/createIngestion.js";
import { INGEST_REASONS } from "../src/ingest/errors.js";
import { type IngestDeps, ingestDocument } from "../src/ingest/ingestDocument.js";
import { markdownHeader, markdownRow, tableToMarkdown } from "../src/ingest/markdown.js";
import { type IngestJob, IngestionQueue } from "../src/ingest/queue.js";
import { createFakeEmbedder, fakeVector } from "./fakeEmbedder.js";
import {
  BIG_TABLE_HEADER,
  KEYED_CAPTION,
  KEYED_HEADER,
  brokenPageTreePdf,
  keyedTablePdf,
  TABLE_HEADER,
  TABLE_ROWS,
  bigTablePdf,
  bigTableRows,
  corruptPdf,
  encryptedPdf,
  manyPagesPdf,
  multiPagePdf,
  scannedPdf,
  scatteredCharsPdf,
  tablePdf,
} from "./fixtures/pdfs.js";
import { TEST_AUTH, type TestApp, listFiles, makeUploadsDir, multipart, removeDir, request, startTestApp, fakeSearch, unusedGenerator } from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);
const consoleSpies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m));

let tokenizer: Tokenizer;
let embedder: Embedder;
let modelsFail = false;
let uploadsDir: string;
let queue: IngestionQueue;
let app: TestApp;

function ingestDeps(): IngestDeps {
  return {
    pool,
    uploadsDir,
    loadModels: async () => {
      if (modelsFail) throw new Error("model download failed");
      return { tokenizer, embedder };
    },
  };
}

beforeAll(async () => {
  await runMigrations(pool);
  tokenizer = await loadBgeTokenizer();
  uploadsDir = await makeUploadsDir();
  queue = createIngestionQueue(ingestDeps());
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion: queue, search: fakeSearch(), generator: unusedGenerator() });
});

beforeEach(async () => {
  await app.close();
  await queue.whenIdle();
  await pool.query("TRUNCATE users CASCADE");
  await removeDir(uploadsDir);
  uploadsDir = await makeUploadsDir();
  embedder = createFakeEmbedder();
  modelsFail = false;
  queue = createIngestionQueue(ingestDeps());
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion: queue, search: fakeSearch(), generator: unusedGenerator() });
  for (const spy of consoleSpies) spy.mockClear();
});

afterAll(async () => {
  await app.close();
  await queue.whenIdle();
  await pool.end();
  await removeDir(uploadsDir);
});

// ---------- helpers ----------
let userCounter = 0;
async function createUser(): Promise<{ id: string; token: string }> {
  const email = `u${++userCounter}@ingest.test`;
  const password = "password-123";
  const reg = await request(`${app.url}/auth/register`, { json: { email, password } });
  const login = await request(`${app.url}/auth/login`, { json: { email, password } });
  return { id: (reg.body as { id: string }).id, token: (login.body as { token: string }).token };
}

async function upload(token: string, data: Buffer, filename: string): Promise<string> {
  const { body, contentType } = multipart([{ name: "file", filename, contentType: "application/pdf", data }]);
  const res = await fetch(`${app.url}/documents/upload`, {
    method: "POST",
    headers: { "content-type": contentType, authorization: `Bearer ${token}` },
    body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

interface DocState {
  status: string;
  error_message: string | null;
  page_count: number | null;
}
async function docState(id: string): Promise<DocState | null> {
  const { rows } = await pool.query<DocState>("SELECT status, error_message, page_count FROM documents WHERE id = $1", [id]);
  return rows[0] ?? null;
}

interface ChunkDbRow {
  user_id: string;
  chunk_index: number;
  page_number: number;
  kind: string;
  content: string;
  token_count: number;
  dims: number;
}
async function chunksOf(documentId: string): Promise<ChunkDbRow[]> {
  const { rows } = await pool.query<ChunkDbRow>(
    `SELECT user_id, chunk_index, page_number, kind, content, token_count, vector_dims(embedding) AS dims
     FROM chunks WHERE document_id = $1 ORDER BY chunk_index`,
    [documentId],
  );
  return rows;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** A 'processing' row with its file on disk, without going through the queue (to drive jobs by hand). */
async function processingDoc(userId: string, filename: string, pdf: Buffer): Promise<string> {
  const id = randomUUID();
  const rel = `${userId}/${id}.pdf`;
  await mkdir(path.join(uploadsDir, userId), { recursive: true });
  await writeFile(path.join(uploadsDir, rel), pdf);
  await insertDocumentNextVersion(pool, { id, userId, filename, storagePath: rel, sizeBytes: pdf.length });
  return id;
}

async function readyIds(userId: string, filename: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM documents WHERE user_id = $1 AND filename = $2 AND status = 'ready'",
    [userId, filename],
  );
  return rows.map((r) => r.id);
}

// ---------- tests ----------

describe("ingestion: success", () => {
  it("table PDF -> ready; table kept whole as markdown; page numbers, token limits, user_id, 384-dim vectors", async () => {
    const user = await createUser();
    const id = await upload(user.token, await tablePdf(), "regions.pdf");
    expect((await docState(id))?.status).toBe("processing"); // the 201 came before the work
    await queue.whenIdle();

    expect(await docState(id)).toEqual({ status: "ready", error_message: null, page_count: 2 });
    const chunks = await chunksOf(id);
    expect(chunks.map((c) => c.chunk_index)).toEqual(chunks.map((_, i) => i));
    for (const c of chunks) {
      expect(c.user_id).toBe(user.id);
      expect(c.token_count).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.token_count).toBe(tokenizer.countTokens(c.content));
      expect(c.dims).toBe(EMBEDDING_DIMS);
    }
    const tables = chunks.filter((c) => c.kind === "table");
    expect(tables).toHaveLength(1);
    expect(tables[0]?.content).toBe(tableToMarkdown(TABLE_HEADER, TABLE_ROWS));
    expect(tables[0]?.page_number).toBe(1);
    // every row's cells together in that one chunk
    for (const row of TABLE_ROWS) expect(tables[0]?.content.split("\n")).toContain(markdownRow(row));

    const page1Text = chunks.filter((c) => c.kind === "text" && c.page_number === 1).map((c) => c.content).join(" ");
    expect(page1Text).toContain("MARKER-PROSE-1");
    expect(page1Text).toContain("MARKER-PROSE-2");
    const page2 = chunks.filter((c) => c.page_number === 2);
    expect(page2.map((c) => c.content).join(" ")).toContain("MARKER-PAGE-2");

    const list = await request(`${app.url}/documents`, { headers: { authorization: `Bearer ${user.token}` } });
    expect((list.body as { documents: Array<{ status: string; error: unknown }> }).documents[0]).toMatchObject({ status: "ready", error: null });
  });

  it("big table -> several table chunks, header on every one, each row in exactly one chunk", async () => {
    const user = await createUser();
    const id = await upload(user.token, await bigTablePdf(80), "big.pdf");
    await queue.whenIdle();
    expect((await docState(id))?.status).toBe("ready");
    const chunks = await chunksOf(id);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.kind).toBe("table");
      expect(c.page_number).toBe(1);
      expect(c.token_count).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.content.startsWith(`${markdownHeader(BIG_TABLE_HEADER)}\n`)).toBe(true);
    }
    for (const row of bigTableRows(80)) {
      expect(chunks.filter((c) => c.content.split("\n").includes(markdownRow(row)))).toHaveLength(1);
    }
  });

  it("a table continued on page 2 without a header: page 2's table chunks carry page 1's caption + header", async () => {
    const user = await createUser();
    const id = await upload(user.token, await keyedTablePdf("none"), "keyed.pdf");
    await queue.whenIdle();
    expect((await docState(id))?.status).toBe("ready");
    const onPage2 = (await chunksOf(id)).filter((c) => c.page_number === 2);
    expect(onPage2.length).toBeGreaterThan(0);
    for (const c of onPage2) {
      expect(c.kind).toBe("table");
      expect(c.content.startsWith(`${markdownHeader(KEYED_HEADER, KEYED_CAPTION)}\n`)).toBe(true);
    }
  });

  it("multi-page PDF: every chunk carries its own page", async () => {
    const user = await createUser();
    const id = await upload(user.token, await multiPagePdf(3), "pages.pdf");
    await queue.whenIdle();
    const chunks = await chunksOf(id);
    for (const p of [1, 2, 3]) {
      const onPage = chunks.filter((c) => c.page_number === p).map((c) => c.content).join(" ");
      expect(onPage).toContain(`MARKER-PAGE-${p}`);
      for (const other of [1, 2, 3].filter((o) => o !== p)) expect(onPage).not.toContain(`MARKER-PAGE-${other}`);
    }
  });
});

describe("ingestion: failures end in 'error' with a fixed reason and no chunks", () => {
  const cases: Array<[string, () => Promise<Buffer> | Buffer, string]> = [
    ["scanned (no text layer)", scannedPdf, INGEST_REASONS.noText],
    ["password-protected", encryptedPdf, INGEST_REASONS.password],
    ["301 pages", () => manyPagesPdf(301), INGEST_REASONS.tooManyPages],
    ["corrupt (%PDF- + garbage)", corruptPdf, INGEST_REASONS.unreadable],
    ["opens, but page 2 is broken (page tree cycle): page 1's chunks removed", brokenPageTreePdf, INGEST_REASONS.unreadable],
  ];
  for (const [name, make, reason] of cases) {
    it(name, async () => {
      const user = await createUser();
      const id = await upload(user.token, await make(), `${name}.pdf`);
      await queue.whenIdle();
      expect(await docState(id)).toEqual({ status: "error", error_message: reason, page_count: null });
      expect(await chunksOf(id)).toEqual([]);
      const list = await request(`${app.url}/documents`, { headers: { authorization: `Bearer ${user.token}` } });
      expect((list.body as { documents: unknown[] }).documents[0]).toMatchObject({ id, status: "error", error: reason });
    });
  }

  it("embedder fails on page 2: page 1's chunks are deleted, status 'processing failed'", async () => {
    let pageOneInserted = 0;
    embedder = createFakeEmbedder(async (call) => {
      if (call === 1) {
        pageOneInserted = (await pool.query("SELECT 1 FROM chunks")).rowCount ?? 0;
        throw new Error("onnx runtime exploded");
      }
    });
    const user = await createUser();
    const id = await upload(user.token, await multiPagePdf(3), "partial.pdf");
    await queue.whenIdle();
    expect(pageOneInserted).toBeGreaterThan(0); // there really was a partial state to clean up
    expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.failed, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("model can't load -> 'processing failed', never stuck in processing", async () => {
    modelsFail = true;
    const user = await createUser();
    const id = await upload(user.token, await multiPagePdf(1), "nomodel.pdf");
    await queue.whenIdle();
    expect((await docState(id))?.status).toBe("error");
    expect((await docState(id))?.error_message).toBe(INGEST_REASONS.failed);
  });

  it("file missing on disk -> 'could not read PDF'", async () => {
    const user = await createUser();
    const docId = randomUUID();
    await insertDocumentNextVersion(pool, { id: docId, userId: user.id, filename: "ghost.pdf", storagePath: `${user.id}/${docId}.pdf`, sizeBytes: 10 });
    const outcome = await ingestDocument(ingestDeps(), { documentId: docId, userId: user.id });
    expect(outcome).toEqual({ status: "error", reason: "unreadable" });
    expect((await docState(docId))?.error_message).toBe(INGEST_REASONS.unreadable);
  });
});

describe("ingestion: document deleted or not the caller's", () => {
  it("deleted while processing: no row, no chunks, no file; the queue keeps working", async () => {
    const reached = deferred();
    const release = deferred();
    embedder = createFakeEmbedder(async (call) => {
      if (call === 1) {
        reached.resolve();
        await release.promise;
      }
    });
    const user = await createUser();
    const id = await upload(user.token, await multiPagePdf(3), "doomed.pdf");
    await reached.promise; // page 1 is stored, page 2 is being embedded
    expect((await chunksOf(id)).length).toBeGreaterThan(0);

    const del = await request(`${app.url}/documents/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${user.token}` } });
    expect(del.status).toBe(204);
    release.resolve();
    await queue.whenIdle();

    expect(await docState(id)).toBeNull();
    expect(await chunksOf(id)).toEqual([]);
    expect((await pool.query("SELECT 1 FROM chunks WHERE document_id = $1", [id])).rowCount).toBe(0);
    expect(await listFiles(uploadsDir)).toEqual([]);

    embedder = createFakeEmbedder();
    const next = await upload(user.token, await multiPagePdf(1), "after.pdf");
    await queue.whenIdle();
    expect((await docState(next))?.status).toBe("ready");
  });

  it("row already gone when the job starts: stops quietly, writes nothing", async () => {
    const user = await createUser();
    const outcome = await ingestDocument(ingestDeps(), { documentId: randomUUID(), userId: user.id });
    expect(outcome).toEqual({ status: "gone" });
    expect((await pool.query("SELECT 1 FROM chunks")).rowCount).toBe(0);
  });

  it("a job naming another user's (still processing) document does nothing (user_id is part of every lookup)", async () => {
    const a = await createUser();
    const b = await createUser();
    const id = randomUUID();
    const rel = `${a.id}/${id}.pdf`;
    await mkdir(path.join(uploadsDir, a.id), { recursive: true });
    await writeFile(path.join(uploadsDir, rel), await multiPagePdf(1));
    await insertDocumentNextVersion(pool, { id, userId: a.id, filename: "a.pdf", storagePath: rel, sizeBytes: 10 });

    expect(await ingestDocument(ingestDeps(), { documentId: id, userId: b.id })).toEqual({ status: "gone" });
    expect(await docState(id)).toEqual({ status: "processing", error_message: null, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
    // the owner's job works
    expect(await ingestDocument(ingestDeps(), { documentId: id, userId: a.id })).toMatchObject({ status: "ready" });
  });

  it("no chunk ever belongs to another user's document", async () => {
    const a = await createUser();
    const b = await createUser();
    const aDoc = await upload(a.token, await tablePdf(), "same-name.pdf");
    const bDoc = await upload(b.token, await multiPagePdf(2), "same-name.pdf");
    await queue.whenIdle();
    const mismatched = await pool.query(
      "SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.user_id <> d.user_id",
    );
    expect(mismatched.rowCount).toBe(0);
    expect((await chunksOf(aDoc)).every((c) => c.user_id === a.id)).toBe(true);
    expect((await chunksOf(bDoc)).every((c) => c.user_id === b.id)).toBe(true);
    expect((await chunksOf(aDoc)).length).toBeGreaterThan(0);
    expect((await chunksOf(bDoc)).length).toBeGreaterThan(0);
  });
});

describe("ingestion: logging", () => {
  it("logs counts, timings and reason codes only: no document text, filenames or paths", async () => {
    embedder = createFakeEmbedder(async (call) => {
      if (call === 3) throw new Error("MARKER-IN-ERROR-MESSAGE /secret/path");
    });
    const user = await createUser();
    await upload(user.token, await tablePdf(), "Confidential Board Minutes.pdf");
    await upload(user.token, await encryptedPdf(), "Payroll Secrets.pdf");
    await upload(user.token, await multiPagePdf(3), "Failing Doc.pdf"); // embed call 3 throws
    await queue.whenIdle();

    const logged = consoleSpies.flatMap((spy) => spy.mock.calls.flat().map(String)).join("\n");
    expect(logged).toMatch(/\[ingest\] [0-9a-f-]{36} ready: pages=2 chunks=\d+/);
    expect(logged).toMatch(/reason=password/);
    expect(logged).toMatch(/unexpected failure: Error\b/);
    for (const secret of ["MARKER", "Confidential", "Payroll", "Failing Doc", "Region", "1,350", "/secret/path", uploadsDir]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("IngestionQueue", () => {
  it("runs jobs one at a time, in order, and survives a crashing job", async () => {
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const q = new IngestionQueue(async (job: IngestJob) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setImmediate(r));
      order.push(job.documentId);
      running--;
      if (job.documentId === "b") throw new Error("boom");
    });
    for (const id of ["a", "b", "c"]) q.enqueue({ documentId: id, userId: "u" });
    await q.whenIdle();
    expect(order).toEqual(["a", "b", "c"]);
    expect(maxRunning).toBe(1);
    await expect(q.whenIdle()).resolves.toBeUndefined();
  });
});

describe("version swap (re-upload supersedes)", () => {
  it("v2 ready -> v1's row, chunks and file are gone; only v2 is listed and searchable", async () => {
    const user = await createUser();
    const v1 = await upload(user.token, await tablePdf(), "report.pdf");
    await queue.whenIdle();
    expect((await docState(v1))?.status).toBe("ready");
    expect((await chunksOf(v1)).length).toBeGreaterThan(0);

    const v2 = await upload(user.token, await multiPagePdf(2), "report.pdf");
    expect(await readyIds(user.id, "report.pdf")).toEqual([v1]); // v1 stays searchable while v2 processes
    await queue.whenIdle();

    expect(await docState(v1)).toBeNull();
    expect(await chunksOf(v1)).toEqual([]);
    expect(await exists(path.join(uploadsDir, user.id, `${v1}.pdf`))).toBe(false);
    expect(await docState(v2)).toEqual({ status: "ready", error_message: null, page_count: 2 });
    expect(await listFiles(uploadsDir)).toEqual([`${user.id}/${v2}.pdf`]);
    const list = await request(`${app.url}/documents`, { headers: { authorization: `Bearer ${user.token}` } });
    expect((list.body as { documents: unknown[] }).documents).toEqual([
      expect.objectContaining({ id: v2, filename: "report.pdf", version: 2, status: "ready", error: null }),
    ]);
  });

  it("v2 fails -> v2 is 'error', v1 stays ready with its chunks and file untouched", async () => {
    const user = await createUser();
    const v1 = await upload(user.token, await tablePdf(), "report.pdf");
    await queue.whenIdle();
    const v1Chunks = await chunksOf(v1);

    const v2 = await upload(user.token, corruptPdf(), "report.pdf");
    await queue.whenIdle();

    expect((await docState(v2))?.status).toBe("error");
    expect(await chunksOf(v2)).toEqual([]);
    expect((await docState(v1))?.status).toBe("ready");
    expect(await chunksOf(v1)).toEqual(v1Chunks);
    expect(await exists(path.join(uploadsDir, user.id, `${v1}.pdf`))).toBe(true);
    expect(await readyIds(user.id, "report.pdf")).toEqual([v1]);
  });

  it("two uploads back to back: exactly one ready row at the end, the later one", async () => {
    const user = await createUser();
    const v1 = await upload(user.token, await tablePdf(), "twice.pdf");
    const v2 = await upload(user.token, await multiPagePdf(1), "twice.pdf");
    await queue.whenIdle();
    expect(await readyIds(user.id, "twice.pdf")).toEqual([v2]);
    expect(await docState(v1)).toBeNull();
    expect(await chunksOf(v1)).toEqual([]);
    expect(await listFiles(uploadsDir)).toEqual([`${user.id}/${v2}.pdf`]);
  });

  it("last to FINISH wins, even if it is the older upload", async () => {
    const user = await createUser();
    const v1 = await processingDoc(user.id, "order.pdf", await multiPagePdf(1));
    const v2 = await processingDoc(user.id, "order.pdf", await multiPagePdf(2));
    expect(await ingestDocument(ingestDeps(), { documentId: v2, userId: user.id })).toMatchObject({ status: "ready" });
    expect(await ingestDocument(ingestDeps(), { documentId: v1, userId: user.id })).toMatchObject({ status: "ready" });
    expect(await readyIds(user.id, "order.pdf")).toEqual([v1]);
    expect(await docState(v2)).toBeNull();
  });

  it("two swaps racing on separate connections never leave two ready rows or throw", async () => {
    const user = await createUser();
    for (let round = 0; round < 10; round++) {
      const a = await processingDoc(user.id, `race-${round}.pdf`, Buffer.from("%PDF-"));
      const b = await processingDoc(user.id, `race-${round}.pdf`, Buffer.from("%PDF-"));
      const [ra, rb] = await Promise.all([
        swapInReadyVersion(pool, user.id, a, 1),
        swapInReadyVersion(pool, user.id, b, 1),
      ]);
      expect(ra.swapped && rb.swapped).toBe(true);
      const ready = await readyIds(user.id, `race-${round}.pdf`);
      expect(ready).toHaveLength(1);
      // the loser's row was replaced, and exactly one swap reported replacing it
      const replaced = [ra, rb].flatMap((r) => (r.swapped ? r.replacedStoragePaths : []));
      expect(replaced).toHaveLength(1);
    }
  });

  it("five swaps racing on five connections: all succeed, exactly one ready row", async () => {
    const user = await createUser();
    for (let round = 0; round < 10; round++) {
      const name = `race5-${round}.pdf`;
      const ids: string[] = [];
      for (let k = 0; k < 5; k++) ids.push(await processingDoc(user.id, name, Buffer.from("%PDF-")));
      const results = await Promise.all(ids.map((id) => swapInReadyVersion(pool, user.id, id, 1)));
      expect(results.every((r) => r.swapped)).toBe(true);
      expect(await readyIds(user.id, name)).toHaveLength(1);
      expect(results.flatMap((r) => (r.swapped ? r.replacedStoragePaths : []))).toHaveLength(4);
    }
  });

  it("deleteChunksForDocument never removes a ready document's chunks", async () => {
    const user = await createUser();
    const id = await upload(user.token, await multiPagePdf(1), "ready.pdf");
    await queue.whenIdle();
    const before = await chunksOf(id);
    expect(before.length).toBeGreaterThan(0);
    await deleteChunksForDocument(pool, user.id, id);
    expect(await chunksOf(id)).toEqual(before);
  });

  it("the old version is being deleted by the user mid-swap: the swap waits for the lock, then completes", async () => {
    const user = await createUser();
    const v1 = await processingDoc(user.id, "busy.pdf", Buffer.from("%PDF-"));
    expect((await swapInReadyVersion(pool, user.id, v1, 1)).swapped).toBe(true);
    const v2 = await processingDoc(user.id, "busy.pdf", Buffer.from("%PDF-"));

    const deleter = await pool.connect();
    try {
      await deleter.query("BEGIN");
      await deleter.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [v1, user.id]); // holds v1's row lock
      const swap = swapInReadyVersion(pool, user.id, v2, 1);
      // wait (by polling Postgres, not the clock) until the swap is blocked on the deleter's lock
      for (;;) {
        const { rows } = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
        );
        if ((rows[0]?.n ?? 0) > 0) break;
        await new Promise((r) => setImmediate(r));
      }
      await deleter.query("COMMIT");
      const result = await swap;
      expect(result).toEqual({ swapped: true, replacedStoragePaths: [] }); // v1 was already gone
    } finally {
      deleter.release();
    }
    expect(await readyIds(user.id, "busy.pdf")).toEqual([v2]);
  });

  it("new row deleted before the swap: nothing happens to the old ready version", async () => {
    const user = await createUser();
    const v1 = await processingDoc(user.id, "keep.pdf", Buffer.from("%PDF-"));
    await swapInReadyVersion(pool, user.id, v1, 1);
    const v2 = await processingDoc(user.id, "keep.pdf", Buffer.from("%PDF-"));
    await pool.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [v2, user.id]);
    expect(await swapInReadyVersion(pool, user.id, v2, 1)).toEqual({ swapped: false });
    expect(await readyIds(user.id, "keep.pdf")).toEqual([v1]);
  });

  it("re-upload never touches another user's document with the same filename", async () => {
    const a = await createUser();
    const b = await createUser();
    const aDoc = await upload(a.token, await tablePdf(), "shared-name.pdf");
    await queue.whenIdle();
    await upload(b.token, await multiPagePdf(1), "shared-name.pdf");
    await queue.whenIdle();
    expect(await readyIds(a.id, "shared-name.pdf")).toEqual([aDoc]);
    expect((await chunksOf(aDoc)).length).toBeGreaterThan(0);
    expect(await exists(path.join(uploadsDir, a.id, `${aDoc}.pdf`))).toBe(true);
  });
});

describe("restart recovery", () => {
  it("every 'processing' row (any user) -> 'error' with the restart reason, its chunks deleted; others untouched", async () => {
    const a = await createUser();
    const b = await createUser();
    const ready = await upload(a.token, await multiPagePdf(1), "done.pdf");
    await queue.whenIdle();
    const readyChunks = await chunksOf(ready);

    const stuckA = await processingDoc(a.id, "stuck-a.pdf", Buffer.from("%PDF-"));
    const stuckB = await processingDoc(b.id, "stuck-b.pdf", Buffer.from("%PDF-"));
    const partial = (i: number) => ({ chunkIndex: i, pageNumber: 1, kind: "text" as const, content: `partial ${i}`, tokenCount: 4, embedding: fakeVector(`p${i}`) });
    await insertChunks(pool, a.id, stuckA, [partial(0), partial(1)]);
    await insertChunks(pool, b.id, stuckB, [partial(0)]);
    const failed = await processingDoc(a.id, "failed.pdf", Buffer.from("%PDF-"));
    await pool.query("UPDATE documents SET status = 'error', error_message = $3 WHERE id = $1 AND user_id = $2", [failed, a.id, INGEST_REASONS.password]);

    expect(await recoverInterruptedDocuments(pool, INGEST_REASONS.interrupted)).toBe(2);

    for (const id of [stuckA, stuckB]) {
      expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.interrupted, page_count: null });
      expect(await chunksOf(id)).toEqual([]);
    }
    expect((await docState(ready))?.status).toBe("ready");
    expect(await chunksOf(ready)).toEqual(readyChunks);
    expect((await docState(failed))?.error_message).toBe(INGEST_REASONS.password);
    expect(await recoverInterruptedDocuments(pool, INGEST_REASONS.interrupted)).toBe(0);
  });
});

describe("resource limits", () => {
  it("crafted PDF, 19,000 single-character items at wide spacing: finishes (vitest timeout 10 s), cleanly", { timeout: 10_000 }, async () => {
    const user = await createUser();
    const id = await upload(user.token, await scatteredCharsPdf(19_000), "scattered.pdf");
    await queue.whenIdle();
    const state = await docState(id);
    expect(state?.status === "ready" || state?.status === "error").toBe(true);
    for (const c of await chunksOf(id)) expect(c.token_count).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
    if (state?.status === "error") expect(await chunksOf(id)).toEqual([]);
  });

  it("crafted PDF over the per-page item cap -> 'page too complex', no chunks", { timeout: 10_000 }, async () => {
    const user = await createUser();
    const id = await upload(user.token, await scatteredCharsPdf(25_000), "too-many-items.pdf");
    await queue.whenIdle();
    expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.tooComplex, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("more chunks than the document cap -> 'too much text', partial chunks deleted", async () => {
    const user = await createUser();
    const id = await processingDoc(user.id, "long.pdf", await multiPagePdf(3));
    const outcome = await ingestDocument({ ...ingestDeps(), limits: { maxChunks: 2 } }, { documentId: id, userId: user.id });
    expect(outcome).toEqual({ status: "error", reason: "tooMuchText" });
    expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.tooMuchText, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("deadline: an embedder that never answers -> 'took too long', partial chunks deleted, no late writes", async () => {
    const hung = deferred();
    embedder = createFakeEmbedder(async (call) => {
      if (call === 1) await hung.promise; // page 1 stored, page 2 hangs forever
    });
    const user = await createUser();
    const id = await processingDoc(user.id, "slow.pdf", await multiPagePdf(3));
    const outcome = await ingestDocument({ ...ingestDeps(), limits: { deadlineMs: 300 } }, { documentId: id, userId: user.id });
    expect(outcome).toEqual({ status: "error", reason: "timeout" });
    hung.resolve(); // the abandoned embed finishes now: nothing may be written after cleanup
    await new Promise((r) => setImmediate(r));
    expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.timeout, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("deadline: a model load that never finishes -> 'took too long', not stuck in processing", async () => {
    const user = await createUser();
    const id = await processingDoc(user.id, "noload.pdf", await multiPagePdf(1));
    const deps: IngestDeps = { ...ingestDeps(), loadModels: () => new Promise(() => undefined), limits: { deadlineMs: 100 } };
    expect(await ingestDocument(deps, { documentId: id, userId: user.id })).toEqual({ status: "error", reason: "timeout" });
    expect((await docState(id))?.status).toBe("error");
  });
});

describe("failure cleanup survives DB blips", () => {
  /** Make the next `n` statements of `op` on `table` fail inside Postgres (a sequence survives the RAISE's rollback). */
  async function failNext(table: "chunks" | "documents", op: "DELETE" | "UPDATE", n: number): Promise<() => Promise<void>> {
    await pool.query("DROP SEQUENCE IF EXISTS test_blip_seq");
    await pool.query("CREATE SEQUENCE test_blip_seq");
    await pool.query(`CREATE OR REPLACE FUNCTION test_blip() RETURNS trigger AS $$
      BEGIN
        IF nextval('test_blip_seq') <= ${n} THEN RAISE EXCEPTION 'injected blip'; END IF;
        RETURN NULL;
      END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_blip BEFORE ${op} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION test_blip()`);
    return async () => {
      await pool.query(`DROP TRIGGER IF EXISTS test_blip ON ${table}`);
      await pool.query("DROP FUNCTION IF EXISTS test_blip()");
      await pool.query("DROP SEQUENCE IF EXISTS test_blip_seq");
    };
  }

  function failOnPageTwo(): void {
    embedder = createFakeEmbedder(async (call) => {
      if (call === 1) throw new Error("embed failed");
    });
  }

  it("chunk cleanup fails twice, then works: row 'error', partial chunks gone", async () => {
    failOnPageTwo();
    const user = await createUser();
    const id = await processingDoc(user.id, "blip.pdf", await multiPagePdf(3));
    const restore = await failNext("chunks", "DELETE", 2);
    try {
      expect(await ingestDocument(ingestDeps(), { documentId: id, userId: user.id })).toEqual({ status: "error", reason: "failed" });
    } finally {
      await restore();
    }
    expect(await docState(id)).toEqual({ status: "error", error_message: INGEST_REASONS.failed, page_count: null });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("marking 'error' fails twice, then works: never left in 'processing'", async () => {
    failOnPageTwo();
    const user = await createUser();
    const id = await processingDoc(user.id, "blip2.pdf", await multiPagePdf(3));
    const restore = await failNext("documents", "UPDATE", 2);
    try {
      await ingestDocument(ingestDeps(), { documentId: id, userId: user.id });
    } finally {
      await restore();
    }
    expect((await docState(id))?.status).toBe("error");
    expect(await chunksOf(id)).toEqual([]);
  });

  it("chunk cleanup failing every time still marks the row 'error' (leftovers are not searchable)", async () => {
    failOnPageTwo();
    const user = await createUser();
    const id = await processingDoc(user.id, "blip3.pdf", await multiPagePdf(3));
    const restore = await failNext("chunks", "DELETE", 100);
    try {
      await ingestDocument(ingestDeps(), { documentId: id, userId: user.id });
    } finally {
      await restore();
    }
    expect((await docState(id))?.status).toBe("error");
  });
});

describe("ingestion queries filter by user_id directly (not only via the composite FK)", () => {
  it("wrong user_id: the lookup returns nothing and the writes change nothing", async () => {
    const owner = await createUser();
    const other = await createUser();
    const id = await processingDoc(owner.id, "mine.pdf", await multiPagePdf(1));
    await insertChunks(pool, owner.id, id, [
      { chunkIndex: 0, pageNumber: 1, kind: "text", content: "owner text", tokenCount: 4, embedding: fakeVector("o") },
    ]);

    expect(await getDocumentForIngestion(pool, other.id, id)).toBeNull();
    expect(await getDocumentForIngestion(pool, owner.id, id)).toEqual({ storagePath: `${owner.id}/${id}.pdf` });

    expect(await markDocumentError(pool, other.id, id, INGEST_REASONS.failed)).toBe(false);
    await deleteChunksForDocument(pool, other.id, id);
    expect(await swapInReadyVersion(pool, other.id, id, 1)).toEqual({ swapped: false });

    expect(await docState(id)).toEqual({ status: "processing", error_message: null, page_count: null });
    expect(await chunksOf(id)).toHaveLength(1);
  });
});
