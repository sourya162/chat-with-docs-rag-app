// PDF -> positioned text -> blocks. No DB, no model.
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { MAX_TEXT_ITEMS_PER_PAGE } from "../src/config.js";
import { IngestError } from "../src/ingest/errors.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import { chunkPage } from "../src/ingest/chunker.js";
import { type Block, type TableCarry, edgeLineKeys, itemsToBlocks, layoutPage, repeatedKeys } from "../src/ingest/layout.js";
import { type PageText, type PositionedText, openPdf } from "../src/ingest/pdf.js";
import {
  BIG_TABLE_HEADER,
  CROSS_REFERENCE,
  FIRST_HEADER,
  FIRST_ROWS,
  DIFFERENT_HEADER,
  KEYED_CAPTION,
  KEYED_HEADER,
  KEYED_PAGE1_ROWS,
  TOP_ALIGNED_HEADER,
  keyedRowCells,
  topAlignedCells,
  topAlignedKeyedPdf,
  topAlignedRows,
  keyedRows,
  keyedTablePdf,
  NOTE_HEADER,
  NUMERIC_FIRST_ROWS,
  NOTE_LINE,
  NOTE_ROWS,
  RUNNING_FOOTER,
  PARAGRAPH_TAIL,
  RUNNING_HEADER,
  SECOND_CAPTION,
  SECOND_HEADER,
  SECOND_ROWS,
  SECTION_CAPTION,
  SECTION_BODY,
  SECTION_HEADER,
  TABLE_HEADER,
  TEXT_TABLE,
  TOP_HEADER,
  TOTALS_FOOTER,
  WRAPPED_HEADER,
  WRAPPED_ROWS,
  YEAR_HEADER,
  YEAR_ROWS,
  TABLE_ROWS,
  bigTablePdf,
  bigTableRows,
  corruptPdf,
  encryptedPdf,
  manyPagesPdf,
  longTextTablePdf,
  longTextTableRows,
  multiPagePdf,
  numericFirstPdf,
  paragraphAboveTablePdf,
  pageOfOnePdf,
  repeatedTopHeaderPdf,
  runningFooterPdf,
  runningFooterRows,
  scannedPdf,
  scatteredCharsPdf,
  sectionRowsPdf,
  tableNoteRowPdf,
  topHeaderRows,
  textTablePdf,
  tablePdf,
  totalRow,
  totalRowsPdf,
  twoColumnPdf,
  twoTablesPdf,
  wrappedHeaderPdf,
  yearHeaderPdf,
} from "./fixtures/pdfs.js";

/** Same two passes as ingestion: running-line keys of every page first, then layout (carry threaded page to page). */
async function pagesOf(bytes: Buffer): Promise<Block[][]> {
  const pdf = await openPdf(new Uint8Array(bytes));
  try {
    const texts: PageText[] = [];
    for (let p = 1; p <= pdf.numPages; p++) texts.push(await pdf.pageText(p));
    const running = repeatedKeys(texts.map(edgeLineKeys));
    let carry: TableCarry | undefined;
    return texts.map((t) => {
      const laid = layoutPage(t.items, { bottom: t.bottom, top: t.top, running }, carry);
      carry = laid.carry;
      return laid.blocks;
    });
  } finally {
    await pdf.close();
  }
}

const tables = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { kind: "table" }> => b.kind === "table");
/** Every string on the page, prose and table cells alike. */
const allText = (blocks: Block[]) =>
  blocks.map((b) => (b.kind === "text" ? b.text : [b.header, ...b.rows].flat().join(" "))).join("\n");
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

