// Synthetic test PDFs, generated with pdfkit at test time (no binary fixtures in git).
// pdfkit coordinates: origin top-left, y grows downwards; text(x, y) places the line's top at y.
// Each fixture embeds MARKER-* strings so tests can check text never reaches the logs.
import { randomBytes } from "node:crypto";
import PDFDocument from "pdfkit";

type Doc = InstanceType<typeof PDFDocument>;

function render(draw: (doc: Doc) => void, options: PDFKit.PDFDocumentOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40, ...options });
    const parts: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => parts.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(parts)));
    doc.on("error", reject);
    doc.font("Helvetica");
    draw(doc);
    doc.end();
  });
}

function line(doc: Doc, text: string, x: number, y: number, size = 10, opts: PDFKit.Mixins.TextOptions = {}): void {
  doc.fontSize(size).text(text, x, y, { lineBreak: false, ...opts });
}

// ---------- table ----------
export const TABLE_HEADER = ["Region", "Q1 2024", "Q2 2024", "Q3 2024"];
export const TABLE_ROWS = [
  ["North", "1,200", "1,350", "1,410"],
  ["South", "980", "1,020", "1,105"],
  ["East", "1,560", "1,610", "1,700"],
  ["West", "870", "910", "955"],
  ["Central", "1,230", "1,190", "1,260"],
  ["Online", "2,450", "2,980", "3,310"],
];
const TABLE_X = [72, 200, 280, 360];

/** Page 1: prose, a 4-column table (numbers right-aligned), prose. Page 2: prose only. */
export function tablePdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Quarterly results by region. MARKER-PROSE-1 Revenue grew in every region except Central.", 72, 72);
    [TABLE_HEADER, ...TABLE_ROWS].forEach((row, r) => {
      const y = 120 + r * 14;
      row.forEach((cell, c) => {
        if (c === 0) line(doc, cell, TABLE_X[0] ?? 0, y);
        else line(doc, cell, TABLE_X[c] ?? 0, y, 10, { width: 60, align: "right" });
      });
    });
    line(doc, "Online sales are reported separately from the physical regions. MARKER-PROSE-2", 72, 250);
    doc.addPage();
    line(doc, "Appendix. MARKER-PAGE-2 All figures are in thousands of euros.", 72, 72);
  });
}

// ---------- big table ----------
export const BIG_TABLE_HEADER = ["ID", "Product name", "Units", "Revenue"];
export function bigTableRows(n: number): string[][] {
  return Array.from({ length: n }, (_, i) => {
    const id = String(i + 1).padStart(3, "0");
    return [`P${id}`, `Widget model ${i + 1}`, String(100 + i * 7), `${(4560 + i * 131).toLocaleString("en-US")}.00`];
  });
}

/** One page, one 4-column table with `rows` data rows (small font so 80 rows fit). */
export function bigTablePdf(rows = 80): Promise<Buffer> {
  const xs = [40, 110, 300, 400];
  return render((doc) => {
    [BIG_TABLE_HEADER, ...bigTableRows(rows)].forEach((row, r) => {
      row.forEach((cell, c) => line(doc, cell, xs[c] ?? 0, 30 + r * 9, 7));
    });
  });
}

// ---------- two-column prose ----------
const WORDS =
  "the committee reviewed the annual budget and agreed that spending on infrastructure should rise while administrative costs fall over the next three years according to the plan".split(
    " ",
  );

function proseLines(count: number, first: string, last: string): string[] {
  const out: string[] = [];
  let w = 0;
  for (let i = 0; i < count; i++) {
    const words: string[] = [];
    while (words.join(" ").length < 38) words.push(WORDS[w++ % WORDS.length] ?? "");
    out.push(words.join(" "));
  }
  out[0] = `${first} ${out[0]}`;
  out[count - 1] = `${out[count - 1]} ${last}`;
  return out;
}

/** A newspaper-style page: two columns of running prose. Must NOT be read as a table. */
export function twoColumnPdf(): Promise<Buffer> {
  return render((doc) => {
    const left = proseLines(25, "LEFTSTART", "LEFTEND");
    const right = proseLines(25, "RIGHTSTART", "RIGHTEND");
    left.forEach((text, i) => line(doc, text, 50, 72 + i * 13, 9));
    right.forEach((text, i) => line(doc, text, 310, 72 + i * 13, 9));
  });
}

