/** Server limit for a question: 500 Unicode code points AFTER trimming (not UTF-16 units). */
export const MAX_QUESTION_CHARS = 500;

/** Same count as the server's `[...q].length`: an emoji is 1, not 2. */
export function codePointLength(s: string): number {
  return [...s].length;
}
