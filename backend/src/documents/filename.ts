// The client's filename is stored in the DB (for display and re-upload versioning) and NEVER used in a path.
export const MAX_FILENAME_CHARS = 255;

// C0 controls, DEL, C1 controls.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Basename only (split on / and \), control characters stripped, NFC, trimmed.
 * Returns null for an empty result, "." / "..", or more than 255 code points (rejected, not truncated,
 * so two different long names can't collapse into one version history).
 */
export function sanitizeFilename(raw: string): string | null {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(CONTROL_CHARS, "").normalize("NFC").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return null;
  if ([...cleaned].length > MAX_FILENAME_CHARS) return null;
  return cleaned;
}
