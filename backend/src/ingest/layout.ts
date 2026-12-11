// Positioned text -> lines -> cells -> blocks (prose paragraphs and tables), for ONE page (layoutPage
// hands the page's last table to the next page, see there).
//
// Visual rows: a one-cell line within 0.7 em of a multi-cell line is a fragment of a vertically centred
// wrapped cell and joins it (mergeInterleaved).
//
// Tables: a run of consecutive lines with >= 2 cells (up to 3 one-cell lines between two such lines join
// it: section labels, wrapped cells). The run's column anchors are the x-ranges of its most common row shape,
// merged where they overlap (the empty "gutters" between them separate columns), so left-, right- and
// centre-aligned cells all work. A line with a cell straddling a gutter, or lying outside the table,
// doesn't align: it ends the table and stays prose (footers, notes). A table needs >= 3 multi-cell
// rows, and most cells short (<= 4 words or numeric): two-column prose has aligned columns too, but its
// cells are long line fragments.
//
// Header: the leading rows with no numeric-like cell, merged top to bottom per column (wrapped
// headers). Aligned header fragments directly above the table join it. A table that starts with
// numbers gets an empty header, never a promoted data row. A table with no numbers: first row.
// Keyed tables (first column 1, 2, 3 or ids): rows are cut at the largest gap between keys; see asKeyedTable.
// Caption: a short standalone line just above the table (<= 120 chars), so a split piece knows what it is.
//
// Page furniture is removed first: "Page N of M" in edge lines, and running headers/footers (a text-only line
// near the top/bottom edge that repeats on 2+ pages, found by a first pass over all pages).
import type { PageText, PositionedText } from "./pdf.js";

export type Block =
  | { kind: "text"; text: string }
  /** caption: the short line directly above the table (also kept in the prose) */
  | { kind: "table"; header: string[]; rows: string[][]; caption?: string };

interface Cell {
  x: number;
  right: number;
  text: string;
}

interface Line {
  /** baseline of the line (for a merged visual row: its anchor line's) */
  y: number;
  size: number;
  cells: Cell[];
  /** highest / lowest baseline: equal to y, except for a visual row merged from interleaved lines */
  top: number;
  bottom: number;
}

interface Column {
  left: number;
  right: number;
}

const MIN_TABLE_ROWS = 3;
const MAX_CAPTION_CHARS = 120;
const MAX_HEADER_ROWS = 3; // a wrapped header is 2-3 lines; more text rows before the numbers are data
const MAX_TABLE_COLUMNS = 40;
const MIN_SHORT_CELL_RATIO = 0.6;
const SHORT_CELL_MAX_WORDS = 4;
const NUMERIC_CELL = /^[\s\d.,:%$€£¥+\-–()/]+$/;

/** Page box + the running-line keys of the whole document (see edgeLineKeys / repeatedKeys). */
export interface PageContext {
  bottom: number;
  top: number;
  running: ReadonlySet<string>;
}

/** The last table of a page, for the next page: a table continued there inherits its header + caption. */
export interface TableCarry {
  header: string[];
  caption?: string;
  /** last key, if the table is keyed (only an integer one lets a header-less table inherit) */
  lastKey?: string;
}

export function itemsToBlocks(items: PositionedText[], context?: PageContext): Block[] {
  return layoutPage(items, context).blocks;
}

/**
 * One page. `carry` = the previous page's carry, used only if this page STARTS with a table (nothing but
 * furniture above it):
 *  - the same header repeated exactly: kept once (as the header, never as a row), and it gets the caption;
 *  - else only between two tables keyed 1, 2, 3 (both pages), the new one's first key after the last one,
 *    same number of columns: with no header, or only keyless lines (a cell cut off by the page break: data
 *    rows), it gets the previous header and caption.
 * Anything else inherits nothing: a missed continuation is better than a wrong header. The returned carry
 * is set if the page ENDS with a table.
 */
