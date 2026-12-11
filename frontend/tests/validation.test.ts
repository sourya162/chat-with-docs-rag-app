import { describe, expect, it } from "vitest";
import { passwordLength, validateEmail, validatePassword } from "@/lib/validation";

describe("validateEmail", () => {
  it.each(["a@b.co", "  a@b.co  ", "first.last+tag@sub.example.org", "A@B.CO"])("accepts %j", (e) => {
    expect(validateEmail(e)).toBeNull();
  });

  it.each(["", "   ", "plain", "a@b", "@b.co", "a@.co", "a b@c.co", "a@b .co", "a@@b.co"])("rejects %j", (e) => {
    expect(validateEmail(e)).toMatch(/email/i);
  });

  it("rejects over 254 characters", () => {
    expect(validateEmail(`${"a".repeat(250)}@b.co`)).not.toBeNull();
  });
});

describe("validatePassword", () => {
  it("counts code points after NFC, like the server", () => {
    expect(passwordLength("😀😀😀😀😀😀😀")).toBe(7); // 14 UTF-16 units
    expect(passwordLength("é".repeat(8))).toBe(8); // composes to é
  });

  it("register: 7 code points fail, 8 pass", () => {
    expect(validatePassword("1234567", "register")).toMatch(/at least 8/);
    expect(validatePassword("12345678", "register")).toBeNull();
    expect(validatePassword("😀😀😀😀😀😀😀", "register")).toMatch(/at least 8/); // .length would say 14
    expect(validatePassword("😀😀😀😀😀😀😀😀", "register")).toBeNull();
  });

  it("login: only non-empty, like the server", () => {
    expect(validatePassword("", "login")).not.toBeNull();
    expect(validatePassword("short", "login")).toBeNull();
  });
});
