// One ingestion job: file -> pages -> blocks -> chunks -> embeddings -> rows, then ready (or error).
//
// Document text is untrusted: it is stored as is and NEVER logged. Logs carry the document id,
// counts, timings and fixed reason codes only (no filenames, no paths, no raw error messages).
// Memory: one page's text and chunks at a time.
import { readFile } from "node:fs/promises";
import type pg from "pg";
import {
  type ChunkRow,
  deleteChunksForDocument,
  getDocumentForIngestion,
  insertChunks,
  markDocumentError,
  swapInReadyVersion,
} from "../db/queries.js";
import { isErrno, resolveInside, unlinkIfExists } from "../documents/storage.js";
import type { Embedder, Tokenizer } from "../embedding/types.js";
import { type Chunk, chunkPage } from "./chunker.js";
import { INGEST_REASONS, IngestError, type IngestReason } from "./errors.js";
import { itemsToBlocks } from "./layout.js";
import { type PdfHandle, openPdf } from "./pdf.js";
import type { IngestJob } from "./queue.js";

export const EMBED_BATCH_SIZE = 16;

export interface IngestModels {
  tokenizer: Tokenizer;
  embedder: Embedder;
}

export interface IngestDeps {
  pool: pg.Pool;
  uploadsDir: string;
  /** Called inside the job, so a model that can't load (e.g. no network on first run) ends in 'error', not stuck. */
  loadModels: () => Promise<IngestModels>;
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

export async function ingestDocument(deps: IngestDeps, job: IngestJob): Promise<IngestOutcome> {
  const { pool, uploadsDir } = deps;
  const { documentId, userId } = job;
  const started = Date.now();

  const doc = await getDocumentForIngestion(pool, userId, documentId);
  if (!doc) {
    console.log(`[ingest] ${documentId} skipped: document no longer processing`);
    return { status: "gone" };
  }

  let pdf: PdfHandle | null = null;
  try {
    const { tokenizer, embedder } = await deps.loadModels();
    let bytes: Buffer;
    try {
      bytes = await readFile(resolveInside(uploadsDir, doc.storagePath));
    } catch (err) {
      if (isErrno(err, "ENOENT")) throw new IngestError("unreadable"); // file gone (delete in progress, or lost)
      throw err;
    }
    pdf = await openPdf(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));

    let chunkIndex = 0;
    let tableChunks = 0;
    let tableRowSplits = 0;
    for (let page = 1; page <= pdf.numPages; page++) {
      const blocks = itemsToBlocks(await pdf.pageText(page));
      const result = chunkPage(blocks, page, tokenizer);
      tableRowSplits += result.tableRowSplits;
      for (let i = 0; i < result.chunks.length; i += EMBED_BATCH_SIZE) {
        const batch: Chunk[] = result.chunks.slice(i, i + EMBED_BATCH_SIZE);
        const vectors = await embedder.embed(batch.map((c) => c.content));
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
      await deleteChunksForDocument(pool, userId, documentId);
      console.log(`[ingest] ${documentId} stopped: document deleted mid-run`);
      return { status: "gone" };
    }
    const reason: IngestReason = err instanceof IngestError ? err.reason : "failed";
    if (!(err instanceof IngestError)) console.error(`[ingest] ${documentId} unexpected failure: ${safeErrorTag(err)}`);
    await deleteChunksForDocument(pool, userId, documentId);
    await markDocumentError(pool, userId, documentId, INGEST_REASONS[reason]);
    console.log(`[ingest] ${documentId} error: reason=${reason} ms=${Date.now() - started}`);
    return { status: "error", reason };
  } finally {
    await pdf?.close().catch(() => undefined);
  }
}
