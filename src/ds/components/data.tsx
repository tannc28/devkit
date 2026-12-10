import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, ArrowUp, ArrowDown } from "lucide-react";
import { ContextMenu, type MenuItem } from "./overlay";

/* ---------------- DataGrid: virtualized rows, resizable columns, sort, cell selection, inline edit ---------------- */
export interface GridColumn {
  name: string;
  type?: string;
  width?: number;
}

export type Cell = string | number | boolean | null;

export interface GridProps {
  columns: GridColumn[];
  rows: Cell[][];
  /** When set, double-click / Enter / F2 edits a cell; the parent decides what to do with the edit. */
  onEdit?: (rowIndex: number, colIndex: number, value: string | null) => void;
  dirty?: Set<string>;
  onSelectRow?: (rowIndex: number) => void;
  selectedRow?: number;
  ariaLabel?: string;
  /** Right-click menu for the selected range (row indexes into `rows`, column indexes into `columns`). */
  contextMenu?: (sel: GridSelection) => MenuItem[];
  /** Overrides the text shown in a cell (e.g. "DEFAULT" in a new row), without changing its value. */
  cellLabel?: (rowIndex: number, colIndex: number) => string | undefined;
  /** Added to the row numbers shown on the left (paged tables count from the page start). */
  rowOffset?: number;
}

export interface GridSelection {
  rows: number[];
  cols: number[];
}

/** Tab-separated text of a range, the format spreadsheets paste. */
export function rangeText(rows: Cell[][], sel: GridSelection): string {
  return sel.rows.map((r) => sel.cols.map((c) => (rows[r][c] === null ? "" : String(rows[r][c]).replace(/[\t\r\n]+/g, " "))).join("\t")).join("\n");
}

const ROW_H = 26;

export function cellText(v: Cell): string {
  if (v === null) return "NULL";
  return String(v);
}

