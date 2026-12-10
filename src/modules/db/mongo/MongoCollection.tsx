import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, Gauge, Plus, Play, RefreshCw, RotateCcw, Search, Trash2, Lock } from "lucide-react";
import { Badge, Button, Callout, confirmDialog, EmptyState, IconButton, Input, Segmented, Select, Spinner, toast } from "../../../ds";
import { CodeEditor } from "../../../ds/components/code";
import { errorText, mongo, type EJson, type MongoIndexInfo } from "../../../lib/ipc";
import { flashStatus } from "../../../lib/status";
import { compact, docText, formatBytes, parseShellValue, type EObj } from "./ejson";
import { DocResults, ExportDocs, PlanView, WriteDialog, type WriteMode } from "./MongoDocs";
import type { MongoView } from "./MongoExplorer";

/** Per-tab view state survives switching tabs (tab content unmounts). */
const cache = new Map<string, unknown>();
export function useTabState<T>(tabId: string, key: string, init: T): [T, (v: T | ((p: T) => T)) => void] {
  const k = `${tabId}|${key}`;
  const [v, setV] = useState<T>(() => (cache.has(k) ? (cache.get(k) as T) : init));
  const set = useCallback(
    (x: T | ((p: T) => T)) =>
      setV((p) => {
        const n = typeof x === "function" ? (x as (p: T) => T)(p) : x;
        cache.set(k, n);
        return n;
      }),
    [k],
  );
  return [v, set];
}

const PAGE_SIZES = ["20", "50", "100", "500"];

interface FindState {
  docs: EJson[];
  total: number | null;
  elapsed: number;
  error: string | null;
  plan: EJson | null;
  view: "results" | "plan";
}

/** Compass-style collection tab: Documents (query bar, list/table, paging, CRUD), Aggregations, Indexes. */
export function MongoCollection({ tabId, connId, db, coll, readOnly, initialView, onStatus }: { tabId: string; connId: string; db: string; coll: string; readOnly: boolean; initialView: MongoView; onStatus: (parts: string[]) => void }) {
  const [view, setView] = useTabState<MongoView>(tabId, "view", initialView);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else setView(initialView);
  }, [initialView]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="mongo-collection">
      <div className="row dk-console-bar">
        <b className="small mono" style={{ whiteSpace: "nowrap" }}>
          {db}.{coll}
        </b>
        <span data-testid="mongo-view">
          <Segmented
            size="sm"
            ariaLabel="Collection view"
            value={view}
            onChange={setView}
            options={[
              { value: "documents", label: "Documents" },
              { value: "aggregations", label: "Aggregations" },
              { value: "indexes", label: "Indexes" },
            ]}
          />
        </span>
        <span className="grow" />
        {readOnly && (
          <Badge title="Read-only connection: documents and indexes cannot be changed.">
            <Lock size={10} /> read-only
          </Badge>
        )}
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        {view === "documents" ? (
          <Documents tabId={tabId} connId={connId} db={db} coll={coll} readOnly={readOnly} onStatus={onStatus} />
        ) : view === "aggregations" ? (
          <Aggregations tabId={tabId} connId={connId} db={db} coll={coll} onStatus={onStatus} />
        ) : (
          <Indexes connId={connId} db={db} coll={coll} readOnly={readOnly} />
        )}
      </div>
    </div>
  );
}

function DisplaySwitch({ value, onChange }: { value: "list" | "table"; onChange: (v: "list" | "table") => void }) {
  return (
    <span data-testid="mongo-display">
      <Segmented
        size="sm"
        ariaLabel="Display"
        value={value}
        onChange={onChange}
        options={[
          { value: "list", label: "List" },
          { value: "table", label: "Table" },
        ]}
      />
    </span>
  );
}

