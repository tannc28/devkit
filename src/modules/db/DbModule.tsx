import { useEffect, useMemo, useState } from "react";
import { Database, Plus, Play, Square, Table2, Eye as ViewIcon, Columns3, KeyRound, Download, Plug, Unplug, Pencil, Trash2, RefreshCw, Check, Undo2, Server, ShieldCheck, Search } from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { Badge, Button, Callout, confirmDialog, Toggle, ContextMenu, DataGrid, Dialog, EmptyState, IconButton, Input, Menu, Panel, PanelHeader, Spinner, Split, StatusDot, Tabs, toast, Toolbar, Tree, useRegisterCommands, Kbd, type TreeNode } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { db, errorText, files, secrets, type DbSchema, type DbValue, type ResultSet, type RowEdit } from "../../lib/ipc";
import { useSettings } from "../../lib/settings";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { flashStatus, useModuleStatus } from "../../lib/status";
import { toCsv } from "./export";
import { ConnectionDialog, connStore, newConn, type SavedConn } from "./ConnectionDialog";

/** What an editable result grid points at. */
interface EditTarget {
  schema: string | null;
  table: string;
  pk: string[];
}

export default function DbModule() {
  const [conns, setConns] = useState<SavedConn[]>(connStore.load);
  useEffect(() => {
    loadWorkspaceConnections<typeof conns[number]["config"]>("db").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  const [connected, setConnected] = useState<Record<string, { version: string; via: string | null }>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [schema, setSchema] = useState<Record<string, DbSchema>>({});
  const [editConn, setEditConn] = useState<SavedConn | null>(null);
  const [sql, setSql] = useState<Record<string, string>>(() => JSON.parse(localStorage.getItem("devkit.db.sql") ?? "{}"));
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<ResultSet[]>([]);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resultTab, setResultTab] = useState("0");
  const [target, setTarget] = useState<EditTarget | null>(null);
  const [edits, setEdits] = useState<Map<string, DbValue>>(new Map()); // "row:col" → new value
  const [deletes, setDeletes] = useState<Set<number>>(new Set());
  const [selectedRow, setSelectedRow] = useState<number | undefined>();
  const [review, setReview] = useState<{ statements: string[]; edits: RowEdit[] } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tableFilter, setTableFilter] = useState("");
  const limit = useSettings((s) => s.queryRowLimit);

  const active = conns.find((c) => c.id === activeId) ?? null;
  const isConnected = !!(activeId && connected[activeId]);
  const shown = results[Number(resultTab)];
  useModuleStatus(
    "db",
    () => ({
      left: active ? (
        <>
          <StatusDot tone={isConnected ? "success" : "neutral"} /> {active.name}
          {isConnected ? "" : " (offline)"}
        </>
      ) : (
        "No connection"
      ),
      right: [
        ...(shown?.columns.length ? [`${shown.rowCount.toLocaleString()} rows`] : []),
        ...(results.length && elapsed !== null ? [`${elapsed.toFixed(1)} ms`] : []),
      ],
    }),
    [active?.name, isConnected, shown, elapsed, results.length],
  );
  const saveConns = (list: SavedConn[]) => {
    setConns(list);
    connStore.save(list);
  };

  /** Flip a connection's read-only flag; turning it off asks first, and an open connection reconnects so the
   *  server session picks up the new mode. A connection from connections.yaml gets an in-app copy that overrides it. */
  const setReadOnly = async (c: SavedConn, on: boolean) => {
    if (!on) {
      const ok = await confirmDialog({
        title: `Allow writes on ${c.name}?`,
        description: "Statements you run and row edits will change data on this server. Read-only is the safe default for shared environments.",
        confirmLabel: "Allow writes",
        danger: true,
      });
      if (!ok) return;
    }
    const next = { ...c, config: { ...c.config, readOnly: on } };
    saveConns(conns.some((x) => x.id === c.id) ? conns.map((x) => (x.id === c.id ? next : x)) : [...conns, next]);
    if (connected[c.id]) {
      await db.disconnect(c.id).catch(() => {});
      setConnected(({ [c.id]: _gone, ...rest }) => rest);
      await connect(next);
    }
    flashStatus(on ? `${c.name} is read-only` : `${c.name} allows writes`);
  };

  const connect = async (c: SavedConn) => {
    setConnecting(c.id);
    try {
      const info = await db.connect(c.id, c.config);
      setConnected((m) => ({ ...m, [c.id]: { version: info.serverVersion, via: info.viaSsh } }));
      setActiveId(c.id);
      const sch = await db.schema(c.id);
      setSchema((m) => ({ ...m, [c.id]: sch }));
      setExpanded(new Set(sch.defaultSchema ? [`s:${sch.defaultSchema}`] : []));
      flashStatus(`Connected to ${c.name}`);
    } catch (e) {
      toast.error(`Cannot connect to ${c.name}`, errorText(e));
    } finally {
      setConnecting(null);
    }
  };

  const disconnect = async (id: string) => {
    await db.disconnect(id);
    setConnected(({ [id]: _gone, ...rest }) => rest);
  };

  const refreshSchema = async () => {
    if (!activeId) return;
    try {
      const sch = await db.schema(activeId);
      setSchema((m) => ({ ...m, [activeId]: sch }));
    } catch (e) {
      toast.error("Schema refresh failed", errorText(e));
    }
  };

  const run = async (text?: string, editTarget: EditTarget | null = null) => {
    if (!activeId || !isConnected) return toast.error("Not connected");
    const q = (text ?? sql[activeId] ?? "").trim();
    if (!q) return;
    setRunning(true);
    setError(null);
    try {
      const out = await db.query(activeId, q, limit);
      setResults(out.results);
      setElapsed(out.elapsedMs);
      // A script usually ends with the query you care about: show the last result that has rows.
      const lastRows = out.results.map((r) => r.columns.length > 0).lastIndexOf(true);
      setResultTab(String(lastRows >= 0 ? lastRows : out.results.length - 1));
      setTarget(editTarget);
      setEdits(new Map());
      setDeletes(new Set());
      setSelectedRow(undefined);
      if (out.results.some((r) => !r.columns.length && /^\s*(create|alter|drop)/i.test(r.statement))) refreshSchema();
    } catch (e) {
      setError(errorText(e));
      setResults([]);
    } finally {
      setRunning(false);
    }
  };

  const kind = active?.config.kind ?? "postgres";
  const qi = (s: string) => (kind === "mysql" ? `\`${s.replace(/`/g, "``")}\`` : `"${s.replace(/"/g, '""')}"`);
  const openTable = (schemaName: string, table: string, pk: string[]) => {
    const from = kind === "sqlite" ? qi(table) : `${qi(schemaName)}.${qi(table)}`;
    const q = `SELECT * FROM ${from} LIMIT 200;`;
    setSql((m) => ({ ...m, [activeId!]: q }));
    run(q, pk.length ? { schema: kind === "sqlite" ? null : schemaName, table, pk } : null);
  };

  useEffect(() => localStorage.setItem("devkit.db.sql", JSON.stringify(sql)), [sql]);

  const current = results[Number(resultTab)];
  const editable = !active?.config.readOnly && !!(target && current && current.columns.length && target.pk.every((k) => current.columns.some((c) => c.name === k)));

  const buildEdits = (): RowEdit[] => {
    if (!target || !current) return [];
    const colIdx = (n: string) => current.columns.findIndex((c) => c.name === n);
    const key = (r: number): [string, DbValue][] => target.pk.map((k) => [k, current.rows[r][colIdx(k)]]);
    const byRow = new Map<number, [string, DbValue][]>();
    for (const [k, v] of edits) {
      const [r, c] = k.split(":").map(Number);
      if (deletes.has(r)) continue;
      byRow.set(r, [...(byRow.get(r) ?? []), [current.columns[c].name, v]]);
    }
    const out: RowEdit[] = [...byRow].map(([r, values]) => ({ op: "update", schema: target.schema, table: target.table, key: key(r), values }));
    for (const r of deletes) out.push({ op: "delete", schema: target.schema, table: target.table, key: key(r), values: [] });
    return out;
  };

  const startReview = async () => {
    const list = buildEdits();
    if (!list.length || !activeId) return;
    try {
      const out = await db.applyEdits(activeId, list, true);
      setReview({ statements: out.statements, edits: list });
    } catch (e) {
      toast.error("Cannot prepare changes", errorText(e));
    }
  };

  const apply = async () => {
    if (!review || !activeId) return;
    try {
      await db.applyEdits(activeId, review.edits, false);
      toast.success(`Applied ${review.statements.length} change(s)`, "Committed in one transaction");
      setReview(null);
      run(undefined, target);
    } catch (e) {
      toast.error("Rolled back", errorText(e));
    }
  };

  const displayRows = useMemo(() => {
    if (!current) return [];
    if (!edits.size) return current.rows;
    return current.rows.map((row, r) => row.map((v, c) => (edits.has(`${r}:${c}`) ? edits.get(`${r}:${c}`)! : v)));
  }, [current, edits]);

  const exportResult = async (fmt: "csv" | "json") => {
    if (!current) return;
    const path = await saveDialog({ defaultPath: `result.${fmt}`, filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }] });
    if (!path) return;
    const text = fmt === "csv" ? toCsv(current.columns.map((c) => c.name), current.rows) : JSON.stringify(current.rows.map((r) => Object.fromEntries(r.map((v, i) => [current.columns[i].name, v]))), null, 2);
    await files.writeAny(path, text);
    flashStatus(`Exported ${current.rows.length} rows to ${path}`);
  };

  useRegisterCommands(
    "db",
    [
      { id: "db-new", title: "New database connection", group: "Database", icon: <Plus size={15} />, run: () => setEditConn(newConn()) },
      { id: "db-run", title: "Run SQL", group: "Database", icon: <Play size={15} />, shortcut: "Mod+Enter", run: () => run() },
      ...conns.map((c) => ({ id: `db-connect-${c.id}`, title: `Connect: ${c.name}`, group: "Database", icon: <Database size={15} />, run: () => connect(c) })),
    ],
    [conns, activeId, isConnected],
  );

  /* ---------- schema tree + SQL autocomplete ---------- */
  const sch = activeId ? schema[activeId] : undefined;
  const filterText = tableFilter.trim().toLowerCase();
  const treeNodes = useMemo<TreeNode[]>(
    () =>
      (sch?.schemas ?? []).map((s) => ({
        id: `s:${s.name}`,
        label: s.name,
        icon: <Database size={13} />,
        meta: s.tables.length,
        children: s.tables.filter((t) => !filterText || t.name.toLowerCase().includes(filterText)).map((t) => ({
          id: `t:${s.name}.${t.name}`,
          label: t.name,
          icon: t.kind === "view" ? <ViewIcon size={13} /> : <Table2 size={13} />,
          meta: t.columns.length,
          data: { schema: s.name, table: t.name, pk: t.columns.filter((c) => c.pk).map((c) => c.name) },
          children: t.columns.map((c) => ({ id: `c:${s.name}.${t.name}.${c.name}`, label: c.name, icon: c.pk ? <KeyRound size={12} style={{ color: "var(--warning)" }} /> : <Columns3 size={12} />, meta: c.dataType + (c.nullable ? "" : " ·nn") })),
        })),
      })),
    [sch, filterText],
  );
  // While filtering, every schema is open so matches are visible without clicking.
  const treeExpanded = useMemo(() => (filterText ? new Set([...expanded, ...treeNodes.map((n) => n.id)]) : expanded), [filterText, expanded, treeNodes]);
  const completion = useMemo(() => {
    if (!sch) return undefined;
    const ns: Record<string, Record<string, string[]>> = {};
    for (const s of sch.schemas) ns[s.name] = Object.fromEntries(s.tables.map((t) => [t.name, t.columns.map((c) => c.name)]));
    return { dialect: kind, schema: ns as unknown as SQLNamespace, defaultSchema: sch.defaultSchema ?? undefined };
  }, [sch, kind]);

  const tableData = (n: TreeNode) => n.data as { schema: string; table: string; pk: string[] };

  const left = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <PanelHeader
          title="Connections"
          actions={
            <IconButton label="New connection" size="sm" onClick={() => setEditConn(newConn())}>
              <Plus size={14} />
            </IconButton>
          }
        />
        {conns.length ? (
          <div className="col" style={{ padding: 6, gap: 2 }}>
            {conns.map((c) => (
              <ContextMenu
                key={c.id}
                items={[
                  connected[c.id] ? { label: "Disconnect", icon: <Unplug size={13} />, onSelect: () => disconnect(c.id) } : { label: "Connect", icon: <Plug size={13} />, onSelect: () => connect(c) },
                  { label: "Edit", icon: <Pencil size={13} />, onSelect: () => setEditConn(c) },
                  { separator: true, label: "" },
                  {
                    label: "Delete",
                    danger: true,
                    icon: <Trash2 size={13} />,
                    onSelect: async () => {
                      if (!(await confirmDialog({ title: `Delete connection ${c.name}?`, description: "Its keychain password is removed too.", danger: true, confirmLabel: "Delete" }))) return;
                      if (c.config.passwordSecret) await secrets.delete(c.config.passwordSecret).catch(() => {});
                      saveConns(conns.filter((x) => x.id !== c.id));
                    },
                  },
                ]}
              >
                <button className="dk-tree-row" aria-selected={c.id === activeId} style={{ border: 0, width: "100%", background: c.id === activeId ? undefined : "transparent" }} onClick={() => setActiveId(c.id)} onDoubleClick={() => !connected[c.id] && connect(c)} data-conn={c.name}>
                  <StatusDot tone={connected[c.id] ? "success" : "neutral"} />
                  <span className="dk-tree-label">{c.name}</span>
                  <span className="dk-tree-meta">{connecting === c.id ? <Spinner /> : <Badge>{c.config.kind === "postgres" ? "PG" : c.config.kind === "mysql" ? "MY" : "LITE"}</Badge>}</span>
                </button>
              </ContextMenu>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Server size={20} />} title="No connections" action={<Button size="sm" onClick={() => setEditConn(newConn())}>Add connection</Button>} />
        )}
        <div style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <PanelHeader
            title="Schema"
            actions={
              isConnected && (
                <IconButton label="Refresh schema" size="sm" onClick={refreshSchema}>
                  <RefreshCw size={12} />
                </IconButton>
              )
            }
          />
        </div>
        {isConnected && sch && (
          <div style={{ padding: "6px 8px 0" }}>
            <Input size="sm" icon={<Search size={12} />} value={tableFilter} onChange={(e) => setTableFilter(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setTableFilter("")} placeholder="Filter tables" aria-label="Filter tables" />
          </div>
        )}
        <div className="grow" style={{ overflow: "auto", padding: 6 }}>
          {isConnected && sch ? (
            <Tree
              nodes={treeNodes}
              expanded={treeExpanded}
              onExpandedChange={setExpanded}
              ariaLabel="Schema"
              onActivate={(n) => n.data && openTable(tableData(n).schema, tableData(n).table, tableData(n).pk)}
              renderContextMenu={(n, row) =>
                n.data ? (
                  <ContextMenu
                    items={[
                      { label: "Open table (SELECT … LIMIT 200)", icon: <Table2 size={13} />, onSelect: () => openTable(tableData(n).schema, tableData(n).table, tableData(n).pk) },
                      { label: "Copy name", onSelect: () => navigator.clipboard.writeText(tableData(n).table) },
                    ]}
                  >
                    {row}
                  </ContextMenu>
                ) : (
                  row
                )
              }
            />
          ) : (
            <span className="muted small" style={{ padding: 8, display: "block" }}>
              {active ? "Connect to browse tables." : "Pick a connection."}
            </span>
          )}
        </div>
      </div>
    </Panel>
  );

  const editorPane = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {active ? (
          <>
            <span className="dk-toolbar-title">{active.name}</span>
            {isConnected ? <Badge tone="success">connected</Badge> : <Badge>offline</Badge>}
            <Toggle checked={!!active.config.readOnly} onChange={(on) => setReadOnly(active, on)} label={<span className="small">Read-only</span>} />
            {activeId && connected[activeId]?.via && (
              <Badge tone="info" title={connected[activeId].via!}>
                <ShieldCheck size={10} /> SSH
              </Badge>
            )}
            <span className="small muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 360 }}>
              {activeId && connected[activeId]?.version}
            </span>
          </>
        ) : (
          <span className="muted">No connection</span>
        )}
        <span className="grow" />
        {active && !isConnected && (
          <Button icon={<Plug size={14} />} loading={connecting === active.id} onClick={() => connect(active)} data-testid="db-connect">
            Connect
          </Button>
        )}
        {running && kind === "postgres" ? (
          <Button icon={<Square size={12} />} onClick={() => activeId && db.cancel(activeId)}>
            Cancel
          </Button>
        ) : (
          <Button variant="primary" icon={<Play size={14} />} loading={running} disabled={!isConnected} onClick={() => run()} data-testid="db-run">
            Run
          </Button>
        )}
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {activeId ? (
          <CodeEditor key={activeId} value={sql[activeId] ?? ""} onChange={(v) => setSql((m) => ({ ...m, [activeId]: v }))} language="sql" sql={completion} onRun={(q) => run(q)} flat placeholder="SELECT * FROM …   (Mod+Enter runs the selection or everything)" ariaLabel="SQL editor" />
        ) : (
          <EmptyState title="Pick or add a connection" />
        )}
      </div>
    </div>
  );

  const withRows = results.map((r, i) => (r.columns.length ? i : -1)).filter((i) => i >= 0);
  const pending = edits.size + deletes.size;
  const grid = (r: ResultSet, i: number) => (
    <DataGrid
      columns={r.columns}
      rows={Number(resultTab) === i ? displayRows : r.rows}
      dirty={new Set([...edits.keys(), ...[...deletes].flatMap((d) => r.columns.map((_, c) => `${d}:${c}`))])}
      selectedRow={selectedRow}
      onSelectRow={setSelectedRow}
      onEdit={
        editable
          ? (row, col, value) => {
              const orig = r.rows[row][col];
              const typed: DbValue = value === null ? null : typeof orig === "number" && value.trim() !== "" && !Number.isNaN(Number(value)) ? Number(value) : value;
              setEdits((m) => {
                const n = new Map(m);
                if (typed === orig) n.delete(`${row}:${col}`);
                else n.set(`${row}:${col}`, typed);
                return n;
              });
            }
          : undefined
      }
      ariaLabel="Query result"
    />
  );

  const resultsPane = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="db-results">
      {error ? (
        <div style={{ padding: 12 }}>
          <Callout tone="danger">
            <span className="mono small dk-selectable">{error}</span>
          </Callout>
        </div>
      ) : results.length ? (
        <>
          <div className="grow" style={{ minHeight: 0 }}>
            {withRows.length > 1 ? (
              // Only result sets are worth switching between; statements without rows are summed up in the footer.
              <Tabs
                value={resultTab}
                onChange={setResultTab}
                variant="compact"
                tabs={withRows.map((i) => ({ value: String(i), label: `Result ${i + 1}`, count: results[i].rowCount, content: grid(results[i], i) }))}
              />
            ) : withRows.length === 1 ? (
              grid(results[withRows[0]], withRows[0])
            ) : (
              <div className="col" style={{ padding: 12, gap: 6, overflow: "auto", height: "100%" }}>
                {results.map((r, i) => (
                  <Callout key={i} tone="success">
                    <span className="mono small">
                      {r.rowsAffected ?? 0} row(s) affected — {r.statement.slice(0, 200)}
                    </span>
                  </Callout>
                ))}
              </div>
            )}
          </div>
          {pending > 0 && (
            <div className="row dk-pending-bar" role="region" aria-label="Pending changes">
              <Badge tone="warning">{pending} pending</Badge>
              <span className="small muted grow">Edits stay local until you apply them in one transaction.</span>
              <Button size="sm" variant="ghost" icon={<Undo2 size={12} />} onClick={() => (setEdits(new Map()), setDeletes(new Set()))}>
                Discard
              </Button>
              <Button size="sm" variant="primary" icon={<Check size={12} />} onClick={startReview} data-testid="db-review">
                Review & apply
              </Button>
            </div>
          )}
          <div className="row dk-results-footer" data-testid="db-result-meta">
            {current?.columns.length ? (
              <span>
                <b>{current.rowCount.toLocaleString()}</b> row(s){current.truncated && <span className="muted"> (first {current.rows.length.toLocaleString()} shown)</span>}
              </span>
            ) : (
              <span>{withRows.length ? "" : `${results.reduce((n, r) => n + (r.rowsAffected ?? 0), 0)} row(s) affected`}</span>
            )}
            {elapsed !== null && <span className="muted">· {elapsed.toFixed(1)} ms</span>}
            {results.length > 1 && <span className="muted">· {results.length} statements</span>}
            {editable ? (
              <Badge tone="accent">
                editable · {target!.table} · pk {target!.pk.join(", ")}
              </Badge>
            ) : current?.columns.length ? (
              active?.config.readOnly ? (
                <Badge tone="warning" title="This connection is read-only. Switch it off in the toolbar to edit rows.">read-only connection</Badge>
              ) : (
                <Badge title="Only rows of a table opened from the schema tree (double-click it) can be edited, because DevKit needs the table and its primary key.">read-only result</Badge>
              )
            ) : null}
            <span className="grow" />
            {editable && selectedRow !== undefined && !deletes.has(selectedRow) && (
              <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => setDeletes((d) => new Set(d).add(selectedRow))}>
                Delete row
              </Button>
            )}
            {current?.columns.length ? (
              <Menu
                align="end"
                trigger={
                  <Button size="sm" variant="ghost" icon={<Download size={12} />}>
                    Export
                  </Button>
                }
                items={[
                  { label: "CSV…", onSelect: () => exportResult("csv") },
                  { label: "JSON…", onSelect: () => exportResult("json") },
                ]}
              />
            ) : null}
          </div>
        </>
      ) : (
        <EmptyState size="sm" icon={<Table2 size={24} />} title={<>Run a query with <Kbd keys="Mod+Enter" />, or double-click a table</>} />
      )}
    </div>
  );

  return (
    <div className="fill">
      <Split id="db-main" sizes={["20%", "80%"]} minSizes={["12%", "40%"]}>
        {left}
        <Split id="db-right" orientation="vertical" sizes={["38%", "62%"]} minSizes={["15%", "20%"]}>
          {editorPane}
          {resultsPane}
        </Split>
      </Split>
      {editConn && (
        <ConnectionDialog
          conn={editConn}
          onClose={() => setEditConn(null)}
          onSave={(c) => {
            saveConns(conns.some((x) => x.id === c.id) ? conns.map((x) => (x.id === c.id ? c : x)) : [...conns, c]);
            setActiveId(c.id);
            setEditConn(null);
          }}
        />
      )}
      <Dialog
        open={!!review}
        onOpenChange={(o) => !o && setReview(null)}
        size="lg"
        title="Apply these changes?"
        description="They run in one transaction. Each statement must change exactly one row, otherwise everything is rolled back."
        footer={
          <>
            <Button onClick={() => setReview(null)}>Cancel</Button>
            <Button variant="danger" onClick={apply} data-testid="db-apply">
              Apply {review?.statements.length} statement(s)
            </Button>
          </>
        }
      >
        <div style={{ height: Math.min(320, 40 + (review?.statements.length ?? 0) * 22) }}>
          <CodeEditor value={(review?.statements ?? []).map((s) => s + ";").join("\n")} language="sql" readOnly ariaLabel="Statements to apply" />
        </div>
      </Dialog>
    </div>
  );
}
