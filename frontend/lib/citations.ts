// Splits an answer into plain-text pieces and citation chips. Pure string work: the result is
// rendered as React text nodes and <button>s, so nothing in the answer is ever parsed as HTML.
export type Segment = { kind: "text"; text: string } | { kind: "chip"; n: number };

// [1] or [1, 2, 3]; up to 3 digits so "[2026]" style years in prose aren't treated as markers.
const MARKER = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g;

export function splitMarkers(text: string, known: ReadonlySet<number>): Segment[] {
  const out: Segment[] = [];
  const pushText = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += t;
    else out.push({ kind: "text", text: t });
  };

  let cursor = 0;
  for (const match of text.matchAll(MARKER)) {
    const start = match.index;
    pushText(text.slice(cursor, start));
    cursor = start + match[0].length;
    const numbers = (match[1] ?? "").split(",").map((s) => Number(s.trim()));
    if (!numbers.some((n) => known.has(n))) {
      pushText(match[0]); // no matching citation: the marker stays exactly as written
      continue;
    }
    for (const n of numbers) {
      if (known.has(n)) out.push({ kind: "chip", n });
      else pushText(`[${n}]`);
    }
  }
  pushText(text.slice(cursor));
  return out;
}
