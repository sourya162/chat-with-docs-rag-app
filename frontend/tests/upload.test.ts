import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES, validatePdf } from "@/lib/upload";

const file = (name: string, type: string, size: number) => ({ name, type, size });

describe("validatePdf", () => {
  it("accepts a PDF by MIME type or by extension", () => {
    expect(validatePdf(file("report.pdf", "application/pdf", 1000))).toBeNull();
    expect(validatePdf(file("REPORT.PDF", "", 1000))).toBeNull(); // some browsers send no type
  });

  it("rejects non-PDFs", () => {
    expect(validatePdf(file("notes.txt", "text/plain", 10))).toBe("Choose a PDF file.");
    expect(validatePdf(file("image.png", "image/png", 10))).toBe("Choose a PDF file.");
    expect(validatePdf(file("pdf", "", 10))).toBe("Choose a PDF file.");
  });

  it("rejects an empty file", () => {
    expect(validatePdf(file("a.pdf", "application/pdf", 0))).toBe("That file is empty.");
  });

  it("allows exactly 20 MB and rejects one byte more", () => {
    expect(validatePdf(file("a.pdf", "application/pdf", MAX_UPLOAD_BYTES))).toBeNull();
    expect(validatePdf(file("a.pdf", "application/pdf", MAX_UPLOAD_BYTES + 1))).toBe("That file is too large (max 20 MB).");
  });

  it("works on real File objects", () => {
    const real = new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.pdf", { type: "application/pdf" });
    expect(validatePdf(real)).toMatch(/too large/);
  });
});