describe("table headers", () => {
  it("merges a header wrapped over two lines into one row", async () => {
    const [page] = await pagesOf(await wrappedHeaderPdf());
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(WRAPPED_HEADER);
    expect(found[0]?.rows).toEqual(WRAPPED_ROWS);
  });

  it("attaches a one-cell header line directly above (aligned with a column) and merges it in", async () => {
    const [page] = await pagesOf(await wrappedHeaderPdf(true));
    const found = tables(page ?? []);
    expect(found[0]?.header).toEqual(["Line item", "Current quarter", "Restated Prior quarter", "Change (%)"]);
    expect(found[0]?.rows).toEqual(WRAPPED_ROWS);
    expect(text(page ?? [])).not.toContain("Restated");
  });

  it.each([false, true])("a table that starts with a numeric row gets an empty header; the first row stays data (prose directly above: %s)", async (close) => {
    const [page] = await pagesOf(await numericFirstPdf(close));
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(["", "", ""]);
    expect(found[0]?.rows).toEqual(NUMERIC_FIRST_ROWS);
    expect(found[0]?.caption).toBeUndefined(); // a blank line apart, or over 120 chars
    expect(text(page ?? [])).toContain("MARKER-PROSE-1");
  });

  it("a header of bare years (2024 | 2023) is a header, not data", async () => {
    const [page] = await pagesOf(await yearHeaderPdf());
    expect(tables(page ?? [])[0]?.header).toEqual(YEAR_HEADER);
    expect(tables(page ?? [])[0]?.rows).toEqual(YEAR_ROWS);
  });

  it("30 text rows before the first number: the header is capped, so the first row is the header and the rest stay data", async () => {
    const [page] = await pagesOf(await longTextTablePdf());
    const [header, ...body] = longTextTableRows();
    expect(tables(page ?? [])).toHaveLength(1);
    expect(tables(page ?? [])[0]?.header).toEqual(header);
    expect(tables(page ?? [])[0]?.rows).toEqual(body);
  });

  it("a table with no numbers keeps its first row as header", async () => {
    const [page] = await pagesOf(await textTablePdf());
    expect(tables(page ?? [])[0]?.header).toEqual(TEXT_TABLE[0]);
    expect(tables(page ?? [])[0]?.rows).toEqual(TEXT_TABLE.slice(1));
  });
});

describe("wrapped cells (vertically centred)", () => {
  it("lines half a line above and below the key line are one row: a 2-line cell is one cell, 'Item' / 'No.' one header cell", async () => {
    const [page1] = await pagesOf(await keyedTablePdf());
    const found = tables(page1 ?? []);
    expect(found[0]?.header).toEqual(KEYED_HEADER);
    const rows = keyedRows();
    for (const n of [1, 3, 11, 21]) expect(found[0]?.rows).toContainEqual(keyedRowCells(rows[n - 1] as (typeof rows)[number]));
    expect(found[0]?.rows.some((r) => r[0] === "" && r[2] === "stage 1")).toBe(false); // no torn-off fragment row
  });
});

/** Positioned items for one line: [x, text] cells at baseline y (font 12, ~6 pt per char). */
const at = (y: number, cells: Array<[number, string]>): PositionedText[] =>
  cells.map(([x, str]) => ({ str, x, y, width: str.length * 6, height: 12 }));
const keyRow = (y: number, n: number): PositionedText[] => at(y, [[57, String(n)], [120, `Topic ${n}`], [320, `Result ${n}`], [500, "R"]]);