export function layoutPage(
  items: PositionedText[],
  context?: PageContext,
  carry?: TableCarry,
): { blocks: Block[]; carry: TableCarry | undefined } {
  const tableInfo = new Map<Block, TableInfo>();
  const lines = mergeInterleaved(removeFurniture(toLines(items), context));
  const blocks: Block[] = [];
  let pendingText: Line[] = [];
  const flushText = (): void => {
    blocks.push(...toParagraphs(pendingText));
    pendingText = [];
  };

  const continuation = continuationLines(lines);
  const inRun = (k: number): boolean => (lines[k]?.cells.length ?? 0) >= 2 || continuation[k] === true;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.cells.length < 2) {
      if (line) pendingText.push(line);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && inRun(j)) j++;
    const pieces = splitRun(lines.slice(i, j));
    const lastPiece = pieces[pieces.length - 1];
    const tail = lastPiece?.bands ? tailLines(lines, j, lastPiece.bands) : [];
    for (const piece of pieces) {
      let table = piece.bands ? asTable(piece === lastPiece ? [...piece.lines, ...tail] : piece.lines, piece.bands, pendingText) : null;
      let tailIsProse = false;
      if (piece === lastPiece && tail.length > 0 && !table?.info.keyed) {
        // only a keyed table takes the lines under its last row; any other keeps them as prose
        table = piece.bands ? asTable(piece.lines, piece.bands, pendingText) : null;
        tailIsProse = true;
      }
      if (table) {
        pendingText.splice(pendingText.length - table.claimedAbove);
        flushText();
        blocks.push(table.block);
        tableInfo.set(table.block, table.info);
      } else if (piece.bands) {
        pendingText.push(...readColumnByColumn(piece.lines));
      } else {
        pendingText.push(...piece.lines);
      }
      if (tailIsProse) pendingText.push(...tail);
    }
    i = j + tail.length;
  }
  flushText();

  const first = blocks[0];
  const firstInfo = first ? tableInfo.get(first) : undefined;
  if (carry && first?.kind === "table" && firstInfo) continueTable(first, firstInfo, carry);
  const last = blocks[blocks.length - 1];
  const lastInfo = last ? tableInfo.get(last) : undefined;
  let next: TableCarry | undefined;
  if (last?.kind === "table" && lastInfo) {
    next = { header: last.header };
    if (last.caption) next.caption = last.caption;
    if (lastInfo.lastKey) next.lastKey = lastInfo.lastKey;
  }
  return { blocks, carry: next };
}

const sameCells = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((c, i) => c.replace(/\s+/g, " ").trim().toLowerCase() === (b[i] ?? "").replace(/\s+/g, " ").trim().toLowerCase());

function continueTable(block: Extract<Block, { kind: "table" }>, info: TableInfo, carry: TableCarry): void {
  if (block.header.length !== carry.header.length) return;
  if (sameCells(block.header, carry.header)) {
    // the header repeated: it can't be wrong, so only the caption is missing
    if (!block.caption && carry.caption) block.caption = carry.caption;
    return;
  }
  const firstKey = intKey(info.firstKey ?? "");
  const lastKey = intKey(carry.lastKey ?? "");
  // first/last keys are set only for keyed tables: two integer keys mean both pages are keyed 1, 2, 3
  if (firstKey === null || lastKey === null || firstKey <= lastKey) return;
  const none = block.header.every((c) => c === "");
  // cut-off lines fill only some columns; a header with a blank corner fills all the others
  const cutOff = info.headerRows.length > 0 && block.header[0] === "" && block.header.slice(1).some((c) => c === "");
  if (!none && !cutOff) return; // a header of its own: a new table
  if (cutOff) block.rows.unshift(block.header); // lines of the previous page's last row: data
  block.header = [...carry.header];
  if (!block.caption && carry.caption) block.caption = carry.caption;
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
  const y = byX[0]?.y ?? 0;
  return { y, size, cells: cells.filter((c) => c.text !== ""), top: y, bottom: y };
}

// ---------- interleaved lines: one visual row ----------

const INTERLEAVE_EM = 0.7; // two baselines of ONE column are never this close: closer lines are side by side

/** Cells of `line` whose x-range overlaps `cell`'s. */
function overlapping(cells: Cell[], cell: Cell): number {
  let n = 0;
  for (const c of cells) if (Math.min(c.right, cell.right) - Math.max(c.x, cell.x) > 0) n++;
  return n;
}

/**
 * A table cell whose text is vertically centred puts its wrapped lines half a line above and below the
 * row's other cells (e.g. the key). A one-cell line within 0.7 em of an adjacent MULTI-cell line is such a
 * fragment: it joins the nearer one (the upper on a tie). Two one-cell lines never merge with each other, and
 * two multi-cell lines never merge, so fragments of neighbouring rows can't be glued together. A fragment
 * straddling 2+ cells of the line stays on its own. O(lines + cells).
 */
