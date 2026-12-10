import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Copy, CopyPlus, Pencil, Save, Trash2 } from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Button, Callout, DataGrid, Dialog, IconButton, Segmented, Spinner, type MenuItem } from "../../../ds";
import { CodeEditor } from "../../../ds/components/code";
import { errorText, files, mongo, type EJson, type MongoWriteOp } from "../../../lib/ipc";
import { flashStatus } from "../../../lib/status";
import { bsonType, docsToCsv, docsToJson, flatten, leafText, parseShellValue, planEdit, type EObj } from "./ejson";
import { parseMongoPlan, type PlanNode } from "./plan";

/* ---------------- One document as a collapsible tree (Compass "list view") ---------------- */

const LEAF_CLASS: Record<string, string> = {
  string: "dk-json-string",
  int: "dk-json-number",
  long: "dk-json-number",
  double: "dk-json-number",
  decimal: "dk-json-number",
  bool: "dk-json-boolean",
  null: "dk-json-null",
  objectId: "dk-bson-oid",
  date: "dk-bson-date",
};

function DocNode({ name, value, depth, last }: { name: string | undefined; value: EJson; depth: number; last: boolean }) {
  const t = bsonType(value);
  const [open, setOpen] = useState(depth === 0);
  const comma = last ? "" : ",";
  const key = name !== undefined && (
    <>
      <span className="dk-json-key">{name}</span>:{" "}
    </>
  );
  if (t !== "object" && t !== "array") {
    return (
      <div className="dk-json-row">
        <span style={{ width: 14, flex: "none" }} />
        <span>
          {key}
          <span className={LEAF_CLASS[t] ?? "dk-bson-other"} title={t}>
            {leafText(value)}
          </span>
          {comma}
        </span>
      </div>
    );
  }
  const entries = t === "array" ? (value as EJson[]).map((v, i) => [String(i), v] as const) : Object.entries(value as EObj);
  const [o, c] = t === "array" ? ["[", "]"] : ["{", "}"];
  if (depth === 0)
    return (
      <>
        {entries.map(([k, v], i) => (
          <DocNode key={k} name={k} value={v} depth={1} last={i === entries.length - 1} />
        ))}
      </>
    );
  return (
    <>
      <div className="dk-json-row">
        <button className="dk-json-toggle" onClick={() => setOpen(!open)} aria-label={open ? "Collapse" : "Expand"} aria-expanded={open}>
          <ChevronRight size={11} style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 90ms" }} />
        </button>
        <span>
          {key}
          {t === "array" ? `Array (${entries.length})` : "Object"} {o}
          {!open && (
            <>
              <span className="dk-json-summary"> {entries.length ? "…" : ""} </span>
              {c}
              {comma}
            </>
          )}
        </span>
      </div>
      {open && (
        <>
          <div className="dk-json-children">
            {entries.map(([k, v], i) => (
              <DocNode key={k} name={t === "array" ? undefined : k} value={v} depth={depth + 1} last={i === entries.length - 1} />
            ))}
          </div>
          <div className="dk-json-row">
            <span style={{ width: 14, flex: "none" }} />
            {c}
            {comma}
          </div>
        </>
      )}
    </>
  );
}

export function DocView({ doc }: { doc: EJson }) {
  return (
    <div className="dk-json dk-selectable">
      <DocNode name={undefined} value={doc} depth={0} last />
    </div>
  );
}

/* ---------------- Results: document list or table ---------------- */

export interface DocActions {
  onEdit?: (d: EObj) => void;
  onClone?: (d: EObj) => void;
  onDelete?: (d: EObj) => void;
}

const copyDoc = (d: EJson) => navigator.clipboard.writeText(JSON.stringify(d, null, 2)).then(() => flashStatus("Document copied as Extended JSON"));

