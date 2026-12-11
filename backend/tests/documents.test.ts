// Documents against ragapp_test over real HTTP, with a throwaway uploads dir.
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { sanitizeFilename } from "../src/documents/filename.js";
import {
  type MultipartPart,
  TEST_AUTH,
  type TestApp,
  listFiles,
  makeUploadsDir,
  multipart,
  recordingIngestion,
  removeDir,
  request,
  startTestApp,
  fakeSearch, unusedGenerator,
} from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);
const consoleSpies = (["log", "error", "warn", "info"] as const).map((m) => vi.spyOn(console, m));

const MiB = 1024 * 1024;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n", "latin1");
const SECRET_TEXT = "TOP-SECRET-FILE-CONTENTS-should-never-be-logged";

let app: TestApp;
let uploadsDir: string;
let ingestion = recordingIngestion();

beforeAll(async () => {
  await runMigrations(pool);
  uploadsDir = await makeUploadsDir();
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion, search: fakeSearch(), generator: unusedGenerator() });
});

beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
  await removeDir(uploadsDir);
  uploadsDir = await makeUploadsDir();
  await app.close();
  ingestion = recordingIngestion();
  app = await startTestApp({ pool, auth: TEST_AUTH, uploadsDir, ingestion, search: fakeSearch(), generator: unusedGenerator() });
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await removeDir(uploadsDir);
});

// ---------- helpers ----------
let userCounter = 0;
async function createUser(): Promise<{ id: string; token: string }> {
  const email = `u${++userCounter}@docs.test`;
  const password = "password-123";
  const reg = await request(`${app.url}/auth/register`, { json: { email, password } });
  const login = await request(`${app.url}/auth/login`, { json: { email, password } });
  return { id: (reg.body as { id: string }).id, token: (login.body as { token: string }).token };
}

function pdfOf(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x20);
  PDF.copy(buf, 0, 0, Math.min(PDF.length, size));
  return buf;
}

interface UploadInit {
  parts?: MultipartPart[];
  raw?: { body: Buffer; contentType: string };
  chunked?: boolean; // send without Content-Length, so the server can't refuse early
}

async function upload(token: string | null, init: UploadInit) {
  const { body, contentType } = init.raw ?? multipart(init.parts ?? []);
  const headers: Record<string, string> = { "content-type": contentType };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const reqInit: RequestInit & { duplex?: "half" } = { method: "POST", headers };
  if (init.chunked) {
    const chunkSize = 256 * 1024;
    reqInit.body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < body.length; i += chunkSize) controller.enqueue(body.subarray(i, i + chunkSize));
        controller.close();
      },
    });
    reqInit.duplex = "half";
  } else {
    reqInit.body = body;
  }
  const res = await fetch(`${app.url}/documents/upload`, reqInit);
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, body: parsed, text };
}

const filePart = (data: Buffer | string, filename = "report.pdf", contentType = "application/pdf"): MultipartPart => ({
  name: "file",
  filename,
  contentType,
  data,
});

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// ---------- tests ----------
describe("auth", () => {
  it("upload without a token -> 401, nothing written", async () => {
    const res = await upload(null, { parts: [filePart(PDF)] });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
    expect(await listFiles(uploadsDir)).toEqual([]);
  });
});