function Documents({ tabId, connId, db, coll, readOnly, onStatus }: { tabId: string; connId: string; db: string; coll: string; readOnly: boolean; onStatus: (parts: string[]) => void }) {
  const [filter, setFilter] = useTabState(tabId, "filter", "");
  const [projection, setProjection] = useTabState(tabId, "projection", "");
  const [sort, setSort] = useTabState(tabId, "sort", "");
  const [skip, setSkip] = useTabState(tabId, "skip", "");
  const [limit, setLimit] = useTabState(tabId, "limit", "");
  const [pageSize, setPageSize] = useTabState(tabId, "pageSize", "20");
  const [page, setPage] = useTabState(tabId, "page", 0);
  const [display, setDisplay] = useTabState<"list" | "table">(tabId, "display", "list");
  const [res, setRes] = useTabState<FindState | null>(tabId, "find", null);
  const [busy, setBusy] = useState(false);
  const [write, setWrite] = useState<WriteMode | null>(null);
  const [exporting, setExporting] = useState(false);

  const query = (p: number, sizeText = pageSize) => {
    const base = Number(skip) || 0;
    const cap = Number(limit) || 0;
    const size = Number(sizeText);
    const start = p * size;
    return {
      filter: docText(filter, "Filter"),
      projection: docText(projection, "Project"),
      sort: docText(sort, "Sort"),
      skip: base + start,
      limit: cap ? Math.max(0, Math.min(size, cap - start)) : size,
    };
  };

  const run = async (p = page, sizeText = pageSize) => {
    setBusy(true);
    try {
      const q = query(p, sizeText);
      const out = q.limit === 0 ? { docs: [], total: 0, elapsedMs: 0 } : await mongo.find(connId, db, coll, q);
      setPage(p);
      setRes({ docs: out.docs, total: out.total, elapsed: out.elapsedMs, error: null, plan: null, view: "results" });
    } catch (e) {
      setRes((r) => ({ docs: r?.docs ?? [], total: r?.total ?? null, elapsed: 0, error: errorText(e), plan: null, view: "results" }));
    } finally {
      setBusy(false);
    }
  };
  const explain = async () => {
    setBusy(true);
    try {
      const q = query(page);
      const plan = await mongo.explain(connId, db, coll, { kind: "find", find: q });
      setRes((r) => ({ docs: r?.docs ?? [], total: r?.total ?? null, elapsed: r?.elapsed ?? 0, error: null, plan, view: "plan" }));
    } catch (e) {
      setRes((r) => ({ docs: r?.docs ?? [], total: r?.total ?? null, elapsed: 0, error: errorText(e), plan: null, view: "results" }));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!res) run(0);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Matching documents after the query's own skip / limit.
  const shownTotal = res?.total === null || res?.total === undefined ? null : Math.max(0, Math.min(res.total - (Number(skip) || 0), Number(limit) || Infinity));
  const size = Number(pageSize);
  const from = page * size;
  const label = res && !res.error ? (res.docs.length ? `${(from + 1).toLocaleString()}–${(from + res.docs.length).toLocaleString()}${shownTotal !== null ? ` of ${shownTotal.toLocaleString()}` : ""}` : shownTotal ? `${from.toLocaleString()} of ${shownTotal.toLocaleString()}` : "no documents") : "";
  const hasNext = !!res && res.docs.length === size && (shownTotal === null || from + size < shownTotal);

  useEffect(() => {
    if (res && !res.error) onStatus([shownTotal !== null ? `${shownTotal.toLocaleString()} documents` : `${res.docs.length} documents`, `${res.elapsed.toFixed(1)} ms`]);
  }, [res]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadAll = useCallback(async () => {
    const q = query(0);
    const cap = Math.min(Number(limit) || 10_000, 10_000);
    const all: EJson[] = [];
    while (all.length < cap) {
      const out = await mongo.find(connId, db, coll, { ...q, skip: (Number(skip) || 0) + all.length, limit: Math.min(1000, cap - all.length) });
      all.push(...out.docs);
      if (out.docs.length < 1000) break;
    }
    return all;
  }, [filter, projection, sort, skip, limit, connId, db, coll]); // eslint-disable-line react-hooks/exhaustive-deps

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") run(0);
  };
  const actions = readOnly
    ? {}
    : {
        onEdit: (d: EObj) => setWrite({ kind: "edit", doc: d }),
        onClone: (d: EObj) => {
          const { _id: _drop, ...rest } = d;
          setWrite({ kind: "insert", doc: rest });
        },
        onDelete: (d: EObj) => setWrite({ kind: "delete", doc: d }),
      };

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="col dk-mquery">
        <div className="row" style={{ gap: 6 }}>
          <span className="small muted dk-mquery-label">Filter</span>
          <Input mono size="sm" wrapperClassName="grow" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={onKey} placeholder="{ status: 'paid' }   JSON or shell syntax; Enter runs" aria-label="Filter" />
          <Button size="sm" variant="primary" icon={<Search size={12} />} loading={busy} onClick={() => run(0)} data-testid="mongo-find">
            Find
          </Button>
          <Button size="sm" variant="ghost" icon={<Gauge size={12} />} onClick={explain} data-testid="mongo-explain">
            Explain
          </Button>
          <IconButton
            label="Reset query"
            size="sm"
            onClick={() => {
              setFilter("");
              setProjection("");
              setSort("");
              setSkip("");
              setLimit("");
            }}
          >
            <RotateCcw size={12} />
          </IconButton>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <span className="small muted dk-mquery-label">Project</span>
          <Input mono size="sm" wrapperClassName="grow" value={projection} onChange={(e) => setProjection(e.target.value)} onKeyDown={onKey} placeholder="{ name: 1, total: 1 }" aria-label="Project" />
          <span className="small muted">Sort</span>
          <Input mono size="sm" wrapperClassName="grow" value={sort} onChange={(e) => setSort(e.target.value)} onKeyDown={onKey} placeholder="{ total: -1 }" aria-label="Sort" />
          <span className="small muted">Skip</span>
          <Input mono size="sm" style={{ width: 64 }} value={skip} onChange={(e) => setSkip(e.target.value.replace(/\D/g, ""))} onKeyDown={onKey} placeholder="0" aria-label="Skip" />
          <span className="small muted">Limit</span>
          <Input mono size="sm" style={{ width: 64 }} value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ""))} onKeyDown={onKey} placeholder="none" aria-label="Limit" />
        </div>
      </div>
      <div className="row dk-console-bar">
        <Button size="sm" icon={<Plus size={12} />} disabled={readOnly} title={readOnly ? "Read-only connection" : "Insert a document"} onClick={() => setWrite({ kind: "insert" })} data-testid="mongo-insert">
          Add document
        </Button>
        <Button size="sm" variant="ghost" icon={<Download size={12} />} disabled={!res?.docs.length} onClick={() => setExporting(true)} data-testid="mongo-export">
          Export
        </Button>
        <span className="grow" />
        <span className="small" style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }} data-testid="mongo-page-label">
          {label}
        </span>
        <IconButton label="Previous page" size="sm" disabled={page === 0 || busy} onClick={() => run(page - 1)} data-testid="mongo-page-prev">
          <ChevronLeft size={13} />
        </IconButton>
        <IconButton label="Next page" size="sm" disabled={!hasNext || busy} onClick={() => run(page + 1)} data-testid="mongo-page-next">
          <ChevronRight size={13} />
        </IconButton>
        <Select
          size="sm"
          width={80}
          ariaLabel="Page size"
          value={pageSize}
          onChange={(v) => {
            setPageSize(v);
            run(0, v);
          }}
          options={PAGE_SIZES.map((s) => ({ value: s, label: s }))}
        />
        <DisplaySwitch value={display} onChange={setDisplay} />
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "hidden" }} data-testid="mongo-results">
        {res?.error ? (
          <div style={{ padding: 12 }}>
            <Callout tone="danger">
              <span className="mono small dk-selectable">{res.error}</span>
            </Callout>
          </div>
        ) : res?.view === "plan" && res.plan ? (
          <div className="col fill" style={{ gap: 0 }}>
            <div className="grow" style={{ minHeight: 0 }}>
              <PlanView explain={res.plan} title={`find(${filter.trim() || "{}"})${sort.trim() ? `.sort(${sort.trim()})` : ""}`} />
            </div>
            <div className="row dk-results-footer">
              <Button size="sm" variant="ghost" onClick={() => setRes((r) => (r ? { ...r, view: "results" } : r))}>
                Back to documents
              </Button>
            </div>
          </div>
        ) : !res ? (
          <Spinner />
        ) : res.docs.length ? (
          <div className="fill" style={{ overflow: display === "list" ? "auto" : "hidden" }}>
            <DocResults docs={res.docs} display={display} offset={from} actions={actions} />
          </div>
        ) : (
          <EmptyState size="sm" title="No documents match" description={filter.trim() ? `Filter ${filter.trim()}` : undefined} />
        )}
      </div>
      {write && (
        <WriteDialog
          connId={connId}
          db={db}
          coll={coll}
          mode={write}
          onClose={() => setWrite(null)}
          onDone={(msg) => {
            setWrite(null);
            flashStatus(msg);
            run(page);
          }}
        />
      )}
      {exporting && res && <ExportDocs name={coll} docs={res.docs} loadAll={loadAll} onClose={() => setExporting(false)} />}
    </div>
  );
}