function mergeInterleaved(lines: Line[]): Line[] {
  const anchorOf = new Array<number>(lines.length).fill(-1);
  let merged = false;
  lines.forEach((line, i) => {
    const cell = line.cells[0];
    if (line.cells.length !== 1 || !cell) return;
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const j of [i - 1, i + 1]) {
      const other = lines[j];
      if (!other || other.cells.length < 2) continue;
      const gap = Math.abs(other.y - line.y);
      if (gap >= INTERLEAVE_EM * Math.min(other.size, line.size) || overlapping(other.cells, cell) > 1) continue;
      if (gap < bestGap) [best, bestGap] = [j, gap];
    }
    anchorOf[i] = best;
    if (best >= 0) merged = true;
  });
  if (!merged) return lines;
  const members = new Map<number, Line[]>();
  lines.forEach((line, i) => {
    const a = anchorOf[i] ?? -1;
    const key = a >= 0 ? a : i;
    const list = members.get(key);
    if (list) list.push(line);
    else members.set(key, [line]);
  });
  const out: Line[] = [];
  lines.forEach((line, i) => {
    if ((anchorOf[i] ?? -1) >= 0) return;
    const group = members.get(i) ?? [line];
    out.push(group.length === 1 ? line : mergeVisualRow(line, group));
  });
  return out;
}

/**
 * One line from an anchor + its fragments (at most one above, one below: only direct neighbours attach).
 * A fragment overlapping an anchor cell joins it (above: in front, below: after), else it is a cell of its
 * own (a header word over an otherwise empty column). O(anchor cells) per fragment.
 */
function mergeVisualRow(anchor: Line, group: Line[]): Line {
  const cells: Cell[] = anchor.cells.map((c) => ({ ...c }));
  for (const line of group) {
    if (line === anchor) continue;
    const above = line.y > anchor.y;
    for (const cell of line.cells) {
      const into = cells.find((c) => Math.min(c.right, cell.right) - Math.max(c.x, cell.x) > 0);
      if (into) {
        into.text = above ? `${cell.text} ${into.text}` : `${into.text} ${cell.text}`;
        into.x = Math.min(into.x, cell.x);
        into.right = Math.max(into.right, cell.right);
      } else {
        cells.push({ ...cell });
      }
    }
  }
  cells.sort((a, b) => a.x - b.x);
  return {
    y: anchor.y,
    size: Math.max(...group.map((l) => l.size)),
    cells,
    top: Math.max(...group.map((l) => l.top)),
    bottom: Math.min(...group.map((l) => l.bottom)),
  };
}

// ---------- page furniture ----------

const EDGE_BAND = 0.08; // top/bottom share of the page where running headers/footers live
const EDGE_LINES = 3; // per edge: with MAX_KEY_CHARS, bounds pass-1 memory to ~6 short keys per page
const MAX_KEY_CHARS = 200; // running headers/footers are short; a longer line is never furniture
const PAGE_N_OF_M = /\s*\bpage\s+\d+\s*(?:of|\/)\s*\d+\s*$/i;
const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * A cell that is a number once brackets, currency, %, signs, commas and spaces are stripped:
 * "[+0.0%]", "(1,234)", "$5.00". A bare year (1900-2100) is a header cell, not data.
 */
export function isNumericLike(text: string): boolean {
  const t = text.trim();
  if (/^\d{4}$/.test(t) && Number(t) >= 1900 && Number(t) <= 2100) return false;
  return NUMBER.test(t.replace(/[[\]()$€£¥%+\-–−,\s]/g, ""));
}

interface EdgeStripped {
  lines: Line[];
  /** the edge lines (after stripping) */
  edge: Set<Line>;
}

/**
 * "Page N of M" is removed from edge lines only (a line left empty goes): mid-page text like
 * "see page 3 of 10" is content. Same steps in both passes, so their keys agree.
 */
function stripEdgePageNumbers(lines: Line[], bottom: number, top: number): EdgeStripped {
  const rawEdge = edgeLines(lines, bottom, top);
  const out: Line[] = [];
  const edge = new Set<Line>();
  for (const line of lines) {
    if (!rawEdge.has(line)) {
      out.push(line);
      continue;
    }
    const cells = line.cells.map((c) => ({ ...c, text: c.text.replace(PAGE_N_OF_M, "").trim() })).filter((c) => c.text !== "");
    if (cells.length === 0) continue;
    const stripped = { ...line, cells };
    out.push(stripped);
    edge.add(stripped);
  }
  return { lines: out, edge };
}

/** Lines (top to bottom) within the edge bands: at most EDGE_LINES nearest each edge. */
function edgeLines(lines: Line[], bottom: number, top: number): Set<Line> {
  const band = EDGE_BAND * (top - bottom);
  const edge = new Set<Line>();
  for (let i = 0; i < Math.min(EDGE_LINES, lines.length); i++) {
    const head = lines[i];
    if (head && head.y >= top - band) edge.add(head);
    const foot = lines[lines.length - 1 - i];
    if (foot && foot.y <= bottom + band) edge.add(foot);
  }
  return edge;
}