// ---------- pages ----------
export function multiPagePdf(pages = 3): Promise<Buffer> {
  return render((doc) => {
    for (let p = 1; p <= pages; p++) {
      if (p > 1) doc.addPage();
      line(doc, `This is page ${p}. MARKER-PAGE-${p} It has a short paragraph of text.`, 72, 72);
      line(doc, `The second line of page ${p} mentions revenue and costs.`, 72, 86);
    }
  });
}

export function manyPagesPdf(pages: number): Promise<Buffer> {
  return render((doc) => {
    for (let p = 1; p <= pages; p++) {
      if (p > 1) doc.addPage();
      line(doc, `Page ${p}`, 72, 72);
    }
  });
}

/** One long prose page: several hundred tokens, so it needs several chunks. */
export function longProsePdf(lines = 60): Promise<Buffer> {
  return render((doc) => {
    for (let i = 0; i < lines; i++) {
      line(doc, `Sentence ${i + 1} explains that regional revenue changed because of pricing. MARKER-LONG`, 40, 40 + i * 12, 8);
    }
  });
}

// ---------- adversarial ----------
/**
 * `count` single-character text items on `lines` lines (2: too few rows for a table, so the column-by-column reader runs), each its own cell (gap > cell gap), shifted per
 * line so no two lines share a column: ~count columns. pdfjs drops text outside the page box, so the
 * page is made as wide as the text. The old column-by-column reader was O(columns x lines x cells) here.
 */
export function scatteredCharsPdf(count: number, lines = 2): Promise<Buffer> {
  const width = Math.ceil(count / lines) * 10 + 100;
  return render(
    (doc) => {
      doc.fontSize(4);
      for (let i = 0; i < count; i++) {
        const line = i % lines;
        const x = 20 + Math.floor(i / lines) * 10 + line * 3;
        doc.text(String.fromCharCode(97 + (i % 26)), x, 100 + line * 8, { lineBreak: false });
      }
    },
    { size: [width, 300], margin: 0 },
  );
}

// ---------- failure cases ----------
/** Like a scanned page: drawing only, no text layer. */
export function scannedPdf(): Promise<Buffer> {
  return render((doc) => {
    doc.rect(72, 72, 300, 400).fill("#888888");
  });
}

export function encryptedPdf(): Promise<Buffer> {
  return render((doc) => line(doc, "Secret content MARKER-ENCRYPTED", 72, 72), {
    userPassword: "secret",
    ownerPassword: "owner-secret",
    pdfVersion: "1.7",
  });
}

/** Opens fine (2 pages) and page 1 reads, but page 2 is a cycle back to the page tree: pdfjs throws at page time. */
export async function brokenPageTreePdf(): Promise<Buffer> {
  const good = (await multiPagePdf(2)).toString("latin1");
  const pagesObj = /(\d+) 0 obj\s*<<\s*\/Type \/Pages/.exec(good)?.[1];
  if (!pagesObj) throw new Error("fixture: no /Pages object");
  const broken = good.replace(/\/Kids \[(\d+) 0 R (\d+) 0 R\]/, `/Kids [$1 0 R ${pagesObj} 0 R]`);
  if (broken === good) throw new Error("fixture: /Kids not found");
  return Buffer.from(broken, "latin1");
}

/** Starts with %PDF- (passes the upload check) but is garbage. */
export function corruptPdf(): Buffer {
  return Buffer.concat([Buffer.from("%PDF-1.4\n%garbage\n"), randomBytes(2048)]);
}

// ---------- page furniture ----------
// A4 is 842pt tall; the top/bottom 8% bands are pdfkit y < ~59 and y > ~766. margin 0 so pdfkit never adds pages.
export const RUNNING_HEADER = "NORTHWIND LEDGER INTERNAL";
export const RUNNING_FOOTER = "Northwind Ledger quarterly notes";

/**
 * 3 pages: a running header, prose, a table that ends right above a 2-cell footer
 * ("Northwind Ledger quarterly notes" ... "Page p of 3") at the same row pitch.
 */
