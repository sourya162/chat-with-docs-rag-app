// pdfjs-dist wrapper: open once, then read ONE page's positioned text at a time.
import { createRequire } from "node:module";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { MAX_PAGES, MAX_TEXT_ITEMS_PER_PAGE } from "../config.js";
import { IngestError } from "./errors.js";

/** A run of text with its position (PDF user space: origin bottom-left, y grows upwards). */
export interface PositionedText {
  str: string;
  x: number;
  y: number;
  width: number;
  /** ~font size */
  height: number;
}

/** One page's text plus its vertical extent (PDF user space), for finding page headers/footers. */
export interface PageText {
  items: PositionedText[];
  bottom: number;
  top: number;
}

export interface PdfHandle {
  numPages: number;
  /** Text items of one page (1-based). Page resources are released after reading. */
  pageText(pageNumber: number): Promise<PageText>;
  close(): Promise<void>;
}

// pdfjs 6 needs the standard (base-14) font data for PDFs that use them without embedding,
// e.g. Helvetica; without it, it warns and positions can be off.
const STANDARD_FONTS_DIR = `${path.join(
  path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")),
  "standard_fonts",
)}${path.sep}`;

function errorName(err: unknown): string {
  return typeof err === "object" && err !== null && "name" in err && typeof err.name === "string" ? err.name : "";
}

export async function openPdf(bytes: Uint8Array): Promise<PdfHandle> {
  const task = getDocument({
    data: bytes,
    // pdfjs 6 removed isEvalSupported: it no longer compiles anything from PDF data with eval/new Function.
    // Document JavaScript is never executed by getDocument/getTextContent.
    disableFontFace: true,
    standardFontDataUrl: STANDARD_FONTS_DIR,
    verbosity: 0, // errors only; pdfjs warnings could echo document details
  });
  let pdf;
  try {
    pdf = await task.promise;
  } catch (err) {
    await task.destroy().catch(() => undefined);
    throw new IngestError(errorName(err) === "PasswordException" ? "password" : "unreadable");
  }
  if (pdf.numPages > MAX_PAGES) {
    await task.destroy().catch(() => undefined);
    throw new IngestError("tooManyPages");
  }
  const doc = pdf;
  return {
    numPages: doc.numPages,
    async pageText(pageNumber) {
      let page;
      try {
        page = await doc.getPage(pageNumber);
      } catch {
        throw new IngestError("unreadable"); // broken page tree / page dictionary
      }
      try {
        const content = await page.getTextContent();
        // Refuse before layout: its cost grows with the item count, and an adversarial page can have 100k+.
        if (content.items.length > MAX_TEXT_ITEMS_PER_PAGE) throw new IngestError("tooComplex");
        const items: PositionedText[] = [];
        for (const item of content.items) {
          if (!("str" in item) || item.str.trim() === "") continue;
          const [a = 0, b = 0, c = 0, d = 0, x = 0, y = 0] = item.transform as number[];
          const fontSize = Math.hypot(c, d) || Math.hypot(a, b) || item.height;
          items.push({ str: item.str, x, y, width: item.width, height: item.height || fontSize });
        }
        const [, y0 = 0, , y1 = 0] = page.view;
        return { items, bottom: Math.min(y0, y1), top: Math.max(y0, y1) };
      } catch (err) {
        if (err instanceof IngestError) throw err;
        throw new IngestError("unreadable"); // broken content stream, fonts, ...
      } finally {
        page.cleanup();
      }
    },
    // pdfjs 6: destroy the loading task (PDFDocumentProxy.destroy no longer exists).
    close: () => task.destroy(),
  };
}
