// Blocks of ONE page -> chunks (never spanning pages), each <= maxTokens as counted by the model's own
// tokenizer INCLUDING [CLS]/[SEP]. Nothing is ever silently truncated: an over-budget chunk throws.
//
// bge's tokenizer is BERT WordPiece: it splits on whitespace and punctuation before WordPiece, so a
// text's token count is the sum of its whitespace-separated pieces' counts. Packing adds up per-unit
// counts; every finished chunk is then re-counted for real as a hard check.
import { CHUNK_MAX_TOKENS, OVERLAP_TOKENS } from "../config.js";
import type { Tokenizer } from "../embedding/types.js";
import type { Block } from "./layout.js";
import { markdownHeader, markdownRow, tableToMarkdown } from "./markdown.js";

export interface Chunk {
  pageNumber: number;
  kind: "text" | "table";
  content: string;
  tokenCount: number;
}

export interface ChunkOptions {
  maxTokens: number;
  overlapTokens: number;
}

export interface PageChunks {
  chunks: Chunk[];
  /** Table rows too big for one chunk even alone, split by words (header repeated). Logged as a count. */
  tableRowSplits: number;
}

const SPECIAL_TOKENS = 2; // [CLS] + [SEP]

/** Postgres text can't hold NUL; strip it (and normalize other whitespace controls away). */
export function cleanText(text: string): string {
  return text.replace(/\u0000/g, "");
}

export function chunkPage(
  blocks: Block[],
  pageNumber: number,
  tokenizer: Tokenizer,
  options: ChunkOptions = { maxTokens: CHUNK_MAX_TOKENS, overlapTokens: OVERLAP_TOKENS },
): PageChunks {
  const budget = options.maxTokens - SPECIAL_TOKENS; // content tokens per chunk
  const count = (text: string): number => tokenizer.countTokens(text) - SPECIAL_TOKENS;
  const out: PageChunks = { chunks: [], tableRowSplits: 0 };

  const emit = (kind: Chunk["kind"], content: string): void => {
    const text = cleanText(content).trim();
    if (!text) return;
    const tokenCount = tokenizer.countTokens(text);
    if (tokenCount > options.maxTokens) {
      throw new Error(`chunker: produced a ${tokenCount}-token chunk (limit ${options.maxTokens})`);
    }
    out.chunks.push({ pageNumber, kind, content: text, tokenCount });
  };

  let prose: string[] = [];
  const flushProse = (): void => {
    if (prose.length === 0) return;
    for (const content of packProse(prose.join("\n\n"), budget, options.overlapTokens, count)) emit("text", content);
    prose = [];
  };

  for (const block of blocks) {
    if (block.kind === "text") {
      prose.push(block.text);
      continue;
    }
    flushProse();
    const pieces = packTable(block.header, block.rows, block.caption, budget, count);
    out.tableRowSplits += pieces.rowSplits;
    for (const content of pieces.contents) emit(pieces.asProse ? "text" : "table", content);
  }
  flushProse();
  return out;
}

// ---------- prose ----------

interface Unit {
  text: string;
  tokens: number;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])|\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** Sentences packed up to the budget; each new chunk starts with the previous chunk's last ~overlap tokens. */
function packProse(text: string, budget: number, overlap: number, count: (t: string) => number): string[] {
  const chunks: string[] = [];
  let current: Unit[] = [];
  let currentTokens = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(current.map((u) => u.text).join(" "));
    // carry the tail (whole sentences, <= overlap tokens) into the next chunk
    const tail: Unit[] = [];
    let tailTokens = 0;
    for (let i = current.length - 1; i >= 0; i--) {
      const u = current[i];
      if (!u || tailTokens + u.tokens > overlap) break;
      tail.unshift(u);
      tailTokens += u.tokens;
    }
    current = tail.length === current.length ? [] : tail; // never carry a whole chunk
    currentTokens = current === tail ? tailTokens : 0;
  };

  for (const sentence of splitSentences(text)) {
    const tokens = count(sentence);
    if (tokens > budget) {
      // one giant "sentence": flush, then hard-split it by words, no overlap
      flush();
      current = [];
      currentTokens = 0;
      chunks.push(...splitByWords(sentence, budget, count));
      continue;
    }
    if (currentTokens + tokens > budget) {
      flush();
      if (currentTokens + tokens > budget) {
        current = [];
        currentTokens = 0;
      }
    }
    current.push({ text: sentence, tokens });
    currentTokens += tokens;
  }
  if (current.length > 0) chunks.push(current.map((u) => u.text).join(" "));
  return chunks;
}

/** Greedy word windows <= budget. A single word over budget is split by characters. */
function splitByWords(text: string, budget: number, count: (t: string) => number): string[] {
  const windows: string[] = [];
  let words: string[] = [];
  let tokens = 0;
  for (const word of text.split(/\s+/).filter((w) => w !== "")) {
    const wt = count(word);
    if (wt > budget) {
      if (words.length) windows.push(words.join(" "));
      words = [];
      tokens = 0;
      windows.push(...splitByChars(word, budget, count));
      continue;
    }
    if (tokens + wt > budget && words.length) {
      windows.push(words.join(" "));
      words = [];
      tokens = 0;
    }
    words.push(word);
    tokens += wt;
  }
  if (words.length) windows.push(words.join(" "));
  return windows;
}

function splitByChars(word: string, budget: number, count: (t: string) => number): string[] {
  const pieces: string[] = [];
  const chars = [...word];
  let start = 0;
  while (start < chars.length) {
    let lo = start + 1;
    let hi = chars.length;
    while (lo < hi) {
      // largest end with count(chars[start:end]) <= budget
      const mid = Math.ceil((lo + hi) / 2);
      if (count(chars.slice(start, mid).join("")) <= budget) lo = mid;
      else hi = mid - 1;
    }
    pieces.push(chars.slice(start, lo).join(""));
    start = lo;
  }
  return pieces;
}

// ---------- tables ----------

interface TablePieces {
  contents: string[];
  rowSplits: number;
  /** true if even the header doesn't fit (absurd header): emitted as prose */
  asProse: boolean;
}

/** Whole table if it fits; else whole rows per chunk with the caption + header repeated on top of every piece. */
function packTable(
  header: string[],
  rows: string[][],
  caption: string | undefined,
  budget: number,
  count: (t: string) => number,
): TablePieces {
  const whole = tableToMarkdown(header, rows, caption);
  if (count(whole) <= budget) return { contents: [whole], rowSplits: 0, asProse: false };

  const head = markdownHeader(header, caption);
  const headTokens = count(head);
  const rowBudget = budget - headTokens;
  if (rowBudget <= 0) {
    return { contents: splitByWords(whole, budget, count), rowSplits: 0, asProse: true };
  }

  const contents: string[] = [];
  let rowSplits = 0;
  let piece: string[] = [];
  let pieceTokens = 0;
  const flush = (): void => {
    if (piece.length) contents.push([head, ...piece].join("\n"));
    piece = [];
    pieceTokens = 0;
  };
  for (const row of rows) {
    const line = markdownRow(row);
    const tokens = count(line);
    if (tokens > rowBudget) {
      // one row bigger than a chunk on its own: the token limit wins over "never cut a row"
      flush();
      rowSplits++;
      for (const part of splitByWords(line, rowBudget, count)) contents.push(`${head}\n${part}`);
      continue;
    }
    if (pieceTokens + tokens > rowBudget) flush();
    piece.push(line);
    pieceTokens += tokens;
  }
  flush();
  return { contents, rowSplits, asProse: false };
}