export function runningFooterPdf(): Promise<Buffer> {
  return render(
    (doc) => {
      for (let p = 1; p <= 3; p++) {
        if (p > 1) doc.addPage();
        line(doc, RUNNING_HEADER, 40, 25, 8);
        line(doc, `Ledger page ${p}. MARKER-PAGE-${p} Balances are shown at the end of the page.`, 40, 90);
        [["Account", "Opening", "Closing"], ...runningFooterRows(p)].forEach((row, r) => {
          row.forEach((cell, c) => line(doc, cell, [40, 250, 360][c] ?? 0, 702 + r * 14));
        });
        line(doc, RUNNING_FOOTER, 40, 800);
        line(doc, `Page ${p} of 3`, 480, 800);
      }
    },
    { margin: 0 },
  );
}

export function runningFooterRows(page: number): string[][] {
  return ["Cash", "Receivables", "Inventory", "Payables", "Accruals"].map((name, i) => [
    `${name} ${page}`,
    `${(page * 100 + i * 7).toLocaleString("en-US")}.0`,
    `${(page * 130 + i * 11).toLocaleString("en-US")}.0`,
  ]);
}

export const CROSS_REFERENCE = "Methods are described in the appendix, see page 3 of 10";
/**
 * One page: a table, a mid-page cross-reference ending in "page 3 of 10" (content: kept), then
 * "Page 1 of 1" at the foot. Nothing repeats, so only the page-number rule removes the footer.
 */
export function pageOfOnePdf(): Promise<Buffer> {
  return render(
    (doc) => {
      line(doc, "A single page report. MARKER-PROSE-1", 40, 90);
      [TABLE_HEADER, ...TABLE_ROWS].forEach((row, r) => {
        row.forEach((cell, c) => line(doc, cell, [40, 200, 280, 360][c] ?? 0, 140 + r * 14));
      });
      line(doc, CROSS_REFERENCE, 40, 400);
      line(doc, "Page 1 of 1", 480, 800);
    },
    { margin: 0 },
  );
}

/**
 * 3 pages: a table whose "Total" row sits in the bottom 8% band (same label, different numbers on
 * every page), then a text-only running footer below it.
 */
export const TOTALS_FOOTER = "Fabrikam Holdings internal summary";
export function totalRow(page: number): string[] {
  return ["Total", String(40 + page * 3), `${(page * 1111).toLocaleString("en-US")}.5`];
}
export function totalRowsPdf(): Promise<Buffer> {
  return render(
    (doc) => {
      for (let p = 1; p <= 3; p++) {
        if (p > 1) doc.addPage();
        line(doc, `Stock summary for site ${p}. MARKER-PAGE-${p}`, 40, 90);
        const rows = [["Item", "Units", "Amount"], ["Bolts", `${p}1`, `${p}2.0`], ["Nuts", `${p}3`, `${p}4.0`], ["Gears", `${p}5`, `${p}6.0`], totalRow(p)];
        rows.forEach((row, r) => row.forEach((cell, c) => line(doc, cell, [40, 250, 360][c] ?? 0, 722 + r * 14)));
        line(doc, TOTALS_FOOTER, 40, 805);
      }
    },
    { margin: 0 },
  );
}

// ---------- table edges ----------
/** Right-aligned number columns (width 60) after a left-aligned label column. */
function drawRow(doc: Doc, row: string[], xs: number[], y: number): void {
  row.forEach((cell, c) => {
    if (cell === "") return;
    if (c === 0) line(doc, cell, xs[0] ?? 0, y);
    else line(doc, cell, xs[c] ?? 0, y, 10, { width: 60, align: "right" });
  });
}

export const NOTE_HEADER = ["Depot", "Trucks", "Routes", "Drivers"];
export const NOTE_ROWS = [
  ["Harbour", "12", "30", "41"],
  ["Airport", "8", "19", "22"],
  ["Ring road", "15", "44", "52"],
  ["Old town", "4", "9", "11"],
];
export const NOTE_LINE = "Prepared by the fleet office for internal planning only";

/**
 * Mid-page (not furniture): a table, then at the same row pitch a 2-cell line whose long left cell
 * straddles the first gutter ("Prepared by ..." ... "Draft").
 */
export function tableNoteRowPdf(): Promise<Buffer> {
  const xs = [72, 200, 280, 360];
  return render((doc) => {
    line(doc, "Fleet overview. MARKER-PROSE-1 The figures below are a snapshot.", 72, 72);
    [NOTE_HEADER, ...NOTE_ROWS].forEach((row, r) => drawRow(doc, row, xs, 120 + r * 14));
    line(doc, NOTE_LINE, 72, 120 + 5 * 14);
    line(doc, "Draft", 360, 120 + 5 * 14, 10, { width: 60, align: "right" });
    line(doc, "More text follows after the table. MARKER-PROSE-2", 72, 260);
  });
}

