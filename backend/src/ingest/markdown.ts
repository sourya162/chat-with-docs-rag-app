// Tables are stored as markdown so the LLM (and keyword search) see rows and columns.

function escapeCell(cell: string): string {
  return cell.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export function markdownRow(cells: string[]): string {
  return `| ${cells.map(escapeCell).join(" | ")} |`;
}

/** The caption line (if any) + header row + separator: repeated on top of every piece of a split table. */
export function markdownHeader(header: string[], caption?: string): string {
  const head = `${markdownRow(header)}\n|${header.map(() => " --- |").join("")}`;
  return caption ? `Table: ${caption.replace(/\s+/g, " ").trim()}\n${head}` : head;
}

export function tableToMarkdown(header: string[], rows: string[][], caption?: string): string {
  return [markdownHeader(header, caption), ...rows.map(markdownRow)].join("\n");
}
