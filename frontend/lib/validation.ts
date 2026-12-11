// Client-side checks before an auth request. The server stays the authority (backend/src/auth/schemas.ts):
// these are deliberately no stricter than it, so they never block a request the server would accept.

export const MIN_PASSWORD_CHARS = 8; // same as the server's MIN_PASSWORD_CHARS
const MAX_EMAIL_CHARS = 254;
// Looser than the server's z.email(): something@something.something, no spaces.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AuthMode = "login" | "register";

export function validateEmail(raw: string): string | null {
  const email = raw.trim();
  if (!email) return "Enter your email.";
  if (email.length > MAX_EMAIL_CHARS || !EMAIL_SHAPE.test(email)) return "Enter a valid email address, like name@example.com.";
  return null;
}

/** Code points after NFC, as the server counts them (so an emoji is 1, "e" + combining accent is 1). */
export function passwordLength(password: string): number {
  return [...password.normalize("NFC")].length;
}

export function validatePassword(password: string, mode: AuthMode): string | null {
  if (!password) return "Enter your password.";
  // Login: any non-empty password goes to the server, like its own rule.
  if (mode === "register" && passwordLength(password) < MIN_PASSWORD_CHARS) {
    return `Password must be at least ${MIN_PASSWORD_CHARS} characters.`;
  }
  return null;
}
