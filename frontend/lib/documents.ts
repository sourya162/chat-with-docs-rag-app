import type { DocumentItem } from "./types";

export interface VersionNote {
  /** a processing row that will replace an older ready version of the same file */
  replaces?: number;
  /** a ready row that a newer processing upload is about to replace */
  replacedBy?: number;
}

/** Per-row notes for re-uploads: both versions are listed until the new one is ready. */
export function versionNotes(docs: readonly DocumentItem[]): Map<string, VersionNote> {
  const notes = new Map<string, VersionNote>();
  for (const doc of docs) {
    if (doc.status !== "processing") continue;
    const current = docs.find((d) => d.filename === doc.filename && d.status === "ready" && d.version < doc.version);
    if (!current) continue;
    notes.set(doc.id, { ...notes.get(doc.id), replaces: current.version });
    notes.set(current.id, { ...notes.get(current.id), replacedBy: doc.version });
  }
  return notes;
}

/** Rows that vanished between two polls, and the ids of newer versions that took their place. */
export function diffDocuments(
  before: readonly DocumentItem[],
  after: readonly DocumentItem[],
): { removed: DocumentItem[]; replacedBy: string[] } {
  const afterIds = new Set(after.map((d) => d.id));
  const removed = before.filter((d) => !afterIds.has(d.id));
  const replacedBy = removed
    .map((old) => after.find((d) => d.filename === old.filename && d.status === "ready" && d.version > old.version))
    .filter((d): d is DocumentItem => d !== undefined)
    .map((d) => d.id);
  return { removed, replacedBy };
}