function lineKey(line: Line): string {
  return line.cells.map((c) => c.text).join(" ").toLowerCase().replace(/\d/g, "#").replace(/\s+/g, " ").trim();
}

/** Pass 1: the keys of one page's short edge lines (deduplicated). Kept for every page, so bounded. */
export function edgeLineKeys(page: PageText): string[] {
  const { edge } = stripEdgePageNumbers(toLines(page.items), page.bottom, page.top);
  const keys = [...edge].map(lineKey).filter((k) => k.length <= MAX_KEY_CHARS);
  return [...new Set(keys)];
}

/** Keys seen on 2+ pages. */
export function repeatedKeys(perPage: Iterable<string[]>): Set<string> {
  const pages = new Map<string, number>();
  for (const keys of perPage) for (const k of keys) pages.set(k, (pages.get(k) ?? 0) + 1);
  return new Set([...pages].filter(([, n]) => n >= 2).map(([k]) => k));
}

/**
 * Drop "Page N of M", then running lines. Only a single-cell, text-only repeated edge line goes:
 * a "Total | 1,234" row at the foot of every page, or a table header repeated at the top of every
 * page, has the same key everywhere, and losing data is worse than keeping a footer.
 */
function removeFurniture(lines: Line[], context?: PageContext): Line[] {
  if (!context) return lines; // no page box: nothing is known to be at an edge
  const { lines: kept, edge } = stripEdgePageNumbers(lines, context.bottom, context.top);
  if (context.running.size === 0) return kept;
  return kept.filter(
    (l) => !(edge.has(l) && l.cells.length === 1 && context.running.has(lineKey(l)) && !isNumericLike(l.cells[0]?.text ?? "")),
  );
}

// ---------- columns and tables ----------

const MAX_CONTINUATION_LINES = 3;

/**
 * One-cell lines that can sit inside a table run: a stretch of up to 3 between two multi-cell lines (section
 * labels, a cell wrapped over several lines). Full-width prose lines among them straddle a column gutter, so
 * splitRun cuts them out again. O(lines).
 */
function continuationLines(lines: Line[]): boolean[] {
  const out = new Array<boolean>(lines.length).fill(false);
  let k = 0;
  while (k < lines.length) {
    if (lines[k]?.cells.length !== 1) {
      k++;
      continue;
    }
    let end = k;
    while (end < lines.length && lines[end]?.cells.length === 1) end++;
    const before = lines[k - 1];
    const after = lines[end];
    if (before && after && before.cells.length >= 2 && after.cells.length >= 2 && end - k <= MAX_CONTINUATION_LINES) {
      for (let i = k; i < end; i++) out[i] = true;
    }
    k = end;
  }
  return out;
}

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

const ALIGN_TOLERANCE = 2; // pt of overlap that doesn't count (glyph boxes are approximate)

interface Placement {
  band: number;
  /** overlaps 2+ bands, or sits outside the table entirely */
  misaligned: boolean;
}

/** The band a cell overlaps most (nearest if it sits in a gutter). Binary search, then O(bands touched). */
function locate(bands: Column[], cell: Cell): Placement {
  let lo = 0;
  let hi = bands.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((bands[mid]?.right ?? 0) < cell.x) lo = mid + 1;
    else hi = mid;
  }
  // lo = first band ending at or after the cell's left edge
  let best = -1;
  let bestOverlap = 0;
  let overlapping = 0;
  for (let k = lo; k < bands.length; k++) {
    const b = bands[k];
    if (!b || b.left > cell.right) break;
    const overlap = Math.min(b.right, cell.right) - Math.max(b.left, cell.x);
    if (overlap > ALIGN_TOLERANCE) overlapping++;
    if (overlap > bestOverlap) {
      best = k;
      bestOverlap = overlap;
    }
    if (overlapping >= 2) return { band: best, misaligned: true };
  }
  if (best >= 0) return { band: best, misaligned: false };
  const first = bands[0];
  const last = bands[bands.length - 1];
  if (!first || !last || cell.right < first.left || cell.x > last.right) return { band: 0, misaligned: true };
  // in a gutter: the nearer neighbour
  const before = bands[lo - 1];
  const after = bands[lo];
  const dBefore = before ? cell.x - before.right : Number.POSITIVE_INFINITY;
  const dAfter = after ? after.left - cell.right : Number.POSITIVE_INFINITY;
  return { band: dBefore <= dAfter ? lo - 1 : lo, misaligned: false };
}

