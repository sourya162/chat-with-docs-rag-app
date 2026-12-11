// Positioned text -> lines -> cells -> blocks (prose paragraphs and tables), for ONE page.
//
// Tables: consecutive lines with >= 2 cells whose cells line up in shared columns. Columns are the
// x-ranges left after projecting every cell onto the x-axis and merging overlaps (the empty
// "gutters" between them separate columns), so left-, right- and centre-aligned cells all work.
// A run is only a table if most cells are short (<= 4 words or numeric): two-column prose has
// aligned columns too, but its cells are long line fragments.
import type { PositionedText } from "./pdf.js";

export type Block =
  | { kind: "text"; text: string }
  | { kind: "table"; header: string[]; rows: string[][] };

interface Cell {
  x: number;
  right: number;
  text: string;
}

interface Line {
  y: number;
  size: number;
  cells: Cell[];
}

interface Column {
  left: number;
  right: number;
}

const MIN_TABLE_ROWS = 3;
const MAX_TABLE_COLUMNS = 40;
const MIN_SHORT_CELL_RATIO = 0.6;
const SHORT_CELL_MAX_WORDS = 4;
const NUMERIC_CELL = /^[\s\d.,:%$€£¥+\-–()/]+$/;

export function itemsToBlocks(items: PositionedText[]): Block[] {
  const lines = toLines(items);
  const blocks: Block[] = [];
  let pendingText: Line[] = [];
  const flushText = (): void => {
    blocks.push(...toParagraphs(pendingText));
    pendingText = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.cells.length < 2) {
      if (line) pendingText.push(line);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && (lines[j]?.cells.length ?? 0) >= 2) j++;
    const run = lines.slice(i, j);
    const table = asTable(run);
    if (table) {
      flushText();
      blocks.push(table);
    } else {
      pendingText.push(...readColumnByColumn(run));
    }
    i = j;
  }
  flushText();
  return blocks;
}

// ---------- lines and cells ----------

function toLines(items: PositionedText[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: PositionedText[][] = [];
  let current: PositionedText[] = [];
  let currentY = Number.NaN;
  let currentSize = 0;
  for (const item of sorted) {
    const size = Math.max(item.height, 1);
    if (current.length > 0 && Math.abs(currentY - item.y) <= 0.5 * Math.max(currentSize, size)) {
      current.push(item);
      currentSize = Math.max(currentSize, size);
    } else {
      if (current.length > 0) groups.push(current);
      current = [item];
      currentY = item.y;
      currentSize = size;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups.map(toLine);
}

function toLine(items: PositionedText[]): Line {
  const byX = [...items].sort((a, b) => a.x - b.x);
  const size = Math.max(...byX.map((i) => Math.max(i.height, 1)));
  const cellGap = Math.max(0.8 * size, 6);
  const cells: Cell[] = [];
  for (const item of byX) {
    const last = cells[cells.length - 1];
    const gap = last ? item.x - last.right : Number.POSITIVE_INFINITY;
    if (last && gap <= cellGap) {
      const needsSpace = gap > 0.15 * size && !last.text.endsWith(" ") && !item.str.startsWith(" ");
      last.text += (needsSpace ? " " : "") + item.str;
      last.right = Math.max(last.right, item.x + item.width);
    } else {
      cells.push({ x: item.x, right: item.x + item.width, text: item.str });
    }
  }
  for (const cell of cells) cell.text = cell.text.replace(/\s+/g, " ").trim();
  return { y: byX[0]?.y ?? 0, size, cells: cells.filter((c) => c.text !== "") };
}

// ---------- columns and tables ----------

/** Merge the x-ranges of all cells; each merged range is one column. */
function columnsOf(lines: Line[]): Column[] {
  const spans = lines.flatMap((l) => l.cells.map((c) => ({ left: c.x, right: c.right }))).sort((a, b) => a.left - b.left);
  const cols: Column[] = [];
  for (const s of spans) {
    const last = cols[cols.length - 1];
    if (last && s.left <= last.right + 1) last.right = Math.max(last.right, s.right);
    else cols.push({ ...s });
  }
  return cols;
}

/** Binary search: cols are sorted by left and don't overlap. O(log columns). */
function columnIndex(cols: Column[], cell: Cell): number {
  let lo = 0;
  let hi = cols.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((cols[mid]?.left ?? 0) - 1 <= cell.x) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found; // every cell built the columns, so it lies inside cols[found]
}

function placeInColumns(cols: Column[], line: Line): string[] {
  const row = cols.map(() => "");
  for (const cell of line.cells) {
    const i = columnIndex(cols, cell);
    row[i] = row[i] ? `${row[i]} ${cell.text}` : cell.text;
  }
  return row;
}

function isShortCell(text: string): boolean {
  return NUMERIC_CELL.test(text) || text.split(/\s+/).length <= SHORT_CELL_MAX_WORDS;
}

function asTable(run: Line[]): Block | null {
  if (run.length < MIN_TABLE_ROWS) return null;
  const cols = columnsOf(run);
  // Real tables have a handful of columns; thousands means scattered text (and rows of that width cost lines x columns).
  if (cols.length < 2 || cols.length > MAX_TABLE_COLUMNS) return null;
  const rows = run.map((line) => placeInColumns(cols, line));
  if (rows.some((r) => r.filter((c) => c !== "").length < 2)) return null;
  const cells = rows.flat().filter((c) => c !== "");
  const short = cells.filter(isShortCell).length;
  if (short / cells.length < MIN_SHORT_CELL_RATIO) return null;
  const [header, ...body] = rows;
  return header ? { kind: "table", header, rows: body } : null;
}

/** Not a table: probably a multi-column layout. Read each column top to bottom, left column first. O(cells log columns). */
function readColumnByColumn(run: Line[]): Line[] {
  const cols = columnsOf(run);
  // bucket[ci] = that column's text per line, in line order; each cell is visited once
  const buckets: Array<Array<{ line: Line; texts: string[] }>> = cols.map(() => []);
  for (const line of run) {
    for (const cell of line.cells) {
      const bucket = buckets[columnIndex(cols, cell)];
      if (!bucket) continue;
      const last = bucket[bucket.length - 1];
      if (last && last.line === line) last.texts.push(cell.text);
      else bucket.push({ line, texts: [cell.text] });
    }
  }
  const out: Line[] = [];
  buckets.forEach((bucket, ci) => {
    const col = cols[ci];
    for (const { line, texts } of bucket) {
      out.push({ y: line.y, size: line.size, cells: [{ x: col?.left ?? 0, right: col?.right ?? 0, text: texts.join(" ") }] });
    }
  });
  return out;
}

// ---------- prose ----------

function toParagraphs(lines: Line[]): Block[] {
  const paragraphs: string[] = [];
  let current = "";
  let prev: Line | null = null;
  for (const line of lines) {
    const text = line.cells.map((c) => c.text).join(" ");
    const gap = prev ? prev.y - line.y : 0;
    const newParagraph = prev !== null && (gap > 1.6 * Math.max(prev.size, line.size) || gap < 0); // gap < 0: next column
    if (newParagraph && current) {
      paragraphs.push(current);
      current = "";
    }
    if (!current) current = text;
    else if (/[A-Za-z]-$/.test(current) && /^[a-z]/.test(text)) current = current.slice(0, -1) + text; // re-join hyphenated words
    else current = `${current} ${text}`;
    prev = line;
  }
  if (current) paragraphs.push(current);
  return paragraphs.map((text) => ({ kind: "text", text }));
}
