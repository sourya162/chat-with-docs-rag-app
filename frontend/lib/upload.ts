// Client-side checks are only for a quick, friendly answer. The server is the authority: it checks
// the %PDF- magic bytes and the 20 MB limit itself.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** null = OK to send; otherwise the message to show. */
export function validatePdf(file: Pick<File, "name" | "type" | "size">): string | null {
  const looksPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!looksPdf) return "Choose a PDF file.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) return "That file is too large (max 20 MB).";
  return null;
}
