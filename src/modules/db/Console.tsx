import { useMemo, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { Play, PlayCircle, Square, Table2, Download, History, Wand2, Gauge, Search } from "lucide-react";
import { Badge, Button, Callout, DataGrid, Drawer, EmptyState, Input, Kbd, Split, Tabs, toast } from "../../ds";
import { CodeEditor, type SqlOptions } from "../../ds/components/code";
import { db, errorText, type SqlKind, type ExplainOutput, type ResultSet } from "../../lib/ipc";
import { ExplainView } from "./ExplainView";
import { ExportDialog, type ExportSource } from "./ExportDialog";
import { copyItems } from "./grid-menu";
import { formatSql, statementAt } from "./sql-text";

export interface ConsoleRun {
  results: ResultSet[];
  elapsed: number | null;
  error: string | null;
  resultTab: string;
  explain: ExplainOutput | null;
  view: "results" | "plan";
  running: boolean;
}
export const emptyRun = (): ConsoleRun => ({ results: [], elapsed: null, error: null, resultTab: "0", explain: null, view: "results", running: false });

export interface HistoryEntry {
  sql: string;
  at: number;
  ms: number | null;
  error?: string;
}

const HISTORY_KEY = "devkit.db.history";
export const HISTORY_MAX = 200;
export function loadHistory(): Record<string, HistoryEntry[]> {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "{}");
  } catch {
    return {};
  }
}
export function pushHistory(connId: string, e: HistoryEntry) {
  const all = loadHistory();
  const list = (all[connId] ?? []).filter((x) => x.sql !== e.sql);
  all[connId] = [e, ...list].slice(0, HISTORY_MAX);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(all));
}