function isAligned(bands: Column[], line: Line): boolean {
  return line.cells.every((c) => !locate(bands, c).misaligned);
}

function placeInColumns(bands: Column[], line: Line): string[] {
  const row = bands.map(() => "");
  for (const cell of line.cells) {
    const i = locate(bands, cell).band;
    row[i] = row[i] ? `${row[i]} ${cell.text}` : cell.text;
  }
  return row;
}

/** Column anchors: the bands of the run's most common row shape (on a tie, the wider shape). */
function anchorsOf(run: Line[]): Column[] {
  const counts = new Map<number, number>();
  for (const l of run) if (l.cells.length >= 2) counts.set(l.cells.length, (counts.get(l.cells.length) ?? 0) + 1);
  let modal = 0;
  let modalLines = 0;
  for (const [n, c] of counts) if (c > modalLines || (c === modalLines && n > modal)) [modal, modalLines] = [n, c];
  return columnsOf(run.filter((l) => l.cells.length === modal));
}

interface RunPiece {
  lines: Line[];
  /** set for a table candidate; absent for lines that are prose for sure */
  bands?: Column[];
}

/**
 * Cut a run at every line that doesn't align with its anchors; those lines are prose. A run can hold
 * two tables joined by a one-cell heading, so each piece cut out of it is split once more with its own
 * anchors (depth 1: at most 2 passes over the run).
 */
function splitRun(run: Line[], depth = 0): RunPiece[] {
  if (run.length < MIN_TABLE_ROWS) return [{ lines: run, bands: columnsOf(run) }];
  const bands = anchorsOf(run);
  // Real tables have a handful of columns; thousands means scattered text (and rows of that width cost lines x columns).
  if (bands.length < 2 || bands.length > MAX_TABLE_COLUMNS) return [{ lines: run, bands: columnsOf(run) }];
  const pieces: RunPiece[] = [];
  let segment: Line[] = [];
  const flush = (): void => {
    // a one-cell line only belongs to a table between table rows
    let a = 0;
    let b = segment.length;
    while (a < b && (segment[a]?.cells.length ?? 0) < 2) a++;
    while (b > a && (segment[b - 1]?.cells.length ?? 0) < 2) b--;
    if (a > 0) pieces.push({ lines: segment.slice(0, a) });
    if (b > a) pieces.push({ lines: segment.slice(a, b), bands });
    if (b < segment.length) pieces.push({ lines: segment.slice(b) });
    segment = [];
  };
  for (const line of run) {
    if (isAligned(bands, line)) {
      segment.push(line);
    } else {
      flush();
      pieces.push({ lines: [line] });
    }
  }
  flush();
  if (depth > 0) return pieces;
  return pieces.flatMap((p) => (p.bands && p.lines.length < run.length ? splitRun(p.lines, depth + 1) : [p]));
}

function isShortCell(text: string): boolean {
  return NUMERIC_CELL.test(text) || text.split(/\s+/).length <= SHORT_CELL_MAX_WORDS;
}

interface TableBlock {
  block: Block;
  /** lines taken from the end of the prose above (header fragments) */
  claimedAbove: number;
  info: TableInfo;
}

/** What the next page needs to know about a table (see layoutPage). */
interface TableInfo {
  keyed: boolean;
  firstKey?: string;
  lastKey?: string;
  /** the rows merged into the header, top to bottom */
  headerRows: string[][];
}

function asTable(lines: Line[], bands: Column[], above: readonly Line[]): TableBlock | null {
  if (bands.length < 2 || bands.length > MAX_TABLE_COLUMNS) return null;
  const rows = lines.map((line) => placeInColumns(bands, line));
  if (rows.filter((r) => r.filter((c) => c !== "").length >= 2).length < MIN_TABLE_ROWS) return null;
  const cells = rows.flat().filter((c) => c !== "");
  const short = cells.filter(isShortCell).length;
  if (short / cells.length < MIN_SHORT_CELL_RATIO) return null;

  const keys = keyedRowIndices(rows);
  if (keys) return asKeyedTable(lines, rows, keys, bands, above);

  const firstData = rows.findIndex((r) => r.some(isNumericLike));
  let headerEnd = firstData;
  if (headerEnd > 0 && isSectionRow(rows[headerEnd - 1])) headerEnd--; // a lone first-column label: section row
  if (firstData === -1 || headerEnd > MAX_HEADER_ROWS) {
    // no numbers, or a mostly-text table: nothing tells header from data, so the first row is the header
    const [header, ...body] = rows;
    if (!header) return null;
    const block: Block = { kind: "table", header, rows: body };
    const caption = captionAbove(above, above.length - 1, lines[0], medianPitch(lines));
    if (caption) block.caption = caption;
    return { block, claimedAbove: 0, info: { keyed: false, headerRows: [header] } };
  }
  const headerRows = rows.slice(0, headerEnd);

  const pitch = medianPitch(lines);
  const { claimed, top } = claimHeaderAbove(above, bands, lines[0], pitch, MAX_HEADER_ROWS - headerRows.length, () => false);
  headerRows.unshift(...claimed);
  const block: Block = { kind: "table", header: mergeRows(bands.length, headerRows), rows: rows.slice(headerEnd) };
  const caption = captionAbove(above, above.length - 1 - claimed.length, top, pitch);
  if (caption) block.caption = caption;
  return { block, claimedAbove: claimed.length, info: { keyed: false, headerRows } };
}

