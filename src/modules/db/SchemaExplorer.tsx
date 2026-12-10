import { useEffect, useMemo, useState } from "react";
import { Database, Table2, Eye as ViewIcon, Columns3, KeyRound, RefreshCw, Search, Layers, FunctionSquare, Hash, ListTree, Link2, Zap, Folder, Copy, FileCode2, Network } from "lucide-react";
import { ContextMenu, IconButton, Input, PanelHeader, Select, Spinner, Tree, toast, type MenuItem, type TreeNode } from "../../ds";
import { db, errorText, type SqlKind, type DbObject, type DbObjectKind, type DbSchema, type TableDetails } from "../../lib/ipc";

export interface ObjectRef {
  schema: string;
  name: string;
  kind: DbObjectKind;
  ident: string;
}

/** What a tree node points at; folders and columns have no object. */
type NodeData = { kind: "schema"; schema: string } | { kind: "object"; obj: ObjectRef; pk: string[] } | { kind: "group"; schema: string; group: string } | { kind: "leaf"; copy: string };

const GROUPS: { key: string; label: string; kinds: DbObjectKind[]; icon: React.ReactNode }[] = [
  { key: "tables", label: "Tables", kinds: ["table"], icon: <Table2 size={13} /> },
  { key: "views", label: "Views", kinds: ["view"], icon: <ViewIcon size={13} /> },
  { key: "matviews", label: "Materialized views", kinds: ["matview"], icon: <Layers size={13} /> },
  { key: "routines", label: "Functions & procedures", kinds: ["function", "procedure"], icon: <FunctionSquare size={13} /> },
  { key: "sequences", label: "Sequences", kinds: ["sequence"], icon: <Hash size={13} /> },
];

const objIcon = (k: DbObjectKind) => GROUPS.find((g) => g.kinds.includes(k))?.icon;

