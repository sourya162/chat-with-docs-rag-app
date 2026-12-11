// Chunking with the REAL bge tokenizer (small, cached). No model weights.
import { beforeAll, describe, expect, it } from "vitest";
import { CHUNK_MAX_TOKENS } from "../src/config.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import type { Tokenizer } from "../src/embedding/types.js";
import { chunkPage } from "../src/ingest/chunker.js";
import type { Block } from "../src/ingest/layout.js";
import { markdownHeader, markdownRow, tableToMarkdown } from "../src/ingest/markdown.js";
import { BIG_TABLE_HEADER, TABLE_HEADER, TABLE_ROWS, bigTableRows } from "./fixtures/pdfs.js";

let tok: Tokenizer;
beforeAll(async () => {
  tok = await loadBgeTokenizer();
});

const sentence = (i: number): string =>
  `Sentence number ${i} says that regional revenue changed by ${i % 17} percent because of pricing decisions.`;
const longProse = (n: number): string => Array.from({ length: n }, (_, i) => sentence(i + 1)).join(" ");

describe("prose", () => {
  it("keeps every chunk <= 400 tokens (real tokenizer, incl. specials) and carries the page number", () => {
    const text = longProse(320);
    expect(tok.countTokens(text)).toBeGreaterThan(5000);
    const { chunks } = chunkPage([{ kind: "text", text }], 7, tok);
    expect(chunks.length).toBeGreaterThan(12);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(tok.countTokens(c.content)).toBe(c.tokenCount);
      expect(c.pageNumber).toBe(7);
      expect(c.kind).toBe("text");
    }
    // nothing lost: every sentence appears in some chunk
    for (let i = 1; i <= 320; i++) expect(chunks.some((c) => c.content.includes(sentence(i)))).toBe(true);
  });

  it("overlaps consecutive chunks by whole sentences, about 50 tokens", () => {
    const { chunks } = chunkPage([{ kind: "text", text: longProse(120) }], 1, tok);
    expect(chunks.length).toBeGreaterThan(2);
    for (let k = 1; k < chunks.length; k++) {
      const prev = chunks[k - 1]?.content ?? "";
      const next = chunks[k]?.content ?? "";
      // the longest prefix of `next` (whole sentences) that is a suffix of `prev`
      const sentences = next.split(/(?<=\.)\s+/);
      let shared = "";
      for (let s = 1; s <= sentences.length; s++) {
        const prefix = sentences.slice(0, s).join(" ");
        if (prev.endsWith(prefix)) shared = prefix;
      }
      expect(shared, `chunk ${k}`).not.toBe("");
      const overlapTokens = tok.countTokens(shared) - 2;
      expect(overlapTokens).toBeGreaterThan(10);
      expect(overlapTokens).toBeLessThanOrEqual(50);
    }
  });

  it("splits a 2,000-word sentence with no punctuation by words, all within budget", () => {
    const giant = Array.from({ length: 2000 }, (_, i) => `word${i % 50}`).join(" ");
    const { chunks } = chunkPage([{ kind: "text", text: giant }], 1, tok);
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
    expect(chunks.map((c) => c.content).join(" ")).toBe(giant);
  });

  it("splits an over-budget single 'word' by characters (fake 1-token-per-char tokenizer)", () => {
    const perChar: Tokenizer = { countTokens: (t) => [...t.replace(/\s/g, "")].length + 2 };
    const word = "x".repeat(1500);
    const { chunks } = chunkPage([{ kind: "text", text: word }], 1, perChar);
    expect(chunks.map((c) => c.content).join("")).toBe(word);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
  });

  it("strips \\u0000 (Postgres rejects it)", () => {
    const { chunks } = chunkPage([{ kind: "text", text: "Revenue\u0000 grew\u0000 12%." }], 1, tok);
    expect(chunks[0]?.content).toBe("Revenue grew 12%.");
  });
});

describe("tables", () => {
  it("a table that fits is one 'table' chunk: the whole markdown", () => {
    const blocks: Block[] = [
      { kind: "text", text: "Results by region." },
      { kind: "table", header: TABLE_HEADER, rows: TABLE_ROWS },
      { kind: "text", text: "Notes after the table." },
    ];
    const { chunks } = chunkPage(blocks, 2, tok);
    expect(chunks.map((c) => c.kind)).toEqual(["text", "table", "text"]);
    expect(chunks[1]?.content).toBe(tableToMarkdown(TABLE_HEADER, TABLE_ROWS));
    expect(chunks.every((c) => c.pageNumber === 2)).toBe(true);
  });

  it("a big table is split by whole rows, with the header on top of every piece", () => {
    const rows = bigTableRows(80);
    expect(tok.countTokens(tableToMarkdown(BIG_TABLE_HEADER, rows))).toBeGreaterThan(CHUNK_MAX_TOKENS);
    const { chunks, tableRowSplits } = chunkPage([{ kind: "table", header: BIG_TABLE_HEADER, rows }], 3, tok);
    expect(tableRowSplits).toBe(0);
    expect(chunks.length).toBeGreaterThan(1);
    const head = markdownHeader(BIG_TABLE_HEADER);
    for (const c of chunks) {
      expect(c.kind).toBe("table");
      expect(c.pageNumber).toBe(3);
      expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.content.startsWith(`${head}\n`)).toBe(true);
    }
    // every row's cells stay together: each full row line is in exactly one chunk
    for (const row of rows) {
      const lineText = markdownRow(row);
      const holders = chunks.filter((c) => c.content.split("\n").includes(lineText));
      expect(holders, lineText).toHaveLength(1);
    }
  });

  it("a split table repeats its caption and merged header on top of every piece", () => {
    const rows = bigTableRows(80);
    const header = ["ID", "Product name (wrapped title)", "Units sold", "Revenue (EUR)"];
    const caption = "Product sales by item";
    const { chunks } = chunkPage([{ kind: "table", header, rows, caption }], 1, tok);
    expect(chunks.length).toBeGreaterThan(1);
    const head = markdownHeader(header, caption);
    expect(head.startsWith(`Table: ${caption}\n| ID |`)).toBe(true);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.content.startsWith(`${head}\n`)).toBe(true);
    }
    for (const row of rows) expect(chunks.filter((c) => c.content.split("\n").includes(markdownRow(row)))).toHaveLength(1);
  });

  it("a table that fits keeps its caption on top", () => {
    const { chunks } = chunkPage([{ kind: "table", header: TABLE_HEADER, rows: TABLE_ROWS, caption: "Regional sales" }], 1, tok);
    expect(chunks.map((c) => c.content)).toEqual([tableToMarkdown(TABLE_HEADER, TABLE_ROWS, "Regional sales")]);
    expect(chunks[0]?.content.startsWith("Table: Regional sales\n")).toBe(true);
  });

  it("a single row too big for any chunk is split by words, each piece with the header (the one exception)", () => {
    const hugeCell = Array.from({ length: 600 }, (_, i) => `note${i % 30}`).join(" ");
    const rows = [["A1", "small"], ["A2", hugeCell], ["A3", "small"]];
    const { chunks, tableRowSplits } = chunkPage([{ kind: "table", header: ["Key", "Value"], rows }], 1, tok);
    expect(tableRowSplits).toBe(1);
    const head = markdownHeader(["Key", "Value"]);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.content.startsWith(`${head}\n`)).toBe(true);
    }
    // the normal rows are still whole
    for (const row of [rows[0], rows[2]]) {
      expect(chunks.filter((c) => c.content.split("\n").includes(markdownRow(row ?? [])))).toHaveLength(1);
    }
  });
});
