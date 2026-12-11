// The ONLY strings ever stored in documents.error_message and shown to the user.
// Raw exception text never leaves the server (it can contain paths or document content).
export const INGEST_REASONS = {
  noText: "no extractable text (scanned PDF?)",
  password: "password-protected PDF",
  tooManyPages: "too many pages (max 300)",
  unreadable: "could not read PDF",
  tooComplex: "page too complex to read (too many text pieces)",
  tooMuchText: "too much text (max 5000 chunks)",
  timeout: "took too long to process",
  interrupted: "interrupted by a restart; upload again",
  failed: "processing failed",
} as const;

export type IngestReason = keyof typeof INGEST_REASONS;

export class IngestError extends Error {
  constructor(readonly reason: IngestReason) {
    super(INGEST_REASONS[reason]);
    this.name = "IngestError";
  }
}
