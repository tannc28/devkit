import { useMemo, useState, type ReactNode } from "react";
import { Plus, Trash2, KeyRound, Copy, Upload, FileUp, Download } from "lucide-react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Badge, Button, Callout, Chips, confirmDialog, Dialog, Drawer, EmptyState, Field, IconButton, Input, JsonViewer, KeyValueEditor, promptDialog, Segmented, Select, Tabs, Textarea, toast, Toggle, type KV } from "../../ds";
import { CodeEditor, type CodeLang } from "../../ds/components/code";
import { errorText, files, http, secrets, type HttpResponseWire, type RtEvent } from "../../lib/ipc";
import { requestToYaml, slug, type ApiRequest, type BodyType, type Environment, type ExtractAction, type FormField, type SetAction } from "./model";
import { useApi } from "./store";
import { flashStatus } from "../../lib/status";
import { importAny, type ImportedCollection } from "./importers";
import { fmtBytes } from "./format";
import { FileInput } from "./FileInput";
import { BodyPreview } from "./BodyPreview";
import { effectiveMime, headerValue, hexDump, mediaType, previewKind, responseBytes, suggestedFileName } from "./binary";

/* ---------------- Request editor tabs ---------------- */

export function RequestEditor({ req, onChange }: { req: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const [tab, setTab] = useState(req.kind === "graphql" ? "query" : "params");
  const count = (rows: KV[]) => rows.filter((r) => r.enabled && r.key).length;
  const tabs = [
    { value: "params", label: "Params", count: count(req.params), content: <KeyValueEditor rows={req.params} onChange={(params) => onChange({ params })} keyPlaceholder="Query param" /> },
    { value: "headers", label: "Headers", count: count(req.headers), content: <KeyValueEditor rows={req.headers} onChange={(headers) => onChange({ headers })} keyPlaceholder="Header" /> },
    { value: "auth", label: "Auth", content: <AuthEditor req={req} onChange={onChange} /> },
    ...(req.kind === "graphql"
      ? [
          { value: "query", label: "Query", content: <CodeEditor value={req.graphql.query} onChange={(query) => onChange({ graphql: { ...req.graphql, query } })} language="graphql" flat ariaLabel="GraphQL query" /> },
          { value: "variables", label: "Variables", content: <CodeEditor value={req.graphql.variables} onChange={(variables) => onChange({ graphql: { ...req.graphql, variables } })} language="json" flat ariaLabel="GraphQL variables" /> },
        ]
      : req.kind === "http"
        ? [{ value: "body", label: "Body", content: <BodyEditor req={req} onChange={onChange} /> }]
        : []),
    { value: "actions", label: "Chaining", count: req.pre.length + req.post.length, content: <ActionsEditor req={req} onChange={onChange} /> },
  ];
  return <Tabs tabs={tabs} value={tabs.some((t) => t.value === tab) ? tab : "params"} onChange={setTab} variant="compact" />;
}

function AuthEditor({ req, onChange }: { req: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const a = req.auth;
  const set = (p: Partial<ApiRequest["auth"]>) => onChange({ auth: { ...a, ...p } });
  return (
    <div className="col" style={{ padding: 14, gap: 14, maxWidth: 640 }}>
      <Segmented
        value={a.type}
        onChange={(type) => set({ type })}
        options={[
          { value: "none", label: "None" },
          { value: "bearer", label: "Bearer" },
          { value: "basic", label: "Basic" },
          { value: "apikey", label: "API key" },
        ]}
        ariaLabel="Auth type"
      />
      {a.type === "bearer" && (
        <Field label="Token" hint="Use {{variable}} to keep the token in an environment or the keychain.">
          <Input mono value={a.token ?? ""} onChange={(e) => set({ token: e.target.value })} placeholder="{{token}}" />
        </Field>
      )}
      {a.type === "basic" && (
        <div className="row" style={{ alignItems: "flex-start" }}>
          <Field label="Username">
            <Input mono value={a.username ?? ""} onChange={(e) => set({ username: e.target.value })} />
          </Field>
          <Field label="Password">
            <Input mono value={a.password ?? ""} onChange={(e) => set({ password: e.target.value })} placeholder="{{password}}" />
          </Field>
        </div>
      )}
      {a.type === "apikey" && (
        <div className="row" style={{ alignItems: "flex-end" }}>
          <Field label="Key">
            <Input mono value={a.key ?? ""} onChange={(e) => set({ key: e.target.value })} placeholder="X-API-Key" />
          </Field>
          <Field label="Value">
            <Input mono value={a.value ?? ""} onChange={(e) => set({ value: e.target.value })} placeholder="{{apiKey}}" />
          </Field>
          <Segmented
            value={a.in ?? "header"}
            onChange={(v) => set({ in: v })}
            options={[
              { value: "header", label: "Header" },
              { value: "query", label: "Query" },
            ]}
          />
        </div>
      )}
    </div>
  );
}

const BODY_LANG: Record<BodyType, CodeLang> = { none: "text", json: "json", text: "text", xml: "xml", urlencoded: "text", form: "text", binary: "text" };
const BODY_LABEL: Record<BodyType, string> = { none: "No body", json: "JSON", text: "TEXT", xml: "XML", urlencoded: "Form URL-encoded", form: "Multipart", binary: "Binary file" };

function BodyEditor({ req, onChange }: { req: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const b = req.body;
  const set = (p: Partial<ApiRequest["body"]>) => onChange({ body: { ...b, ...p } });
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: "8px 10px", borderBottom: "1px solid var(--border-subtle)" }}>
        <Chips
          value={b.type}
          onChange={(type) => set({ type })}
          options={(Object.keys(BODY_LABEL) as BodyType[]).map((v) => ({ value: v, label: BODY_LABEL[v] }))}
          ariaLabel="Body type"
        />
        <span className="grow" />
        {b.type === "json" && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              try {
                set({ text: JSON.stringify(JSON.parse(b.text), null, 2) });
              } catch (e) {
                toast.error("Body is not valid JSON", errorText(e));
              }
            }}
          >
            Format
          </Button>
        )}
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        {b.type === "none" && <EmptyState title="This request has no body" description="Pick a body type above." />}
        {(b.type === "json" || b.type === "text" || b.type === "xml") && <CodeEditor value={b.text} onChange={(text) => set({ text })} language={BODY_LANG[b.type]} flat ariaLabel="Request body" />}
        {b.type === "urlencoded" && <KeyValueEditor rows={b.form} onChange={(form) => set({ form })} keyPlaceholder="Field" />}
        {b.type === "form" && (
          <KeyValueEditor
            rows={b.form}
            onChange={(form) => set({ form })}
            keyPlaceholder="Field"
            valuePlaceholder="Value or file"
            renderValue={(row: FormField, i, setRow) => (
              <span className="row" style={{ gap: 6, width: "100%", minWidth: 0, paddingLeft: 4 }}>
                <Segmented
                  value={row.file ? "file" : "text"}
                  onChange={(v) => setRow({ file: v === "file", value: "" } as Partial<FormField>)}
                  options={[
                    { value: "text", label: "Text" },
                    { value: "file", label: "File" },
                  ]}
                  ariaLabel={`Field ${i + 1} kind`}
                />
                {row.file ? (
                  <FileInput value={row.value} onChange={(value) => setRow({ value })} ariaLabel={`File for field ${i + 1}`} />
                ) : (
                  <input value={row.value} onChange={(e) => setRow({ value: e.target.value })} aria-label={`Value or file ${i + 1}`} style={{ flex: 1, minWidth: 0 }} />
                )}
              </span>
            )}
          />
        )}
        {b.type === "binary" && (
          <div className="col" style={{ padding: 14, gap: 10 }}>
            <Field label="File" hint="Sent as the raw request body, read from disk when you press Send. The collection stores only this path. Without a Content-Type header, one is guessed from the file extension.">
              <FileInput variant="field" value={b.file ?? ""} onChange={(file) => set({ file })} ariaLabel="Body file" />
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}

function ActionsEditor({ req, onChange }: { req: ApiRequest; onChange: (p: Partial<ApiRequest>) => void }) {
  const setPre = (i: number, p: Partial<SetAction>) => onChange({ pre: req.pre.map((a, j) => (i === j ? { ...a, ...p } : a)) });
  const setPost = (i: number, p: Partial<ExtractAction>) => onChange({ post: req.post.map((a, j) => (i === j ? { ...a, ...p } : a)) });
  return (
    <div className="col" style={{ padding: 14, gap: 18 }}>
      <section className="col" style={{ gap: 8 }}>
        <div className="row">
          <span className="dk-label grow">Before sending — set variables</span>
          <Button size="sm" icon={<Plus size={12} />} onClick={() => onChange({ pre: [...req.pre, { variable: "", value: "", enabled: true }] })}>
            Add
          </Button>
        </div>
        {req.pre.length === 0 && <span className="muted small">e.g. set requestId to {"{{uuid}}"} so the body and a header share one value.</span>}
        {req.pre.map((a, i) => (
          <div key={i} className="row">
            <Toggle checked={a.enabled} onChange={(enabled) => setPre(i, { enabled })} />
            <Input mono size="sm" value={a.variable} onChange={(e) => setPre(i, { variable: e.target.value })} placeholder="variable" style={{ width: 180 }} aria-label="Variable" />
            <span className="muted">=</span>
            <Input mono size="sm" value={a.value} onChange={(e) => setPre(i, { value: e.target.value })} placeholder="{{uuid}}" wrapperClassName="grow" aria-label="Value" />
            <IconButton label="Remove" size="sm" onClick={() => onChange({ pre: req.pre.filter((_, j) => j !== i) })}>
              <Trash2 size={12} />
            </IconButton>
          </div>
        ))}
      </section>
      <section className="col" style={{ gap: 8 }}>
        <div className="row">
          <span className="dk-label grow">After the response — extract into the environment</span>
          <Button size="sm" icon={<Plus size={12} />} onClick={() => onChange({ post: [...req.post, { from: "json", path: "", variable: "", enabled: true }] })}>
            Add
          </Button>
        </div>
        {req.post.length === 0 && <span className="muted small">e.g. JSON path data.token → variable token, then use {"{{token}}"} in the next request.</span>}
        {req.post.map((a, i) => (
          <div key={i} className="row">
            <Toggle checked={a.enabled} onChange={(enabled) => setPost(i, { enabled })} />
            <Select
              size="sm"
              width={110}
              value={a.from}
              onChange={(from) => setPost(i, { from })}
              options={[
                { value: "json", label: "JSON path" },
                { value: "header", label: "Header" },
                { value: "status", label: "Status" },
                { value: "regex", label: "Regex" },
              ]}
            />
            {a.from !== "status" && <Input mono size="sm" value={a.path} onChange={(e) => setPost(i, { path: e.target.value })} placeholder={a.from === "json" ? "data.items[0].id" : a.from === "header" ? "X-Request-Id" : '"id":"(\\w+)"'} wrapperClassName="grow" aria-label="Path" />}
            <span className="muted">→</span>
            <Input mono size="sm" value={a.variable} onChange={(e) => setPost(i, { variable: e.target.value })} placeholder="variable" style={{ width: 160 }} aria-label="Target variable" />
            <IconButton label="Remove" size="sm" onClick={() => onChange({ post: req.post.filter((_, j) => j !== i) })}>
              <Trash2 size={12} />
            </IconButton>
          </div>
        ))}
      </section>
    </div>
  );
}

/* ---------------- Response ---------------- */

export function statusTone(s: number) {
  return s >= 500 ? "danger" : s >= 400 ? "warning" : s >= 300 ? "info" : "success";
}
export { fmtBytes };
export const fmtMs = (ms: number) => (ms < 1 ? `${ms.toFixed(2)} ms` : ms < 1000 ? `${ms.toFixed(ms < 10 ? 1 : 0)} ms` : `${(ms / 1000).toFixed(2)} s`);

function langFor(res: HttpResponseWire): CodeLang {
  const ct = res.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
  if (ct.includes("json")) return "json";
  if (ct.includes("html")) return "html";
  if (ct.includes("xml")) return "xml";
  if (ct.includes("javascript")) return "javascript";
  return "text";
}

type BodyMode = "pretty" | "tree" | "raw" | "preview" | "hex";
const MODE_LABEL: Record<BodyMode, string> = { pretty: "Pretty", tree: "Tree", raw: "Raw", preview: "Preview", hex: "Hex" };

export function ResponseView({ res, curl, meta }: { res: HttpResponseWire; curl: string; meta?: ReactNode }) {
  const [tab, setTab] = useState("body");
  const [chosen, setChosen] = useState<BodyMode>();
  const lang = langFor(res);
  const declared = mediaType(headerValue(res.headers, "content-type"));
  const isText = res.body !== null;
  // Bytes are decoded only when something needs them: binary bodies, or text that is really media (SVG).
  const bytes = useMemo(() => (!isText || ["image", "video", "audio", "pdf"].includes(previewKind(declared) ?? "") ? responseBytes(res) : undefined), [res, isText, declared]);
  const mime = bytes ? effectiveMime(declared, bytes) : declared;
  const kind = previewKind(mime);
  const modes: BodyMode[] = isText ? [...(kind ? (["preview"] as const) : []), "pretty", ...(lang === "json" ? (["tree"] as const) : []), "raw"] : [...(kind ? (["preview"] as const) : []), "hex"];
  const fallback: BodyMode = kind && kind !== "html" ? "preview" : isText ? "pretty" : "hex";
  const mode = chosen && modes.includes(chosen) ? chosen : fallback;
  const parsed = useMemo(() => {
    if (lang !== "json" || !res.body) return undefined;
    try {
      return JSON.parse(res.body);
    } catch {
      return undefined;
    }
  }, [res.body, lang]);
  const pretty = parsed !== undefined ? JSON.stringify(parsed, null, 2) : (res.body ?? "");
  const hex = useMemo(() => (mode === "hex" && bytes ? hexDump(bytes) : ""), [mode, bytes]);

  const save = async () => {
    try {
      const path = await saveDialog({ defaultPath: suggestedFileName(res, mime), title: "Save response body" });
      if (!path) return;
      const n = await http.saveBody(path, { text: res.body, base64: res.bodyBase64 });
      toast.success(`Saved ${fmtBytes(n)}`, path);
    } catch (e) {
      toast.error("Save failed", errorText(e));
    }
  };

  const content =
    mode === "preview" && kind ? (
      <BodyPreview kind={kind} mime={mime} bytes={bytes} html={kind === "html" ? (res.body ?? "") : undefined} baseUrl={res.finalUrl} />
    ) : mode === "hex" ? (
      <pre className="mono small dk-selectable" style={{ margin: 0, padding: "8px 12px", overflow: "auto", height: "100%", whiteSpace: "pre" }} aria-label="Response body (hex)" data-testid="hex-view">
        {hex}
      </pre>
    ) : mode === "tree" && parsed !== undefined ? (
      <div style={{ overflow: "auto", height: "100%" }}>
        <JsonViewer value={parsed} />
      </div>
    ) : (
      <CodeEditor value={mode === "raw" ? (res.body ?? "") : pretty} language={mode === "raw" ? "text" : lang} readOnly flat ariaLabel="Response body" />
    );
  const body = (
    <div className="col fill" style={{ gap: 0, height: "100%" }}>
      {res.truncated && (
        <div style={{ padding: "8px 10px 0" }} data-testid="truncated-note">
          <Callout tone="warning">
            Body truncated at {fmtBytes(res.bodySize)}: the client keeps at most 64 MiB of a response, so this view and a saved file hold only the beginning.
          </Callout>
        </div>
      )}
      <div className="grow" style={{ minHeight: 0 }}>
        {content}
      </div>
    </div>
  );
  return (
    <Tabs
      value={tab}
      onChange={setTab}
      variant="compact"
      className="dk-response-tabs"
      actions={
        <>
          {tab === "body" && modes.length > 1 && <Segmented size="sm" value={mode} onChange={setChosen} options={modes.map((m) => ({ value: m, label: MODE_LABEL[m] }))} ariaLabel="Body view" />}
          {tab === "body" && isText && (
            <IconButton label="Copy body" size="sm" onClick={() => navigator.clipboard.writeText(res.body ?? "").then(() => flashStatus("Body copied"))}>
              <Copy size={13} />
            </IconButton>
          )}
          {tab === "body" && (
            <IconButton label="Save body to file" size="sm" onClick={save} data-testid="save-body">
              <Download size={13} />
            </IconButton>
          )}
          {meta}
        </>
      }
      tabs={[
        { value: "body", label: "Body", content: body },
        {
          value: "headers",
          label: "Headers",
          count: res.headers.length,
          content: (
            <table className="mono small" style={{ borderCollapse: "collapse", width: "100%" }}>
              <tbody>
                {res.headers.map(([k, v], i) => (
                  <tr key={i} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td style={{ padding: "5px 12px", color: "var(--syntax-key)", whiteSpace: "nowrap", verticalAlign: "top" }}>{k}</td>
                    <td style={{ padding: "5px 12px", wordBreak: "break-all" }} className="dk-selectable">
                      {v}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ),
        },
        { value: "timeline", label: "Timeline", content: <Timeline res={res} /> },
        { value: "curl", label: "cURL", content: <CodeEditor value={curl} language="text" readOnly flat ariaLabel="cURL command" /> },
      ]}
    />
  );
}

export function Timeline({ res }: { res: HttpResponseWire }) {
  const t = res.timing;
  const phases = [
    { k: "DNS lookup", v: t.dnsMs, c: "var(--info)" },
    { k: "TCP connect", v: t.connectMs, c: "var(--method-patch)" },
    { k: "TLS handshake", v: t.tlsMs, c: "var(--warning)" },
    { k: "Waiting (TTFB)", v: t.ttfbMs, c: "var(--success)" },
    { k: "Download", v: t.downloadMs, c: "var(--accent)" },
  ];
  const total = Math.max(t.totalMs, phases.reduce((a, p) => a + p.v, 0), 0.001);
  let offset = 0;
  return (
    <div className="col" style={{ padding: 16, gap: 10 }} data-testid="timeline">
      {phases.map((p) => {
        const left = (offset / total) * 100;
        offset += p.v;
        return (
          <div key={p.k} className="row" style={{ gap: 12 }}>
            <span style={{ width: 120 }} className="small">
              {p.k}
            </span>
            <div className="grow" style={{ position: "relative", height: 10, background: "var(--bg-sunken)", borderRadius: 4 }}>
              <div style={{ position: "absolute", left: `${left}%`, width: `max(2px, ${(p.v / total) * 100}%)`, top: 0, bottom: 0, background: p.c, borderRadius: 4 }} />
            </div>
            <span className="mono small" style={{ width: 80, textAlign: "right" }}>
              {fmtMs(p.v)}
            </span>
          </div>
        );
      })}
      <div className="row" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 10 }}>
        <span style={{ width: 120 }} className="small">
          <b>Total</b>
        </span>
        <span className="grow" />
        <span className="mono small">{fmtMs(t.totalMs)}</span>
      </div>
      <div className="row small muted" style={{ flexWrap: "wrap", gap: 14 }}>
        <span>{res.httpVersion}</span>
        {res.tlsVersion && <span>{res.tlsVersion}</span>}
        {res.remoteAddr && <span>Remote {res.remoteAddr}</span>}
        <span>
          {fmtBytes(res.bodySize)} on the wire{res.decodedSize !== res.bodySize ? `, ${fmtBytes(res.decodedSize)} decoded` : ""}
        </span>
      </div>
      {res.redirects.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <span className="dk-label">Redirects</span>
          {res.redirects.map((h, i) => (
            <span key={i} className="mono small">
              <Badge tone="info">{h.status}</Badge> {h.url} → {h.location}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- Realtime log ---------------- */

export function RealtimeLog({ log }: { log: (RtEvent & { t: number })[] }) {
  if (!log.length) return <EmptyState title="Not connected" description="Connect to start streaming messages." />;
  return (
    <div className="col" style={{ padding: 8, gap: 4, overflow: "auto", height: "100%" }} data-testid="rt-log">
      {log.map((e, i) => (
        <div key={i} className="row mono small" style={{ alignItems: "flex-start", gap: 8, padding: "4px 6px", borderRadius: 4, background: e.kind === "sent" ? "var(--accent-subtle)" : e.kind === "error" ? "var(--danger-subtle)" : undefined }}>
          <span className="muted" style={{ width: 74, flex: "none" }}>
            {new Date(e.t).toLocaleTimeString()}
          </span>
          <Badge tone={e.kind === "message" ? "success" : e.kind === "sent" ? "accent" : e.kind === "error" ? "danger" : "info"}>{e.kind === "message" ? (e.event ?? "recv") : e.kind}</Badge>
          <span className="grow dk-selectable" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
            {e.kind === "message" || e.kind === "sent" ? e.data : e.kind === "open" ? `HTTP ${e.status} in ${fmtMs(e.elapsedMs)}` : e.kind === "error" ? e.message : e.kind === "close" ? `closed ${e.code ?? ""} ${e.reason}` : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

/* ---------------- Environments drawer ---------------- */

export function EnvDrawer({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { envs, activeEnv, runtime, saveEnv, deleteEnv, setActiveEnv, clearRuntime } = useApi();
  const [editing, setEditing] = useState<Environment | null>(null);
  const [newName, setNewName] = useState("");
  const current = editing ?? envs.find((e) => e.name === activeEnv) ?? null;
  const runtimeVars = Object.entries(runtime[activeEnv ?? "__none__"] ?? {});

  const setSecret = async (v: KV) => {
    const name = current!.secrets[v.key] || `api/${current!.name}/${v.key}`;
    const value = await promptDialog({ title: `Secret value for ${v.key}`, description: `Stored in the OS keychain as "${name}". The environment file keeps only this name.`, secret: true, confirmLabel: "Save to keychain" });
    if (value === null) return;
    try {
      await secrets.set(name, value);
      const next = { ...current!, secrets: { ...current!.secrets, [v.key]: name } };
      setEditing(next);
      toast.success("Saved to keychain", name);
    } catch (e) {
      toast.error("Keychain error", errorText(e));
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} title="Environments" width={560}>
      <div className="col" style={{ gap: 14 }}>
        <Chips
          value={current?.name}
          onChange={(n) => {
            setActiveEnv(n);
            setEditing(null);
          }}
          options={envs.map((e) => ({ value: e.name, label: e.name }))}
          ariaLabel="Environment"
        />
        <div className="row">
          <Input size="sm" placeholder="New environment name" value={newName} onChange={(e) => setNewName(e.target.value)} wrapperClassName="grow" aria-label="New environment name" />
          <Button
            size="sm"
            icon={<Plus size={12} />}
            disabled={!newName.trim()}
            onClick={async () => {
              await saveEnv({ name: newName.trim(), variables: [], secrets: {} });
              setActiveEnv(newName.trim());
              setNewName("");
            }}
          >
            Create
          </Button>
        </div>
        {current && (
          <>
            <KeyValueEditor
              rows={current.variables}
              onChange={(variables) => setEditing({ ...current, variables })}
              keyPlaceholder="Variable"
              renderValue={(row, _i, set) =>
                current.files?.[row.key] ? (
                  <span className="row" style={{ gap: 6, padding: "0 8px", width: "100%" }}>
                    <span className="mono small muted grow">
                      file: {current.files[row.key].path}
                      {current.files[row.key].key ? ` → ${current.files[row.key].key}` : ""}
                    </span>
                  </span>
                ) : current.secrets[row.key] ? (
                  <span className="row" style={{ gap: 6, padding: "0 8px", width: "100%" }}>
                    <KeyRound size={12} className="muted" />
                    <span className="mono small muted grow">keychain: {current.secrets[row.key]}</span>
                    <button className="dk-btn" data-variant="ghost" data-size="sm" onClick={() => setSecret(row)}>
                      Change
                    </button>
                  </span>
                ) : (
                  <span className="row" style={{ gap: 0, width: "100%" }}>
                    <input value={row.value} onChange={(e) => set({ value: e.target.value })} aria-label={`Value of ${row.key}`} />
                    {row.key && (
                      <button className="dk-btn" data-variant="ghost" data-size="sm" title="Move to keychain" onClick={() => setSecret(row)}>
                        <KeyRound size={12} />
                      </button>
                    )}
                  </span>
                )
              }
            />
            <div className="row">
              <Button variant="primary" onClick={() => saveEnv(current).then(() => (setEditing(null), toast.success("Environment saved")))} disabled={!editing}>
                Save
              </Button>
              <Button variant="ghost" onClick={() => setEditing(null)} disabled={!editing}>
                Revert
              </Button>
              <span className="grow" />
              <Button variant="ghost" icon={<Trash2 size={13} />} onClick={async () => (await confirmDialog({ title: `Delete environment ${current.name}?`, description: "The YAML file is removed from the workspace. Keychain entries stay.", danger: true, confirmLabel: "Delete" })) && deleteEnv(current.name)}>
                Delete
              </Button>
            </div>
            <Callout>Secret values never touch the YAML file: it stores only the keychain entry name.</Callout>
          </>
        )}
        <div className="col" style={{ gap: 6 }}>
          <div className="row">
            <span className="dk-label grow">Runtime values (from chaining, this machine only)</span>
            <Button size="sm" variant="ghost" onClick={clearRuntime} disabled={!runtimeVars.length}>
              Clear
            </Button>
          </div>
          {runtimeVars.length === 0 ? (
            <span className="muted small">None yet.</span>
          ) : (
            runtimeVars.map(([k, v]) => (
              <div key={k} className="row mono small">
                <span style={{ color: "var(--syntax-key)", width: 140 }}>{k}</span>
                <span className="grow" style={{ wordBreak: "break-all" }}>
                  {v.length > 120 ? v.slice(0, 120) + "…" : v}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </Drawer>
  );
}

/* ---------------- Import ---------------- */

export function ImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<ImportedCollection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { root, load, saveEnv, open: openReq } = useApi();
  const parse = (t: string) => {
    setText(t);
    try {
      setPreview(t.trim() ? importAny(t) : null);
      setError(null);
    } catch (e) {
      setPreview(null);
      setError(errorText(e));
    }
  };
  const doImport = async () => {
    if (!preview || !root) return;
    if (preview.requests.length === 1 && preview.name === "cURL import") {
      // A new, unsaved request: open it as a kept tab, or the next sidebar click would replace and lose it.
      openReq(preview.requests[0].request, true);
      onOpenChange(false);
      return;
    }
    const base = `collections/${slug(preview.name)}`;
    for (const { folder, request } of preview.requests) {
      const dir = folder ? `${base}/${folder.split("/").map(slug).join("/")}` : base;
      await files.write(root, `${dir}/${slug(request.name)}.yaml`, requestToYaml(request));
    }
    if (preview.variables.length) await saveEnv({ name: preview.name, variables: preview.variables, secrets: {} });
    await load();
    toast.success(`Imported ${preview.requests.length} requests`, base);
    onOpenChange(false);
    setText("");
    setPreview(null);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Import"
      description="Paste a cURL command, a Postman v2.1 collection (JSON) or an OpenAPI 3 document (JSON or YAML)."
      footer={
        <>
          <Button
            icon={<FileUp size={14} />}
            onClick={async () => {
              const p = await openDialog({ filters: [{ name: "Collections", extensions: ["json", "yaml", "yml"] }] });
              if (typeof p === "string") parse(await files.readAny(p));
            }}
          >
            Open file…
          </Button>
          <span className="grow" />
          <Button variant="primary" icon={<Upload size={14} />} disabled={!preview} onClick={doImport}>
            Import {preview ? `${preview.requests.length} request${preview.requests.length === 1 ? "" : "s"}` : ""}
          </Button>
        </>
      }
    >
      <div className="col">
        <Textarea value={text} onChange={(e) => parse(e.target.value)} rows={10} placeholder="curl https://api.example.com/users -H 'Accept: application/json'" aria-label="Import source" />
        {error && <Callout tone="danger">{error}</Callout>}
        {preview && (
          <Callout tone="success">
            <b>{preview.name}</b>: {preview.requests.length} request(s)
            {preview.variables.length ? `, ${preview.variables.length} variable(s) → environment "${preview.name}"` : ""}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

export function SaveDialog({ open, onOpenChange, onSave, collections, name, onName }: { open: boolean; onOpenChange: (v: boolean) => void; onSave: (collection: string) => void; collections: string[]; name: string; onName: (n: string) => void }) {
  const [col, setCol] = useState(collections[0] ?? "default");
  const [custom, setCustom] = useState("");
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Save request"
      footer={
        <Button variant="primary" onClick={() => onSave(custom.trim() || col)}>
          Save
        </Button>
      }
    >
      <div className="col" style={{ gap: 12 }}>
        <Field label="Name">
          <Input value={name} onChange={(e) => onName(e.target.value)} autoFocus />
        </Field>
        <Field label="Collection">
          <Chips value={custom ? undefined : col} onChange={(v) => (setCol(v), setCustom(""))} options={collections.map((c) => ({ value: c, label: c }))} />
        </Field>
        <Field label="…or a new collection">
          <Input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="payments" />
        </Field>
      </div>
    </Dialog>
  );
}