/** One query console: SQL editor, run statement / run all, explain, format, history, results per statement. */
export function Console({
  connId,
  kind,
  connected,
  sql,
  onSql,
  completion,
  limit,
  run: state,
  setRun,
  onSchemaChanged,
  onTx,
  manual,
  runAllRef,
}: {
  connId: string;
  kind: SqlKind;
  connected: boolean;
  sql: string;
  onSql: (s: string) => void;
  completion: SqlOptions | undefined;
  limit: number;
  run: ConsoleRun;
  setRun: (f: (r: ConsoleRun) => ConsoleRun) => void;
  onSchemaChanged: () => void;
  onTx: (inTx: boolean) => void;
  manual: boolean;
  /** Lets the command palette run this console. */
  runAllRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const viewRef = useRef<EditorView | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const [exportSrc, setExportSrc] = useState<ExportSource | null>(null);

  const exec = async (text: string) => {
    const q = text.trim();
    if (!q) return;
    if (!connected) return toast.error("Not connected");
    setRun((r) => ({ ...r, running: true, error: null, view: "results" }));
    try {
      const out = await db.query(connId, q, limit);
      // A script usually ends with the query you care about: show the last result that has rows.
      const lastRows = out.results.map((r) => r.columns.length > 0).lastIndexOf(true);
      setRun((r) => ({ ...r, results: out.results, elapsed: out.elapsedMs, resultTab: String(lastRows >= 0 ? lastRows : out.results.length - 1), running: false }));
      onTx(out.inTx);
      pushHistory(connId, { sql: q, at: Date.now(), ms: out.elapsedMs });
      if (out.results.some((r) => !r.columns.length && /^\s*(create|alter|drop)/i.test(r.statement))) onSchemaChanged();
    } catch (e) {
      setRun((r) => ({ ...r, error: errorText(e), results: [], running: false }));
      if (manual) onTx(true);
      pushHistory(connId, { sql: q, at: Date.now(), ms: null, error: errorText(e) });
    }
  };

  if (runAllRef) runAllRef.current = () => exec(viewRef.current?.state.doc.toString() ?? sql);

  /** Selection if there is one, else the statement under the cursor. */
  const currentStatement = (): string => {
    const v = viewRef.current;
    const doc = v?.state.doc.toString() ?? sql;
    const { from, to } = v?.state.selection.main ?? { from: doc.length, to: doc.length };
    if (from !== to) return doc.slice(from, to);
    return statementAt(doc, from)?.text ?? "";
  };

  const explain = async () => {
    const q = currentStatement().trim();
    if (!q || !connected) return;
    setRun((r) => ({ ...r, running: true, error: null }));
    try {
      const out = await db.explain(connId, q);
      setRun((r) => ({ ...r, explain: out, view: "plan", running: false }));
    } catch (e) {
      setRun((r) => ({ ...r, error: errorText(e), running: false }));
    }
  };

  const format = () => {
    const v = viewRef.current;
    const sel = v?.state.selection.main;
    try {
      if (v && sel && sel.from !== sel.to) {
        v.dispatch({ changes: { from: sel.from, to: sel.to, insert: formatSql(v.state.sliceDoc(sel.from, sel.to), kind) } });
      } else onSql(formatSql(sql, kind));
    } catch (e) {
      toast.error("Cannot format", errorText(e));
    }
  };

  const { results, error, elapsed, resultTab } = state;
  const current = results[Number(resultTab)];
  const withRows = results.map((r, i) => (r.columns.length ? i : -1)).filter((i) => i >= 0);
  const grid = (r: ResultSet) => (
    <DataGrid
      columns={r.columns}
      rows={r.rows}
      contextMenu={(sel) =>
        copyItems(
          r.columns.map((c) => c.name),
          r.rows,
          sel,
        )
      }
      ariaLabel="Query result"
    />
  );

  const history = useMemo(() => (historyOpen ? (loadHistory()[connId] ?? []).filter((h) => !historyQuery || h.sql.toLowerCase().includes(historyQuery.toLowerCase())) : []), [historyOpen, historyQuery, connId]);

  const resultsPane =
    state.view === "plan" && state.explain && !error ? (
      <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="db-results">
        <div className="grow" style={{ minHeight: 0 }}>
          <ExplainView out={state.explain} />
        </div>
        <div className="row dk-results-footer">
          <Button size="sm" variant="ghost" onClick={() => setRun((r) => ({ ...r, view: "results" }))} disabled={!results.length}>
            Back to results
          </Button>
        </div>
      </div>
    ) : (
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
                <Tabs value={resultTab} onChange={(v) => setRun((r) => ({ ...r, resultTab: v }))} variant="compact" tabs={withRows.map((i) => ({ value: String(i), label: `Result ${i + 1}`, count: results[i].rowCount, content: grid(results[i]) }))} />
              ) : withRows.length === 1 ? (
                grid(results[withRows[0]])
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
              {current?.columns.length ? <Badge title="Query results are read-only. Open a table from the schema tree (double-click it) to edit its rows.">read-only result</Badge> : null}
              <span className="grow" />
              {state.explain && (
                <Button size="sm" variant="ghost" icon={<Gauge size={12} />} onClick={() => setRun((r) => ({ ...r, view: "plan" }))}>
                  Plan
                </Button>
              )}
              {current?.columns.length ? (
                <Button size="sm" variant="ghost" icon={<Download size={12} />} onClick={() => setExportSrc({ table: null, schema: null, columns: current.columns.map((c) => c.name), rows: current.rows })} data-testid="db-export">
                  Export
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <EmptyState size="sm" icon={<Table2 size={24} />} title={<>Run the statement under the cursor with <Kbd keys="Mod+Enter" />, everything with <Kbd keys="Mod+Shift+Enter" /></>} />
        )}
      </div>
    );

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row dk-console-bar">
        {state.running && kind === "postgres" ? (
          <Button size="sm" icon={<Square size={11} />} onClick={() => db.cancel(connId)}>
            Cancel
          </Button>
        ) : (
          <Button size="sm" variant="primary" icon={<Play size={13} />} loading={state.running} disabled={!connected} onClick={() => exec(viewRef.current?.state.doc.toString() ?? sql)} data-testid="db-run" title="Run everything (Mod+Shift+Enter)">
            Run
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<PlayCircle size={13} />} disabled={!connected || state.running} onClick={() => exec(currentStatement())} data-testid="db-run-statement" title="Run the statement under the cursor or the selection (Mod+Enter)">
          Run statement
        </Button>
        <Button size="sm" variant="ghost" icon={<Gauge size={13} />} disabled={!connected || state.running} onClick={explain} data-testid="db-explain" title="Explain the statement under the cursor">
          Explain
        </Button>
        <Button size="sm" variant="ghost" icon={<Wand2 size={13} />} onClick={format} data-testid="db-format" title="Format the selection or the whole console">
          Format
        </Button>
        <span className="grow" />
        <Button size="sm" variant="ghost" icon={<History size={13} />} onClick={() => setHistoryOpen(true)} data-testid="db-history">
          History
        </Button>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="db-right" orientation="vertical" sizes={["38%", "62%"]} minSizes={["15%", "20%"]}>
          <div className="fill" style={{ background: "var(--bg-surface)" }}>
            <CodeEditor
              value={sql}
              onChange={onSql}
              language="sql"
              sql={completion}
              viewRef={viewRef}
              onRunAt={(doc, from, to) => exec(from !== to ? doc.slice(from, to) : (statementAt(doc, from)?.text ?? ""))}
              onRunAll={(doc) => exec(doc)}
              flat
              placeholder="SELECT * FROM …   (Mod+Enter runs the statement under the cursor, Mod+Shift+Enter runs everything)"
              ariaLabel="SQL editor"
            />
          </div>
          {resultsPane}
        </Split>
      </div>
      <Drawer open={historyOpen} onOpenChange={setHistoryOpen} title="Query history" width={480}>
        <div className="col" style={{ gap: 8 }}>
          <Input size="sm" icon={<Search size={12} />} value={historyQuery} onChange={(e) => setHistoryQuery(e.target.value)} placeholder="Search history" aria-label="Search history" autoFocus />
          {history.length ? (
            history.map((h, i) => (
              <button
                key={i}
                className="dk-history-item"
                onClick={() => {
                  onSql(h.sql);
                  setHistoryOpen(false);
                }}
                title="Load into the console"
              >
                <span className="mono small dk-history-sql">{h.sql}</span>
                <span className="small muted">
                  {new Date(h.at).toLocaleString()} · {h.error ? <span style={{ color: "var(--danger)" }}>failed</span> : `${h.ms?.toFixed(1)} ms`}
                </span>
              </button>
            ))
          ) : (
            <span className="small muted">{historyQuery ? "No match." : "Statements you run appear here (last 200 per connection)."}</span>
          )}
        </div>
      </Drawer>
      {exportSrc && <ExportDialog connId={connId} source={exportSrc} onClose={() => setExportSrc(null)} />}
    </div>
  );
}
