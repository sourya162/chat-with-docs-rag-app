// Tables are stored as markdown so the LLM (and keyword search) see rows and columns.

function escapeCell(cell: string): string {
  return cell.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export function markdownRow(cells: string[]): string {
  return `| ${cells.map(escapeCell).join(" | ")} |`;
}

export function markdownHeader(header: string[]): string {
  return `${markdownRow(header)}\n|${header.map(() => " --- |").join("")}`;
}

export function tableToMarkdown(header: string[], rows: string[][]): string {
  return [markdownHeader(header), ...rows.map(markdownRow)].join("\n");
}
