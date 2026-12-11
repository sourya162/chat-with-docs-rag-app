// Ingestion end to end: HTTP upload -> real queue -> pdfjs -> chunker (REAL bge tokenizer) -> FAKE embedder -> ragapp_test.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CHUNK_MAX_TOKENS, EMBEDDING_DIMS } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { insertDocumentNextVersion } from "../src/db/queries.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import type { Embedder, Tokenizer } from "../src/embedding/types.js";
import { createIngestionQueue } from "../src/ingest/createIngestion.js";
import { INGEST_REASONS } from "../src/ingest/errors.js";
import { type IngestDeps, ingestDocument } from "../src/ingest/ingestDocument.js";
import { markdownHeader, markdownRow, tableToMarkdown } from "../src/ingest/markdown.js";
import { type IngestJob, IngestionQueue } from "../src/ingest/queue.js";
import { createFakeEmbedder } from "./fakeEmbedder.js";
import {
  BIG_TABLE_HEADER,
  TABLE_HEADER,
  TABLE_ROWS,
  bigTablePdf,
  bigTableRows,
  corruptPdf,
  encryptedPdf,
  manyPagesPdf,
  multiPagePdf,
  scannedPdf,
  tablePdf,
} from "./fixtures/pdfs.js";
import { TEST_AUTH, type TestApp, listFiles, makeUploadsDir, multipart, removeDir, request, startTestApp } from "./helpers.js";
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
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion: queue });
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
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion: queue });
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