export function DataGrid({ columns, rows, onEdit, dirty, onSelectRow, selectedRow, ariaLabel, contextMenu, cellLabel, rowOffset = 0 }: GridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<number[]>([]);
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [active, setActive] = useState<{ r: number; c: number } | null>(null);
  // Range selection: from `anchor` to `active` (view row indexes). Shift+click / Shift+arrows extend it.
  const [anchor, setAnchor] = useState<{ r: number; c: number } | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null);

  useEffect(() => {
    // Size each column from its header and the first rows, clamped so one long value does not take the screen.
    const w = columns.map((col, ci) => {
      let max = Math.max(col.name.length, (col.type ?? "").length) * 7.5 + 28;
      for (let i = 0; i < Math.min(rows.length, 50); i++) max = Math.max(max, cellText(rows[i][ci]).length * 7.2 + 20);
      return Math.round(Math.min(360, Math.max(70, col.width ?? max)));
    });
    setWidths(w);
    setSort(null);
    setActive(null);
    setAnchor(null);
  }, [columns]); // eslint-disable-line react-hooks/exhaustive-deps

  const order = useMemo(() => {
    const idx = rows.map((_, i) => i);
    if (!sort) return idx;
    const { col, dir } = sort;
    return idx.sort((a, b) => {
      const x = rows[a][col];
      const y = rows[b][col];
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      const nx = Number(x);
      const ny = Number(y);
      if (!Number.isNaN(nx) && !Number.isNaN(ny) && x !== "" && y !== "") return (nx - ny) * dir;
      return String(x).localeCompare(String(y)) * dir;
    });
  }, [rows, sort]);

  // The last column stretches to the viewport, so a narrow result never leaves dead space on the right.
  const [viewW, setViewW] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setViewW(el.clientWidth));
    ro.observe(el);
    setViewW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const natural = widths.reduce((a, b) => a + b, 48);
  const cols = useMemo(() => (widths.length && viewW > natural ? widths.map((w, i) => (i === widths.length - 1 ? w + viewW - natural : w)) : widths), [widths, viewW, natural]);
  const virt = useVirtualizer({ count: order.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_H, overscan: 12 });
  const total = cols.reduce((a, b) => a + b, 48);

  const startResize = (ci: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const start = cols[ci];
    const move = (ev: MouseEvent) => setWidths((w) => w.map((x, i) => (i === ci ? Math.max(48, start + ev.clientX - startX) : x)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const beginEdit = useCallback(
    (r: number, c: number) => {
      if (!onEdit) return;
      const v = rows[order[r]][c];
      setEditing({ r, c, value: v === null ? "" : String(v) });
    },
    [onEdit, rows, order],
  );

  const commit = (value: string | null) => {
    // Leaving a NULL cell's editor untouched must not turn it into an empty string.
    const untouchedNull = editing && value === "" && editing.value === "" && rows[order[editing.r]][editing.c] === null;
    if (editing && onEdit && !untouchedNull) onEdit(order[editing.r], editing.c, value);
    setEditing(null);
    scrollRef.current?.focus();
  };

  const range = useMemo(() => {
    if (!active) return null;
    const a = anchor ?? active;
    return { r0: Math.min(a.r, active.r), r1: Math.max(a.r, active.r), c0: Math.min(a.c, active.c), c1: Math.max(a.c, active.c) };
  }, [active, anchor]);
  const multi = !!range && (range.r0 !== range.r1 || range.c0 !== range.c1);
  const selection = (): GridSelection => {
    if (!range) return { rows: [], cols: [] };
    const rs: number[] = [];
    for (let r = range.r0; r <= range.r1; r++) rs.push(order[r]);
    const cs: number[] = [];
    for (let c = range.c0; c <= range.c1; c++) cs.push(c);
    return { rows: rs, cols: cs };
  };
  const pick = (r: number, c: number, extend: boolean) => {
    setActive({ r, c });
    if (!extend) setAnchor({ r, c });
    onSelectRow?.(order[r]);
  };

  const onKey = (e: KeyboardEvent) => {
    if (editing || !order.length) return;
    if ((e.ctrlKey || e.metaKey) && e.key === "a") {
      setAnchor({ r: 0, c: 0 });
      setActive({ r: order.length - 1, c: columns.length - 1 });
      e.preventDefault();
      return;
    }
    const a = active ?? { r: 0, c: 0 };
    let { r, c } = a;
    if (e.key === "ArrowDown") r++;
    else if (e.key === "ArrowUp") r--;
    else if (e.key === "ArrowRight") c++;
    else if (e.key === "ArrowLeft") c--;
    else if (e.key === "PageDown") r += 20;
    else if (e.key === "PageUp") r -= 20;
    else if ((e.key === "Enter" || e.key === "F2") && active) {
      beginEdit(active.r, active.c);
      e.preventDefault();
      return;
    } else if ((e.ctrlKey || e.metaKey) && e.key === "c" && active) {
      navigator.clipboard.writeText(multi ? rangeText(rows, selection()) : cellText(rows[order[active.r]][active.c]));
      return;
    } else return;
    e.preventDefault();
    r = Math.max(0, Math.min(order.length - 1, r));
    c = Math.max(0, Math.min(columns.length - 1, c));
    pick(r, c, e.shiftKey);
    virt.scrollToIndex(r);
  };

  const grid = (
    <div ref={scrollRef} className="dk-grid" tabIndex={0} role="grid" aria-label={ariaLabel} aria-rowcount={rows.length} aria-colcount={columns.length} aria-multiselectable={!!contextMenu || undefined} onKeyDown={onKey}>
      <div className="dk-grid-header" style={{ width: total }} role="row">
        <div className="dk-grid-rownum" style={{ lineHeight: "34px", background: "var(--bg-raised)" }}>
          #
        </div>
        {columns.map((col, ci) => (
          <div
            key={ci}
            className="dk-grid-hcell"
            role="columnheader"
            aria-sort={sort?.col === ci ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
            style={{ width: cols[ci] }}
            onClick={() => setSort((s) => (s?.col === ci ? (s.dir === 1 ? { col: ci, dir: -1 } : null) : { col: ci, dir: 1 }))}
            title={col.type ? `${col.name} : ${col.type}` : col.name}
          >
            <span className="row" style={{ gap: 4 }}>
              {col.name}
              {sort?.col === ci && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
            </span>
            {col.type && <small>{col.type}</small>}
            <div className="dk-grid-resizer" onMouseDown={(e) => startResize(ci, e)} onClick={(e) => e.stopPropagation()} />
          </div>
        ))}
      </div>
      <div style={{ height: virt.getTotalSize(), width: total, position: "relative" }}>
        {virt.getVirtualItems().map((vr) => {
          const ri = order[vr.index];
          const row = rows[ri];
          return (
            <div key={vr.key} className="dk-grid-row" role="row" aria-rowindex={vr.index + 2} aria-selected={selectedRow === ri} style={{ top: vr.start, width: total }}>
              <div className="dk-grid-rownum">{ri + 1 + rowOffset}</div>
              {row.map((v, ci) => {
                const isEditing = editing?.r === vr.index && editing.c === ci;
                const isNum = typeof v === "number";
                return (
                  <div
                    key={ci}
                    className="dk-grid-cell"
                    role="gridcell"
                    data-null={v === null || undefined}
                    data-num={isNum || undefined}
                    data-dirty={dirty?.has(`${ri}:${ci}`) || undefined}
                    data-active={active?.r === vr.index && active.c === ci}
                    data-selected={(multi && range && vr.index >= range.r0 && vr.index <= range.r1 && ci >= range.c0 && ci <= range.c1) || undefined}
                    style={{ width: cols[ci] }}
                    title={v !== null && String(v).length > 40 ? String(v).slice(0, 2000) : undefined}
                    onClick={(e) => pick(vr.index, ci, e.shiftKey)}
                    onContextMenu={() => {
                      const inside = range && vr.index >= range.r0 && vr.index <= range.r1 && ci >= range.c0 && ci <= range.c1;
                      if (!inside) pick(vr.index, ci, false);
                    }}
                    onDoubleClick={() => beginEdit(vr.index, ci)}
                  >
                    {isEditing ? (
                      <input
                        className="dk-grid-editor"
                        autoFocus
                        defaultValue={editing.value}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
                          if (e.key === "Escape") {
                            setEditing(null);
                            scrollRef.current?.focus();
                          }
                          if (e.key === "Delete" && e.ctrlKey) commit(null);
                        }}
                        onBlur={(e) => commit(e.target.value)}
                      />
                    ) : (
                      (cellLabel?.(ri, ci) ?? cellText(v))
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
  return contextMenu ? <ContextMenu items={contextMenu(selection())}>{grid}</ContextMenu> : grid;
}

/* ---------------- JSON viewer: collapsible tree, lazy for big arrays ---------------- */
export function JsonViewer({ value, collapseDepth = 2 }: { value: unknown; collapseDepth?: number }) {
  return (
    <div className="dk-json">
      <JsonNode name={undefined} value={value} depth={0} collapseDepth={collapseDepth} last />
    </div>
  );
}

function JsonNode({ name, value, depth, collapseDepth, last }: { name: string | undefined; value: unknown; depth: number; collapseDepth: number; last: boolean }) {
  const isObj = value !== null && typeof value === "object";
  const [open, setOpen] = useState(depth < collapseDepth);
  const [limit, setLimit] = useState(200);
  const comma = last ? "" : ",";
  const key = name !== undefined && (
    <>
      <span className="dk-json-key">{JSON.stringify(name)}</span>:{" "}
    </>
  );
  if (!isObj) {
    const t = value === null ? "null" : typeof value;
    return (
      <div className="dk-json-row">
        <span style={{ width: 14, flex: "none" }} />
        <span>
          {key}
          <span className={`dk-json-${t}`}>{JSON.stringify(value)}</span>
          {comma}
        </span>
      </div>
    );
  }
  const isArr = Array.isArray(value);
  const entries = isArr ? (value as unknown[]).map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  const [o, c] = isArr ? ["[", "]"] : ["{", "}"];
  return (
    <>
      <div className="dk-json-row">
        <button className="dk-json-toggle" onClick={() => setOpen(!open)} aria-label={open ? "Collapse" : "Expand"} aria-expanded={open}>
          <ChevronRight size={11} style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 90ms" }} />
        </button>
        <span>
          {key}
          {o}
          {!open && (
            <>
              <span className="dk-json-summary"> {isArr ? `${entries.length} items` : `${entries.length} keys`} </span>
              {c}
              {comma}
            </>
          )}
        </span>
      </div>
      {open && (
        <>
          <div className="dk-json-children">
            {entries.slice(0, limit).map(([k, v], i) => (
              <JsonNode key={k} name={isArr ? undefined : k} value={v} depth={depth + 1} collapseDepth={collapseDepth} last={i === entries.length - 1} />
            ))}
            {entries.length > limit && (
              <button className="dk-btn" data-variant="ghost" data-size="sm" onClick={() => setLimit(limit + 500)}>
                Show {Math.min(500, entries.length - limit)} more of {entries.length - limit}
              </button>
            )}
          </div>
          <div className="dk-json-row">
            <span style={{ width: 14 }} />
            {c}
            {comma}
          </div>
        </>
      )}
    </>
  );
}
