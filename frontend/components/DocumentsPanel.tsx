"use client";
import { type ChangeEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, deleteDocument, listDocuments, uploadDocument } from "@/lib/api";
import { diffDocuments, versionNotes } from "@/lib/documents";
import type { DocumentItem } from "@/lib/types";
import { validatePdf } from "@/lib/upload";
import { DocumentRow } from "./DocumentRow";
import { Skeleton } from "./Skeleton";
import { card, errorText } from "./ui";

const POLL_MS = 2000;
const UPDATED_NOTE_MS = 6000;

function message(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}

export function DocumentsPanel({ onDocumentsRemoved }: { onDocumentsRemoved: () => void }) {
  const [docs, setDocs] = useState<DocumentItem[] | null>(null); // null = first load
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [updatedIds, setUpdatedIds] = useState<ReadonlySet<string>>(new Set());
  const docsRef = useRef<DocumentItem[] | null>(null);
  const inFlight = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const inputId = useId();

  const apply = useCallback(
    (next: DocumentItem[]) => {
      const prev = docsRef.current;
      docsRef.current = next;
      setDocs(next);
      setLoadError(null);
      if (!prev) return;
      const { removed, replacedBy } = diffDocuments(prev, next);
      if (removed.length > 0) onDocumentsRemoved(); // cited Q&A for those versions is gone server-side
      if (replacedBy.length > 0) {
        setUpdatedIds((s) => new Set([...s, ...replacedBy]));
        setTimeout(() => {
          setUpdatedIds((s) => new Set([...s].filter((id) => !replacedBy.includes(id))));
        }, UPDATED_NOTE_MS);
      }
    },
    [onDocumentsRemoved],
  );

  const applyError = useCallback((err: unknown) => {
    if (!(err instanceof ApiError && err.status === 401)) setLoadError(message(err));
  }, []);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await listDocuments().then(apply, applyError);
    } finally {
      inFlight.current = false;
    }
  }, [apply, applyError]);

  useEffect(() => {
    listDocuments().then(apply, applyError);
  }, [apply, applyError]);

  // Poll only while something is still being processed.
  const anyProcessing = docs?.some((d) => d.status === "processing") ?? false;
  useEffect(() => {
    if (!anyProcessing) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyProcessing, refresh]);

  const onFileChosen = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // choosing the same file again still fires change
    if (!file) return;
    setUploadError(null);
    const invalid = validatePdf(file);
    if (invalid) {
      setUploadError(invalid);
      return;
    }
    setUploading(true);
    try {
      await uploadDocument(file);
      await refresh();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setUploadError(message(err));
    } finally {
      setUploading(false);
    }
  };

  const onConfirmDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await deleteDocument(id);
    } catch (err) {
      // 404 = already gone: refreshing below shows the truth either way.
      if (err instanceof ApiError && err.status === 401) return;
      if (!(err instanceof ApiError && err.status === 404)) setLoadError(message(err));
    } finally {
      setDeletingId(null);
      setConfirmId(null);
    }
    await refresh();
    fileInputRef.current?.focus();
  };

  const notes = docs ? versionNotes(docs) : new Map();

  return (
    <section aria-labelledby={headingId} className={`${card} flex flex-col p-5 sm:p-6`}>
      <div className="mb-5 flex items-center justify-between gap-3">
        <h2 id={headingId} className="text-base font-semibold">
          Documents
        </h2>
        <label
          htmlFor={inputId}
          className={`inline-flex cursor-pointer items-center rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-strong focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${uploading ? "pointer-events-none opacity-50" : ""}`}
        >
          {uploading ? "Uploading…" : "Upload PDF"}
          <input
            ref={fileInputRef}
            id={inputId}
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            disabled={uploading}
            onChange={onFileChosen}
          />
        </label>
      </div>
      <p className="-mt-3 mb-4 text-xs text-stone-500">
        PDF up to 20 MB. Uploading a file with the same name replaces the old version.
      </p>

      <div aria-live="polite" className="space-y-2">
        {uploadError && <p className={errorText}>{uploadError}</p>}
        {loadError && <p className={errorText}>{loadError}</p>}
      </div>

      {docs === null ? (
        <ul aria-busy="true" aria-label="Loading documents" className="mt-2 space-y-3">
          {[0, 1, 2].map((i) => (
            <li key={i} className="rounded-lg border border-stone-100 p-3">
              <Skeleton className="mb-2 h-4 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </li>
          ))}
        </ul>
      ) : docs.length === 0 ? (
        <div className="mt-2 rounded-lg border border-dashed border-stone-300 px-4 py-10 text-center">
          <p className="text-sm font-medium text-stone-700">No documents yet</p>
          <p className="mt-1 text-sm text-stone-500">Upload a PDF to start asking questions about it.</p>
        </div>
      ) : (
        <ul className="mt-2 space-y-2">
          {docs.map((doc) => (
            <DocumentRow
              key={doc.id}
              doc={doc}
              note={notes.get(doc.id)}
              justUpdated={updatedIds.has(doc.id)}
              confirming={confirmId === doc.id}
              deleting={deletingId === doc.id}
              busy={deletingId !== null}
              onAskDelete={() => setConfirmId(doc.id)}
              onCancelDelete={() => setConfirmId(null)}
              onConfirmDelete={() => void onConfirmDelete(doc.id)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