describe("POST /documents/upload", () => {
  it("stores the PDF at <userId>/<docId>.pdf and returns 201 {id, filename, version, status}", async () => {
    const user = await createUser();
    const res = await upload(user.token, { parts: [filePart(PDF, "Quarterly Report.pdf")] });
    expect(res.status).toBe(201);
    const body = res.body as { id: string; filename: string; version: number; status: string };
    expect(body).toEqual({ id: expect.any(String), filename: "Quarterly Report.pdf", version: 1, status: "processing" });

    const rel = `${user.id}/${body.id}.pdf`;
    expect(await listFiles(uploadsDir)).toEqual([rel]);
    expect(await readFile(path.join(uploadsDir, rel))).toEqual(PDF);

    const { rows } = await pool.query<{ storage_path: string; size_bytes: string; filename: string }>(
      "SELECT storage_path, size_bytes, filename FROM documents WHERE id = $1 AND user_id = $2",
      [body.id, user.id],
    );
    expect(rows[0]).toEqual({ storage_path: rel, size_bytes: String(PDF.length), filename: "Quarterly Report.pdf" });
    // the original name never appears in the path
    expect(rows[0]?.storage_path).not.toContain("Quarterly");
    // ingestion is scheduled exactly once, for this document and its owner
    expect(ingestion.jobs).toEqual([{ documentId: body.id, userId: user.id }]);
  });

  it("decides by magic bytes, not extension or mimetype", async () => {
    const user = await createUser();
    const textAsPdf = await upload(user.token, { parts: [filePart("just some text, not a pdf", "fake.pdf")] });
    expect(textAsPdf.status).toBe(400);
    expect(textAsPdf.body).toEqual({ error: "file must be a PDF" });

    const htmlAsPdf = await upload(user.token, { parts: [filePart("<html>%PDF-</html>", "x.pdf", "application/pdf")] });
    expect(htmlAsPdf.status).toBe(400);

    const tiny = await upload(user.token, { parts: [filePart("%PD", "tiny.pdf")] });
    expect(tiny.status).toBe(400);
    expect(tiny.body).toEqual({ error: "file must be a PDF" });

    const empty = await upload(user.token, { parts: [filePart(Buffer.alloc(0), "empty.pdf")] });
    expect(empty.status).toBe(400);
    expect(empty.body).toEqual({ error: "file is empty" });

    expect(await listFiles(uploadsDir)).toEqual([]);
    expect(ingestion.jobs).toEqual([]); // rejected uploads never reach ingestion

    // a real PDF with a .txt name and a text mimetype is accepted: only the bytes matter
    const realPdf = await upload(user.token, { parts: [filePart(PDF, "notes.txt", "text/plain")] });
    expect(realPdf.status).toBe(201);
  });

  it("rejects malformed requests with 400 and leaves nothing on disk", async () => {
    const user = await createUser();
    const cases: Array<[string, UploadInit, string]> = [
      ["no parts at all", { parts: [] }, "missing file"],
      ["only a text field", { parts: [{ name: "note", data: "hi" }] }, "missing file"],
      ["file under another field name", { parts: [{ ...filePart(PDF), name: "upload" }] }, "unexpected file field"],
      ["two files", { parts: [filePart(PDF, "a.pdf"), filePart(PDF, "b.pdf")] }, "exactly one file"],
      ['"file" sent without a filename', { parts: [{ name: "file", data: PDF.toString("latin1") }] }, "missing file"],
      ["not multipart", { raw: { body: Buffer.from('{"file":"x"}'), contentType: "application/json" } }, "multipart"],
      ["multipart without boundary", { raw: { body: PDF, contentType: "multipart/form-data" } }, "malformed"],
    ];
    for (const [name, init, message] of cases) {
      const res = await upload(user.token, init);
      expect(res.status, name).toBe(400);
      expect((res.body as { error: string }).error, name).toContain(message);
      expect(Object.keys(res.body as object), name).toEqual(["error"]);
    }
    expect(await listFiles(uploadsDir)).toEqual([]);
    expect((await pool.query("SELECT 1 FROM documents")).rowCount).toBe(0);
  });

  describe("size limit (20 MB)", () => {
    it("accepts exactly 20 MiB", async () => {
      const user = await createUser();
      const res = await upload(user.token, { parts: [filePart(pdfOf(20 * MiB), "big.pdf")] });
      expect(res.status).toBe(201);
    });

    it("21 MB with a Content-Length -> 413 before reading, nothing on disk", async () => {
      const user = await createUser();
      const res = await upload(user.token, { parts: [filePart(pdfOf(21 * MiB), "huge.pdf")] });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: "file too large (max 20 MB)" });
      expect(await listFiles(uploadsDir)).toEqual([]);
      expect((await pool.query("SELECT 1 FROM documents")).rowCount).toBe(0);
    });

    it("21 MB streamed without Content-Length -> 413 from the stream limit, partial temp file removed", async () => {
      const user = await createUser();
      const res = await upload(user.token, { parts: [filePart(pdfOf(21 * MiB), "huge.pdf")], chunked: true });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: "file too large (max 20 MB)" });
      expect(await listFiles(uploadsDir)).toEqual([]);
      expect((await pool.query("SELECT 1 FROM documents")).rowCount).toBe(0);
    });
  });

  describe("filenames", () => {
    it("path traversal in the filename is harmless: stored as the basename, file stays under <userId>/", async () => {
      const user = await createUser();
      for (const [raw, stored] of [
        ["../../etc/x.pdf", "x.pdf"],
        ["..\\..\\windows\\win.pdf", "win.pdf"],
        ["/abs/path/abs.pdf", "abs.pdf"],
      ] as const) {
        const res = await upload(user.token, { parts: [filePart(PDF, raw)] });
        expect(res.status, raw).toBe(201);
        const body = res.body as { id: string; filename: string };
        expect(body.filename).toBe(stored);
        expect(await exists(path.join(uploadsDir, user.id, `${body.id}.pdf`))).toBe(true);
      }
      const files = await listFiles(uploadsDir);
      expect(files).toHaveLength(3);
      for (const f of files) expect(f).toMatch(new RegExp(`^${user.id}/[0-9a-f-]{36}\\.pdf$`));
      expect(await exists(path.join(uploadsDir, "..", "etc", "x.pdf"))).toBe(false);
      expect(await exists(path.join(uploadsDir, "etc"))).toBe(false);
    });

    it("strips control characters", async () => {
      const user = await createUser();
      const res = await upload(user.token, { parts: [filePart(PDF, "a\u0001b\u0007c\u007f.pdf")] });
      expect(res.status).toBe(201);
      expect((res.body as { filename: string }).filename).toBe("abc.pdf");
    });

    it("rejects 256 code points, accepts 255; rejects empty and '..'", async () => {
      const user = await createUser();
      const ok = await upload(user.token, { parts: [filePart(PDF, `${"a".repeat(251)}.pdf`)] });
      expect(ok.status).toBe(201);
      for (const bad of [`${"a".repeat(252)}.pdf`, "", "..", "dir/..", "   "]) {
        const res = await upload(user.token, { parts: [filePart(PDF, bad)] });
        expect(res.status, JSON.stringify(bad)).toBe(400);
        expect(res.body).toEqual({ error: "invalid filename" });
      }
      expect(await listFiles(uploadsDir)).toHaveLength(1);
    });

    it("sanitizeFilename unit cases", () => {
      expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
      expect(sanitizeFilename("C:\\Users\\me\\cv.pdf")).toBe("cv.pdf");
      expect(sanitizeFilename("x.pdf\u0000/..")).toBeNull();
      expect(sanitizeFilename("re\u0301sume\u0301.pdf")).toBe("r\u00e9sum\u00e9.pdf"); // NFC
      expect(sanitizeFilename("😀".repeat(255))).toBe("😀".repeat(255)); // 255 code points, 510 UTF-16 units
      expect(sanitizeFilename("😀".repeat(256))).toBeNull();
      expect(sanitizeFilename("dir/")).toBeNull();
    });
  });

  describe("versions", () => {
    it("re-uploading the same filename adds a new row at version+1; other users start at 1", async () => {
      const a = await createUser();
      const b = await createUser();
      const v1 = await upload(a.token, { parts: [filePart(PDF, "same.pdf")] });
      const v2 = await upload(a.token, { parts: [filePart(PDF, "same.pdf")] });
      const other = await upload(b.token, { parts: [filePart(PDF, "same.pdf")] });
      expect((v1.body as { version: number }).version).toBe(1);
      expect((v2.body as { version: number }).version).toBe(2);
      expect((other.body as { version: number }).version).toBe(1);
      const { rows } = await pool.query("SELECT 1 FROM documents WHERE user_id = $1 AND filename = 'same.pdf'", [a.id]);
      expect(rows).toHaveLength(2); // the old version stays until ingestion succeeds (step 4)
    });

    it("5 concurrent uploads of one name get versions exactly 1..5 (unique-violation retry)", async () => {
      const user = await createUser();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => upload(user.token, { parts: [filePart(PDF, "race.pdf")] })),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      const versions = results.map((r) => (r.body as { version: number }).version).sort();
      expect(versions).toEqual([1, 2, 3, 4, 5]);
      expect(await listFiles(uploadsDir)).toHaveLength(5);
    });
  });
});

