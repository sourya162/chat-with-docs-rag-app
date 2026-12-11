// Streams one multipart PDF to <uploadsDir>/.tmp/<uuid>.part.
// Guarantee: when this resolves with ok:false, no temp file is left on disk.
// It never trusts the client's mimetype or extension: only the first bytes ("%PDF-") count.
import { randomUUID } from "node:crypto";
import { type WriteStream, createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { Busboy, type BusboyFileStream, type BusboyInstance } from "@fastify/busboy";
import { describeForLog } from "../http/errors.js";
import { sanitizeFilename } from "./filename.js";
import { TMP_DIR, resolveInside, unlinkIfExists } from "./storage.js";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Multipart framing on top of the file itself; a declared Content-Length above this is refused unread. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const PDF_MAGIC = Buffer.from("%PDF-", "latin1");

export const UPLOAD_ERRORS = {
  tooLarge: "file too large (max 20 MB)",
  notPdf: "file must be a PDF",
  empty: "file is empty",
  missingFile: 'missing file: send one PDF in a multipart field named "file"',
  wrongField: 'unexpected file field: send one PDF in a multipart field named "file"',
  oneFile: "send exactly one file",
  tooManyParts: "too many form fields",
  notMultipart: "expected a multipart/form-data body",
  malformed: "malformed multipart body",
  invalidFilename: "invalid filename",
  aborted: "upload aborted",
  internal: "internal error",
} as const;

export type UploadResult =
  | { ok: true; tmpPath: string; filename: string; size: number }
  | { ok: false; status: 400 | 413 | 500; error: string };

export async function receiveUpload(req: IncomingMessage, uploadsDir: string): Promise<UploadResult> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, status: 413, error: UPLOAD_ERRORS.tooLarge };
  }
  const contentType = req.headers["content-type"];
  if (!contentType || !/^multipart\/form-data\b/i.test(contentType)) {
    return { ok: false, status: 400, error: UPLOAD_ERRORS.notMultipart };
  }

  let bb: BusboyInstance;
  try {
    bb = Busboy({
      headers: { ...req.headers, "content-type": contentType },
      preservePath: true, // hand the raw client filename to OUR sanitizer, the single source of truth
      defCharset: "utf8",
      limits: { files: 1, fileSize: MAX_UPLOAD_BYTES, fields: 10, fieldSize: 1024, parts: 12 },
    });
  } catch {
    return { ok: false, status: 400, error: UPLOAD_ERRORS.malformed }; // e.g. missing boundary
  }

  const tmpDir = resolveInside(uploadsDir, TMP_DIR);
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(tmpDir, `${randomUUID()}.part`);

  return new Promise<UploadResult>((resolve) => {
    let settled = false;
    let out: WriteStream | null = null;
    let fileStream: BusboyFileStream | null = null;
    let filename: string | null = null;
    let size = 0;
    let head = Buffer.alloc(0);

    const fail = (status: 400 | 413 | 500, error: string): void => {
      if (settled) return;
      settled = true;
      req.unpipe(bb);
      fileStream?.unpipe();
      fileStream?.resume(); // let busboy's part stream drain instead of stalling
      const removeTemp = async (): Promise<void> => {
        if (out) {
          // Wait until the fd is really closed: unlinking while the open() is still in flight
          // could let the file reappear after we "deleted" it.
          const stream = out;
          if (!stream.closed) {
            await new Promise<void>((done) => {
              stream.once("close", () => done());
              stream.destroy();
            });
          }
        }
        await unlinkIfExists(tmpPath);
      };
      removeTemp()
        .catch((err: unknown) => console.error(`[upload] temp cleanup failed: ${describeForLog(err)}`))
        .finally(() => resolve({ ok: false, status, error }));
    };

    bb.on("file", (field, stream, rawName) => {
      if (settled) {
        stream.resume();
        return;
      }
      if (field !== "file") {
        stream.resume();
        fail(400, UPLOAD_ERRORS.wrongField);
        return;
      }
      if (fileStream) {
        stream.resume();
        fail(400, UPLOAD_ERRORS.oneFile);
        return;
      }
      fileStream = stream;
      const name = sanitizeFilename(rawName);
      if (name === null) {
        stream.resume();
        fail(400, UPLOAD_ERRORS.invalidFilename);
        return;
      }
      filename = name;

      const sink = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
      out = sink;
      sink.on("error", (err) => {
        if (settled) return; // e.g. an in-flight chunk hitting the stream we destroyed in fail()
        console.error(`[upload] write failed: ${describeForLog(err)}`);
        fail(500, UPLOAD_ERRORS.internal);
      });
      stream.on("limit", () => fail(413, UPLOAD_ERRORS.tooLarge));
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (head.length < PDF_MAGIC.length) {
          head = Buffer.concat([head, chunk.subarray(0, PDF_MAGIC.length - head.length)]);
          if (head.length === PDF_MAGIC.length && !head.equals(PDF_MAGIC)) fail(400, UPLOAD_ERRORS.notPdf);
        }
      });
      stream.pipe(sink);
    });

    bb.on("field", (field) => {
      // busboy reports a "file" part with no filename as a plain field
      if (field === "file") fail(400, UPLOAD_ERRORS.missingFile);
    });
    bb.on("filesLimit", () => fail(400, UPLOAD_ERRORS.oneFile));
    bb.on("fieldsLimit", () => fail(400, UPLOAD_ERRORS.tooManyParts));
    bb.on("partsLimit", () => fail(400, UPLOAD_ERRORS.tooManyParts));
    bb.on("error", () => fail(400, UPLOAD_ERRORS.malformed));

    bb.on("finish", () => {
      if (settled) return;
      const sink = out;
      if (!sink || filename === null) {
        fail(400, UPLOAD_ERRORS.missingFile);
        return;
      }
      const done = (): void => {
        if (settled) return;
        if (size === 0) return fail(400, UPLOAD_ERRORS.empty);
        if (head.length < PDF_MAGIC.length) return fail(400, UPLOAD_ERRORS.notPdf); // 1-4 byte file
        settled = true;
        resolve({ ok: true, tmpPath, filename: filename ?? "", size });
      };
      // busboy can finish before the write stream has flushed to disk.
      if (sink.writableFinished) done();
      else sink.once("finish", done);
    });

    req.on("close", () => {
      if (!req.complete) fail(400, UPLOAD_ERRORS.aborted);
    });

    req.pipe(bb);
  });
}

/**
 * After an early rejection the client may still be sending. Read and discard the rest so it
 * receives our 4xx instead of a connection reset, but never more than the upload limit:
 * past that, drop the connection.
 */
export function discardRemainingBody(req: IncomingMessage): void {
  if (req.complete) return;
  let drained = 0;
  req.on("data", (chunk: Buffer) => {
    drained += chunk.length;
    if (drained > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES) req.socket.destroy();
  });
  req.resume();
}
