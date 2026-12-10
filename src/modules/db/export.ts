import type { DbValue } from "../../lib/ipc";

export type ExportFormat = "csv" | "tsv" | "json" | "markdown" | "sql";

export const EXPORT_FORMATS: { value: ExportFormat; label: string; ext: string }[] = [
  { value: "csv", label: "CSV", ext: "csv" },
  { value: "tsv", label: "TSV", ext: "tsv" },
  { value: "json", label: "JSON", ext: "json" },
  { value: "markdown", label: "Markdown", ext: "md" },
  { value: "sql", label: "SQL INSERT", ext: "sql" },
];

/** RFC 4180 CSV: quote fields containing comma, quote, CR or LF; NULL becomes an empty field. */
export function toCsv(header: string[], rows: DbValue[][]): string {
  const cell = (v: DbValue | string) => {
    if (v === null) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

/** Tab-separated, the format spreadsheets paste: tabs and newlines inside values become spaces. */
export function toTsv(header: string[], rows: DbValue[][], withHeader = true): string {
  const cell = (v: DbValue | string) => (v === null ? "" : String(v).replace(/[\t\r\n]+/g, " "));
  return [...(withHeader ? [header] : []), ...rows].map((r) => r.map(cell).join("\t")).join("\n");
}

export function toJson(header: string[], rows: DbValue[][]): string {
  return JSON.stringify(rows.map((r) => Object.fromEntries(r.map((v, i) => [header[i], v]))), null, 2);
}

/** GitHub-flavoured Markdown table; `|` escaped, newlines turned into <br>. */
export function toMarkdown(header: string[], rows: DbValue[][]): string {
  const cell = (v: DbValue | string) => (v === null ? "NULL" : String(v)).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
  const line = (r: (DbValue | string)[]) => `| ${r.map(cell).join(" | ")} |`;
  return [line(header), `| ${header.map(() => "---").join(" | ")} |`, ...rows.map(line)].join("\n") + "\n";
}

export function exportText(format: Exclude<ExportFormat, "sql">, header: string[], rows: DbValue[][]): string {
  switch (format) {
    case "csv":
      return toCsv(header, rows);
    case "tsv":
      return toTsv(header, rows) + "\n";
    case "json":
      return toJson(header, rows);
    case "markdown":
      return toMarkdown(header, rows);
  }
}
