import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import type pg from "pg";
import { getUserId, requireAuth } from "../auth/requireAuth.js";
import type { AuthConfig } from "../config.js";
import { insertDocumentNextVersion, listDocuments } from "../db/queries.js";
import { discardRemainingBody, receiveUpload } from "./receiveUpload.js";
import { resolveInside, storedRelPath, unlinkIfExists } from "./storage.js";

export interface DocumentsDeps {
  pool: pg.Pool;
  auth: AuthConfig;
  uploadsDir: string;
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

    try {
      const doc = await insertDocumentNextVersion(pool, {
        id: docId,
        userId,
        filename: result.filename,
        storagePath: relPath,
        sizeBytes: result.size,
      });
      res.status(201).json({ id: doc.id, filename: doc.filename, version: doc.version, status: doc.status });
    } catch (err) {
      await unlinkIfExists(finalPath);
      throw err;
    }
  });

  router.get("/", async (req, res) => {
    const documents = await listDocuments(pool, getUserId(req));
    res.status(200).json({ documents });
  });

  return router;
}
