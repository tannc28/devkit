import { useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { CircleHelp, Play } from "lucide-react";
import { Button, Callout, EmptyState, Kbd, Popover, Select, Split } from "../../../ds";
import { CodeEditor } from "../../../ds/components/code";
import { errorText, mongo, type EJson } from "../../../lib/ipc";
import { DocResults, DocView, PlanView } from "./MongoDocs";
import { parseShell, shellAt, SHELL_HELP } from "./shell";
import { useTabState } from "./MongoCollection";

type ConsoleResult =
  | { type: "docs"; docs: EJson[]; note: string; ms: number }
  | { type: "value"; value: EJson; note: string; ms: number }
  | { type: "plan"; explain: EJson; title: string }
  | { type: "error"; message: string };

function Help() {
  return (
    <table className="dk-mhelp" data-testid="mongo-help">
      <tbody>
        {SHELL_HELP.map(([cmd, what]) => (
          <tr key={cmd}>
            <td className="mono">{cmd}</td>
            <td className="small muted">{what}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A mongosh-like console that parses a fixed set of commands (no JavaScript engine). */
export function MongoConsole({ tabId, connId, connected, databases, defaultDb, text, onText, onStatus }: { tabId: string; connId: string; connected: boolean; databases: string[]; defaultDb: string; text: string; onText: (t: string) => void; onStatus: (parts: string[]) => void }) {
  const viewRef = useRef<EditorView | null>(null);
  const [dbName, setDbName] = useTabState(tabId, "db", defaultDb);
  const [display, setDisplay] = useTabState<"list" | "table">(tabId, "display", "list");
  const [res, setRes] = useTabState<ConsoleResult | null>(tabId, "result", null);
  const [busy, setBusy] = useState(false);

  const exec = async (command: string | null) => {
    if (!command?.trim()) return;
    setBusy(true);
    const t0 = performance.now();
    const ms = () => performance.now() - t0;
    try {
      const c = parseShell(command);
      let out: ConsoleResult;
      switch (c.kind) {
        case "use":
          setDbName(c.db);
          out = { type: "value", value: `switched to db ${c.db}`, note: "", ms: 0 };
          break;
        case "show": {
          const list = c.what === "dbs" ? (await mongo.databases(connId)).map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk })) : (await mongo.collections(connId, dbName)).map((x) => ({ name: x.name, type: x.kind, count: x.count, size: x.size }));
          out = { type: "docs", docs: list as EJson[], note: c.what === "dbs" ? "databases" : `collections in ${dbName}`, ms: ms() };
          break;
        }
        case "find": {
          const q = { filter: JSON.stringify(c.filter), projection: JSON.stringify(c.projection), sort: JSON.stringify(c.sort), skip: c.skip, limit: c.limit ?? 50 };
          if (c.explain) {
            out = { type: "plan", explain: await mongo.explain(connId, dbName, c.coll, { kind: "find", find: q }), title: command };
            break;
          }
          const r = await mongo.find(connId, dbName, c.coll, q);
          if (c.one) out = { type: "value", value: r.docs[0] ?? null, note: "findOne", ms: r.elapsedMs };
          else out = { type: "docs", docs: r.docs, note: c.limit === null && r.docs.length === 50 ? `first 50 shown (add .limit(n) for up to 1000)${r.total !== null ? ` · ${r.total.toLocaleString()} match` : ""}` : r.total !== null ? `${r.total.toLocaleString()} match` : "", ms: r.elapsedMs };
          break;
        }
        case "aggregate": {
          const p = JSON.stringify(c.pipeline);
          if (c.explain) {
            out = { type: "plan", explain: await mongo.explain(connId, dbName, c.coll, { kind: "aggregate", pipeline: p }), title: command };
            break;
          }
          const r = await mongo.aggregate(connId, dbName, c.coll, p);
          out = { type: "docs", docs: r.docs, note: r.truncated ? "first 1,000 shown" : "", ms: r.elapsedMs };
          break;
        }
        case "count":
          out = { type: "value", value: await mongo.count(connId, dbName, c.coll, JSON.stringify(c.filter)), note: "countDocuments", ms: ms() };
          break;
        case "estimatedCount": {
          const list = await mongo.collections(connId, dbName);
          out = { type: "value", value: list.find((x) => x.name === c.coll)?.count ?? 0, note: "estimatedDocumentCount", ms: ms() };
          break;
        }
        case "distinct":
          out = { type: "value", value: await mongo.distinct(connId, dbName, c.coll, c.field, JSON.stringify(c.filter)), note: `distinct ${c.field}`, ms: ms() };
          break;
        case "indexes":
          out = { type: "docs", docs: (await mongo.indexes(connId, dbName, c.coll)).map((i) => ({ name: i.name, key: i.keys, ...i.options })), note: "indexes", ms: ms() };
          break;
        case "runCommand":
          out = { type: "value", value: await mongo.runCommand(connId, dbName, JSON.stringify(c.command)), note: Object.keys(c.command)[0] ?? "", ms: ms() };
          break;
      }
      setRes(out);
      if (out.type === "docs") onStatus([`${out.docs.length.toLocaleString()} documents`, `${out.ms.toFixed(1)} ms`]);
    } catch (e) {
      setRes({ type: "error", message: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const current = () => {
    const v = viewRef.current;
    if (!v) return shellAt(text, 0);
    const { from, to } = v.state.selection.main;
    const doc = v.state.doc.toString();
    return from !== to ? doc.slice(from, to) : shellAt(doc, from);
  };

  const results = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="mongo-console-results">
      <div className="grow" style={{ minHeight: 0, overflow: res?.type === "docs" && display === "table" ? "hidden" : "auto" }}>
        {!res ? (
          <div style={{ padding: 14 }}>
            <EmptyState
              size="sm"
              title={
                <>
                  Run the command under the cursor with <Kbd keys="Mod+Enter" />
                </>
              }
            />
            <Help />
          </div>
        ) : res.type === "error" ? (
          <div style={{ padding: 12 }}>
            <Callout tone="danger">
              <span className="mono small dk-selectable">{res.message}</span>
            </Callout>
          </div>
        ) : res.type === "plan" ? (
          <PlanView explain={res.explain} title={res.title} />
        ) : res.type === "docs" ? (
          res.docs.length ? (
            <DocResults docs={res.docs} display={display} />
          ) : (
            <EmptyState size="sm" title="No documents" />
          )
        ) : (
          <div className="dk-mdocs">
            <div className="dk-mdoc" data-testid="mongo-console-value">
              {res.value !== null && typeof res.value === "object" ? <DocView doc={res.value} /> : <span className="mono">{typeof res.value === "string" ? res.value : JSON.stringify(res.value)}</span>}
            </div>
          </div>
        )}
      </div>
      {res && res.type !== "error" && res.type !== "plan" && (
        <div className="row dk-results-footer" data-testid="mongo-console-meta">
          {res.type === "docs" && (
            <span>
              <b>{res.docs.length.toLocaleString()}</b> document(s)
            </span>
          )}
          {res.note && <span className="muted">{res.type === "docs" ? "· " : ""}{res.note}</span>}
          <span className="muted">· {res.ms.toFixed(1)} ms</span>
          <span className="grow" />
          {res.type === "docs" && (
            <Select
              size="sm"
              width={90}
              ariaLabel="Display"
              value={display}
              onChange={setDisplay}
              options={[
                { value: "list", label: "List" },
                { value: "table", label: "Table" },
              ]}
            />
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row dk-console-bar">
        <Button size="sm" variant="primary" icon={<Play size={13} />} loading={busy} disabled={!connected} onClick={() => exec(current())} data-testid="mongo-run" title="Run the command under the cursor or the selection (Mod+Enter)">
          Run
        </Button>
        <span className="small muted">Database</span>
        <Select size="sm" width={160} ariaLabel="Console database" value={dbName} onChange={setDbName} options={[...new Set([dbName, ...databases])].map((d) => ({ value: d, label: d }))} />
        <span className="grow" />
        <Popover
          align="end"
          trigger={
            <Button size="sm" variant="ghost" icon={<CircleHelp size={13} />}>
              Supported commands
            </Button>
          }
        >
          <Help />
        </Popover>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="mongo-console" orientation="vertical" sizes={["35%", "65%"]} minSizes={["15%", "20%"]}>
          <div className="fill" style={{ background: "var(--bg-surface)" }}>
            <CodeEditor
              value={text}
              onChange={onText}
              language="javascript"
              viewRef={viewRef}
              onRunAt={(doc, from, to) => exec(from !== to ? doc.slice(from, to) : shellAt(doc, from))}
              flat
              placeholder="db.orders.find({ status: 'paid' }).sort({ total: -1 }).limit(10)"
              ariaLabel="MongoDB console"
            />
          </div>
          {results}
        </Split>
      </div>
    </div>
  );
}