function list(token: string | null) {
  return request(`${app.url}/documents`, token === null ? {} : { headers: { authorization: `Bearer ${token}` } });
}

type ListBody = { documents: Array<Record<string, unknown>> };

describe("GET /documents", () => {
  it("without a token -> 401", async () => {
    const res = await list(null);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("lists only the caller's documents, newest first, with exactly the public fields", async () => {
    const a = await createUser();
    const b = await createUser();
    const first = await upload(a.token, { parts: [filePart(PDF, "first.pdf")] });
    const second = await upload(a.token, { parts: [filePart(pdfOf(100), "second.pdf")] });
    const again = await upload(a.token, { parts: [filePart(PDF, "first.pdf")] });
    const bDoc = await upload(b.token, { parts: [filePart(PDF, "b-only.pdf")] });

    const res = await list(a.token);
    expect(res.status).toBe(200);
    const docs = (res.body as ListBody).documents;
    expect(docs.map((d) => d.id)).toEqual(
      [again, second, first].map((r) => (r.body as { id: string }).id),
    );
    expect(docs[0]).toEqual({
      id: (again.body as { id: string }).id,
      filename: "first.pdf",
      version: 2,
      status: "processing",
      error: null,
      size: PDF.length,
      created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    for (const d of docs) expect(Object.keys(d).sort()).toEqual(["created_at", "error", "filename", "id", "size", "status", "version"]);
    expect(docs[1]?.size).toBe(100);

    // user A never sees B's document, and B sees only their own
    const bId = (bDoc.body as { id: string }).id;
    expect(res.text).not.toContain(bId);
    const bList = (await list(b.token)).body as ListBody;
    expect(bList.documents.map((d) => d.id)).toEqual([bId]);

    // storage paths and the uploads dir never leave the server
    expect(res.text).not.toContain("storage_path");
    expect(res.text).not.toContain(a.id); // every storage path starts with the user id
    expect(res.text).not.toContain(uploadsDir);
  });

  it("is empty for a new user", async () => {
    const user = await createUser();
    expect((await list(user.token)).body).toEqual({ documents: [] });
  });
});

function del(token: string | null, id: string) {
  return request(`${app.url}/documents/${id}`, {
    method: "DELETE",
    ...(token === null ? {} : { headers: { authorization: `Bearer ${token}` } }),
  });
}

async function uploadOne(token: string, filename = "doc.pdf"): Promise<string> {
  const res = await upload(token, { parts: [filePart(PDF, filename)] });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

const count = async (sql: string, params: unknown[]): Promise<number> =>
  Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]?.n);

describe("DELETE /documents/:id", () => {
  it("without a token -> 401, nothing removed", async () => {
    const user = await createUser();
    const id = await uploadOne(user.token);
    const res = await del(null, id);
    expect(res.status).toBe(401);
    expect(await listFiles(uploadsDir)).toHaveLength(1);
  });

  it("removes the file from disk and the row -> 204; a second delete -> 404", async () => {
    const user = await createUser();
    const id = await uploadOne(user.token);
    expect(await listFiles(uploadsDir)).toEqual([`${user.id}/${id}.pdf`]);

    const res = await del(user.token, id);
    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expect(await listFiles(uploadsDir)).toEqual([]);
    expect(await count("documents WHERE id = $1", [id])).toBe(0);
    expect((await list(user.token)).body).toEqual({ documents: [] });

    const again = await del(user.token, id);
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: "document not found" });
  });

  it("also removes chunks and the chat Q&A that cited it; unrelated messages survive", async () => {
    const user = await createUser();
    const id = await uploadOne(user.token, "cited.pdf");
    const keep = await uploadOne(user.token, "keep.pdf");
    const embedding = `[${Array.from({ length: 384 }, () => "0.1").join(",")}]`;
    for (const docId of [id, keep]) {
      await pool.query(
        `INSERT INTO chunks (document_id, user_id, chunk_index, page_number, kind, content, token_count, embedding)
         VALUES ($1, $2, 0, 1, 'text', 'Revenue grew 12%', 4, $3)`,
        [docId, user.id, embedding],
      );
    }
    const q = await pool.query<{ id: string }>(
      "INSERT INTO chat_messages (user_id, role, content) VALUES ($1, 'user', 'q?') RETURNING id", [user.id],
    );
    const qId = q.rows[0]?.id;
    const a = await pool.query<{ id: string }>(
      "INSERT INTO chat_messages (user_id, role, content, question_id) VALUES ($1, 'assistant', 'a', $2) RETURNING id",
      [user.id, qId],
    );
    await pool.query(
      "INSERT INTO message_citations (message_id, document_id, user_id, page_number, quote, source_number) VALUES ($1, $2, $3, 1, 'x', 1)",
      [a.rows[0]?.id, id, user.id],
    );
    const unrelated = await pool.query<{ id: string }>(
      "INSERT INTO chat_messages (user_id, role, content) VALUES ($1, 'user', 'other') RETURNING id", [user.id],
    );

    expect((await del(user.token, id)).status).toBe(204);
    expect(await count("chunks WHERE document_id = $1 AND user_id = $2", [id, user.id])).toBe(0);
    expect(await count("chat_messages WHERE id = ANY($1) AND user_id = $2", [[qId, a.rows[0]?.id], user.id])).toBe(0);
    expect(await count("message_citations WHERE document_id = $1 AND user_id = $2", [id, user.id])).toBe(0);
    expect(await count("chat_messages WHERE id = $1 AND user_id = $2", [unrelated.rows[0]?.id, user.id])).toBe(1);
    expect(await count("chunks WHERE document_id = $1 AND user_id = $2", [keep, user.id])).toBe(1);
    expect(await listFiles(uploadsDir)).toEqual([`${user.id}/${keep}.pdf`]);
  });

  it("another user's document -> 404, and B's file and row stay", async () => {
    const a = await createUser();
    const b = await createUser();
    const bId = await uploadOne(b.token, "b-private.pdf");

    const res = await del(a.token, bId);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "document not found" });
    expect(await listFiles(uploadsDir)).toEqual([`${b.id}/${bId}.pdf`]);
    expect(await count("documents WHERE id = $1 AND user_id = $2", [bId, b.id])).toBe(1);

    // same body as a truly unknown id: existence doesn't leak
    const unknown = await del(a.token, "00000000-0000-4000-8000-000000000000");
    expect(unknown.status).toBe(404);
    expect(unknown.text).toBe(res.text);
  });

  it("malformed ids -> 404, never 400/500", async () => {
    const user = await createUser();
    for (const bad of ["not-a-uuid", "1%27%20OR%201%3D1", "123", "00000000-0000-0000-0000-00000000000z", "%2E%2E%2F%2E%2E%2Fetc"]) {
      const res = await del(user.token, bad);
      expect(res.status, bad).toBe(404);
      expect(res.body, bad).toEqual({ error: "document not found" });
    }
  });

  it("file already missing on disk -> still 204 (a failed delete can be retried)", async () => {
    const user = await createUser();
    const id = await uploadOne(user.token);
    await removeDir(path.join(uploadsDir, user.id));
    expect((await del(user.token, id)).status).toBe(204);
    expect(await count("documents WHERE id = $1", [id])).toBe(0);
  });

  it("never unlinks outside uploadsDir, even if storage_path in the DB were tampered with", async () => {
    const user = await createUser();
    const id = await uploadOne(user.token);
    const decoyName = `ragapp-decoy-${id}.pdf`;
    const decoy = path.join(uploadsDir, "..", decoyName);
    await writeFile(decoy, PDF);
    try {
      await pool.query("UPDATE documents SET storage_path = $1 WHERE id = $2 AND user_id = $3", [`../${decoyName}`, id, user.id]);
      const res = await del(user.token, id);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "internal error" });
      expect(await exists(decoy)).toBe(true);
      expect(await count("documents WHERE id = $1", [id])).toBe(1); // row kept, nothing half-done
    } finally {
      await removeDir(decoy);
    }
  });
});

describe("logging", () => {
  it("never logs file contents or paths", async () => {
    const user = await createUser();
    await upload(user.token, { parts: [filePart(Buffer.concat([PDF, Buffer.from(SECRET_TEXT)]), "s.pdf")] });
    await upload(user.token, { parts: [filePart(SECRET_TEXT, "s.pdf")] });
    const logged = consoleSpies.flatMap((spy) => spy.mock.calls.flat().map((arg) => String(arg))).join("\n");
    expect(logged).not.toContain(SECRET_TEXT);
    expect(logged).not.toContain("ragapp-uploads-");
  });
});