export function SchemaExplorer({
  connId,
  kind,
  schema,
  objects,
  loadObjects,
  databases,
  currentDb,
  onSwitchDb,
  onRefresh,
  onOpenData,
  onShowDdl,
  onOpenEr,
}: {
  connId: string;
  kind: SqlKind;
  schema: DbSchema;
  objects: Record<string, DbObject[] | undefined>;
  loadObjects: (schema: string, force?: boolean) => Promise<void>;
  databases: string[];
  currentDb: string | null;
  onSwitchDb: (name: string) => void;
  onRefresh: () => void;
  onOpenData: (o: ObjectRef, pk: string[]) => void;
  onShowDdl: (o: ObjectRef) => void;
  onOpenEr: (schema: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(schema.defaultSchema ? [`s:${schema.defaultSchema}`, `g:${schema.defaultSchema}:tables`] : []));
  const [details, setDetails] = useState<Record<string, TableDetails | "loading">>({});
  const [filter, setFilter] = useState("");
  const f = filter.trim().toLowerCase();

  // A new schema snapshot (refresh, reconnect) drops cached table details.
  useEffect(() => setDetails({}), [schema]);
  useEffect(() => {
    if (schema.defaultSchema && !objects[schema.defaultSchema]) loadObjects(schema.defaultSchema);
  }, [schema]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadDetails = async (s: string, t: string, force = false) => {
    const key = `${s}.${t}`;
    if (!force && details[key]) return;
    setDetails((d) => ({ ...d, [key]: "loading" }));
    try {
      const out = await db.tableDetails(connId, s, t);
      setDetails((d) => ({ ...d, [key]: out }));
    } catch (e) {
      setDetails(({ [key]: _gone, ...rest }) => rest);
      toast.error(`Cannot read ${t}`, errorText(e));
    }
  };

  const pkOf = (s: string, t: string) => schema.schemas.find((x) => x.name === s)?.tables.find((x) => x.name === t)?.columns.filter((c) => c.pk).map((c) => c.name) ?? [];

  const tableChildren = (s: string, o: DbObject): TreeNode[] | undefined => {
    const d = details[`${s}.${o.name}`];
    const id = `o:${s}.${o.name}`;
    if (!d) return undefined;
    if (d === "loading") return [{ id: `${id}:loading`, label: <span className="muted">Loading…</span>, icon: <Spinner /> }];
    const leaf = (key: string, label: React.ReactNode, icon: React.ReactNode, meta: React.ReactNode, copy: string): TreeNode => ({ id: `${id}:${key}`, label, icon, meta, data: { kind: "leaf", copy } satisfies NodeData });
    const folder = (key: string, label: string, icon: React.ReactNode, children: TreeNode[]): TreeNode[] => (children.length ? [{ id: `${id}:${key}`, label, icon, meta: children.length, children }] : []);
    return [
      ...folder(
        "cols",
        "Columns",
        <Columns3 size={12} />,
        d.columns.map((c) =>
          leaf(`c:${c.name}`, c.name, c.pk ? <KeyRound size={12} style={{ color: "var(--warning)" }} /> : <Columns3 size={12} />, `${c.dataType}${c.nullable ? "" : " ·nn"}${c.default !== null ? ` = ${c.default}` : ""}`, c.name),
        ),
      ),
      ...folder("idx", "Indexes", <ListTree size={12} />, d.indexes.map((i) => leaf(`i:${i.name}`, i.name, i.primary ? <KeyRound size={12} /> : <ListTree size={12} />, `(${i.columns})${i.unique ? " unique" : ""}`, i.name))),
      ...folder("fk", "Foreign keys", <Link2 size={12} />, d.foreignKeys.map((k) => leaf(`f:${k.name}`, k.name, <Link2 size={12} />, `(${k.columns.join(", ")}) → ${k.refTable}(${k.refColumns.join(", ")})`, k.name))),
      ...folder("trg", "Triggers", <Zap size={12} />, d.triggers.map((t) => leaf(`t:${t.name}`, t.name, <Zap size={12} />, [t.timing, t.event].filter(Boolean).join(" "), t.name))),
    ];
  };

  const nodes = useMemo<TreeNode[]>(
    () =>
      schema.schemas.map((s) => {
        const list = objects[s.name];
        const groups: TreeNode[] = !list
          ? [{ id: `s:${s.name}:loading`, label: <span className="muted">Loading…</span>, icon: <Spinner /> }]
          : GROUPS.map((g) => {
              const items = list.filter((o) => g.kinds.includes(o.kind) && (!f || o.name.toLowerCase().includes(f)));
              return {
                id: `g:${s.name}:${g.key}`,
                label: g.label,
                icon: <Folder size={13} />,
                meta: items.length,
                data: { kind: "group", schema: s.name, group: g.key } satisfies NodeData,
                children: items.map((o) => {
                  const ref: ObjectRef = { schema: s.name, name: o.name, kind: o.kind, ident: o.ident };
                  const isRel = o.kind === "table" || o.kind === "view" || o.kind === "matview";
                  return {
                    id: `o:${s.name}.${o.name}`,
                    label: o.name,
                    icon: objIcon(o.kind),
                    meta: o.kind === "function" || o.kind === "procedure" ? o.detail : undefined,
                    hasChildren: isRel,
                    children: isRel ? tableChildren(s.name, o) : undefined,
                    data: { kind: "object", obj: ref, pk: pkOf(s.name, o.name) } satisfies NodeData,
                  };
                }),
              };
            }).filter((g) => g.children.length || (!f && g.id.endsWith(":tables")));
        return { id: `s:${s.name}`, label: s.name, icon: <Database size={13} />, meta: s.tables.length, hasChildren: true, data: { kind: "schema", schema: s.name } satisfies NodeData, children: groups };
      }),
    [schema, objects, details, f], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // While filtering, open every schema and group so matches show without clicking.
  const shownExpanded = useMemo(() => {
    if (!f) return expanded;
    const all = new Set(expanded);
    for (const s of nodes) {
      all.add(s.id);
      for (const g of s.children ?? []) all.add(g.id);
    }
    return all;
  }, [f, expanded, nodes]);

  // Loading objects for every schema while filtering keeps the filter honest.
  useEffect(() => {
    if (f) for (const s of schema.schemas) if (!objects[s.name]) loadObjects(s.name);
  }, [f]); // eslint-disable-line react-hooks/exhaustive-deps

  const onExpand = (n: TreeNode) => {
    const d = n.data as NodeData | undefined;
    if (d?.kind === "schema" && !objects[d.schema]) loadObjects(d.schema);
    if (d?.kind === "object" && ["table", "view", "matview"].includes(d.obj.kind)) loadDetails(d.obj.schema, d.obj.name);
  };

  const menu = (n: TreeNode): MenuItem[] => {
    const d = n.data as NodeData | undefined;
    if (!d) return [];
    if (d.kind === "leaf") return [{ label: "Copy name", icon: <Copy size={13} />, onSelect: () => navigator.clipboard.writeText(d.copy) }];
    if (d.kind === "schema" || d.kind === "group") {
      return [
        { label: "Refresh", icon: <RefreshCw size={13} />, onSelect: () => loadObjects(d.schema, true) },
        { label: "ER diagram", icon: <Network size={13} />, onSelect: () => onOpenEr(d.schema) },
        ...(d.kind === "schema" ? [{ label: "Copy name", icon: <Copy size={13} />, onSelect: () => navigator.clipboard.writeText(d.schema) }] : []),
      ];
    }
    const o = d.obj;
    const isRel = o.kind === "table" || o.kind === "view" || o.kind === "matview";
    const qualified = kind === "sqlite" ? o.name : `${o.schema}.${o.name}`;
    const hasDdl = kind === "postgres" || kind === "mssql" || (kind === "mysql" ? o.kind !== "sequence" : isRel);
    return [
      ...(isRel ? [{ label: "Open data", icon: <Table2 size={13} />, shortcut: "F4", onSelect: () => onOpenData(o, d.pk) }] : []),
      ...(hasDdl ? [{ label: "Show DDL", icon: <FileCode2 size={13} />, onSelect: () => onShowDdl(o) }] : []),
      { label: "Copy name", icon: <Copy size={13} />, onSelect: () => navigator.clipboard.writeText(qualified) },
      { separator: true, label: "" },
      { label: "Refresh", icon: <RefreshCw size={13} />, onSelect: () => (isRel ? loadDetails(o.schema, o.name, true) : loadObjects(o.schema, true)) },
    ];
  };

  return (
    <>
      <div style={{ borderTop: "1px solid var(--border-subtle)" }}>
        <PanelHeader
          title="Schema"
          actions={
            <IconButton label="Refresh schema" size="sm" onClick={onRefresh}>
              <RefreshCw size={12} />
            </IconButton>
          }
        />
      </div>
      <div className="col" style={{ padding: "6px 8px 0", gap: 6 }}>
        {databases.length > 0 && (
          <Select size="sm" ariaLabel="Database" value={currentDb ?? undefined} onChange={onSwitchDb} options={databases.map((d) => ({ value: d, label: d, icon: <Database size={12} /> }))} searchable={databases.length > 8} width="100%" />
        )}
        <Input size="sm" icon={<Search size={12} />} value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setFilter("")} placeholder="Filter objects" aria-label="Filter tables" />
      </div>
      <div className="grow" style={{ overflow: "auto", padding: 6 }} data-testid="db-tree">
        <Tree
          nodes={nodes}
          expanded={shownExpanded}
          onExpandedChange={setExpanded}
          onExpand={onExpand}
          ariaLabel="Schema"
          onActivate={(n) => {
            const d = n.data as NodeData | undefined;
            if (d?.kind !== "object") return;
            if (["table", "view", "matview"].includes(d.obj.kind)) onOpenData(d.obj, d.pk);
            else onShowDdl(d.obj);
          }}
          renderContextMenu={(n, row) => {
            const items = menu(n);
            return items.length ? <ContextMenu items={items}>{row}</ContextMenu> : row;
          }}
        />
      </div>
    </>
  );
}
