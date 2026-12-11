// Every filesystem path for user files is built here. The original filename never becomes a path:
// files live at <uploadsDir>/<userId>/<docId>.pdf, and the DB stores that path RELATIVE to uploadsDir.
import { unlink } from "node:fs/promises";
import path from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TMP_DIR = ".tmp";

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** "<userId>/<docId>.pdf". Both must be UUIDs, so nothing user-controlled reaches a path. */
export function storedRelPath(userId: string, docId: string): string {
  if (!isUuid(userId) || !isUuid(docId)) throw new Error("storedRelPath: ids must be UUIDs");
  return `${userId}/${docId}.pdf`;
}

/**
 * Resolve `rel` under uploadsDir and refuse anything that lands outside it (or on uploadsDir itself).
 * Every write, rename and unlink of a user file goes through this. The error never includes the path.
 */
export function resolveInside(uploadsDir: string, rel: string): string {
  const root = path.resolve(uploadsDir);
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) throw new Error("refusing a path outside the uploads directory");
  return full;
}

export function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

/** Unlink, treating "already gone" as success (makes delete retryable). */
export async function unlinkIfExists(fullPath: string): Promise<void> {
  try {
    await unlink(fullPath);
  } catch (err) {
    if (!isErrno(err, "ENOENT")) throw err;
  }
}
