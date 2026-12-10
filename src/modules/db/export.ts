import type { DbValue } from "../../lib/ipc";

/** RFC 4180 CSV: quote fields containing comma, quote, CR or LF; NULL becomes an empty field. */
export function toCsv(header: string[], rows: DbValue[][]): string {
  const cell = (v: DbValue | string) => {
    if (v === null) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
