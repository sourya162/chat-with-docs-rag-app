import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import type pg from "pg";
import { getUserId, requireAuth } from "../auth/requireAuth.js";
import type { AuthConfig } from "../config.js";
import { deleteDocument, getDocumentStoragePath, insertDocumentNextVersion, listDocuments } from "../db/queries.js";
import type { IngestionScheduler } from "../ingest/queue.js";
import { discardRemainingBody, receiveUpload } from "./receiveUpload.js";
import { isUuid, resolveInside, storedRelPath, unlinkIfExists } from "./storage.js";

export interface DocumentsDeps {
  pool: pg.Pool;
  auth: AuthConfig;
  uploadsDir: string;
  ingestion: IngestionScheduler;
}

export function createDocumentsRouter(deps: DocumentsDeps): Router {
  const { pool, uploadsDir } = deps;
  const router = Router();
  router.use(requireAuth(deps));

  router.post("/upload", async (req, res) => {
    const userId = getUserId(req);
    const result = await receiveUpload(req, uploadsDir);
    if (!result.ok) {
      res.set("Connection", "close");
      res.status(result.status).json({ error: result.error });
      discardRemainingBody(req);
      return;
    }

    // File first, then row: a documents row never exists without its file.
    const docId = randomUUID();
    const relPath = storedRelPath(userId, docId);
    const finalPath = resolveInside(uploadsDir, relPath);
    try {
      await mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });
      await rename(result.tmpPath, finalPath);
    } catch (err) {
      await unlinkIfExists(result.tmpPath);
      throw err;
    }

    let doc;
    try {
      doc = await insertDocumentNextVersion(pool, {
        id: docId,
        userId,
        filename: result.filename,
        storagePath: relPath,
        sizeBytes: result.size,
      });
    } catch (err) {
      await unlinkIfExists(finalPath);
      throw err;
    }
    res.status(201).json({ id: doc.id, filename: doc.filename, version: doc.version, status: doc.status });
    // Background: parse, chunk, embed, store, then processing -> ready | error.
    deps.ingestion.enqueue({ documentId: doc.id, userId });
  });

  router.get("/", async (req, res) => {
    const documents = await listDocuments(pool, getUserId(req));
    res.status(200).json({ documents });
  });

  // Hard delete. Order: file first, then row. If the row delete fails, a retry still works (ENOENT is
  // ignored); the reverse order could leave an orphan file nothing points to.
  router.delete("/:id", async (req, res) => {
    const userId = getUserId(req);
    const id = req.params.id;
    const notFound = (): void => {
      res.status(404).json({ error: "document not found" });
    };
    // Not a uuid -> 404 without querying (pg would throw 22P02 -> 500).
    if (typeof id !== "string" || !isUuid(id)) return notFound();

    const storagePath = await getDocumentStoragePath(pool, userId, id);
    if (storagePath === null) return notFound(); // unknown, or another user's: same 404

    await unlinkIfExists(resolveInside(uploadsDir, storagePath));
    if (!(await deleteDocument(pool, userId, id))) return notFound(); // deleted concurrently
    res.status(204).end();
  });

  return router;
}
