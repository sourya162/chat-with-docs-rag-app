import { describe, expect, it } from "vitest";
import { MAX_QUESTION_CHARS, codePointLength } from "@/lib/text";

describe("codePointLength", () => {
  it("counts code points, not UTF-16 units", () => {
    expect("😀".length).toBe(2);
    expect(codePointLength("😀")).toBe(1);
    expect(codePointLength("a😀b")).toBe(3);
    expect(codePointLength("")).toBe(0);
  });

  it("500 emoji fit the limit, 501 don't", () => {
    expect(codePointLength("😀".repeat(500))).toBe(MAX_QUESTION_CHARS);
    expect("😀".repeat(500).length).toBe(1000);
    expect(codePointLength("😀".repeat(501))).toBeGreaterThan(MAX_QUESTION_CHARS);
  });

  it("matches the server's [...s].length, including combining marks and ZWJ sequences", () => {
    for (const s of ["é", "👩‍👩‍👧", "🇫🇷", "日本語", "\ud800"]) {
      expect(codePointLength(s)).toBe([...s].length);
    }
  });
});
