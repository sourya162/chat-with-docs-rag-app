// PDF -> positioned text -> blocks. No DB, no model.
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { MAX_TEXT_ITEMS_PER_PAGE } from "../src/config.js";
import { IngestError } from "../src/ingest/errors.js";
import { type Block, itemsToBlocks } from "../src/ingest/layout.js";
import { type PositionedText, openPdf } from "../src/ingest/pdf.js";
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
  scatteredCharsPdf,
  tablePdf,
  twoColumnPdf,
} from "./fixtures/pdfs.js";

async function pagesOf(bytes: Buffer): Promise<Block[][]> {
  const pdf = await openPdf(new Uint8Array(bytes));
  try {
    const pages: Block[][] = [];
    for (let p = 1; p <= pdf.numPages; p++) pages.push(itemsToBlocks((await pdf.pageText(p)).items));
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

/**
 * Runs itemsToBlocks in a worker thread and terminates it after `ms`. A vitest timeout can't fire while
 * synchronous code blocks the event loop, so a super-linear regression would HANG the suite; this FAILS it.
 * layout.ts has only type imports, so Node loads it directly (type stripping).
 */
function layoutInWorker(items: PositionedText[], ms: number): Promise<{ blocks: Block[] } | { timedOut: true }> {
  const url = new URL("../src/ingest/layout.ts", import.meta.url).href;
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     import(workerData.url).then((m) => parentPort.postMessage(m.itemsToBlocks(workerData.items)));`,
    { eval: true, workerData: { url, items } },
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve({ timedOut: true });
    }, ms);
    worker.once("message", (blocks: Block[]) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve({ blocks });
    });
    worker.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("adversarial layout", () => {
  it("19,000 single-character items, ~19,000 columns: layout completes within 5 s (worker-enforced), every character kept, no table", { timeout: 15_000 }, async () => {
    const pdf = await openPdf(new Uint8Array(await scatteredCharsPdf(19_000)));
    let items: PositionedText[];
    try {
      items = (await pdf.pageText(1)).items;
    } finally {
      await pdf.close();
    }
    expect(items.length).toBeGreaterThan(15_000); // the fixture really is adversarial
    expect(items.length).toBeLessThanOrEqual(MAX_TEXT_ITEMS_PER_PAGE);
    const result = await layoutInWorker(items, 5_000);
    if ("timedOut" in result) throw new Error("layout did not finish within 5 s on 19,000 scattered items");
    expect(tables(result.blocks)).toHaveLength(0);
    expect(text(result.blocks).replace(/\s/g, "").length).toBe(items.reduce((n, i) => n + i.str.trim().length, 0));
  });

  it("a page over the item cap is refused before layout", { timeout: 10_000 }, async () => {
    const pdf = await openPdf(new Uint8Array(await scatteredCharsPdf(MAX_TEXT_ITEMS_PER_PAGE + 5_000)));
    try {
      await expect(pdf.pageText(1)).rejects.toEqual(new IngestError("tooComplex"));
    } finally {
      await pdf.close();
    }
  });
});
