import { useEffect, useMemo, useState } from "react";
import { Database, Layers, Eye, Clock, KeyRound, RefreshCw, Search, Copy, FileJson, Workflow, ListTree } from "lucide-react";
import { ContextMenu, IconButton, Input, PanelHeader, Spinner, Tree, toast, type MenuItem, type TreeNode } from "../../../ds";
import { errorText, mongo, type MongoCollectionInfo, type MongoIndexInfo } from "../../../lib/ipc";
import { flashStatus } from "../../../lib/status";
import { compact, formatBytes } from "./ejson";

export type MongoView = "documents" | "aggregations" | "indexes";

type NodeData = { kind: "db"; db: string } | { kind: "coll"; db: string; coll: MongoCollectionInfo } | { kind: "index"; db: string; coll: string; index: MongoIndexInfo };

const countText = (n: number | null) => (n === null ? "" : n === 1 ? "1 doc" : `${n.toLocaleString()} docs`);

/** Databases → collections (estimated count and size, like Compass) → indexes. */
export function MongoExplorer({ connId, defaultDb, onOpen, refreshKey }: { connId: string; defaultDb: string; onOpen: (db: string, coll: string, view: MongoView) => void; refreshKey: number }) {
  const [dbs, setDbs] = useState<{ name: string; sizeOnDisk: number | null }[] | null>(null);
  const [colls, setColls] = useState<Record<string, MongoCollectionInfo[] | "loading">>({});
  const [indexes, setIndexes] = useState<Record<string, MongoIndexInfo[] | "loading">>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([`d:${defaultDb}`]));
  const [filter, setFilter] = useState("");
  const f = filter.trim().toLowerCase();

  const loadColls = async (db: string) => {
    setColls((m) => ({ ...m, [db]: "loading" }));
    try {
      const list = await mongo.collections(connId, db);
      setColls((m) => ({ ...m, [db]: list }));
    } catch (e) {
      setColls(({ [db]: _gone, ...rest }) => rest);
      toast.error(`Cannot list collections of ${db}`, errorText(e));
    }
  };
  const loadIndexes = async (db: string, coll: string) => {
    const k = `${db}.${coll}`;
    setIndexes((m) => ({ ...m, [k]: "loading" }));
    try {
      const list = await mongo.indexes(connId, db, coll);
      setIndexes((m) => ({ ...m, [k]: list }));
    } catch (e) {
      setIndexes(({ [k]: _gone, ...rest }) => rest);
      toast.error(`Cannot list indexes of ${coll}`, errorText(e));
    }
  };
  const refresh = async () => {
    try {
      const list = await mongo.databases(connId);
      // A user without listDatabases rights still sees the database it connected to.
      setDbs(list.some((d) => d.name === defaultDb) ? list : [...list, { name: defaultDb, sizeOnDisk: null }].sort((a, b) => a.name.localeCompare(b.name)));
    } catch (e) {
      setDbs([{ name: defaultDb, sizeOnDisk: null }]);
      toast.error("Cannot list databases", errorText(e));
    }
    setIndexes({});
    const open = [...expanded].filter((id) => id.startsWith("d:")).map((id) => id.slice(2));
    setColls({});
    open.forEach(loadColls);
  };
  useEffect(() => {
    refresh();
  }, [connId, refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const nodes = useMemo<TreeNode[]>(() => {
    if (!dbs) return [];
    return dbs.map((d) => {
      const list = colls[d.name];
      const children: TreeNode[] =
        list === "loading"
          ? [{ id: `l:${d.name}`, label: <Spinner />, data: null }]
          : (list ?? [])
              .filter((c) => !f || c.name.toLowerCase().includes(f))
              .map((c) => {
                const k = `${d.name}.${c.name}`;
                const ix = indexes[k];
                return {
                  id: `c:${k}`,
                  label: c.name,
                  icon: c.kind === "view" ? <Eye size={13} /> : c.kind === "timeseries" ? <Clock size={13} /> : <Layers size={13} />,
                  meta: [countText(c.count), formatBytes(c.size)].filter(Boolean).join(" · "),
                  hasChildren: c.kind !== "view",
                  data: { kind: "coll", db: d.name, coll: c } satisfies NodeData,
                  children:
                    ix === "loading"
                      ? [{ id: `l:${k}`, label: <Spinner /> }]
                      : ix?.map((i) => ({ id: `i:${k}.${i.name}`, label: i.name, icon: <KeyRound size={12} />, meta: compact(i.keys), data: { kind: "index", db: d.name, coll: c.name, index: i } satisfies NodeData })),
                };
              });
      return { id: `d:${d.name}`, label: d.name, icon: <Database size={13} />, meta: formatBytes(d.sizeOnDisk), hasChildren: true, children, data: { kind: "db", db: d.name } satisfies NodeData };
    });
  }, [dbs, colls, indexes, f]);

  const menu = (n: TreeNode): MenuItem[] => {
    const d = n.data as NodeData | undefined;
    if (!d) return [];
    const copy = (s: string) => navigator.clipboard.writeText(s).then(() => flashStatus(`Copied ${s}`));
    if (d.kind === "db") return [{ label: "Refresh collections", icon: <RefreshCw size={13} />, onSelect: () => loadColls(d.db) }, { label: "Copy name", icon: <Copy size={13} />, onSelect: () => copy(d.db) }];
    if (d.kind === "coll")
      return [
        { label: "Open documents", icon: <FileJson size={13} />, onSelect: () => onOpen(d.db, d.coll.name, "documents") },
        { label: "Aggregations", icon: <Workflow size={13} />, onSelect: () => onOpen(d.db, d.coll.name, "aggregations") },
        { label: "Indexes", icon: <ListTree size={13} />, onSelect: () => onOpen(d.db, d.coll.name, "indexes") },
        { separator: true, label: "" },
        { label: "Copy name", icon: <Copy size={13} />, onSelect: () => copy(d.coll.name) },
      ];
    return [
      { label: "Open indexes", icon: <ListTree size={13} />, onSelect: () => onOpen(d.db, d.coll, "indexes") },
      { label: "Copy key pattern", icon: <Copy size={13} />, onSelect: () => copy(JSON.stringify(d.index.keys)) },
    ];
  };

  return (
    <>
      <div style={{ borderTop: "1px solid var(--border-subtle)" }}>
        <PanelHeader
          title="Databases"
          actions={
            <IconButton label="Refresh" size="sm" onClick={refresh} data-testid="mongo-refresh">
              <RefreshCw size={13} />
            </IconButton>
          }
        />
      </div>
      <div style={{ padding: "0 8px 6px" }}>
        <Input size="sm" icon={<Search size={12} />} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter collections" aria-label="Filter collections" />
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "auto", padding: "0 6px 6px" }} data-testid="mongo-tree">
        {dbs ? (
          <Tree
            nodes={nodes}
            expanded={expanded}
            onExpandedChange={setExpanded}
            ariaLabel="MongoDB databases"
            onExpand={(n) => {
              const d = n.data as NodeData | undefined;
              if (d?.kind === "db" && !colls[d.db]) loadColls(d.db);
              if (d?.kind === "coll" && !indexes[`${d.db}.${d.coll.name}`]) loadIndexes(d.db, d.coll.name);
            }}
            onActivate={(n) => {
              const d = n.data as NodeData | undefined;
              if (d?.kind === "coll") onOpen(d.db, d.coll.name, "documents");
              if (d?.kind === "index") onOpen(d.db, d.coll, "indexes");
            }}
            renderContextMenu={(n, row) => <ContextMenu items={menu(n)}>{row}</ContextMenu>}
          />
        ) : (
          <Spinner />
        )}
      </div>
    </>
  );
}
