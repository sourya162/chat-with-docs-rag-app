// PDF -> positioned text -> blocks. No DB, no model.
import { describe, expect, it } from "vitest";
import { IngestError } from "../src/ingest/errors.js";
import { type Block, itemsToBlocks } from "../src/ingest/layout.js";
import { openPdf } from "../src/ingest/pdf.js";
import {
  BIG_TABLE_HEADER,
  TABLE_HEADER,
  TABLE_ROWS,
  bigTablePdf,
  bigTableRows,
  corruptPdf,
  encryptedPdf,
  manyPagesPdf,
  multiPagePdf,
  scannedPdf,
  tablePdf,
  twoColumnPdf,
} from "./fixtures/pdfs.js";

async function pagesOf(bytes: Buffer): Promise<Block[][]> {
  const pdf = await openPdf(new Uint8Array(bytes));
  try {
    const pages: Block[][] = [];
    for (let p = 1; p <= pdf.numPages; p++) pages.push(itemsToBlocks(await pdf.pageText(p)));
    return pages;
  } finally {
    await pdf.close();
  }
}

const tables = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { kind: "table" }> => b.kind === "table");
const text = (blocks: Block[]) => blocks.filter((b) => b.kind === "text").map((b) => (b.kind === "text" ? b.text : "")).join("\n");

describe("table reconstruction", () => {
  it("rebuilds the 4-column table (right-aligned numbers) with the first row as header", async () => {
    const [page1, page2] = await pagesOf(await tablePdf());
    const found = tables(page1 ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(TABLE_HEADER);
    expect(found[0]?.rows).toEqual(TABLE_ROWS);
    // the prose around it stays prose, in order
    expect(text(page1 ?? [])).toMatch(/MARKER-PROSE-1[\s\S]*MARKER-PROSE-2/);
    expect(text(page1 ?? [])).not.toContain("1,350");
    expect(tables(page2 ?? [])).toHaveLength(0);
    expect(text(page2 ?? [])).toContain("MARKER-PAGE-2");
  });

  it("rebuilds a big table: every row intact, in order", async () => {
    const [page] = await pagesOf(await bigTablePdf(80));
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(BIG_TABLE_HEADER);
    expect(found[0]?.rows).toEqual(bigTableRows(80));
  });

  it("does NOT turn two-column prose into a table, and reads left column before right", async () => {
    const [page] = await pagesOf(await twoColumnPdf());
    expect(tables(page ?? [])).toHaveLength(0);
    const all = text(page ?? []);
    const order = ["LEFTSTART", "LEFTEND", "RIGHTSTART", "RIGHTEND"].map((m) => all.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("pages and failures", () => {
  it("keeps text on its own page", async () => {
    const pages = await pagesOf(await multiPagePdf(3));
    expect(pages).toHaveLength(3);
    pages.forEach((blocks, i) => {
      expect(text(blocks)).toContain(`MARKER-PAGE-${i + 1}`);
      for (const other of [1, 2, 3].filter((p) => p !== i + 1)) expect(text(blocks)).not.toContain(`MARKER-PAGE-${other}`);
    });
  });

  it("a scanned page has no text blocks", async () => {
    const [page] = await pagesOf(await scannedPdf());
    expect(page).toEqual([]);
  });

  it("maps failures to fixed reasons", async () => {
    await expect(openPdf(new Uint8Array(await encryptedPdf()))).rejects.toEqual(new IngestError("password"));
    await expect(openPdf(new Uint8Array(corruptPdf()))).rejects.toEqual(new IngestError("unreadable"));
    await expect(openPdf(new Uint8Array(await manyPagesPdf(301)))).rejects.toEqual(new IngestError("tooManyPages"));
    const ok = await openPdf(new Uint8Array(await manyPagesPdf(300)));
    expect(ok.numPages).toBe(300);
    await ok.close();
  });
});
