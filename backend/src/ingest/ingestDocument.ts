// One ingestion job: file -> pages -> blocks -> chunks -> embeddings -> rows, then ready (or error).
//
// Document text is untrusted: it is stored as is and NEVER logged. Logs carry the document id,
// counts, timings and fixed reason codes only (no filenames, no paths, no raw error messages).
// Memory: one page's text and chunks at a time.
import { readFile } from "node:fs/promises";
import type pg from "pg";
import { JOB_DEADLINE_MS, MAX_CHUNKS_PER_DOCUMENT } from "../config.js";
import {
  type ChunkRow,
  deleteChunksForDocument,
  getDocumentForIngestion,
  insertChunks,
  markDocumentError,
  swapInReadyVersion,
} from "../db/queries.js";
import { isErrno, resolveInside, unlinkIfExists } from "../documents/storage.js";
import type { EmbeddingModels } from "../embedding/types.js";
import { type Chunk, chunkPage } from "./chunker.js";
import { INGEST_REASONS, IngestError, type IngestReason } from "./errors.js";
import { type TableCarry, edgeLineKeys, layoutPage, repeatedKeys } from "./layout.js";
import { type PdfHandle, openPdf } from "./pdf.js";
import type { IngestJob } from "./queue.js";

export const EMBED_BATCH_SIZE = 16;

/** Same shape as search uses: one tokenizer + embedder pair. */
export type IngestModels = EmbeddingModels;

export interface IngestDeps {
  pool: pg.Pool;
  uploadsDir: string;
  /** Called inside the job, so a model that can't load (e.g. no network on first run) ends in 'error', not stuck. */
  loadModels: () => Promise<IngestModels>;
  /** Defaults come from config.ts; tests shrink them. */
  limits?: Partial<IngestLimits>;
}

export interface IngestLimits {
  maxChunks: number;
  deadlineMs: number;
}

/**
 * Job deadline. check() runs between steps; race() bounds each awaited NON-DB step (model load, file read,
 * pdf open, page text, embedding). DB writes are never raced: an abandoned INSERT could still commit after
 * cleanup. It cannot interrupt synchronous code (layout, chunking): those are bounded by input caps instead.
 */
class Deadline {
  private readonly at: number;
  constructor(ms: number) {
    this.at = Date.now() + ms;
  }
  check(): void {
    if (Date.now() >= this.at) throw new IngestError("timeout");
  }
  async race<T>(work: Promise<T>): Promise<T> {
    this.check();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new IngestError("timeout")), Math.max(0, this.at - Date.now()));
    });
    work.catch(() => undefined); // if we stop waiting, a later rejection must not become unhandled
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export type IngestOutcome =
  | { status: "ready"; pages: number; chunks: number }
  | { status: "error"; reason: IngestReason }
  | { status: "gone" }; // row (or file, during a delete) vanished mid-run: stopped quietly

/** The document row was deleted while we worked: the chunk FK rejects inserts for it. */
class DocumentGone extends Error {
  override name = "DocumentGone";
}

function isFkViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "23503";
}

/** Only an error's class and pg/errno code are safe to log: messages can echo paths or document text. */
function safeErrorTag(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  const code = "code" in err && typeof err.code === "string" ? ` ${err.code}` : "";
  return `${err.name}${code}`;
}

const CLEANUP_DELAYS_MS = [50, 200, 800]; // 4 attempts, ~1 s in total

