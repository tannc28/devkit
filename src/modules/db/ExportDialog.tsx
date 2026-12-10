import { useEffect, useState } from "react";
import { Copy, Save } from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Button, Callout, Dialog, Segmented, Spinner } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { db, errorText, files, type DbValue, type RowEdit } from "../../lib/ipc";
import { flashStatus } from "../../lib/status";
import { EXPORT_FORMATS, exportText, type ExportFormat } from "./export";

export interface ExportSource {
  /** Used for the file name and for INSERT statements. */
  table: string | null;
  schema: string | null;
  columns: string[];
  /** Rows shown now (a page or a query result). */
  rows: DbValue[][];
  /** Loads every row (a whole table with its filter); absent for query results. */
  loadAll?: () => Promise<DbValue[][]>;
}

const PREVIEW_LIMIT = 200_000;

/** DataGrip-style "Export data": pick a format and scope, see the output, then save it or copy it. */
export function ExportDialog({ connId, source, onClose }: { connId: string; source: ExportSource; onClose: () => void }) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [scope, setScope] = useState<"shown" | "all">("shown");
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setText(null);
    setError(null);
    (async () => {
      const rows = scope === "all" && source.loadAll ? await source.loadAll() : source.rows;
      if (format !== "sql") return exportText(format, source.columns, rows);
      // INSERT statements come from the backend, so quoting matches the engine exactly.
      const edits: RowEdit[] = rows.map((r) => ({ op: "insert", schema: source.schema, table: source.table ?? "result", key: [], values: r.map((v, i) => [source.columns[i], v] as [string, DbValue]) }));
      if (!edits.length) return "";
      const out = await db.applyEdits(connId, edits, true);
      return out.statements.map((s) => s + ";").join("\n") + "\n";
    })()
      .then((t) => live && setText(t))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [format, scope, source, connId]);

  const ext = EXPORT_FORMATS.find((f) => f.value === format)!.ext;
  const saveFile = async () => {
    if (text === null) return;
    const path = await saveDialog({ defaultPath: `${source.table ?? "result"}.${ext}`, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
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
      title="Export data"
      description={source.table ? `${source.table} · ${source.columns.length} columns` : `Query result · ${source.columns.length} columns`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button icon={<Copy size={13} />} disabled={text === null} onClick={() => text !== null && navigator.clipboard.writeText(text).then(() => flashStatus("Copied to clipboard"))}>
            Copy
          </Button>
          <Button variant="primary" icon={<Save size={13} />} disabled={text === null} onClick={saveFile} data-testid="db-export-save">
            Save to file…
          </Button>
        </>
      }
    >
      <div className="col" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <span data-testid="db-export-format">
            <Segmented size="sm" ariaLabel="Format" value={format} onChange={setFormat} options={EXPORT_FORMATS.map((f) => ({ value: f.value, label: f.label }))} />
          </span>
          {source.loadAll && (
            <Segmented
              size="sm"
              ariaLabel="Rows"
              value={scope}
              onChange={setScope}
              options={[
                { value: "shown", label: `Current page (${source.rows.length})` },
                { value: "all", label: "All rows" },
              ]}
            />
          )}
        </div>
        {error ? (
          <Callout tone="danger">{error}</Callout>
        ) : text === null ? (
          <Spinner />
        ) : (
          <div style={{ height: 300, border: "1px solid var(--border-subtle)", borderRadius: 6 }} data-testid="db-export-preview">
            <CodeEditor value={text.length > PREVIEW_LIMIT ? text.slice(0, PREVIEW_LIMIT) + "\n…" : text} language={format === "sql" ? "sql" : format === "json" ? "json" : "text"} readOnly ariaLabel="Export preview" />
          </div>
        )}
      </div>
    </Dialog>
  );
}
