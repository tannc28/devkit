import { useEffect, useMemo, useRef, useState } from "react";
import { Database, Plus, Play, Table2, Layers, Plug, Unplug, Pencil, Trash2, Server, ShieldCheck, FileCode2, Network, TerminalSquare, Copy, Check, Undo2 } from "lucide-react";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { Badge, Button, confirmDialog, Toggle, ContextMenu, EmptyState, IconButton, Panel, PanelHeader, Segmented, Spinner, Split, StatusDot, Tabs, toast, Toolbar, useRegisterCommands } from "../../ds";
import { CodeEditor, type SqlOptions } from "../../ds/components/code";
import { db, errorText, mongo, secrets, type DbObject, type DbObjectKind, type DbSchema, type SqlKind } from "../../lib/ipc";
import { useSettings } from "../../lib/settings";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { flashStatus, useModuleStatus } from "../../lib/status";
import { ConnectionDialog, connStore, KIND_BADGE, newConn, type SavedConn } from "./ConnectionDialog";
import { Console, emptyRun, type ConsoleRun } from "./Console";
import { SchemaExplorer, type ObjectRef } from "./SchemaExplorer";
import { TableEditor } from "./TableEditor";
import { ErDiagram } from "./ErDiagram";
import { BUILTIN_FUNCTIONS } from "./sql-text";
import { MongoExplorer, type MongoView } from "./mongo/MongoExplorer";
import { MongoCollection } from "./mongo/MongoCollection";
import { MongoConsole } from "./mongo/MongoConsole";

/** Tabs of one connection: query consoles, table editors, DDL viewers, ER diagrams. */
type DbTab =
  | { type: "console"; id: string; name: string }
  | { type: "table"; id: string; schema: string; table: string; pk: string[] }
  | { type: "ddl"; id: string; title: string; text: string }
  | { type: "er"; id: string; schema: string }
  | { type: "mcoll"; id: string; db: string; coll: string; view: MongoView };

interface ConsoleDoc {
  id: string;
  name: string;
  sql: string;
}

const CONSOLES_KEY = "devkit.db.consoles";
function loadConsoles(): Record<string, ConsoleDoc[]> {
  try {
    return JSON.parse(localStorage.getItem(CONSOLES_KEY) ?? "{}");
  } catch {
    return {};
  }
}
/** Consoles of a connection; a connection without any gets "Console 1" (seeded from the older one-editor storage). */
function consolesOf(all: Record<string, ConsoleDoc[]>, connId: string): ConsoleDoc[] {
  if (all[connId]?.length) return all[connId];
  const legacy = JSON.parse(localStorage.getItem("devkit.db.sql") ?? "{}") as Record<string, string>;
  return [{ id: `${connId}:c1`, name: "Console 1", sql: legacy[connId] ?? "" }];
}

interface TxView {
  manual: boolean;
  inTx: boolean;
}