export const SECTION_CAPTION = "Funding position summary";
export const SECTION_HEADER = ["Measure", "This year", "Last year", "Change"];
export const SECTION_BODY = [
  ["Balances (EUR m)", "", "", ""],
  ["Customer deposits held", "1,204.5", "1,150.0", "+4.7%"],
  ["Wholesale borrowing", "310.2", "335.9", "-7.6%"],
  ["Equity and reserves", "512.8", "498.1", "+3.0%"],
  ["Ratios (%)", "", "", ""],
  ["Liquidity buffer", "38.4%", "36.9%", "+1.5%"],
  ["Leverage", "6.1%", "5.8%", "+0.3%"],
  ["Stable funding", "121.0%", "118.2%", "+2.8%"],
];

/**
 * A heading, a header line, then numeric rows grouped under one-cell section labels ("Balances",
 * "Ratios"), then a note paragraph.
 */
export function sectionRowsPdf(): Promise<Buffer> {
  const xs = [72, 260, 340, 420];
  return render((doc) => {
    line(doc, "The bank's funding mix shifted over the year, as described in this long introductory paragraph. MARKER-PROSE-1", 72, 72, 9);
    line(doc, SECTION_CAPTION, 72, 110, 11);
    [SECTION_HEADER, ...SECTION_BODY].forEach((row, r) => drawRow(doc, row, xs, 128 + r * 14));
    line(doc, "Note: ratios follow the internal methodology and are unaudited for this period. MARKER-PROSE-2", 72, 270, 9);
  });
}

// ---------- headers ----------
const HEADER_XS = [72, 240, 320, 400];
export const WRAPPED_ROWS = [
  ["Parcel volume", "4,210", "3,980", "+5.8"],
  ["Returns handled", "612", "655", "-6.6"],
  ["Average weight (kg)", "2.4", "2.3", "+4.3"],
  ["Late deliveries", "87", "102", "-14.7"],
];
export const WRAPPED_HEADER = ["Line item", "Current quarter", "Prior quarter", "Change (%)"];

/**
 * A header wrapped over two lines ("Current" / "quarter"). With `oneCellTop`, a third header line
 * above it holds a single cell over column 3 ("Restated"), so it is not part of the multi-cell run.
 */
export function wrappedHeaderPdf(oneCellTop = false): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Operations were steady through the period, as this opening paragraph explains at some length. MARKER-PROSE-1", 72, 60, 9);
    let y = 110;
    if (oneCellTop) {
      drawRow(doc, ["", "", "Restated", ""], HEADER_XS, y);
      y += 12;
    }
    drawRow(doc, ["Line item", "Current", "Prior", "Change"], HEADER_XS, y);
    drawRow(doc, ["", "quarter", "quarter", "(%)"], HEADER_XS, y + 12);
    WRAPPED_ROWS.forEach((row, r) => drawRow(doc, row, HEADER_XS, y + 28 + r * 14));
  });
}

export const NUMERIC_FIRST_ROWS = [
  ["Alpha", "12.5", "13.0"],
  ["Beta", "8.1", "7.9"],
  ["Gamma", "15.0", "14.2"],
  ["Delta", "3.3", "3.9"],
];
/**
 * A table with no header at all: its first row is data. Prose above it (over 120 chars): a blank line
 * apart, or with `close`, directly above (still too long to be a caption).
 */
export function numericFirstPdf(close = false): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Measurements from the field trial are listed below for each test plot and both sampling rounds, without column titles. MARKER-PROSE-1", 72, close ? 106 : 72, 8);
    NUMERIC_FIRST_ROWS.forEach((row, r) => drawRow(doc, row, HEADER_XS, 120 + r * 14));
  });
}

export const YEAR_HEADER = ["Item", "2024", "2023"];
export const YEAR_ROWS = [
  ["Revenue", "5,120", "4,870"],
  ["Costs", "3,300", "3,150"],
  ["Margin", "1,820", "1,720"],
];
export function yearHeaderPdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Two-year comparison. MARKER-PROSE-1", 72, 72);
    [YEAR_HEADER, ...YEAR_ROWS].forEach((row, r) => drawRow(doc, row, HEADER_XS, 120 + r * 14));
  });
}