export function DocResults({ docs, display, offset = 0, actions = {} }: { docs: EJson[]; display: "list" | "table"; offset?: number; actions?: DocActions }) {
  const table = useMemo(() => (display === "table" ? flatten(docs) : null), [docs, display]);
  const isObj = (d: EJson): d is EObj => !!d && typeof d === "object" && !Array.isArray(d);
  if (table) {
    const menu = (rows: number[]): MenuItem[] => {
      const d = docs[rows[0]];
      if (!isObj(d)) return [];
      return [
        ...(actions.onEdit ? [{ label: "Edit document…", icon: <Pencil size={13} />, onSelect: () => actions.onEdit!(d) }] : []),
        ...(actions.onClone ? [{ label: "Clone document…", icon: <CopyPlus size={13} />, onSelect: () => actions.onClone!(d) }] : []),
        { label: "Copy document", icon: <Copy size={13} />, onSelect: () => copyDoc(d) },
        ...(actions.onDelete ? [{ separator: true, label: "" }, { label: "Delete document…", icon: <Trash2 size={13} />, danger: true, onSelect: () => actions.onDelete!(d) }] : []),
      ];
    };
    return (
      <div className="fill" data-testid="mongo-table">
        <DataGrid
          columns={table.columns.map((name) => ({ name }))}
          rows={table.rows}
          rowOffset={offset}
          cellLabel={(r, c) => (table.missing.has(`${r}:${c}`) ? "" : undefined)}
          contextMenu={(sel) => (sel.rows.length ? menu(sel.rows) : [])}
          ariaLabel="Documents"
        />
      </div>
    );
  }
  return (
    <div className="dk-mdocs" data-testid="mongo-docs">
      {docs.map((d, i) => (
        <div key={i} className="dk-mdoc" data-testid="mongo-doc">
          <div className="dk-mdoc-actions">
            {actions.onEdit && isObj(d) && (
              <IconButton label="Edit document" size="sm" onClick={() => actions.onEdit!(d)} data-testid="mongo-doc-edit">
                <Pencil size={12} />
              </IconButton>
            )}
            <IconButton label="Copy document" size="sm" onClick={() => copyDoc(d)}>
              <Copy size={12} />
            </IconButton>
            {actions.onClone && isObj(d) && (
              <IconButton label="Clone document" size="sm" onClick={() => actions.onClone!(d)}>
                <CopyPlus size={12} />
              </IconButton>
            )}
            {actions.onDelete && isObj(d) && (
              <IconButton label="Delete document" size="sm" onClick={() => actions.onDelete!(d)} data-testid="mongo-doc-delete">
                <Trash2 size={12} />
              </IconButton>
            )}
          </div>
          <DocView doc={d} />
        </div>
      ))}
    </div>
  );
}

/* ---------------- Write dialog: edit / insert / clone / delete, always previewed first ---------------- */

export type WriteMode = { kind: "edit"; doc: EObj } | { kind: "insert"; doc?: EObj } | { kind: "delete"; doc: EObj };

