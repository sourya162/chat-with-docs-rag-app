import { z } from "zod";
import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_CHARS,
  normalizePassword,
  passwordByteLength,
  passwordCodePoints,
} from "./passwords.js";

// Trimmed + lowercased before validation; stored in this form. A unique index on lower(email) backs it.
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

const maxBytes = (p: string): boolean => passwordByteLength(p) <= MAX_PASSWORD_BYTES;
const maxBytesMessage = `password must be at most ${MAX_PASSWORD_BYTES} bytes`;

// Both limits are checked on the NFC-normalized password: min in code points, max in UTF-8 bytes.
// (zod's .min() counts UTF-16 units, so 4 emoji would pass as "8 characters".)
export const registerBody = z.object({
  email,
  password: z
    .string()
    .transform(normalizePassword)
    .pipe(
      z
        .string()
        .refine(
          (p) => passwordCodePoints(p) >= MIN_PASSWORD_CHARS,
          `password must be at least ${MIN_PASSWORD_CHARS} characters`,
        )
        .refine(maxBytes, maxBytesMessage),
    ),
});

// Login only rejects input that can never be checked safely: empty, or too long for bcrypt
// (which would otherwise truncate and accept any string sharing the first 72 bytes).
// Short-but-nonempty passwords go through the normal compare and get the generic 401.
export const loginBody = z.object({
  email,
  password: z
    .string()
    .transform(normalizePassword)
    .pipe(z.string().min(1, "password is required").refine(maxBytes, maxBytesMessage)),
});

/** Parse a body or throw a 400-ready message. Never echoes input values. */
export function formatZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid request body";
  const field = issue.path.length > 0 ? issue.path.join(".") : "body";
  // Missing / wrong-type fields get a uniform message rather than zod's type jargon.
  if (issue.code === "invalid_type") return `${field} is required`;
  if (field === "email") return "email must be a valid email address";
  return issue.message;
}
