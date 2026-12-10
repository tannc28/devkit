import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { nextSort, sortBy, type SortState } from "./kafka";

export interface Column<T> {
  key: string;
  label: string;
  /** Right-aligned, mono digits. */
  num?: boolean;
  width?: number | string;
  /** The value the column sorts by. */
  value: (row: T) => string | number;
  /** Cell content; defaults to the value. */
  render?: (row: T) => ReactNode;
}

/**
 * A plain table with clickable, keyboard-reachable sort headers (asc → desc), for lists that fit in
 * memory (topics, groups). Rows can open a detail; Enter on a focused row does the same as a click.
 */
export function SortTable<T>({
  rows,
  columns,
  rowKey,
  onOpen,
  selected,
  ariaLabel,
  testId,
  initialSort = null,
  rowData,
  footer,
}: {
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  onOpen?: (row: T) => void;
  selected?: string | null;
  ariaLabel: string;
  testId?: string;
  initialSort?: SortState<string> | null;
  /** Extra data-* attributes per row (e.g. data-lag), for tests and styling. */
  rowData?: (row: T) => Record<string, string | number>;
  footer?: ReactNode;
}) {
  const [sort, setSort] = useState<SortState<string> | null>(initialSort);
  const sorted = useMemo(() => {
    const col = (k: string) => columns.find((c) => c.key === k);
    return sortBy(rows, sort, (r, k) => col(k)?.value(r) ?? "");
  }, [rows, sort, columns]);
  return (
    <table className="dk-lag-table" aria-label={ariaLabel} data-testid={testId}>
      <thead>
        <tr>
          {columns.map((c) => {
            const on = sort?.key === c.key;
            return (
              <th key={c.key} className={c.num ? "num" : undefined} style={{ width: c.width }} aria-sort={on ? (sort!.dir === 1 ? "ascending" : "descending") : "none"}>
                <button type="button" className="dk-sort-th" onClick={() => setSort(nextSort(sort, c.key))}>
                  {c.label}
                  {on && (sort!.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                </button>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sorted.map((r) => {
          const k = rowKey(r);
          const data = Object.fromEntries(Object.entries(rowData?.(r) ?? {}).map(([a, v]) => [`data-${a}`, v]));
          return (
            <tr
              key={k}
              {...data}
              data-clickable={onOpen ? "" : undefined}
              aria-selected={selected === undefined ? undefined : selected === k}
              tabIndex={onOpen ? 0 : undefined}
              onClick={onOpen && (() => onOpen(r))}
              onKeyDown={onOpen && ((e) => e.key === "Enter" && onOpen(r))}
            >
              {columns.map((c) => (
                <td key={c.key} className={c.num ? "num" : undefined}>
                  {c.render ? c.render(r) : c.value(r)}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
      {footer}
    </table>
  );
}

/** Lag as a bar scaled to the largest lag on screen, with the number beside it. */
export function LagBar({ lag, max }: { lag: number; max: number }) {
  return (
    <div className="dk-lag">
      <div className="dk-lag-track">
        <div className="dk-lag-bar" data-zero={lag === 0 || undefined} style={{ width: `${(lag / Math.max(1, max)) * 100}%` }} />
      </div>
      <span className="num">{lag.toLocaleString()}</span>
    </div>
  );
}
