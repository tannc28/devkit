import { useEffect, useMemo, useState } from "react";
import { Database, Plus, Play, Square, Table2, Eye as ViewIcon, Columns3, KeyRound, Download, Plug, Unplug, Pencil, Trash2, RefreshCw, Check, Undo2, Server, ShieldCheck } from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { Badge, Button, Callout, confirmDialog, Toggle, ContextMenu, DataGrid, Dialog, EmptyState, IconButton, Menu, Panel, Spinner, Split, Tabs, toast, Toolbar, Tree, useRegisterCommands, Kbd, type TreeNode } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { db, errorText, files, secrets, type DbSchema, type DbValue, type ResultSet, type RowEdit } from "../../lib/ipc";
import { useSettings } from "../../lib/settings";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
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
  const limit = useSettings((s) => s.queryRowLimit);

  const active = conns.find((c) => c.id === activeId) ?? null;
  const isConnected = !!(activeId && connected[activeId]);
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
    toast.success(on ? `${c.name} is read-only` : `${c.name} allows writes`);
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
      toast.success(`Connected to ${c.name}`, info.viaSsh ? `via SSH ${info.viaSsh}` : info.serverVersion.slice(0, 80));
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
      const firstRows = out.results.findIndex((r) => r.columns.length);
      setResultTab(String(firstRows >= 0 ? firstRows : 0));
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
    toast.success(`Exported ${current.rows.length} rows`, path);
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
  const treeNodes = useMemo<TreeNode[]>(
    () =>
      (sch?.schemas ?? []).map((s) => ({
        id: `s:${s.name}`,
        label: s.name,
        icon: <Database size={13} />,
        meta: s.tables.length,
        children: s.tables.map((t) => ({
          id: `t:${s.name}.${t.name}`,
          label: t.name,
          icon: t.kind === "view" ? <ViewIcon size={13} /> : <Table2 size={13} />,
          meta: t.columns.length,
          data: { schema: s.name, table: t.name, pk: t.columns.filter((c) => c.pk).map((c) => c.name) },
          children: t.columns.map((c) => ({ id: `c:${s.name}.${t.name}.${c.name}`, label: c.name, icon: c.pk ? <KeyRound size={12} style={{ color: "var(--warning)" }} /> : <Columns3 size={12} />, meta: c.dataType + (c.nullable ? "" : " ·nn") })),
        })),
      })),
    [sch],
  );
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
        <Toolbar title="Connections">
          <span className="grow" />
          <IconButton label="New connection" size="sm" onClick={() => setEditConn(newConn())}>
            <Plus size={14} />
          </IconButton>
        </Toolbar>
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
                  <span style={{ width: 8, height: 8, borderRadius: 4, background: connected[c.id] ? "var(--success)" : "var(--border-strong)", flex: "none" }} />
                  <span className="dk-tree-label">{c.name}</span>
                  <span className="dk-tree-meta">{connecting === c.id ? <Spinner /> : <Badge>{c.config.kind === "postgres" ? "PG" : c.config.kind === "mysql" ? "MY" : "LITE"}</Badge>}</span>
                </button>
              </ContextMenu>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Server size={20} />} title="No connections" action={<Button size="sm" onClick={() => setEditConn(newConn())}>Add connection</Button>} />
        )}
        <div className="dk-panel-header">
          <span className="grow">Schema</span>
          {isConnected && (
            <IconButton label="Refresh schema" size="sm" onClick={refreshSchema}>
              <RefreshCw size={12} />
            </IconButton>
          )}
        </div>
        <div className="grow" style={{ overflow: "auto", padding: 6 }}>
          {isConnected && sch ? (
            <Tree
              nodes={treeNodes}
              expanded={expanded}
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

  const resultsPane = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      {error ? (
        <div style={{ padding: 12 }}>
          <Callout tone="danger">
            <span className="mono small dk-selectable">{error}</span>
          </Callout>
        </div>
      ) : results.length ? (
        <>
          <div className="row" style={{ padding: "6px 10px", borderBottom: "1px solid var(--border-subtle)", minHeight: 40 }} data-testid="db-result-meta">
            {current?.columns.length ? (
              <span className="small">
                <b>{current.rowCount.toLocaleString()}</b> row(s){current.truncated && <span className="muted"> — showing first {current.rows.length.toLocaleString()}</span>}
              </span>
            ) : (
              <span className="small">{current?.rowsAffected ?? 0} row(s) affected</span>
            )}
            {elapsed !== null && <span className="small muted">in {elapsed.toFixed(1)} ms</span>}
            {editable ? (
              <Badge tone="accent">
                editable · {target!.table} · pk {target!.pk.join(", ")}
              </Badge>
            ) : current?.columns.length ? (
              active?.config.readOnly ? (
                <Badge tone="warning" title="This connection is read-only. Switch it off in the toolbar to edit rows.">read-only connection</Badge>
              ) : (
                <Badge title="Only rows of a table opened from the schema tree (double-click it) can be edited, because DevKit needs the table and its primary key.">
                  query result · double-click a table to edit
                </Badge>
              )
            ) : null}
            <span className="grow" />
            {(edits.size > 0 || deletes.size > 0) && (
              <>
                <Badge tone="warning">{edits.size + deletes.size} pending</Badge>
                <Button size="sm" variant="ghost" icon={<Undo2 size={12} />} onClick={() => (setEdits(new Map()), setDeletes(new Set()))}>
                  Discard
                </Button>
                <Button size="sm" variant="primary" icon={<Check size={12} />} onClick={startReview} data-testid="db-review">
                  Review & apply
                </Button>
              </>
            )}
            {editable && selectedRow !== undefined && !deletes.has(selectedRow) && (
              <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => setDeletes((d) => new Set(d).add(selectedRow))}>
                Delete row
              </Button>
            )}
            {current?.columns.length ? (
              <Menu
                align="end"
                trigger={
                  <Button size="sm" icon={<Download size={12} />}>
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
          <div className="grow" style={{ minHeight: 0 }}>
            <Tabs
              value={resultTab}
              onChange={setResultTab}
              tabs={results.map((r, i) => ({
                value: String(i),
                label: r.columns.length ? `Result ${i + 1}` : `Statement ${i + 1}`,
                count: r.columns.length ? r.rowCount : undefined,
                content: r.columns.length ? (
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
                ) : (
                  <div style={{ padding: 12 }} className="mono small">
                    <Callout tone="success">
                      {r.rowsAffected ?? 0} row(s) affected — {r.statement.slice(0, 200)}
                    </Callout>
                  </div>
                ),
              }))}
            />
          </div>
        </>
      ) : (
        <EmptyState icon={<Table2 size={20} />} title="No results" description={<>Run a query with <Kbd keys="Mod+Enter" />, or double-click a table.</>} />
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