export default function DbModule() {
  const [conns, setConns] = useState<SavedConn[]>(connStore.load);
  useEffect(() => {
    loadWorkspaceConnections<(typeof conns)[number]["config"]>("db").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  const [connected, setConnected] = useState<Record<string, { version: string; via: string | null }>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [schema, setSchema] = useState<Record<string, DbSchema>>({});
  const [objects, setObjects] = useState<Record<string, Record<string, DbObject[]>>>({});
  const [databases, setDatabases] = useState<Record<string, string[]>>({});
  const [dbOverride, setDbOverride] = useState<Record<string, string>>({});
  const [editConn, setEditConn] = useState<SavedConn | null>(null);
  const [consoles, setConsoles] = useState<Record<string, ConsoleDoc[]>>(loadConsoles);
  const [extraTabs, setExtraTabs] = useState<Record<string, DbTab[]>>({});
  const [activeTab, setActiveTab] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<Record<string, ConsoleRun>>({});
  const [tx, setTx] = useState<Record<string, TxView>>({});
  const runAll = useRef<(() => void) | null>(null);
  /** MongoDB connections: the database to start in, the database list for the console, per-tab status text. */
  const [mongoInfo, setMongoInfo] = useState<Record<string, { defaultDb: string; dbs: string[] }>>({});
  const [mongoStatus, setMongoStatus] = useState<Record<string, string[]>>({});
  const [mongoRefresh, setMongoRefresh] = useState(0);
  const limit = useSettings((s) => s.queryRowLimit);

  const active = conns.find((c) => c.id === activeId) ?? null;
  const isConnected = !!(activeId && connected[activeId]);
  const kind = active?.config.kind ?? "postgres";
  const isMongo = kind === "mongo";
  const sqlKind: SqlKind = kind === "mongo" ? "postgres" : kind;
  const readOnly = !!active?.config.readOnly;
  const txState = activeId ? (tx[activeId] ?? { manual: false, inTx: false }) : { manual: false, inTx: false };

  useEffect(() => localStorage.setItem(CONSOLES_KEY, JSON.stringify(consoles)), [consoles]);

  const docs = activeId ? consolesOf(consoles, activeId) : [];
  const tabs: DbTab[] = activeId ? [...docs.map((d) => ({ type: "console" as const, id: d.id, name: d.name })), ...(extraTabs[activeId] ?? [])] : [];
  const currentTabId = activeId && tabs.some((t) => t.id === activeTab[activeId]) ? activeTab[activeId] : tabs[0]?.id;
  const currentTab = tabs.find((t) => t.id === currentTabId);
  const shownRun = currentTab?.type === "console" ? runs[currentTab.id] : undefined;
  const shown = shownRun?.results[Number(shownRun.resultTab)];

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
      right: isMongo
        ? (currentTabId ? (mongoStatus[currentTabId] ?? []) : [])
        : [
        ...(txState.inTx ? ["transaction open"] : []),
        ...(shown?.columns.length ? [`${shown.rowCount.toLocaleString()} rows`] : []),
        ...(shownRun?.results.length && shownRun.elapsed !== null ? [`${shownRun.elapsed.toFixed(1)} ms`] : []),
      ],
    }),
    [active?.name, isConnected, shown, shownRun?.elapsed, txState.inTx, isMongo, currentTabId, mongoStatus],
  );

  const saveConns = (list: SavedConn[]) => {
    setConns(list);
    connStore.save(list);
  };
  const updateConsoles = (connId: string, f: (list: ConsoleDoc[]) => ConsoleDoc[]) => setConsoles((all) => ({ ...all, [connId]: f(consolesOf(all, connId)) }));
  const openTab = (connId: string, tab: DbTab) => {
    if (tab.type !== "console") setExtraTabs((m) => ({ ...m, [connId]: [...(m[connId] ?? []).filter((t) => t.id !== tab.id), tab] }));
    setActiveTab((m) => ({ ...m, [connId]: tab.id }));
  };
  const closeTab = (id: string) => {
    if (!activeId) return;
    const t = tabs.find((x) => x.id === id);
    if (t?.type === "console") {
      if (docs.length <= 1) return;
      updateConsoles(activeId, (list) => list.filter((d) => d.id !== id));
      setRuns(({ [id]: _gone, ...rest }) => rest);
    } else setExtraTabs((m) => ({ ...m, [activeId]: (m[activeId] ?? []).filter((x) => x.id !== id) }));
    if (currentTabId === id) {
      const i = tabs.findIndex((x) => x.id === id);
      const next = tabs[i - 1] ?? tabs[i + 1];
      setActiveTab((m) => ({ ...m, [activeId]: next?.id ?? "" }));
    }
  };
  const newConsole = () => {
    if (!activeId) return;
    const n = Math.max(0, ...docs.map((d) => Number(/(\d+)$/.exec(d.name)?.[1] ?? 0))) + 1;
    const doc = { id: `${activeId}:c${Date.now().toString(36)}`, name: `Console ${n}`, sql: "" };
    updateConsoles(activeId, (list) => [...list, doc]);
    setActiveTab((m) => ({ ...m, [activeId]: doc.id }));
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
    if (tx[c.id]?.inTx && !(await confirmDialog({ title: "Roll back the open transaction?", description: "Reconnecting ends the session, which rolls back uncommitted changes.", confirmLabel: "Reconnect", danger: true }))) return;
    const next = { ...c, config: { ...c.config, readOnly: on } };
    saveConns(conns.some((x) => x.id === c.id) ? conns.map((x) => (x.id === c.id ? next : x)) : [...conns, next]);
    if (connected[c.id]) {
      await backendDisconnect(c).catch(() => {});
      setConnected(({ [c.id]: _gone, ...rest }) => rest);
      await connect(next);
    }
    flashStatus(on ? `${c.name} is read-only` : `${c.name} allows writes`);
  };

  const loadObjects = async (connId: string, schemaName: string) => {
    try {
      const list = await db.objects(connId, schemaName);
      setObjects((m) => ({ ...m, [connId]: { ...(m[connId] ?? {}), [schemaName]: list } }));
    } catch (e) {
      toast.error(`Cannot list objects of ${schemaName}`, errorText(e));
    }
  };

  const backendDisconnect = (c: SavedConn) => (c.config.kind === "mongo" ? mongo.disconnect(c.id) : db.disconnect(c.id));

  const connect = async (c: SavedConn, database?: string) => {
    setConnecting(c.id);
    try {
      if (c.config.kind === "mongo") {
        const info = await mongo.connect(c.id, c.config);
        setConnected((m) => ({ ...m, [c.id]: { version: info.serverVersion, via: info.viaSsh } }));
        setActiveId(c.id);
        const dbs = await mongo.databases(c.id).then((l) => l.map((d) => d.name)).catch(() => [] as string[]);
        setMongoInfo((m) => ({ ...m, [c.id]: { defaultDb: info.defaultDb, dbs } }));
        setMongoRefresh((n) => n + 1);
        flashStatus(`Connected to ${c.name}`);
        return;
      }
      const dbName = database ?? dbOverride[c.id];
      const config = dbName ? { ...c.config, database: dbName } : c.config;
      const info = await db.connect(c.id, config);
      setConnected((m) => ({ ...m, [c.id]: { version: info.serverVersion, via: info.viaSsh } }));
      setTx((m) => ({ ...m, [c.id]: { manual: false, inTx: false } }));
      setActiveId(c.id);
      setObjects((m) => ({ ...m, [c.id]: {} }));
      const [sch, dbs] = await Promise.all([db.schema(c.id), db.databases(c.id).catch(() => [] as string[])]);
      setSchema((m) => ({ ...m, [c.id]: sch }));
      setDatabases((m) => ({ ...m, [c.id]: dbs }));
      flashStatus(`Connected to ${c.name}`);
    } catch (e) {
      toast.error(`Cannot connect to ${c.name}`, errorText(e));
    } finally {
      setConnecting(null);
    }
  };

  const disconnect = async (id: string) => {
    const c = conns.find((x) => x.id === id);
    await (c ? backendDisconnect(c) : db.disconnect(id));
    setConnected(({ [id]: _gone, ...rest }) => rest);
    setTx(({ [id]: _gone, ...rest }) => rest);
  };

  const switchDb = async (name: string) => {
    if (!active) return;
    if (txState.inTx && !(await confirmDialog({ title: "Roll back the open transaction?", description: "Switching the database reconnects, which rolls back uncommitted changes.", confirmLabel: "Switch", danger: true }))) return;
    setDbOverride((m) => ({ ...m, [active.id]: name }));
    await db.disconnect(active.id).catch(() => {});
    await connect(active, name);
  };

  const refreshSchema = async () => {
    if (!activeId) return;
    try {
      const sch = await db.schema(activeId);
      setSchema((m) => ({ ...m, [activeId]: sch }));
      setObjects((m) => ({ ...m, [activeId]: {} }));
    } catch (e) {
      toast.error("Schema refresh failed", errorText(e));
    }
  };

  const setTxMode = async (manual: boolean) => {
    if (!activeId) return;
    try {
      const s = await db.setTxMode(activeId, manual);
      setTx((m) => ({ ...m, [activeId]: s }));
      flashStatus(manual ? "Manual transactions: Commit or Roll back to finish" : "Auto-commit");
    } catch (e) {
      toast.error("Cannot switch transaction mode", errorText(e));
    }
  };
  const endTx = async (commit: boolean) => {
    if (!activeId) return;
    try {
      const s = await db.endTx(activeId, commit);
      setTx((m) => ({ ...m, [activeId]: s }));
      flashStatus(commit ? "Committed" : "Rolled back");
    } catch (e) {
      toast.error(commit ? "Commit failed" : "Rollback failed", errorText(e));
    }
  };

  const showDdl = async (o: ObjectRef) => {
    if (!activeId) return;
    try {
      const text = await db.ddl(activeId, o.schema, o.name, o.kind as DbObjectKind, o.ident);
      openTab(activeId, { type: "ddl", id: `${activeId}:d:${o.schema}.${o.name}`, title: o.name, text });
    } catch (e) {
      toast.error(`No DDL for ${o.name}`, errorText(e));
    }
  };

  useRegisterCommands(
    "db",
    [
      { id: "db-new", title: "New database connection", group: "Database", icon: <Plus size={15} />, run: () => setEditConn(newConn()) },
      { id: "db-run", title: "Run SQL (whole console)", group: "Database", icon: <Play size={15} />, shortcut: "Mod+Shift+Enter", run: () => runAll.current?.() },
      { id: "db-new-console", title: "New query console", group: "Database", icon: <TerminalSquare size={15} />, run: newConsole },
      ...conns.map((c) => ({ id: `db-connect-${c.id}`, title: `Connect: ${c.name}`, group: "Database", icon: <Database size={15} />, run: () => connect(c) })),
    ],
    [conns, activeId, isConnected, docs.length],
  );

  /* ---------- SQL autocomplete: tables and columns of every schema, plus functions ---------- */
  const sch = activeId ? schema[activeId] : undefined;
  const connObjects = activeId ? objects[activeId] : undefined;
  const completion = useMemo<SqlOptions | undefined>(() => {
    if (!sch) return undefined;
    const ns: Record<string, Record<string, string[]>> = {};
    for (const s of sch.schemas) ns[s.name] = Object.fromEntries(s.tables.map((t) => [t.name, t.columns.map((c) => c.name)]));
    const routines = Object.values(connObjects ?? {})
      .flat()
      .filter((o) => o.kind === "function" || o.kind === "procedure")
      .map((o) => o.name.replace(/\(.*$/, ""));
    return { dialect: sqlKind, schema: ns as unknown as SQLNamespace, defaultSchema: sch.defaultSchema ?? undefined, functions: [...BUILTIN_FUNCTIONS[sqlKind], ...routines] };
  }, [sch, sqlKind, connObjects]);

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
                  <span className="dk-tree-meta">{connecting === c.id ? <Spinner /> : <Badge>{KIND_BADGE[c.config.kind]}</Badge>}</span>
                </button>
              </ContextMenu>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Server size={20} />} title="No connections" action={<Button size="sm" onClick={() => setEditConn(newConn())}>Add connection</Button>} />
        )}
        {isConnected && isMongo && activeId && mongoInfo[activeId] ? (
          <MongoExplorer
            key={activeId}
            connId={activeId}
            defaultDb={mongoInfo[activeId].defaultDb}
            refreshKey={mongoRefresh}
            onOpen={(dbName, coll, view) => openTab(activeId, { type: "mcoll", id: `${activeId}:m:${dbName}.${coll}`, db: dbName, coll, view })}
          />
        ) : isConnected && sch && activeId ? (
          <SchemaExplorer
            key={activeId}
            connId={activeId}
            kind={sqlKind}
            schema={sch}
            objects={connObjects ?? {}}
            loadObjects={(s) => loadObjects(activeId, s)}
            databases={databases[activeId] ?? []}
            currentDb={dbOverride[activeId] ?? (active?.config.database || ({ postgres: "postgres", mssql: "master", clickhouse: "default" } as Record<string, string>)[kind] || null)}
            onSwitchDb={switchDb}
            onRefresh={refreshSchema}
            onOpenData={(o, pk) => openTab(activeId, { type: "table", id: `${activeId}:t:${o.schema}.${o.name}`, schema: o.schema, table: o.name, pk })}
            onShowDdl={showDdl}
            onOpenEr={(s) => openTab(activeId, { type: "er", id: `${activeId}:er:${s}`, schema: s })}
          />
        ) : (
          <>
            <div style={{ borderTop: "1px solid var(--border-subtle)" }}>
              <PanelHeader title="Schema" />
            </div>
            <span className="muted small" style={{ padding: 14, display: "block" }}>
              {active ? "Connect to browse the database." : "Pick a connection."}
            </span>
          </>
        )}
      </div>
    </Panel>
  );

  const tabContent = (t: DbTab) => {
    if (!activeId) return null;
    switch (t.type) {
      case "console": {
        const doc = docs.find((d) => d.id === t.id)!;
        if (isMongo)
          return (
            <MongoConsole
              key={t.id}
              tabId={t.id}
              connId={activeId}
              connected={isConnected}
              databases={mongoInfo[activeId]?.dbs ?? []}
              defaultDb={mongoInfo[activeId]?.defaultDb ?? active?.config.database ?? "test"}
              text={doc.sql}
              onText={(v) => updateConsoles(activeId, (list) => list.map((d) => (d.id === t.id ? { ...d, sql: v } : d)))}
              onStatus={(parts) => setMongoStatus((m) => ({ ...m, [t.id]: parts }))}
            />
          );
        return (
          <Console
            key={t.id}
            connId={activeId}
            kind={sqlKind}
            connected={isConnected}
            sql={doc.sql}
            onSql={(v) => updateConsoles(activeId, (list) => list.map((d) => (d.id === t.id ? { ...d, sql: v } : d)))}
            completion={completion}
            limit={limit}
            run={runs[t.id] ?? emptyRun()}
            setRun={(f) => setRuns((m) => ({ ...m, [t.id]: f(m[t.id] ?? emptyRun()) }))}
            onSchemaChanged={refreshSchema}
            onTx={(inTx) => setTx((m) => ({ ...m, [activeId]: { manual: m[activeId]?.manual ?? false, inTx } }))}
            manual={txState.manual}
            runAllRef={runAll}
          />
        );
      }
      case "table":
        return isConnected ? <TableEditor key={t.id} connId={activeId} kind={sqlKind} readOnly={readOnly} schema={t.schema} table={t.table} pk={t.pk} /> : <EmptyState size="sm" title="Connect to open the table" />;
      case "ddl":
        return (
          <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="db-ddl">
            <div className="row dk-console-bar">
              <b className="small">DDL · {t.title}</b>
              <span className="grow" />
              <Button size="sm" variant="ghost" icon={<Copy size={12} />} onClick={() => navigator.clipboard.writeText(t.text).then(() => flashStatus("DDL copied"))}>
                Copy
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<TerminalSquare size={12} />}
                onClick={() => {
                  const doc = { id: `${activeId}:c${Date.now().toString(36)}`, name: `DDL ${t.title}`, sql: t.text };
                  updateConsoles(activeId, (list) => [...list, doc]);
                  setActiveTab((m) => ({ ...m, [activeId]: doc.id }));
                }}
              >
                Open in console
              </Button>
            </div>
            <div className="grow" style={{ minHeight: 0 }}>
              <CodeEditor value={t.text} language="sql" sql={completion} readOnly flat ariaLabel={`DDL of ${t.title}`} />
            </div>
          </div>
        );
      case "er":
        return sch ? <ErDiagram connId={activeId} schema={t.schema} snapshot={sch} /> : null;
      case "mcoll":
        return isConnected ? (
          <MongoCollection key={t.id} tabId={t.id} connId={activeId} db={t.db} coll={t.coll} readOnly={readOnly} initialView={t.view} onStatus={(parts) => setMongoStatus((m) => ({ ...m, [t.id]: parts }))} />
        ) : (
          <EmptyState size="sm" title="Connect to open the collection" />
        );
    }
  };

  const tabLabel = (t: DbTab) => (t.type === "console" ? t.name : t.type === "table" ? t.table : t.type === "ddl" ? `DDL ${t.title}` : t.type === "mcoll" ? t.coll : `ER ${t.schema}`);
  const tabIcon = (t: DbTab) => (t.type === "console" ? <TerminalSquare size={12} /> : t.type === "table" ? <Table2 size={12} /> : t.type === "ddl" ? <FileCode2 size={12} /> : t.type === "mcoll" ? <Layers size={12} /> : <Network size={12} />);

  const rightPane = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {active ? (
          <>
            <span className="dk-toolbar-title" style={{ whiteSpace: "nowrap", flex: "none" }}>{active.name}</span>
            {isConnected ? <Badge tone="success">connected</Badge> : <Badge>offline</Badge>}
            <Toggle checked={readOnly} onChange={(on) => setReadOnly(active, on)} label={<span className="small" style={{ whiteSpace: "nowrap" }}>Read-only</span>} />
            {isConnected && kind === "clickhouse" && (
              <Badge title="ClickHouse has no transactions: every statement takes effect at once.">
                <span data-testid="db-no-tx">no transactions</span>
              </Badge>
            )}
            {isConnected && kind !== "clickhouse" && !isMongo && (
              <span data-testid="db-tx-mode" title="Auto-commit: every statement commits. Manual: changes stay in one transaction until Commit or Roll back.">
                <Segmented
                  size="sm"
                  ariaLabel="Transaction mode"
                  value={txState.manual ? "manual" : "auto"}
                  onChange={(v) => setTxMode(v === "manual")}
                  options={[
                    { value: "auto", label: "Auto-commit" },
                    { value: "manual", label: "Manual" },
                  ]}
                />
              </span>
            )}
            {isConnected && txState.manual && (
              <>
                {txState.inTx && (
                  <Badge tone="warning" title="Uncommitted changes are only visible to this session.">
                    <span data-testid="db-tx-open">transaction open</span>
                  </Badge>
                )}
                <Button size="sm" icon={<Check size={12} />} disabled={!txState.inTx} onClick={() => endTx(true)} data-testid="db-commit">
                  Commit
                </Button>
                <Button size="sm" icon={<Undo2 size={12} />} disabled={!txState.inTx} onClick={() => endTx(false)} data-testid="db-rollback">
                  Roll back
                </Button>
              </>
            )}
            {activeId && connected[activeId]?.via && (
              <Badge tone="info" title={connected[activeId].via!}>
                <ShieldCheck size={10} /> SSH
              </Badge>
            )}
            <span className="small muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: "0 1 auto" }} title={activeId ? connected[activeId]?.version : undefined}>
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
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {activeId && currentTabId ? (
          <Tabs
            value={currentTabId}
            onChange={(v) => setActiveTab((m) => ({ ...m, [activeId]: v }))}
            onClose={closeTab}
            actions={
              <IconButton label="New console" size="sm" onClick={newConsole} data-testid="db-new-console">
                <Plus size={13} />
              </IconButton>
            }
            tabs={tabs.map((t) => ({ value: t.id, label: tabLabel(t), icon: tabIcon(t), closable: t.type !== "console" || docs.length > 1, content: t.id === currentTabId ? tabContent(t) : null }))}
          />
        ) : (
          <EmptyState title="Pick or add a connection" />
        )}
      </div>
    </div>
  );

  return (
    <div className="fill">
      <Split id="db-main" sizes={["20%", "80%"]} minSizes={["12%", "40%"]}>
        {left}
        {rightPane}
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
    </div>
  );
}
