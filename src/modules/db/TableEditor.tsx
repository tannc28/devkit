import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Download, Filter, ArrowDownUp, Plus, RefreshCw, Trash2, Undo2, Table2 } from "lucide-react";
import { Badge, Button, Callout, DataGrid, Dialog, EmptyState, IconButton, Input, Select, Spinner, toast, type MenuItem } from "../../ds";
import { flashStatus } from "../../lib/status";
import { CodeEditor } from "../../ds/components/code";
import { db, errorText, type SqlKind, type DbValue, type ResultSet, type RowEdit } from "../../lib/ipc";
import { ExportDialog, type ExportSource } from "./ExportDialog";
import { copyItems } from "./grid-menu";

const PAGE_SIZES = ["100", "500", "1000"] as const;

/** Preview the generated SQL, then run it in one transaction (each statement must touch exactly one row). */
export function ReviewDialog({ review, onCancel, onApply }: { review: { statements: string[] } | null; onCancel: () => void; onApply: () => void }) {
  return (
    <Dialog
      open={!!review}
      onOpenChange={(o) => !o && onCancel()}
      size="lg"
      title="Apply these changes?"
      description="They run in one transaction. Each statement must change exactly one row, otherwise everything is rolled back."
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onApply} data-testid="db-apply">
            Apply {review?.statements.length} statement(s)
          </Button>
        </>
      }
    >
      <div style={{ height: Math.min(320, 40 + (review?.statements.length ?? 0) * 22) }}>
        <CodeEditor value={(review?.statements ?? []).map((s) => s + ";").join("\n")} language="sql" readOnly ariaLabel="Statements to apply" />
      </div>
    </Dialog>
  );
}

/**
 * DataGrip's table editor: server-side WHERE / ORDER BY, paging with a total count, and cell edits, inserts
 * and deletes that stay local until reviewed and applied in one transaction.
 */