function isSectionRow(r: string[] | undefined): boolean {
  return !!r && r[0] !== "" && r.filter((c) => c !== "").length === 1;
}

/** Rows merged top to bottom, per column: one row. */
function mergeRows(columns: number, rows: string[][]): string[] {
  return Array.from({ length: columns }, (_, c) => rows.map((r) => r[c] ?? "").filter((t) => t !== "").join(" "));
}

/**
 * Header fragments directly above the table (e.g. the first line of a wrapped header, with one cell), at
 * most `max`, top to bottom. A lone first-column line is a caption, not header, unless `loneOk` says so.
 */
function claimHeaderAbove(
  above: readonly Line[],
  bands: Column[],
  first: Line | undefined,
  pitch: number,
  max: number,
  loneOk: (line: Line, below: Line) => boolean,
): { claimed: string[][]; top: Line | undefined } {
  let top = first;
  const claimed: string[][] = []; // bottom-up
  for (let k = above.length - 1; k >= 0 && top && claimed.length < max; k--) {
    const line = above[k];
    if (!line || !isDirectlyAbove(line, top, pitch)) break;
    if (line.cells.some((c) => isNumericLike(c.text)) || !isAligned(bands, line)) break;
    const row = placeInColumns(bands, line);
    if (isSectionRow(row) && !loneOk(line, top)) break;
    claimed.push(row);
    top = line;
  }
  return { claimed: claimed.reverse(), top };
}

/**
 * Up to 3 one-cell lines right under a run (no paragraph break) that sit in a later column of its last row
 * and align with its columns: the rest of the last row's wrapped cell (top-aligned cells continue below the
 * key). Only a keyed table takes them (see layoutPage). O(1).
 */
function tailLines(lines: Line[], end: number, bands: Column[]): Line[] {
  const lastRow = lines[end - 1];
  const firstCellX = lastRow?.cells[0]?.x ?? 0;
  const tail: Line[] = [];
  for (let k = end; k < lines.length && tail.length < MAX_CONTINUATION_LINES; k++) {
    const line = lines[k];
    const prev = lines[k - 1];
    if (!line || !prev || line.cells.length !== 1 || (line.cells[0]?.x ?? 0) <= firstCellX + ALIGN_TOLERANCE) break;
    if (isParagraphBreak(prev, line) || !isAligned(bands, line)) break;
    tail.push(line);
  }
  return tail;
}

// ---------- keyed tables ----------

const INT_KEY = /^\d{1,5}[.)]?$/;
// an id needs 3+ digits (P001, CS101, REF-123): Q1, H2, FY24 are labels, not keys
const ID_KEY = /^[A-Za-z]{1,4}[-_]?\d{3,6}$/;
const isYear = (digits: number): boolean => digits >= 1900 && digits <= 2100;
const KEYED_MIN_SHARE = 0.6;
const KEY_GAP_SHARE = 0.85; // a gap under 85% of the usual gap between rows is inside a row (or header)
const GAP_TIE = 0.5; // pt: gaps this close are equal

function intKey(cell: string): number | null {
  return INT_KEY.test(cell) ? Number.parseInt(cell, 10) : null;
}

/**
 * Rows whose first cell is a key (a bare integer or a short id like "P001") and that have
 * another cell. The table is keyed if >= 3 rows are, they are >= 60% of the rows with a first cell, the
 * keys are unique, integer keys rise strictly (a column of amounts is not a key), and they are not all
 * years (2019, 2020 or FY2024, FY2025 label periods). Else null.
 */
