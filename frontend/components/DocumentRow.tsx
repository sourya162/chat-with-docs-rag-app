"use client";
import { useEffect, useRef } from "react";
import type { VersionNote } from "@/lib/documents";
import { formatBytes, formatDate } from "@/lib/format";
import type { DocumentItem, DocumentStatus } from "@/lib/types";
import { buttonDanger, buttonQuiet } from "./ui";

const STATUS_STYLE: Record<DocumentStatus, string> = {
  processing: "bg-stone-100 text-stone-700",
  ready: "bg-accent-soft text-accent-strong",
  error: "bg-red-50 text-red-800",
};

const STATUS_LABEL: Record<DocumentStatus, string> = {
  processing: "Processing",
  ready: "Ready",
  error: "Error",
};

interface Props {
  doc: DocumentItem;
  note: VersionNote | undefined;
  justUpdated: boolean;
  confirming: boolean;
  deleting: boolean;
  busy: boolean;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}

export function DocumentRow({ doc, note, justUpdated, confirming, deleting, busy, onAskDelete, onCancelDelete, onConfirmDelete }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);

  // Keyboard flow: opening the confirm step focuses Cancel (the safe choice); closing it returns focus.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) deleteRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  return (
    <li
      className={`rounded-lg border p-3 motion-safe:transition-colors ${justUpdated ? "border-accent bg-accent-soft/60" : "border-stone-200"}`}
      onKeyDown={(e) => {
        if (confirming && e.key === "Escape") onCancelDelete();
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-stone-900" title={doc.filename}>
            {doc.filename}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500">
            <span className="font-medium text-stone-600">v{doc.version}</span>
            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${STATUS_STYLE[doc.status]}`}>
              {doc.status === "processing" && <span aria-hidden="true" className="size-1.5 motion-safe:animate-pulse rounded-full bg-stone-500" />}
              {STATUS_LABEL[doc.status]}
            </span>
            <span>{formatBytes(doc.size)}</span>
            <span>{formatDate(doc.created_at)}</span>
          </p>
        </div>
        {!confirming && (
          <button
            ref={deleteRef}
            type="button"
            onClick={onAskDelete}
            disabled={busy}
            className={buttonQuiet}
            aria-label={`Delete ${doc.filename} version ${doc.version}`}
          >
            Delete
          </button>
        )}
      </div>

      {doc.status === "error" && (
        <p className="mt-2 text-xs text-red-800">Could not process: {doc.error ?? "unknown error"}</p>
      )}
      {note?.replaces !== undefined && (
        <p className="mt-2 text-xs text-stone-600">New version: replaces v{note.replaces} when ready.</p>
      )}
      {note?.replacedBy !== undefined && (
        <p className="mt-2 text-xs text-stone-600">Current version, searchable until v{note.replacedBy} is ready.</p>
      )}
      {justUpdated && (
        <p className="mt-2 text-xs font-medium text-accent-strong" role="status">
          Updated to v{doc.version}. The old version was removed.
        </p>
      )}

      {confirming && (
        <div className="mt-3 rounded-lg bg-red-50 p-3" role="group" aria-label={`Confirm deleting ${doc.filename}`}>
          <p className="text-sm text-red-900">
            Delete this document permanently? Its file, search data and any chat answers that cite it are removed.
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={onConfirmDelete} disabled={deleting} className={buttonDanger}>
              {deleting ? "Deleting…" : "Delete permanently"}
            </button>
            <button ref={cancelRef} type="button" onClick={onCancelDelete} disabled={deleting} className={buttonQuiet}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </li>
  );
}