export function TableEditor({ connId, kind, readOnly, schema, table, pk }: { connId: string; kind: SqlKind; readOnly: boolean; schema: string; table: string; pk: string[] }) {
  const schemaArg = kind === "sqlite" ? null : schema;
  const qi = (s: string) =>
    kind === "mysql" ? `\`${s.replace(/`/g, "``")}\`` : kind === "clickhouse" ? `\`${s.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\`` : kind === "mssql" ? `[${s.replace(/]/g, "]]")}]` : `"${s.replace(/"/g, '""')}"`;
  // ClickHouse: no transactions, and changes are ALTER TABLE … UPDATE/DELETE mutations, so its tables open read-only.
  const engineReadOnly = kind === "clickhouse";
  const defaultOrder = pk.map(qi).join(", ");
  const [filterText, setFilterText] = useState("");
  const [orderText, setOrderText] = useState("");
  const [applied, setApplied] = useState({ filter: "", order: "" });
  const [pageSize, setPageSize] = useState<(typeof PAGE_SIZES)[number]>("500");
  const [page, setPage] = useState(0);
  const [data, setData] = useState<{ result: ResultSet; total: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edits, setEdits] = useState<Map<string, DbValue>>(new Map()); // "row:col" → new value
  const [deletes, setDeletes] = useState<Set<number>>(new Set());
  const [added, setAdded] = useState(0); // new rows appended after the page rows
  const [selectedRow, setSelectedRow] = useState<number | undefined>();
  const [review, setReview] = useState<{ statements: string[]; edits: RowEdit[] } | null>(null);
  const [exportSrc, setExportSrc] = useState<ExportSource | null>(null);

  const size = Number(pageSize);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const out = await db.tablePage(connId, { schema: schemaArg, table, filter: applied.filter, order: applied.order || defaultOrder, limit: size, offset: page * size });
      setData(out);
      setEdits(new Map());
      setDeletes(new Set());
      setAdded(0);
      setSelectedRow(undefined);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [connId, schemaArg, table, applied, defaultOrder, size, page]);
  useEffect(() => {
    load();
  }, [load]);

  const pageRows = data?.result.rows ?? [];
  const columns = data?.result.columns ?? [];
  const editable = !readOnly && !engineReadOnly && pk.length > 0 && pk.every((k) => columns.some((c) => c.name === k));
  const insertable = !readOnly && !engineReadOnly && columns.length > 0;
  const rows = useMemo(() => {
    const base = [...pageRows, ...Array.from({ length: added }, () => columns.map(() => null as DbValue))];
    if (!edits.size) return base;
    return base.map((row, r) => row.map((v, c) => (edits.has(`${r}:${c}`) ? edits.get(`${r}:${c}`)! : v)));
  }, [pageRows, added, columns, edits]);
  const pages = data ? Math.max(1, Math.ceil(data.total / size)) : 1;
  const pending = edits.size + deletes.size + added;

  const submitFilter = () => {
    setPage(0);
    setApplied({ filter: filterText, order: orderText });
  };

  const buildEdits = (): RowEdit[] => {
    const colIdx = (n: string) => columns.findIndex((c) => c.name === n);
    const key = (r: number): [string, DbValue][] => pk.map((k) => [k, pageRows[r][colIdx(k)]]);
    const byRow = new Map<number, [string, DbValue][]>();
    for (const [k, v] of edits) {
      const [r, c] = k.split(":").map(Number);
      if (deletes.has(r)) continue;
      byRow.set(r, [...(byRow.get(r) ?? []), [columns[c].name, v]]);
    }
    const out: RowEdit[] = [];
    for (const [r, values] of [...byRow].sort((a, b) => a[0] - b[0])) {
      if (r < pageRows.length) out.push({ op: "update", schema: schemaArg, table, key: key(r), values });
      else out.push({ op: "insert", schema: schemaArg, table, key: [], values });
    }
    for (const r of [...deletes].sort((a, b) => a - b)) if (r < pageRows.length) out.push({ op: "delete", schema: schemaArg, table, key: key(r), values: [] });
    return out;
  };

  const startReview = async () => {
    const empty = Array.from({ length: added }, (_, i) => pageRows.length + i).filter((r) => !deletes.has(r) && !columns.some((_, c) => edits.has(`${r}:${c}`)));
    if (empty.length) return toast.error("New row has no values", "Fill at least one cell of every new row, or delete it.");
    const list = buildEdits();
    if (!list.length) return;
    try {
      const out = await db.applyEdits(connId, list, true);
      setReview({ statements: out.statements, edits: list });
    } catch (e) {
      toast.error("Cannot prepare changes", errorText(e));
    }
  };

  const apply = async () => {
    if (!review) return;
    try {
      await db.applyEdits(connId, review.edits, false);
      flashStatus(`Applied ${review.statements.length} change(s) in one transaction`);
      setReview(null);
      load();
    } catch (e) {
      toast.error("Rolled back", errorText(e));
    }
  };

  const setCell = (row: number, col: number, value: DbValue) => {
    const orig = row < pageRows.length ? pageRows[row][col] : undefined;
    setEdits((m) => {
      const n = new Map(m);
      if (value === orig) n.delete(`${row}:${col}`);
      else n.set(`${row}:${col}`, value);
      return n;
    });
  };

  const deleteRows = (list: number[]) => {
    const fresh = list.filter((r) => r >= pageRows.length);
    if (fresh.length === added && fresh.length === list.length && fresh.length) {
      // Only new rows: just drop them.
      setAdded(0);
      setEdits((m) => new Map([...m].filter(([k]) => Number(k.split(":")[0]) < pageRows.length)));
      return;
    }
    setDeletes((d) => new Set([...d, ...list]));
  };

  const menu = (sel: { rows: number[]; cols: number[] }): MenuItem[] => [
    ...copyItems(
      columns.map((c) => c.name),
      rows,
      sel,
    ),
    ...(editable || insertable
      ? [
          { separator: true, label: "" },
          ...(sel.rows.length === 1 && sel.cols.length === 1
            ? [
                { label: "Set NULL", onSelect: () => setCell(sel.rows[0], sel.cols[0], null) },
                { label: "Set empty string", onSelect: () => setCell(sel.rows[0], sel.cols[0], "") },
              ]
            : []),
          { label: `Delete ${sel.rows.length > 1 ? `${sel.rows.length} rows` : "row"}`, icon: <Trash2 size={13} />, danger: true, disabled: !editable && sel.rows.some((r) => r < pageRows.length), onSelect: () => deleteRows(sel.rows) },
        ]
      : []),
  ];

  const openExport = () =>
    setExportSrc({
      table,
      schema: schemaArg,
      columns: columns.map((c) => c.name),
      rows: pageRows,
      loadAll: async () => (await db.tablePage(connId, { schema: schemaArg, table, filter: applied.filter, order: applied.order || defaultOrder, limit: 100_000, offset: 0 })).result.rows,
    });

  const dirty = useMemo(() => new Set([...edits.keys(), ...[...deletes].flatMap((d) => columns.map((_, c) => `${d}:${c}`)), ...Array.from({ length: added }, (_, i) => columns.map((_, c) => `${pageRows.length + i}:${c}`)).flat()]), [edits, deletes, added, columns, pageRows.length]);

  return (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="db-table-editor">
      <div className="row dk-table-filters">
        <Input size="sm" mono icon={<Filter size={12} />} value={filterText} onChange={(e) => setFilterText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submitFilter()} placeholder="WHERE  e.g. status = 'paid'" aria-label="WHERE filter" wrapperClassName="grow" data-testid="db-filter" />
        <Input size="sm" mono icon={<ArrowDownUp size={12} />} value={orderText} onChange={(e) => setOrderText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submitFilter()} placeholder={`ORDER BY  ${defaultOrder || "e.g. id DESC"}`} aria-label="ORDER BY" wrapperClassName="grow" data-testid="db-order" />
        <IconButton label="Reload page" size="sm" onClick={load}>
          {loading ? <Spinner /> : <RefreshCw size={13} />}
        </IconButton>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        {error ? (
          <div style={{ padding: 12 }}>
            <Callout tone="danger">
              <span className="mono small dk-selectable">{error}</span>
            </Callout>
          </div>
        ) : data ? (
          <DataGrid
            columns={columns}
            rows={rows}
            rowOffset={page * size}
            dirty={dirty}
            selectedRow={selectedRow}
            onSelectRow={setSelectedRow}
            cellLabel={(r, c) => (r >= pageRows.length && !edits.has(`${r}:${c}`) ? "DEFAULT" : undefined)}
            contextMenu={menu}
            onEdit={
              editable || insertable
                ? (row, col, value) => {
                    if (row < pageRows.length && !editable) return;
                    const orig = row < pageRows.length ? pageRows[row][col] : null;
                    const typed: DbValue = value === null ? null : typeof orig === "number" && value.trim() !== "" && !Number.isNaN(Number(value)) ? Number(value) : value;
                    setCell(row, col, typed);
                  }
                : undefined
            }
            ariaLabel={`Table ${table}`}
          />
        ) : (
          <EmptyState size="sm" icon={<Table2 size={22} />} title="Loading…" />
        )}
      </div>
      {pending > 0 && (
        <div className="row dk-pending-bar" role="region" aria-label="Pending changes">
          <Badge tone="warning">{pending} pending</Badge>
          <span className="small muted grow">Edits stay local until you apply them in one transaction.</span>
          <Button size="sm" variant="ghost" icon={<Undo2 size={12} />} onClick={() => (setEdits(new Map()), setDeletes(new Set()), setAdded(0))}>
            Discard
          </Button>
          <Button size="sm" variant="primary" icon={<Check size={12} />} onClick={startReview} data-testid="db-review">
            Review & apply
          </Button>
        </div>
      )}
      <div className="row dk-results-footer" data-testid="db-table-meta">
        <span className="row" style={{ gap: 2 }}>
          <IconButton label="First page" size="sm" disabled={page === 0} onClick={() => setPage(0)}>
            <ChevronsLeft size={13} />
          </IconButton>
          <IconButton label="Previous page" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)} data-testid="db-page-prev">
            <ChevronLeft size={13} />
          </IconButton>
          <span className="small" data-testid="db-page-label" style={{ padding: "0 4px", whiteSpace: "nowrap" }}>
            {data ? `${data.total ? (page * size + 1).toLocaleString() : 0}–${Math.min(data.total, (page + 1) * size).toLocaleString()} of ${data.total.toLocaleString()}` : "…"}
          </span>
          <IconButton label="Next page" size="sm" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)} data-testid="db-page-next">
            <ChevronRight size={13} />
          </IconButton>
          <IconButton label="Last page" size="sm" disabled={page + 1 >= pages} onClick={() => setPage(pages - 1)}>
            <ChevronsRight size={13} />
          </IconButton>
        </span>
        <Select
          size="sm"
          variant="ghost"
          ariaLabel="Page size"
          value={pageSize}
          onChange={(v) => {
            setPage(0);
            setPageSize(v);
          }}
          options={PAGE_SIZES.map((p) => ({ value: p, label: `${p} rows` }))}
        />
        {editable ? (
          <Badge tone="accent">
            editable · {table} · pk {pk.join(", ")}
          </Badge>
        ) : engineReadOnly ? (
          <Badge tone="warning" title="ClickHouse has no transactions and changes rows through ALTER TABLE … UPDATE/DELETE mutations; run those in a console.">
            <span data-testid="db-engine-read-only">read-only · ClickHouse has no row edits</span>
          </Badge>
        ) : readOnly ? (
          <Badge tone="warning" title="This connection is read-only. Switch it off in the toolbar to edit rows.">read-only connection</Badge>
        ) : (
          <Badge title="Rows without a primary key cannot be updated or deleted safely; you can still add rows.">no primary key</Badge>
        )}
        <span className="grow" />
        {insertable && (
          <Button size="sm" variant="ghost" icon={<Plus size={12} />} onClick={() => setAdded((n) => n + 1)} data-testid="db-add-row">
            Add row
          </Button>
        )}
        {editable && selectedRow !== undefined && !deletes.has(selectedRow) && (
          <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => deleteRows([selectedRow])} data-testid="db-delete-row">
            Delete row
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Download size={12} />} disabled={!columns.length} onClick={openExport} data-testid="db-export">
          Export
        </Button>
      </div>
      <ReviewDialog review={review} onCancel={() => setReview(null)} onApply={apply} />
      {exportSrc && <ExportDialog connId={connId} source={exportSrc} onClose={() => setExportSrc(null)} />}
    </div>
  );
}