function keyedRowIndices(rows: string[][]): number[] | null {
  const keys: number[] = [];
  let withFirst = 0;
  rows.forEach((r, i) => {
    const first = r[0] ?? "";
    if (first === "") return;
    withFirst++;
    if ((INT_KEY.test(first) || ID_KEY.test(first)) && r.some((c, j) => j > 0 && c !== "")) keys.push(i);
  });
  if (keys.length < MIN_TABLE_ROWS || keys.length < KEYED_MIN_SHARE * withFirst) return null;
  const cells = keys.map((i) => rows[i]?.[0] ?? "");
  if (new Set(cells).size !== cells.length) return null;
  if (cells.every((c) => isYear(Number.parseInt(c.replace(/^\D+/, ""), 10)))) return null;
  const ints = cells.map(intKey);
  if (ints.every((n) => n !== null)) {
    for (let k = 1; k < ints.length; k++) if ((ints[k] ?? 0) <= (ints[k - 1] ?? 0)) return null;
  }
  return keys;
}

/**
 * Keyed table: every row starts at a key, and a line with an empty first cell is part of a row.
 *  - Between two keys, the keyless lines are split at the LARGEST vertical gap (rows are a text line plus
 *    cell padding apart, lines inside a cell just a text line): top-aligned and centred cells alike. A tie
 *    goes to the upper row. After the last key, they belong to it.
 *  - Before the first key: the header is the leading lines up to the first gap >= theta (85% of the median
 *    gap between key rows), at most 3. Then keyless lines within theta of the first key belong to it;
 *    anything else (a cell's 2nd line cut off by a page break) is a row of its own: data, never header.
 */
function asKeyedTable(lines: Line[], rows: string[][], keys: number[], bands: Column[], above: readonly Line[]): TableBlock {
  const n = rows.length;
  const gap = (a: number, b: number): number => (lines[a]?.bottom ?? 0) - (lines[b]?.top ?? 0);
  const isContinuation = (i: number): boolean => (rows[i]?.[0] ?? "") === "";
  const owner = new Array<number>(n).fill(-1);
  const isKey = new Array<boolean>(n).fill(false);
  for (const k of keys) {
    owner[k] = k;
    isKey[k] = true;
  }
  for (let t = 0; t + 1 < keys.length; t++) {
    const a = keys[t] ?? 0;
    const b = keys[t + 1] ?? 0;
    let between = true;
    for (let i = a + 1; i < b && between; i++) between = isContinuation(i);
    if (!between || b - a < 2) continue; // a section label in between: every line stays its own row
    let split = a;
    let best = Number.NEGATIVE_INFINITY;
    for (let i = a; i < b; i++) {
      const g = gap(i, i + 1);
      if (g >= best - GAP_TIE) {
        split = i;
        best = Math.max(best, g);
      }
    }
    for (let i = a + 1; i < b; i++) owner[i] = i <= split ? a : b;
  }
  const last = keys[keys.length - 1] ?? 0;
  for (let i = last + 1; i < n && isContinuation(i); i++) owner[i] = last;

  // theta: 85% of the median gap between neighbouring rows. From one-line rows next to each other if
  // there are any, else from the rows as split above (each row = a run of equal owners).
  const rowGaps: number[] = [];
  for (let t = 0; t + 1 < keys.length; t++) if (keys[t + 1] === (keys[t] ?? 0) + 1) rowGaps.push(gap(keys[t] ?? 0, keys[t + 1] ?? 0));
  if (rowGaps.length === 0) {
    for (let i = keys[0] ?? 0; i + 1 < n; i++) {
      const a = owner[i] ?? -1;
      const b = owner[i + 1] ?? -1;
      if (a !== b && a >= 0 && isKey[b] === true) rowGaps.push(gap(i, i + 1));
    }
  }
  rowGaps.sort((x, y) => x - y);
  const median = rowGaps[rowGaps.length >> 1];
  const theta = median === undefined ? Number.POSITIVE_INFINITY : KEY_GAP_SHARE * median;

  // A keyless line a whole row gap away from the row it was given (a real row with an empty first cell)
  // is a row of its own: each row's lines must be a chain of gaps < theta, walking out from its key.
  for (const k of keys) {
    let i = k + 1;
    while (i < n && owner[i] === k && gap(i - 1, i) < theta) i++;
    for (; i < n && owner[i] === k; i++) owner[i] = -1;
    let j = k - 1;
    while (j >= 0 && owner[j] === k && gap(j, j + 1) < theta) j--;
    for (; j >= 0 && owner[j] === k; j--) owner[j] = -1;
  }

  const first = keys[0] ?? 0;
  let headerEnd = first > 0 ? 1 : 0;
  while (headerEnd < first && headerEnd < MAX_HEADER_ROWS && gap(headerEnd - 1, headerEnd) < theta) headerEnd++;
  let rowTop = first;
  for (let i = first - 1; i >= headerEnd && isContinuation(i) && gap(i, rowTop) < theta; i--) {
    owner[i] = first;
    rowTop = i;
  }

  const body: string[][] = [];
  let current: string[][] = [];
  let currentOwner = Number.NaN;
  for (let i = headerEnd; i < n; i++) {
    const o = (owner[i] ?? -1) >= 0 ? (owner[i] ?? i) : i; // unclaimed: a row of its own
    if (o !== currentOwner && current.length > 0) {
      body.push(mergeRows(bands.length, current));
      current = [];
    }
    current.push(rows[i] ?? []);
    currentOwner = o;
  }
  if (current.length > 0) body.push(mergeRows(bands.length, current));

  const headerRows = rows.slice(0, headerEnd);
  const pitch = medianPitch(lines);
  const { claimed, top } = claimHeaderAbove(
    above,
    bands,
    lines[0],
    pitch,
    MAX_HEADER_ROWS - headerRows.length,
    (line, below) => line.bottom - below.top < theta, // gap-close: the first line of a wrapped header
  );
  headerRows.unshift(...claimed);
  const block: Block = { kind: "table", header: mergeRows(bands.length, headerRows), rows: body };
  const caption = captionAbove(above, above.length - 1 - claimed.length, top, pitch);
  if (caption) block.caption = caption;
  return {
    block,
    claimedAbove: claimed.length,
    info: { keyed: true, firstKey: rows[first]?.[0] ?? "", lastKey: rows[last]?.[0] ?? "", headerRows },
  };
}