export function WriteDialog({ connId, db, coll, mode, onClose, onDone }: { connId: string; db: string; coll: string; mode: WriteMode; onClose: () => void; onDone: (msg: string) => void }) {
  const initial = mode.kind === "insert" ? (mode.doc ? JSON.stringify(mode.doc, null, 2) : "{\n  \n}") : JSON.stringify(mode.doc, null, 2);
  const [text, setText] = useState(initial);
  // The latest text even before React re-renders (a click can follow an edit within the same tick).
  const textRef = useRef(initial);
  const [how, setHow] = useState<"update" | "replace">("update");
  const [op, setOp] = useState<MongoWriteOp | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const build = (): MongoWriteOp | null => {
    if (mode.kind === "delete") return { op: "deleteOne", filter: JSON.stringify({ _id: mode.doc._id }) };
    const v = parseShellValue(textRef.current);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("a document must be an object { … }");
    if (mode.kind === "insert") return { op: "insertOne", doc: JSON.stringify(v) };
    const plan = planEdit(mode.doc, v as EObj, how);
    if (plan.op === "none") return null;
    return plan.op === "updateOne" ? { op: "updateOne", filter: JSON.stringify(plan.filter), doc: JSON.stringify(plan.update) } : { op: "replaceOne", filter: JSON.stringify(plan.filter), doc: JSON.stringify(plan.replacement) };
  };

  const review = async () => {
    setError(null);
    try {
      const o = build();
      if (!o) return setError("Nothing changed.");
      const out = await mongo.write(connId, db, coll, o, true);
      setOp(o);
      setPreview(out.preview);
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    if (mode.kind === "delete") review();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const apply = async () => {
    if (!op) return;
    setBusy(true);
    try {
      const out = await mongo.write(connId, db, coll, op, false);
      onDone(op.op === "insertOne" ? `Inserted 1 document${out.insertedId ? ` (${leafText(out.insertedId) ?? JSON.stringify(out.insertedId)})` : ""}` : op.op === "deleteOne" ? "Deleted 1 document" : `${op.op}: 1 document changed`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const title = mode.kind === "edit" ? "Edit document" : mode.kind === "delete" ? "Delete document?" : "Insert document";
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      size="lg"
      title={preview ? (mode.kind === "delete" ? title : "Review the operation") : title}
      description={preview ? `This runs on ${db}.${coll}:` : "Extended JSON or shell syntax: ObjectId(\"…\"), ISODate(\"…\"), NumberLong(…), NumberDecimal(\"…\")."}
      footer={
        <>
          {preview && mode.kind !== "delete" && (
            <Button
              onClick={() => {
                setPreview(null);
                setOp(null);
              }}
            >
              Back
            </Button>
          )}
          <span className="grow" />
          <Button onClick={onClose}>Cancel</Button>
          {preview ? (
            <Button variant={mode.kind === "delete" ? "danger" : "primary"} loading={busy} onClick={apply} data-testid="mongo-apply">
              {mode.kind === "delete" ? "Delete" : "Apply"}
            </Button>
          ) : (
            <Button variant="primary" onClick={review} data-testid="mongo-review">
              Review
            </Button>
          )}
        </>
      }
    >
      <div className="col" style={{ gap: 10 }}>
        {!preview && mode.kind === "edit" && (
          <span data-testid="mongo-edit-mode">
            <Segmented
              size="sm"
              ariaLabel="Save as"
              value={how}
              onChange={setHow}
              options={[
                { value: "update", label: "Update changed fields ($set / $unset)" },
                { value: "replace", label: "Replace whole document" },
              ]}
            />
          </span>
        )}
        {error && (
          <Callout tone="danger">
            <span className="mono small dk-selectable">{error}</span>
          </Callout>
        )}
        {preview !== null ? (
          <div style={{ height: 240, border: "1px solid var(--border-subtle)", borderRadius: 6 }} data-testid="mongo-write-preview">
            <CodeEditor value={preview} language="javascript" readOnly ariaLabel="Operation preview" />
          </div>
        ) : mode.kind === "delete" ? (
          <Spinner />
        ) : (
          <div style={{ height: 340, border: "1px solid var(--border-subtle)", borderRadius: 6 }} data-testid="mongo-doc-editor">
            <CodeEditor
              value={text}
              onChange={(t) => {
                textRef.current = t;
                setText(t);
              }}
              language="javascript"
              ariaLabel="Document"
            />
          </div>
        )}
        {mode.kind === "edit" && !preview && <span className="small muted">Updates pin the old values of the fields they change: if someone changed the document meanwhile, nothing is written.</span>}
      </div>
    </Dialog>
  );
}

/* ---------------- Export ---------------- */

export function ExportDocs({ name, docs, loadAll, onClose }: { name: string; docs: EJson[]; loadAll?: () => Promise<EJson[]>; onClose: () => void }) {
  const [format, setFormat] = useState<"json" | "csv">("json");
  const [scope, setScope] = useState<"shown" | "all">("shown");
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setText(null);
    setError(null);
    (async () => {
      const list = scope === "all" && loadAll ? await loadAll() : docs;
      return format === "json" ? docsToJson(list) : docsToCsv(list);
    })()
      .then((t) => live && setText(t))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [format, scope, docs, loadAll]);
  const saveFile = async () => {
    if (text === null) return;
    const path = await saveDialog({ defaultPath: `${name}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
    if (!path) return;
    await files.writeAny(path, text);
    flashStatus(`Exported to ${path}`);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      size="lg"
      title="Export documents"
      description={`${name} · JSON keeps every BSON type as Extended JSON; CSV has one column per top-level field.`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button icon={<Copy size={13} />} disabled={text === null} onClick={() => text !== null && navigator.clipboard.writeText(text).then(() => flashStatus("Copied to clipboard"))}>
            Copy
          </Button>
          <Button variant="primary" icon={<Save size={13} />} disabled={text === null} onClick={saveFile}>
            Save to file…
          </Button>
        </>
      }
    >
      <div className="col" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 12 }}>
          <span data-testid="mongo-export-format">
            <Segmented
              size="sm"
              ariaLabel="Format"
              value={format}
              onChange={setFormat}
              options={[
                { value: "json", label: "JSON" },
                { value: "csv", label: "CSV" },
              ]}
            />
          </span>
          {loadAll && (
            <Segmented
              size="sm"
              ariaLabel="Documents"
              value={scope}
              onChange={setScope}
              options={[
                { value: "shown", label: `Current page (${docs.length})` },
                { value: "all", label: "All matching (up to 10,000)" },
              ]}
            />
          )}
        </div>
        {error ? (
          <Callout tone="danger">{error}</Callout>
        ) : text === null ? (
          <Spinner />
        ) : (
          <div style={{ height: 300, border: "1px solid var(--border-subtle)", borderRadius: 6 }} data-testid="mongo-export-preview">
            <CodeEditor value={text.length > 200_000 ? text.slice(0, 200_000) + "\n…" : text} language={format === "json" ? "json" : "text"} readOnly ariaLabel="Export preview" />
          </div>
        )}
      </div>
    </Dialog>
  );
}

/* ---------------- Explain: winning plan as a tree ---------------- */

export function PlanView({ explain, title }: { explain: EJson; title: string }) {
  const [view, setView] = useState<"tree" | "raw">("tree");
  const { roots, summary } = useMemo(() => parseMongoPlan(explain), [explain]);
  const rows: { node: PlanNode; depth: number; key: string }[] = [];
  const walk = (list: PlanNode[], depth: number, prefix: string) =>
    list.forEach((n, i) => {
      rows.push({ node: n, depth, key: `${prefix}${i}` });
      walk(n.children, depth + 1, `${prefix}${i}.`);
    });
  walk(roots, 0, "");
  const n = (x: number | null) => (x === null ? "" : x.toLocaleString());
  return (
    <div className="col fill" style={{ gap: 0 }} data-testid="mongo-explain-view">
      <div className="row dk-explain-head">
        <b className="small" style={{ whiteSpace: "nowrap" }}>Winning plan</b>
        <span className="small muted mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </span>
        <span className="grow" />
        <Segmented
          size="sm"
          ariaLabel="Plan view"
          value={view}
          onChange={setView}
          options={[
            { value: "tree", label: "Tree" },
            { value: "raw", label: "Raw" },
          ]}
        />
      </div>
      <div className="row dk-mplan-summary" data-testid="mongo-explain-summary">
        <span className={summary.collScan ? "dk-mplan-warn" : "dk-mplan-ok"}>{summary.indexes.length ? `Index: ${summary.indexes.join(", ")}` : summary.collScan ? "Collection scan (no index)" : "No index used"}</span>
        {summary.returned !== null && <span>Returned {n(summary.returned)}</span>}
        {summary.docsExamined !== null && <span>Docs examined {n(summary.docsExamined)}</span>}
        {summary.keysExamined !== null && <span>Keys examined {n(summary.keysExamined)}</span>}
        {summary.timeMs !== null && <span>{n(summary.timeMs)} ms</span>}
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "auto" }}>
        {view === "raw" || !roots.length ? (
          <CodeEditor value={JSON.stringify(explain, null, 2)} language="json" readOnly ariaLabel="Raw explain" />
        ) : (
          <table className="dk-plan">
            <thead>
              <tr>
                <th>Stage</th>
                <th style={{ width: 90 }}>Returned</th>
                <th style={{ width: 110 }}>Docs examined</th>
                <th style={{ width: 110 }}>Keys examined</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth, key }) => (
                <tr key={key} data-plan-node={node.stage}>
                  <td style={{ paddingLeft: 8 + depth * 16 }}>
                    <span className="mono">{depth ? "└ " : ""}{node.stage}</span>
                  </td>
                  <td className="mono">{n(node.returned)}</td>
                  <td className="mono">{n(node.docsExamined)}</td>
                  <td className="mono">{n(node.keysExamined)}</td>
                  <td className="small muted dk-selectable mono">{node.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