/** Retry a cleanup step through a short DB blip. Returns false (and logs the error tag) if every attempt failed. */
async function withRetries(documentId: string, step: string, fn: () => Promise<unknown>): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fn();
      return true;
    } catch (err) {
      const delay = CLEANUP_DELAYS_MS[attempt];
      if (delay === undefined) {
        console.error(`[ingest] ${documentId} ${step} failed after ${attempt + 1} attempts: ${safeErrorTag(err)}`);
        return false;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export async function ingestDocument(deps: IngestDeps, job: IngestJob): Promise<IngestOutcome> {
  const { pool, uploadsDir } = deps;
  const { documentId, userId } = job;
  const started = Date.now();
  const limits: IngestLimits = { maxChunks: MAX_CHUNKS_PER_DOCUMENT, deadlineMs: JOB_DEADLINE_MS, ...deps.limits };
  const deadline = new Deadline(limits.deadlineMs);

  const doc = await getDocumentForIngestion(pool, userId, documentId);
  if (!doc) {
    console.log(`[ingest] ${documentId} skipped: document no longer processing`);
    return { status: "gone" };
  }

  let pdf: PdfHandle | null = null;
  let opening: Promise<PdfHandle> | null = null;
  try {
    const { tokenizer, embedder } = await deadline.race(deps.loadModels());
    let bytes: Buffer;
    try {
      bytes = await deadline.race(readFile(resolveInside(uploadsDir, doc.storagePath)));
    } catch (err) {
      if (isErrno(err, "ENOENT")) throw new IngestError("unreadable"); // file gone (delete in progress, or lost)
      throw err;
    }
    opening = openPdf(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    pdf = await deadline.race(opening);

    // Pass 1: running headers/footers can only be told apart after seeing every page. Keeps ~6 keys per page.
    const edgeKeys: string[][] = [];
    for (let page = 1; page <= pdf.numPages; page++) edgeKeys.push(edgeLineKeys(await deadline.race(pdf.pageText(page))));
    const running = repeatedKeys(edgeKeys);

    let chunkIndex = 0;
    let tableChunks = 0;
    let tableRowSplits = 0;
    let carry: TableCarry | undefined; // a table running on from the previous page (one header + caption)
    for (let page = 1; page <= pdf.numPages; page++) {
      const { items, bottom, top } = await deadline.race(pdf.pageText(page));
      const laid = layoutPage(items, { bottom, top, running }, carry);
      carry = laid.carry;
      const blocks = laid.blocks;
      const result = chunkPage(blocks, page, tokenizer);
      if (chunkIndex + result.chunks.length > limits.maxChunks) throw new IngestError("tooMuchText");
      tableRowSplits += result.tableRowSplits;
      for (let i = 0; i < result.chunks.length; i += EMBED_BATCH_SIZE) {
        const batch: Chunk[] = result.chunks.slice(i, i + EMBED_BATCH_SIZE);
        const vectors = await deadline.race(embedder.embed(batch.map((c) => c.content)));
        deadline.check(); // never start a DB write after the deadline
        const rows: ChunkRow[] = batch.map((c, k) => ({ ...c, chunkIndex: chunkIndex + k, embedding: vectors[k] ?? [] }));
        try {
          await insertChunks(pool, userId, documentId, rows);
        } catch (err) {
          if (isFkViolation(err)) throw new DocumentGone();
          throw err;
        }
        chunkIndex += batch.length;
        tableChunks += batch.filter((c) => c.kind === "table").length;
      }
    }
    if (chunkIndex === 0) throw new IngestError("noText");
    deadline.check();

    const swap = await swapInReadyVersion(pool, userId, documentId, pdf.numPages);
    if (!swap.swapped) throw new DocumentGone();
    // After commit: the replaced version's file. The row is already gone, so a failure here only leaves a file.
    for (const rel of swap.replacedStoragePaths) {
      try {
        await unlinkIfExists(resolveInside(uploadsDir, rel));
      } catch (err) {
        console.error(`[ingest] ${documentId} could not remove the replaced version's file: ${safeErrorTag(err)}`);
      }
    }
    console.log(
      `[ingest] ${documentId} ready: pages=${pdf.numPages} chunks=${chunkIndex} table_chunks=${tableChunks}` +
        ` table_row_splits=${tableRowSplits} replaced=${swap.replacedStoragePaths.length} ms=${Date.now() - started}`,
    );
    return { status: "ready", pages: pdf.numPages, chunks: chunkIndex };
  } catch (err) {
    if (err instanceof DocumentGone) {
      // Deleted mid-run: the delete's cascade already removed any chunks we inserted; this is belt and braces.
      await withRetries(documentId, "chunk cleanup", () => deleteChunksForDocument(pool, userId, documentId));
      console.log(`[ingest] ${documentId} stopped: document deleted mid-run`);
      return { status: "gone" };
    }
    const reason: IngestReason = err instanceof IngestError ? err.reason : "failed";
    if (!(err instanceof IngestError)) console.error(`[ingest] ${documentId} unexpected failure: ${safeErrorTag(err)}`);
    // Independent steps, each retried: even if chunk cleanup keeps failing, the row must not stay 'processing'
    // (non-ready chunks are never searched, and restart recovery deletes leftovers).
    await withRetries(documentId, "chunk cleanup", () => deleteChunksForDocument(pool, userId, documentId));
    await withRetries(documentId, "mark error", () => markDocumentError(pool, userId, documentId, INGEST_REASONS[reason]));
    console.log(`[ingest] ${documentId} error: reason=${reason} ms=${Date.now() - started}`);
    return { status: "error", reason };
  } finally {
    if (pdf) await pdf.close().catch(() => undefined);
    else if (opening) void opening.then((late) => late.close(), () => undefined); // open outlived the deadline
  }
}
