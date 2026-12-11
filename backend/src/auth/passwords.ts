import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

export const MIN_PASSWORD_CHARS = 8;
/** bcrypt silently ignores bytes past 72, so anything longer is rejected, never truncated. */
export const MAX_PASSWORD_BYTES = 72;

/**
 * NFC-normalize so the same visible password matches across OSes (macOS can produce
 * decomposed "é" = "e" + U+0301). Apply BEFORE the byte check and before hash/compare.
 */
export function normalizePassword(password: string): string {
  return password.normalize("NFC");
}

/** Length in Unicode code points (what a user counts as characters), not UTF-16 units: "😀" is 1, not 2. */
export function passwordCodePoints(password: string): number {
  return [...password].length;
}

export function passwordByteLength(password: string): number {
  return Buffer.byteLength(password, "utf8");
}

export type VerifyPassword = (password: string, hash: string) => Promise<boolean>;

export function hashPassword(password: string, cost: number): Promise<string> {
  return bcrypt.hash(password, cost);
}

export const verifyPassword: VerifyPassword = (password, hash) => bcrypt.compare(password, hash);

/**
 * A real bcrypt hash of random bytes, at the same cost as user hashes. Login compares
 * against it when the email is unknown, so both failure paths do one bcrypt compare.
 */
export function makeDummyHash(cost: number): Promise<string> {
  return hashPassword(randomBytes(32).toString("hex"), cost);
}