describe("keyed tables (first column 1, 2, 3, ...)", () => {
  it("page 1: every row whole, in order, wrapped cells (2 and 3 lines, centred) joined; header 'Item No.'", async () => {
    const [page1] = await pagesOf(await keyedTablePdf());
    const found = tables(page1 ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(KEYED_HEADER);
    const expected = keyedRows().slice(0, KEYED_PAGE1_ROWS).map(keyedRowCells);
    const last = keyedRows()[KEYED_PAGE1_ROWS - 1];
    expected[KEYED_PAGE1_ROWS - 1] = keyedRowCells({ ...(last as NonNullable<typeof last>), result: last?.result.slice(0, 1) ?? [] });
    expect(found[0]?.rows).toEqual(expected);
  });

  it("page 2: a cell's 2nd line cut off by the page break is a keyless row of its own, never header", async () => {
    const [, page2] = await pagesOf(await keyedTablePdf());
    const found = tables(page2 ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(KEYED_HEADER);
    const last = keyedRows()[KEYED_PAGE1_ROWS - 1];
    expect(found[0]?.rows[0]).toEqual(["", "", last?.result[1], ""]);
    expect(found[0]?.rows.slice(1)).toEqual(keyedRows().slice(KEYED_PAGE1_ROWS).map(keyedRowCells));
  });

  it("top-aligned wrapped cells (continuation lines below the key, 2 in a row) join the row above, the last row's too", async () => {
    const [page] = await pagesOf(await topAlignedKeyedPdf());
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(TOP_ALIGNED_HEADER);
    expect(found[0]?.rows).toEqual(topAlignedRows().map(topAlignedCells));
  });

  it("tight rows: fragments below one key and above the next, closer to each other (6.5 pt) than to their keys (7.5 pt), each join their own row", () => {
    const items = [
      ...at(600, [[57, "No."], [120, "Topic"], [320, "Result"], [500, "Ref"]]),
      ...keyRow(580, 1),
      ...keyRow(560, 2),
      ...at(552.5, [[320, "tail two"]]),
      ...at(546, [[120, "head three"]]),
      ...keyRow(538.5, 3),
      ...keyRow(521, 4),
    ];
    const found = tables(itemsToBlocks(items));
    expect(found[0]?.rows).toEqual([
      ["1", "Topic 1", "Result 1", "R"],
      ["2", "Topic 2", "Result 2 tail two", "R"],
      ["3", "head three Topic 3", "Result 3", "R"],
      ["4", "Topic 4", "Result 4", "R"],
    ]);
  });

  it("a keyless line exactly halfway between two keys (equal gaps) joins the upper row", () => {
    const items = [
      ...at(600, [[57, "No."], [120, "Topic"], [320, "Result"], [500, "Ref"]]),
      ...keyRow(576, 1),
      ...keyRow(552, 2),
      ...at(540, [[120, "two more"]]),
      ...keyRow(528, 3),
      ...keyRow(504, 4),
    ];
    expect(tables(itemsToBlocks(items))[0]?.rows[1]).toEqual(["2", "Topic 2 two more", "Result 2", "R"]);
  });

  it("a row with an empty first cell, a whole row gap from both neighbours, stays a row of its own", () => {
    const items = [
      ...at(600, [[57, "No."], [120, "Topic"], [320, "Result"], [500, "Ref"]]),
      ...keyRow(582, 1),
      ...keyRow(564, 2),
      ...at(546, [[120, "Shared kit"], [320, "on order"]]),
      ...keyRow(528, 3),
      ...keyRow(510, 4),
    ];
    expect(tables(itemsToBlocks(items))[0]?.rows.slice(1, 4)).toEqual([
      ["2", "Topic 2", "Result 2", "R"],
      ["", "Shared kit", "on order", ""],
      ["3", "Topic 3", "Result 3", "R"],
    ]);
  });

  it("an integer first column that doesn't rise (amounts) is no key: a 2nd header line a row gap below stays header", () => {
    const items = [
      ...at(600, [[57, "Qty"], [120, "Item"], [320, "Note"]]),
      ...at(578, [[120, "(each)"], [320, "(text)"]]),
      ...at(560, [[57, "12"], [120, "Bolts"], [320, "ok"]]),
      ...at(542, [[57, "5"], [120, "Nuts"], [320, "ok"]]),
      ...at(524, [[57, "30"], [120, "Gears"], [320, "low"]]),
    ];
    const found = tables(itemsToBlocks(items));
    expect(found[0]?.header).toEqual(["Qty", "Item (each)", "Note (text)"]);
    expect(found[0]?.rows.map((r) => r[0])).toEqual(["12", "5", "30"]);
  });

  // A keyless line 9 pt under the first row (rows 18 pt apart): a keyed table would glue it to that row,
  // a plain table keeps it as a row of its own. So the row count shows whether the column counted as keys.
  const labelTable = (labels: string[]): PositionedText[] => [
    ...at(620, [[57, "Period"], [120, "Sales"], [320, "Notes"]]),
    ...at(600, [[57, labels[0] ?? ""], [120, "10"], [320, "first"]]),
    ...at(591, [[120, "(est.)"]]),
    ...labels.slice(1).flatMap((l, r) => at(582 - r * 18, [[57, l], [120, `${20 + r}`], [320, "next"]])),
  ];

  it.each([
    ["Q1..Q4", ["Q1", "Q2", "Q3", "Q4"]],
    ["H1/H2", ["H1", "H2", "H3"]],
    ["FY24..FY27", ["FY24", "FY25", "FY26", "FY27"]],
    ["years 2019..2022", ["2019", "2020", "2021", "2022"]],
    ["FY2024..FY2026", ["FY2024", "FY2025", "FY2026"]],
  ])("a first column of period labels (%s) is not a key", (_, labels) => {
    const rows = tables(itemsToBlocks(labelTable(labels)))[0]?.rows ?? [];
    expect(rows).toHaveLength(labels.length + 1);
    expect(rows[1]).toEqual(["", "(est.)", ""]);
  });

  it("ids with 3+ digits (P001..P004) are keys: the line under the first row joins it", () => {
    const rows = tables(itemsToBlocks(labelTable(["P001", "P002", "P003", "P004"])))[0]?.rows ?? [];
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual(["P001", "10 (est.)", "first"]);
  });

  it("repeated ids (A100, A100, A100) are no keys", () => {
    expect(tables(itemsToBlocks(labelTable(["A100", "A100", "A100", "A100"])))[0]?.rows).toHaveLength(5);
  });

  it("an unkeyed table keeps an indented line right under its last row as prose", () => {
    const items = [
      ...at(620, [[57, "Item"], [200, "Now"], [300, "Before"]]),
      ...at(600, [[57, "Alpha"], [200, "1.5"], [300, "2.5"]]),
      ...at(586, [[57, "Beta"], [200, "4.5"], [300, "5.5"]]),
      ...at(572, [[57, "Gamma"], [200, "7.5"], [300, "8.5"]]),
      ...at(560, [[300, "draft"]]),
    ];
    const blocks = itemsToBlocks(items);
    expect(tables(blocks)[0]?.rows).toEqual([["Alpha", "1.5", "2.5"], ["Beta", "4.5", "5.5"], ["Gamma", "7.5", "8.5"]]);
    expect(text(blocks)).toContain("draft");
  });

  it.each([
    ["in the first column (short enough to align with it)", [57, "Note"], 552],
    ["after a paragraph break", [320, "see the appendix"], 540],
  ] as const)("a line under a keyed table's last row %s stays prose", (_, [x, str], y) => {
    // last row at 564: 552 is 12 pt below (no paragraph break), 540 is 24 pt below (a paragraph break)
    const items = [...at(620, [[57, "No."], [120, "Topic"], [320, "Result"], [500, "Ref"]]), ...keyRow(600, 1), ...keyRow(582, 2), ...keyRow(564, 3), ...at(y, [[x, str]])];
    const blocks = itemsToBlocks(items);
    expect(tables(blocks)[0]?.rows).toEqual([1, 2, 3].map((n) => [String(n), `Topic ${n}`, `Result ${n}`, "R"]));
    expect(text(blocks)).toContain(str);
  });

  it("justified prose split into 2 cells by wide word gaps, around full-width one-cell lines, keeps its reading order (lines straddling the gutter are never rows)", () => {
    // multi-cell / one-cell / one-cell / multi-cell / one-cell / one-cell / multi-cell: prose, never a run
    const items = [
      ...at(600, [[57, "J1a the opening words of"], [300, "J1b this paragraph"]]),
      ...at(586, [[57, "J2 a line set without wide gaps between its words at all"]]),
      ...at(572, [[57, "J3 another plain line of the same paragraph here"]]),
      ...at(558, [[57, "J4a more words that are"], [300, "J4b spread out wide"]]),
      ...at(544, [[57, "J5 a plain line again with ordinary spacing in it"]]),
      ...at(530, [[57, "J6 and one more plain line in the paragraph"]]),
      ...at(516, [[57, "J7a the closing words of"], [300, "J7b the paragraph"]]),
    ];
    const blocks = itemsToBlocks(items);
    expect(tables(blocks)).toHaveLength(0);
    const all = text(blocks);
    const order = ["J1a", "J1b", "J2", "J3", "J4a", "J4b", "J5", "J6", "J7a", "J7b"].map((m) => all.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("a table continued on the next page", () => {
  it("with the same header repeated: the header is kept once (not as a row), the caption carries over", async () => {
    const [, page2] = await pagesOf(await keyedTablePdf("repeat"));
    const found = tables(page2 ?? []);
    expect(found[0]?.header).toEqual(KEYED_HEADER);
    expect(found[0]?.caption).toBe(KEYED_CAPTION);
    expect(found[0]?.rows.some((r) => r[0] === "Item No." || r[1] === "Subject")).toBe(false);
  });

  it("with no header: it inherits the previous page's header and caption; the cut-off line is a data row", async () => {
    const [, page2] = await pagesOf(await keyedTablePdf("none"));
    const found = tables(page2 ?? []);
    expect(found[0]?.header).toEqual(KEYED_HEADER);
    expect(found[0]?.caption).toBe(KEYED_CAPTION);
    expect(found[0]?.rows[0]).toEqual(["", "", keyedRows()[KEYED_PAGE1_ROWS - 1]?.result[1], ""]);
    expect(found[0]?.rows).toHaveLength(40 - KEYED_PAGE1_ROWS + 1);
  });

  it("with a header of its own: a new table, it inherits nothing", async () => {
    const [, page2] = await pagesOf(await keyedTablePdf("different"));
    const found = tables(page2 ?? []);
    expect(found[0]?.header).toEqual(DIFFERENT_HEADER);
    expect(found[0]?.caption).toBeUndefined();
  });

  it("numbering that starts again (1 after 22): a new table, it inherits nothing", async () => {
    const [, page2] = await pagesOf(await keyedTablePdf("none", true));
    const found = tables(page2 ?? []);
    expect(found[0]?.header).not.toEqual(KEYED_HEADER);
    expect(found[0]?.caption).toBeUndefined();
  });

  it("a different column count, or prose before the table, inherits nothing; a page ending in prose passes nothing on", async () => {
    const carry: TableCarry = { header: ["A", "B", "C", "D"], caption: "Carried" };
    const threeCols = [
      ...at(600, [[57, "Alpha"], [200, "1.5"], [300, "2.5"]]),
      ...at(586, [[57, "Beta"], [200, "3.5"], [300, "4.5"]]),
      ...at(572, [[57, "Gamma"], [200, "5.5"], [300, "6.5"]]),
    ];
    const laid = layoutPage(threeCols, undefined, carry);
    expect(tables(laid.blocks)[0]?.header).toEqual(["", "", ""]);
    expect(tables(laid.blocks)[0]?.caption).toBeUndefined();
    expect(laid.carry?.header).toEqual(["", "", ""]); // ends in a table: passed on as is

    const fourCols = [...at(600, [[57, "Intro text for the page."]]), ...at(560, [[57, "Alpha"], [200, "1.5"], [300, "2.5"], [400, "x"]]), ...at(546, [[57, "Beta"], [200, "3.5"], [300, "4.5"], [400, "y"]]), ...at(532, [[57, "Gamma"], [200, "5.5"], [300, "6.5"], [400, "z"]]), ...at(500, [[57, "Closing words."]])];
    const afterProse = layoutPage(fourCols, undefined, carry);
    expect(tables(afterProse.blocks)[0]?.caption).toBeUndefined();
    expect(tables(afterProse.blocks)[0]?.header).toEqual(["", "", "", ""]);
    expect(afterProse.carry).toBeUndefined();
  });

  const keyedCarry: TableCarry = { header: ["No.", "Topic", "Result", "Ref"], caption: "Carried", lastKey: "3" };

  it("a header-less table after an UNKEYED table inherits nothing (same column count, numeric first row)", () => {
    const carry: TableCarry = { header: ["Region", "Q1", "Q2", "Q3"], caption: "Carried" };
    const items = [
      ...at(600, [[57, "Alpha"], [200, "1.5"], [300, "2.5"], [400, "3.5"]]),
      ...at(586, [[57, "Beta"], [200, "4.5"], [300, "5.5"], [400, "6.5"]]),
      ...at(572, [[57, "Gamma"], [200, "7.5"], [300, "8.5"], [400, "9.5"]]),
    ];
    const found = tables(layoutPage(items, undefined, carry).blocks);
    expect(found[0]?.header).toEqual(["", "", "", ""]);
    expect(found[0]?.caption).toBeUndefined();
  });

  it("an id-keyed table (P004, P005, ...) after an integer-keyed one inherits nothing", () => {
    const items = [4, 5, 6].flatMap((n, r) => at(600 - r * 18, [[57, `P00${n}`], [120, `Topic ${n}`], [320, `Result ${n}`], [500, "R"]]));
    const found = tables(layoutPage(items, undefined, keyedCarry).blocks);
    expect(found[0]?.header).toEqual(["", "", "", ""]);
    expect(found[0]?.caption).toBeUndefined();
  });

  it("a keyed table continuing the numbering but with a blank-corner header keeps that header and inherits nothing", () => {
    const items = [...at(620, [[120, "Area"], [320, "Outcome"], [500, "Code"]]), ...keyRow(600, 4), ...keyRow(582, 5), ...keyRow(564, 6)];
    const found = tables(layoutPage(items, undefined, keyedCarry).blocks);
    expect(found[0]?.header).toEqual(["", "Area", "Outcome", "Code"]);
    expect(found[0]?.caption).toBeUndefined();
    expect(found[0]?.rows).toHaveLength(3);
  });

  it("an unkeyed table repeating the previous header exactly gets the caption (header kept once)", () => {
    const carry: TableCarry = { header: ["Item", "Now", "Before"], caption: "Carried" };
    const items = [
      ...at(620, [[57, "Item"], [200, "Now"], [300, "Before"]]),
      ...at(600, [[57, "Alpha"], [200, "1.5"], [300, "2.5"]]),
      ...at(586, [[57, "Beta"], [200, "4.5"], [300, "5.5"]]),
      ...at(572, [[57, "Gamma"], [200, "7.5"], [300, "8.5"]]),
    ];
    const found = tables(layoutPage(items, undefined, carry).blocks);
    expect(found[0]?.header).toEqual(["Item", "Now", "Before"]);
    expect(found[0]?.caption).toBe("Carried");
    expect(found[0]?.rows).toHaveLength(3);
  });

  it("every chunk of the table, on both pages, starts with the caption and the header", async () => {
    const tok = await loadBgeTokenizer();
    const pages = await pagesOf(await keyedTablePdf("repeat"));
    const chunks = pages.flatMap((blocks, i) => chunkPage(blocks, i + 1, tok, { maxTokens: 120, overlapTokens: 10 }).chunks);
    const tableChunks = chunks.filter((c) => c.kind === "table");
    expect(tableChunks.length).toBeGreaterThanOrEqual(6); // really split, on both pages
    expect(new Set(tableChunks.map((c) => c.pageNumber))).toEqual(new Set([1, 2]));
    for (const c of tableChunks) expect(c.content.startsWith(`Table: ${KEYED_CAPTION}\n| ${KEYED_HEADER.join(" | ")} |`)).toBe(true);
    const all = tableChunks.map((c) => c.content).join("\n");
    for (let n = 1; n <= 40; n++) expect(all).toContain(`| ${n} |`);
  });
});

describe("table edges", () => {
  it("a line that doesn't align with the columns (a cell straddling a gutter) ends the table and stays prose", async () => {
    const [page] = await pagesOf(await tableNoteRowPdf());
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(NOTE_HEADER);
    expect(found[0]?.rows).toEqual(NOTE_ROWS);
    expect(text(page ?? [])).toMatch(new RegExp(`MARKER-PROSE-1[\\s\\S]*${NOTE_LINE}[\\s\\S]*MARKER-PROSE-2`));
  });

  it("one-cell section labels between table rows stay in the table as section rows, so the header line above stays attached", async () => {
    const [page] = await pagesOf(await sectionRowsPdf());
    const found = tables(page ?? []);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(SECTION_HEADER);
    expect(found[0]?.rows).toEqual(SECTION_BODY);
    expect(text(page ?? [])).toMatch(/MARKER-PROSE-1[\s\S]*MARKER-PROSE-2/);
  });

  it("the short line directly above a table is its caption, and also stays in the prose", async () => {
    const [page] = await pagesOf(await sectionRowsPdf());
    expect(tables(page ?? [])[0]?.caption).toBe(SECTION_CAPTION);
    expect(text(page ?? [])).toContain(SECTION_CAPTION);
    // a line a blank line above is no caption
    const [plain] = await pagesOf(await tablePdf());
    expect(tables(plain ?? [])[0]?.caption).toBeUndefined();
  });

  it("a line in a larger font right under a list's short last line, 31 pt above the header, is the caption (trailing ':' dropped)", async () => {
    const [page1] = await pagesOf(await keyedTablePdf());
    expect(tables(page1 ?? [])[0]?.caption).toBe(KEYED_CAPTION);
    expect(text(page1 ?? [])).toContain(`${KEYED_CAPTION}:`); // still in the prose too
  });

  it("the last line of a paragraph directly above a table is prose, not a caption", async () => {
    const [page] = await pagesOf(await paragraphAboveTablePdf());
    expect(tables(page ?? [])).toHaveLength(1);
    expect(tables(page ?? [])[0]?.caption).toBeUndefined();
    expect(text(page ?? [])).toContain(PARAGRAPH_TAIL);
  });

  it("two tables joined only by a one-cell heading each keep their own columns; the heading captions the second", async () => {
    const [page] = await pagesOf(await twoTablesPdf());
    const found = tables(page ?? []);
    expect(found).toHaveLength(2);
    expect(found[0]?.header).toEqual(FIRST_HEADER);
    expect(found[0]?.rows).toEqual(FIRST_ROWS);
    expect(found[1]?.header).toEqual(SECOND_HEADER);
    expect(found[1]?.rows).toEqual(SECOND_ROWS);
    expect(found[1]?.caption).toBe(SECOND_CAPTION);
  });
});

describe("page furniture", () => {
  it("drops a running header and a 'Page N of M' footer on every page; the table above the footer keeps all its rows", async () => {
    const pages = await pagesOf(await runningFooterPdf());
    expect(pages).toHaveLength(3);
    pages.forEach((blocks, i) => {
      const all = allText(blocks);
      expect(all).not.toContain(RUNNING_FOOTER);
      expect(all).not.toContain(RUNNING_HEADER);
      expect(all).not.toMatch(/Page \d of 3/);
      expect(text(blocks)).toContain(`MARKER-PAGE-${i + 1}`);
      const found = tables(blocks);
      expect(found).toHaveLength(1);
      expect(found[0]?.rows).toEqual(runningFooterRows(i + 1));
    });
  });

  it("drops 'Page 1 of 1' at the page edge (no repetition needed), keeps a mid-page 'see page 3 of 10'", async () => {
    const [page] = await pagesOf(await pageOfOnePdf());
    expect(allText(page ?? [])).not.toMatch(/Page 1 of 1/);
    expect(text(page ?? [])).toContain(CROSS_REFERENCE);
    expect(tables(page ?? [])[0]?.rows).toEqual(TABLE_ROWS);
  });

  it("keeps a repeated bottom row with numbers ('Total | n | m' on 3 pages), drops the text-only footer under it", async () => {
    const pages = await pagesOf(await totalRowsPdf());
    pages.forEach((blocks, i) => {
      expect(tables(blocks)[0]?.rows).toContainEqual(totalRow(i + 1));
      expect(allText(blocks)).not.toContain(TOTALS_FOOTER);
    });
  });

  it("keeps a text-only table header repeated in the top margin of 3 pages (multi-cell lines are never furniture)", async () => {
    const pages = await pagesOf(await repeatedTopHeaderPdf());
    pages.forEach((blocks, i) => {
      expect(tables(blocks)[0]?.header).toEqual(TOP_HEADER);
      expect(tables(blocks)[0]?.rows).toEqual(topHeaderRows(i + 1));
    });
  });
});

describe("running-line keys (pass 1)", () => {
  const page = (str: string): PageText => ({ items: [{ str, x: 40, y: 820, width: 100, height: 8 }], bottom: 0, top: 842 });

  it("a short edge line gives a digit-normalised key", () => {
    expect(edgeLineKeys(page("Acme Report 2024"))).toEqual(["acme report ####"]);
  });

  it("an edge line over 200 chars gives no key, so pass 1 never holds page-sized strings", () => {
    expect(edgeLineKeys(page("x".repeat(10_000)))).toEqual([]);
    expect(edgeLineKeys(page("y".repeat(200)))).toHaveLength(1);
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

  it("19,990 one-cell header-like lines stacked right above a table: layout finishes within 5 s (worker-enforced), header capped at 3 lines, the rest kept as prose", { timeout: 15_000 }, async () => {
    const n = 19_990;
    const items: PositionedText[] = [];
    // column-3 fragments, 5pt apart, each directly above the next; then a headerless 3-row numeric table
    for (let i = 0; i < n; i++) items.push({ str: `frag${i}`, x: 300, y: 200_000 - i * 5, width: 12, height: 4 });
    const tableTop = 200_000 - n * 5;
    ["Alpha", "Beta", "Gamma"].forEach((name, r) => {
      const y = tableTop - r * 5;
      items.push({ str: name, x: 40, y, width: 20, height: 4 }, { str: `1${r}`, x: 200, y, width: 8, height: 4 }, { str: `2${r}`, x: 300, y, width: 8, height: 4 });
    });
    const result = await layoutInWorker(items, 5_000);
    if ("timedOut" in result) throw new Error("layout did not finish within 5 s");
    const found = tables(result.blocks);
    expect(found).toHaveLength(1);
    expect(found[0]?.header).toEqual(["", "", `frag${n - 3} frag${n - 2} frag${n - 1}`]);
    expect(found[0]?.rows).toHaveLength(3);
    const prose = text(result.blocks);
    expect(prose).toContain("frag0 ");
    expect(prose).toContain(`frag${n - 4}`);
    expect(prose).not.toContain(`frag${n - 3}`);
  });

  it("a 19,000-cell line with a one-cell fragment half a line above and below: layout finishes within 5 s (worker-enforced)", { timeout: 15_000 }, async () => {
    const items: PositionedText[] = [];
    for (let i = 0; i < 19_000; i++) items.push({ str: "w", x: i * 10, y: 500, width: 4, height: 10 });
    items.push({ str: "above", x: 100, y: 506, width: 20, height: 10 }, { str: "below", x: 100, y: 494, width: 20, height: 10 });
    const result = await layoutInWorker(items, 5_000);
    if ("timedOut" in result) throw new Error("layout did not finish within 5 s");
    expect(text(result.blocks)).toContain("above");
    expect(text(result.blocks)).toContain("below");
  });

  it("a keyed table of 6,000 rows (19,800 items, every row with a wrapped fragment): layout finishes within 5 s (worker-enforced), every row whole", { timeout: 15_000 }, async () => {
    const items: PositionedText[] = [];
    const rows = 6_600;
    items.push({ str: "No.", x: 57, y: 200_000, width: 18, height: 12 }, { str: "Topic", x: 120, y: 200_000, width: 30, height: 12 });
    for (let n = 1; n <= rows; n++) {
      const y = 200_000 - n * 30;
      items.push({ str: String(n), x: 57, y, width: 24, height: 12 }, { str: `T${n}`, x: 120, y, width: 30, height: 12 });
      items.push({ str: `more${n}`, x: 120, y: y - 12, width: 30, height: 12 }); // continuation 12 pt below the key, next row 18 pt further
    }
    const result = await layoutInWorker(items, 5_000);
    if ("timedOut" in result) throw new Error("layout did not finish within 5 s on a 6,600-row keyed table");
    const found = tables(result.blocks);
    expect(found).toHaveLength(1);
    expect(found[0]?.rows).toHaveLength(rows);
    expect(found[0]?.rows[rows - 1]).toEqual([String(rows), `T${rows} more${rows}`]);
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