const CAPTION_GAP_EM = 3; // tables often have extra space above them: up to 3 font sizes or 2 row pitches
const CAPTION_GAP_PITCHES = 2;
const HEADING_SIZE_STEP = 0.5; // pt: a line in a larger font than the one above starts something new

/**
 * The nearest line above the table (within 3 font sizes or 2 row pitches), if it is a short line of its own:
 * a paragraph break below the line above it, or a larger font than that line (a heading right under a
 * list), not the last line of a paragraph. A trailing ':' is dropped. It stays in the prose too.
 */
function captionAbove(above: readonly Line[], index: number, top: Line | undefined, pitch: number): string | undefined {
  const line = above[index];
  if (!line || !top) return undefined;
  const gap = line.bottom - top.top;
  if (gap <= 0 || gap > Math.max(CAPTION_GAP_EM * Math.max(line.size, top.size), CAPTION_GAP_PITCHES * pitch)) return undefined;
  const prev = above[index - 1];
  if (prev && !isParagraphBreak(prev, line) && line.size < prev.size + HEADING_SIZE_STEP) return undefined;
  const text = line.cells.map((c) => c.text).join(" ").replace(/\s*:\s*$/, "");
  return text !== "" && text.length <= MAX_CAPTION_CHARS ? text : undefined;
}

function medianPitch(lines: Line[]): number {
  const gaps = lines.slice(1).map((l, i) => (lines[i]?.y ?? l.y) - l.y).filter((g) => g > 0).sort((a, b) => a - b);
  return gaps[gaps.length >> 1] ?? 0;
}

/** No blank line between them: within 2x the font size, or 1.5x the table's row pitch. */
function isDirectlyAbove(upper: Line, lower: Line, pitch: number): boolean {
  const gap = upper.bottom - lower.top;
  return gap > 0 && gap <= Math.max(2 * Math.max(upper.size, lower.size), 1.5 * pitch);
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
      out.push({ ...line, cells: [{ x: col?.left ?? 0, right: col?.right ?? 0, text: texts.join(" ") }] });
    }
  });
  return out;
}

// ---------- prose ----------

/** The same test toParagraphs uses: a vertical gap over 1.6 line heights, or a jump up (next column). */
function isParagraphBreak(prev: Line, line: Line): boolean {
  const gap = prev.bottom - line.top;
  return gap > 1.6 * Math.max(prev.size, line.size) || gap < 0;
}

function toParagraphs(lines: Line[]): Block[] {
  const paragraphs: string[] = [];
  let current = "";
  let prev: Line | null = null;
  for (const line of lines) {
    const text = line.cells.map((c) => c.text).join(" ");
    const newParagraph = prev !== null && isParagraphBreak(prev, line);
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
