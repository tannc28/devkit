import { Copy } from "lucide-react";
import type { GridSelection, MenuItem } from "../../ds";
import type { DbValue } from "../../lib/ipc";
import { toCsv, toJson, toMarkdown, toTsv } from "./export";
import { flashStatus } from "../../lib/status";

/** "Copy as …" entries for a grid selection: the selected cells, with their column names as header. */
export function copyItems(columns: string[], rows: DbValue[][], sel: GridSelection): MenuItem[] {
  if (!sel.rows.length) return [];
  const header = sel.cols.map((c) => columns[c]);
  const picked = sel.rows.map((r) => sel.cols.map((c) => rows[r][c]));
  const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => flashStatus(`Copied ${picked.length} row(s) as ${what}`));
  return [
    { label: "Copy", icon: <Copy size={13} />, shortcut: "Mod+C", onSelect: () => copy(toTsv(header, picked, false), "TSV") },
    { label: "Copy as TSV (with header)", onSelect: () => copy(toTsv(header, picked), "TSV") },
    { label: "Copy as CSV", onSelect: () => copy(toCsv(header, picked), "CSV") },
    { label: "Copy as JSON", onSelect: () => copy(toJson(header, picked), "JSON") },
    { label: "Copy as Markdown", onSelect: () => copy(toMarkdown(header, picked), "Markdown") },
  ];
}