const DEFAULT_PIPELINE = `[
  { $match: {} },
  { $limit: 20 }
]`;

function Aggregations({ tabId, connId, db, coll, onStatus }: { tabId: string; connId: string; db: string; coll: string; onStatus: (parts: string[]) => void }) {
  const [text, setText] = useTabState(tabId, "pipeline", DEFAULT_PIPELINE);
  const textRef = useRef(text);
  const [display, setDisplay] = useTabState<"list" | "table">(tabId, "aggDisplay", "list");
  const [res, setRes] = useTabState<{ docs: EJson[]; truncated: boolean; elapsed: number; error: string | null; plan: EJson | null } | null>(tabId, "agg", null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const pipelineText = () => {
    const v = parseShellValue(textRef.current);
    if (!Array.isArray(v)) throw new Error("the pipeline is an array of stages: [ { $match: … }, … ]");
    return JSON.stringify(v);
  };
  const run = async (explain: boolean) => {
    setBusy(true);
    try {
      const p = pipelineText();
      if (explain) {
        const plan = await mongo.explain(connId, db, coll, { kind: "aggregate", pipeline: p });
        setRes((r) => ({ docs: r?.docs ?? [], truncated: r?.truncated ?? false, elapsed: r?.elapsed ?? 0, error: null, plan }));
      } else {
        const out = await mongo.aggregate(connId, db, coll, p);
        setRes({ docs: out.docs, truncated: out.truncated, elapsed: out.elapsedMs, error: null, plan: null });
        onStatus([`${out.docs.length.toLocaleString()} documents`, `${out.elapsedMs.toFixed(1)} ms`]);
      }
    } catch (e) {
      setRes({ docs: [], truncated: false, elapsed: 0, error: errorText(e), plan: null });
    } finally {
      setBusy(false);
    }
  };
  let stages = 0;
  try {
    const v = parseShellValue(text);
    stages = Array.isArray(v) ? v.length : 0;
  } catch {
    stages = 0;
  }
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row dk-console-bar">
        <Button size="sm" variant="primary" icon={<Play size={12} />} loading={busy} onClick={() => run(false)} data-testid="mongo-agg-run">
          Run
        </Button>
        <Button size="sm" variant="ghost" icon={<Gauge size={12} />} onClick={() => run(true)} data-testid="mongo-agg-explain">
          Explain
        </Button>
        <span className="small muted">{stages} stage{stages === 1 ? "" : "s"} · Mod+Enter runs · $out and $merge are refused on read-only connections</span>
        <span className="grow" />
        <Button size="sm" variant="ghost" icon={<Download size={12} />} disabled={!res?.docs.length} onClick={() => setExporting(true)}>
          Export
        </Button>
        <DisplaySwitch value={display} onChange={setDisplay} />
      </div>
      <div className="row grow" style={{ minHeight: 0, gap: 0, alignItems: "stretch" }}>
        <div style={{ width: "40%", minWidth: 260, borderRight: "1px solid var(--border-subtle)" }} data-testid="mongo-pipeline">
          <CodeEditor
            value={text}
            onChange={(t) => {
              textRef.current = t;
              setText(t);
            }}
            language="javascript"
            onRun={() => run(false)}
            flat
            ariaLabel="Aggregation pipeline"
          />
        </div>
        <div className="col grow" style={{ minWidth: 0, gap: 0 }} data-testid="mongo-agg-results">
          <div className="grow" style={{ minHeight: 0, overflow: "hidden" }}>
            {res?.error ? (
              <div style={{ padding: 12 }}>
                <Callout tone="danger">
                  <span className="mono small dk-selectable">{res.error}</span>
                </Callout>
              </div>
            ) : res?.plan ? (
              <PlanView explain={res.plan} title={`aggregate (${stages} stages)`} />
            ) : res?.docs.length ? (
              <div className="fill" style={{ overflow: display === "list" ? "auto" : "hidden" }}>
                <DocResults docs={res.docs} display={display} />
              </div>
            ) : (
              <EmptyState size="sm" title={res ? "The pipeline returned no documents" : "Write a pipeline (JSON array or shell syntax) and run it"} />
            )}
          </div>
          {res && !res.error && (
            <div className="row dk-results-footer" data-testid="mongo-agg-meta">
              {res.plan ? (
                <Button size="sm" variant="ghost" onClick={() => setRes({ ...res, plan: null })}>
                  Back to results
                </Button>
              ) : (
                <>
                  <span>
                    <b>{res.docs.length.toLocaleString()}</b> document(s){res.truncated && <span className="muted"> (first 1,000 shown)</span>}
                  </span>
                  <span className="muted">· {res.elapsed.toFixed(1)} ms</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      {exporting && res && <ExportDocs name={`${coll}-aggregate`} docs={res.docs} onClose={() => setExporting(false)} />}
    </div>
  );
}

function optionBadges(o: Record<string, EJson>): string[] {
  const out: string[] = [];
  if (o.unique) out.push("unique");
  if (o.sparse) out.push("sparse");
  if (o.hidden) out.push("hidden");
  if (o.expireAfterSeconds !== undefined) out.push(`TTL ${compact(o.expireAfterSeconds)} s`);
  if (o.partialFilterExpression) out.push(`partial ${compact(o.partialFilterExpression)}`);
  if (o.collation) out.push("collation");
  for (const k of Object.keys(o)) if (!["unique", "sparse", "hidden", "expireAfterSeconds", "partialFilterExpression", "collation"].includes(k)) out.push(`${k}: ${compact(o[k])}`);
  return out;
}

function Indexes({ connId, db, coll, readOnly }: { connId: string; db: string; coll: string; readOnly: boolean }) {
  const [list, setList] = useState<MongoIndexInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keys, setKeys] = useState("");
  const [options, setOptions] = useState("");
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try {
      setList(await mongo.indexes(connId, db, coll));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    load();
  }, [connId, db, coll]); // eslint-disable-line react-hooks/exhaustive-deps

  const create = async () => {
    setBusy(true);
    try {
      const k = docText(keys, "Keys");
      const o = docText(options, "Options");
      const dry = await mongo.createIndex(connId, db, coll, k, o, true);
      if (!(await confirmDialog({ title: `Create index ${dry.name}?`, description: dry.preview, confirmLabel: "Create index" }))) return;
      await mongo.createIndex(connId, db, coll, k, o, false);
      flashStatus(`Created index ${dry.name}`);
      setKeys("");
      setOptions("");
      await load();
    } catch (e) {
      toast.error("Cannot create the index", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const drop = async (name: string) => {
    try {
      const dry = await mongo.dropIndex(connId, db, coll, name, true);
      if (!(await confirmDialog({ title: `Drop index ${name}?`, description: dry.preview, confirmLabel: "Drop index", danger: true }))) return;
      await mongo.dropIndex(connId, db, coll, name, false);
      flashStatus(`Dropped index ${name}`);
      await load();
    } catch (e) {
      toast.error("Cannot drop the index", errorText(e));
    }
  };
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row dk-console-bar" style={{ gap: 6 }}>
        <span className="small muted">Keys</span>
        <Input mono size="sm" wrapperClassName="grow" value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="{ status: 1, placedAt: -1 }" aria-label="Index keys" disabled={readOnly} />
        <span className="small muted">Options</span>
        <Input mono size="sm" wrapperClassName="grow" value={options} onChange={(e) => setOptions(e.target.value)} placeholder="{ unique: true, name: '…', expireAfterSeconds: 3600 }" aria-label="Index options" disabled={readOnly} />
        <Button size="sm" variant="primary" icon={<Plus size={12} />} loading={busy} disabled={readOnly || !keys.trim()} title={readOnly ? "Read-only connection" : undefined} onClick={create} data-testid="mongo-index-create">
          Create index
        </Button>
        <IconButton label="Refresh indexes" size="sm" onClick={load}>
          <RefreshCw size={12} />
        </IconButton>
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "auto" }} data-testid="mongo-indexes">
        {error ? (
          <div style={{ padding: 12 }}>
            <Callout tone="danger">{error}</Callout>
          </div>
        ) : !list ? (
          <Spinner />
        ) : (
          <table className="dk-plan">
            <thead>
              <tr>
                <th>Name</th>
                <th>Keys</th>
                <th>Properties</th>
                <th style={{ width: 90 }}>Size</th>
                <th style={{ width: 90 }}>Usage</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {list.map((i) => (
                <tr key={i.name} data-index={i.name}>
                  <td className="mono">{i.name}</td>
                  <td className="mono">{compact(i.keys)}</td>
                  <td>
                    <span className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                      {optionBadges(i.options).map((b) => (
                        <Badge key={b}>{b}</Badge>
                      ))}
                    </span>
                  </td>
                  <td className="mono">{formatBytes(i.size)}</td>
                  <td className="mono" title="Operations that used the index since the server started">
                    {i.ops === null ? "" : i.ops.toLocaleString()}
                  </td>
                  <td>
                    {i.name !== "_id_" && !readOnly && (
                      <IconButton label={`Drop index ${i.name}`} size="sm" variant="ghost" onClick={() => drop(i.name)} data-testid="mongo-index-drop">
                        <Trash2 size={12} />
                      </IconButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