export const TEXT_TABLE = [
  ["Feature", "Basic", "Pro"],
  ["Export", "No", "Yes"],
  ["Sharing", "Yes", "Yes"],
  ["Audit log", "No", "Yes"],
];
/** A table with no numbers at all. */
export function textTablePdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Plan comparison. MARKER-PROSE-1", 72, 72);
    TEXT_TABLE.forEach((row, r) => row.forEach((cell, c) => line(doc, cell, [72, 240, 320][c] ?? 0, 120 + r * 14)));
  });
}

// ---------- neighbours ----------
export const FIRST_HEADER = ["Store", "Visits", "Orders", "Returns"];
export const FIRST_ROWS = [
  ["Lakeside", "1,020", "310", "12"],
  ["Hilltop", "870", "250", "9"],
];
export const SECOND_CAPTION = "Staffing by store and by shift, all sites, for the same trading week";
export const SECOND_HEADER = ["Store", "Day shift", "Night shift"];
export const SECOND_ROWS = [
  ["Lakeside", "14", "6"],
  ["Hilltop", "11", "5"],
  ["Riverside", "9", "4"],
];
/**
 * Two tables with different column positions, separated only by a one-cell heading (so the heading sits
 * between two multi-cell lines). Each table must keep its own columns.
 */
export function twoTablesPdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Weekly store report. MARKER-PROSE-1", 72, 60);
    [FIRST_HEADER, ...FIRST_ROWS].forEach((row, r) => drawRow(doc, row, [72, 200, 280, 360], 100 + r * 14));
    line(doc, SECOND_CAPTION, 72, 100 + 3 * 14 + 4, 12);
    [SECOND_HEADER, ...SECOND_ROWS].forEach((row, r) => drawRow(doc, row, [72, 300, 420], 166 + r * 14));
  });
}

export const PARAGRAPH_TAIL = "with the totals shown below.";
/** A paragraph whose short last line sits directly above a table: a line of prose, not a caption. */
export function paragraphAboveTablePdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "The warehouse counted every pallet at the end of the month and compared", 72, 72, 10);
    line(doc, "the result against the ledger, store by store and product by product,", 72, 85, 10);
    line(doc, PARAGRAPH_TAIL, 72, 98, 10);
    [YEAR_HEADER, ...YEAR_ROWS].forEach((row, r) => drawRow(doc, row, HEADER_XS, 118 + r * 14));
  });
}

// ---------- reviewer scenarios ----------
export const TOP_HEADER = ["Product", "North", "South", "West"];
export function topHeaderRows(page: number): string[][] {
  return ["Anchors", "Brackets", "Clamps"].map((name, i) => [`${name} ${page}`, `${page}${i}1`, `${page}${i}2`, `${page}${i}3`]);
}
/** 3 pages, each a table whose text-only header row sits in the top 8% band (repeated on every page). */
export function repeatedTopHeaderPdf(): Promise<Buffer> {
  return render(
    (doc) => {
      for (let p = 1; p <= 3; p++) {
        if (p > 1) doc.addPage();
        [TOP_HEADER, ...topHeaderRows(p)].forEach((row, r) => drawRow(doc, row, [40, 240, 320, 400], 20 + r * 14));
        line(doc, `Regional stock, part ${p}. MARKER-PAGE-${p}`, 40, 200);
      }
    },
    { margin: 0 },
  );
}

/** A staff list: 30 text-only rows (header included), then 3 rows with numbers. */
export function longTextTableRows(): string[][] {
  const text = Array.from({ length: 29 }, (_, i) => [`Person ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? "x" : ""}`, i % 2 ? "Engineer" : "Analyst", i % 3 ? "Platform" : "Data"]);
  const numeric = [["Contractors", "12", "4"], ["Interns", "6", "2"], ["Vacancies", "3", "1"]];
  return [["Name", "Role", "Team"], ...text, ...numeric];
}
export function longTextTablePdf(): Promise<Buffer> {
  return render((doc) => {
    line(doc, "Staff list. MARKER-PROSE-1", 72, 40);
    longTextTableRows().forEach((row, r) => row.forEach((cell, c) => line(doc, cell, [72, 240, 360][c] ?? 0, 70 + r * 14)));
  });
}
