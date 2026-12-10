import { useEffect, useMemo, useState } from "react";
import { Send, Plus, Save, Import, FolderTree, History, Globe2, Copy, Folder, FileText, Trash2, Plug, Unplug, Square, RefreshCw, Pin } from "lucide-react";
import { Badge, Button, ContextMenu, EmptyState, IconButton, Input, MethodBadge, Select, Spinner, Split, StatusDot, Tabs, Toolbar, Tree, Panel, toast, useRegisterCommands, Kbd, Callout, confirmDialog, type TreeNode } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, http, realtime } from "../../lib/ipc";
import { useSettings } from "../../lib/settings";
import { flashStatus, useModuleStatus } from "../../lib/status";
import { extract, METHODS, paramsFromUrl, urlWithParams, type ApiRequest, type RequestKind } from "./model";
import { render } from "./template";
import { resolveRequest } from "./resolve";
import { tabsToClose } from "./tabs";
import { toCurl, parseCurl } from "./curl";
import { useApi, type TabState } from "./store";
import { EnvDrawer, fmtBytes, fmtMs, ImportDialog, RealtimeLog, RequestEditor, ResponseView, SaveDialog, statusTone } from "./ApiPanels";

const KIND_OPTIONS: { value: RequestKind; label: string; hint: string }[] = [
  { value: "http", label: "HTTP", hint: "REST" },
  { value: "graphql", label: "GQL", hint: "GraphQL" },
  { value: "ws", label: "WS", hint: "WebSocket" },
  { value: "sse", label: "SSE", hint: "Server-sent events" },
];

export default function ApiModule() {
  const s = useApi();
  const [sideTab, setSideTab] = useState("collections");
  const [envOpen, setEnvOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const timeoutMs = useSettings((x) => x.requestTimeoutMs);
  const tab = s.tabs.find((t) => t.request.id === s.activeTab) ?? s.tabs[0];

  useEffect(() => {
    s.load().catch((e) => toast.error("Could not load workspace", errorText(e)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const collections = useMemo(() => [...new Set(Object.keys(s.requests).map((f) => f.split("/")[1]))].filter(Boolean), [s.requests]);

  const send = async (t: TabState | undefined = tab) => {
    if (!t) return;
    const r = t.request;
    if (r.kind === "ws" || r.kind === "sse") return connectRealtime(t);
    const id = r.id;
    try {
      const vars = await s.vars();
      // Pre-request actions set variables first, so later templates can use them.
      for (const a of r.pre.filter((a) => a.enabled && a.variable)) {
        const v = render(a.value, vars).text;
        vars[a.variable] = v;
        s.setRuntime(a.variable, v);
      }
      const { wire, missing } = resolveRequest(r, vars, { timeoutMs });
      if (missing.length) toast(`Unresolved variable${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, { tone: "warning" });
      s.patchTab(id, { sending: true, error: undefined, wire, sentAt: Date.now() });
      const res = await http.send(id, wire);
      s.patchTab(id, { sending: false, response: res });
      const extracted: string[] = [];
      for (const a of r.post.filter((a) => a.enabled && a.variable)) {
        const v = extract(a, res);
        if (v !== undefined) {
          s.setRuntime(a.variable, v);
          extracted.push(a.variable);
        }
      }
      if (extracted.length) flashStatus(`Chained into environment: ${extracted.join(", ")}`);
      s.pushHistory({ at: Date.now(), method: wire.method, url: wire.url, status: res.status, ms: res.timing.totalMs, request: r });
    } catch (e) {
      s.patchTab(id, { sending: false, error: errorText(e), response: undefined });
      s.pushHistory({ at: Date.now(), method: r.method, url: r.url, status: null, ms: null, request: r });
    }
  };

  const connectRealtime = async (t: TabState) => {
    const r = t.request;
    if (t.connected) {
      await realtime.close(r.id);
      s.patchTab(r.id, { connected: false });
      return;
    }
    const vars = await s.vars();
    const { wire } = resolveRequest({ ...r, kind: r.kind === "ws" ? "ws" : "http", body: { type: "none", text: "", form: [] } }, vars);
    s.patchTab(r.id, { log: [], connected: true, error: undefined });
    const push = (e: Parameters<Parameters<typeof realtime.ws>[2]>[0]) => {
      const cur = useApi.getState().tabs.find((x) => x.request.id === r.id);
      useApi.getState().patchTab(r.id, { log: [...(cur?.log ?? []), { ...e, t: Date.now() }].slice(-2000), connected: e.kind === "close" ? false : cur?.connected });
    };
    try {
      if (r.kind === "ws") await realtime.ws(r.id, { url: wire.url, headers: wire.headers }, push);
      else await realtime.sse(r.id, { url: wire.url, headers: wire.headers }, push);
    } catch (e) {
      s.patchTab(r.id, { connected: false, error: errorText(e) });
    }
  };

  const save = async (collection?: string) => {
    if (!tab) return;
    if (!tab.request.file && !collection) return setSaveOpen(true);
    try {
      const f = await s.save(tab.request.id, collection);
      flashStatus(`Saved ${f}`);
      setSaveOpen(false);
    } catch (e) {
      toast.error("Save failed", errorText(e));
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.defaultPrevented) return;
      if (!document.querySelector('[data-module-view="api"]')?.checkVisibility?.()) return;
      if (e.key === "Enter") {
        e.preventDefault();
        send();
      } else if (e.key.toLowerCase() === "s") {
        e.preventDefault();
        save();
      } else if (e.key.toLowerCase() === "t" && !e.shiftKey) {
        e.preventDefault();
        s.newTab();
      } else if (e.key.toLowerCase() === "w") {
        e.preventDefault();
        if (tab) s.closeTab(tab.request.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useRegisterCommands(
    "api",
    [
      { id: "api-new", title: "New request", group: "API client", icon: <Plus size={15} />, shortcut: "Mod+T", run: () => s.newTab() },
      { id: "api-send", title: "Send request", group: "API client", icon: <Send size={15} />, shortcut: "Mod+Enter", run: () => send() },
      { id: "api-save", title: "Save request", group: "API client", icon: <Save size={15} />, shortcut: "Mod+S", run: () => save() },
      { id: "api-import", title: "Import cURL / Postman / OpenAPI", group: "API client", icon: <Import size={15} />, run: () => setImportOpen(true) },
      { id: "api-env", title: "Manage environments", group: "API client", icon: <Globe2 size={15} />, run: () => setEnvOpen(true) },
      { id: "api-copy-curl", title: "Copy request as cURL", group: "API client", icon: <Copy size={15} />, run: () => copyCurl() },
      ...s.envs.map((e) => ({ id: `api-env-${e.name}`, title: `Use environment: ${e.name}`, group: "API client", icon: <Globe2 size={15} />, run: () => s.setActiveEnv(e.name) })),
    ],
    [s.envs, tab?.request.id],
  );

  const copyCurl = async () => {
    if (!tab) return;
    try {
      const { wire } = resolveRequest(tab.request, await s.vars(), { timeoutMs });
      await navigator.clipboard.writeText(toCurl(wire));
      flashStatus("Copied as cURL");
    } catch (e) {
      toast.error("Cannot build request", errorText(e));
    }
  };

  /* ---------- sidebar tree ---------- */
  const tree = useMemo<TreeNode[]>(() => {
    const root: TreeNode[] = [];
    const dirs = new Map<string, TreeNode>();
    const dirNode = (path: string): TreeNode[] => {
      if (!path) return root;
      if (dirs.has(path)) return dirs.get(path)!.children!;
      const parent = dirNode(path.split("/").slice(0, -1).join("/"));
      const n: TreeNode = { id: `dir:${path}`, label: path.split("/").pop(), icon: <Folder size={13} />, children: [] };
      dirs.set(path, n);
      parent.push(n);
      return n.children!;
    };
    for (const [file, r] of Object.entries(s.requests).sort()) {
      const rel = file.replace(/^collections\//, "");
      const dir = rel.split("/").slice(0, -1).join("/");
      dirNode(dir).push({ id: file, label: r.name, icon: r.kind === "http" ? <MethodBadge method={r.method} /> : <Badge>{r.kind === "graphql" ? "GQL" : r.kind.toUpperCase()}</Badge>, data: r });
    }
    return root;
  }, [s.requests]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  useEffect(() => setExpanded((e) => new Set([...e, ...collections.map((c) => `dir:${c}`)])), [collections.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const req = tab?.request;
  const res = tab?.response;
  useModuleStatus(
    "api",
    () => ({
      left: (
        <>
          <StatusDot tone={s.activeEnv ? "success" : "neutral"} /> {s.activeEnv ? `Environment: ${s.activeEnv}` : "No environment"}
        </>
      ),
      right: res && !tab?.sending ? [`${res.status} ${res.statusText}`, fmtMs(res.timing.totalMs), fmtBytes(res.decodedSize)] : [],
    }),
    [s.activeEnv, res, tab?.sending],
  );
  const update = (p: Partial<ApiRequest>) => req && s.update(req.id, p);

  const sidebar = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <div className="grow" style={{ minHeight: 0 }}>
          <Tabs
            value={sideTab}
            onChange={setSideTab}
            variant="header"
            actions={
              <>
                <IconButton label="Import" size="sm" onClick={() => setImportOpen(true)}>
                  <Import size={13} />
                </IconButton>
                <IconButton label="Reload workspace" size="sm" onClick={() => s.load()}>
                  <RefreshCw size={13} />
                </IconButton>
              </>
            }
            tabs={[
              {
                value: "collections",
                label: "Collections",
                content: tree.length ? (
                  <div style={{ padding: 6 }}>
                    <Tree
                      nodes={tree}
                      expanded={expanded}
                      onExpandedChange={setExpanded}
                      onSelect={(n) => n.data && s.open(n.data as ApiRequest)}
                      onActivate={(n) => n.data && s.open(n.data as ApiRequest, true)}
                      ariaLabel="Collections"
                      renderContextMenu={(n, row) =>
                        n.data ? (
                          <ContextMenu
                            items={[
                              { label: "Open in a new tab", icon: <FileText size={13} />, onSelect: () => s.open(n.data as ApiRequest, true) },
                              { label: "Duplicate", icon: <Copy size={13} />, onSelect: () => s.newTab({ ...(n.data as ApiRequest), name: (n.data as ApiRequest).name + " copy", file: undefined }) },
                              { separator: true, label: "" },
                              { label: "Delete file", danger: true, icon: <Trash2 size={13} />, onSelect: async () => (await confirmDialog({ title: `Delete ${n.id}?`, danger: true, confirmLabel: "Delete" })) && s.deleteFile(n.id) },
                            ]}
                          >
                            {row}
                          </ContextMenu>
                        ) : (
                          row
                        )
                      }
                    />
                  </div>
                ) : (
                  <EmptyState icon={<FolderTree size={20} />} title="No collections" description={<>Save a request with <Kbd keys="Mod+S" /> or import one.</>} action={<Button size="sm" onClick={() => setImportOpen(true)}>Import…</Button>} />
                ),
              },
              {
                value: "history",
                label: "History",
                count: s.history.length,
                content: s.history.length ? (
                  <div className="col" style={{ padding: 6, gap: 2 }}>
                    {s.history.map((h, i) => (
                      <button key={i} className="dk-tree-row" style={{ border: 0, background: "transparent", textAlign: "left", width: "100%" }} onClick={() => s.open({ ...h.request, file: undefined })} onDoubleClick={() => { const cur = useApi.getState().tabs.find((t) => t.request.id === useApi.getState().activeTab); if (cur?.preview) s.pin(cur.request.id); }}>
                        <MethodBadge method={h.method} />
                        <span className="dk-tree-label mono small">{h.url.replace(/^https?:\/\//, "")}</span>
                        <span className="dk-tree-meta">{h.status ? <Badge tone={statusTone(h.status)}>{h.status}</Badge> : <Badge tone="danger">ERR</Badge>}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <EmptyState icon={<History size={20} />} title="No history" description="Sent requests show up here." />
                ),
              },
            ]}
          />
        </div>
      </div>
    </Panel>
  );

  // The request bar spans the whole workbench (request editor + response), like Postman's.
  const requestBar = req && (
    <div className="col" style={{ gap: 0, borderBottom: "1px solid var(--border-subtle)", flex: "none", paddingBottom: req.url.includes("{{") ? 2 : 6 }}>
      <div className="row" style={{ padding: "6px 10px 2px", gap: 6 }}>
        <div className="dk-reqbar">
          <Select variant="ghost" value={req.kind} onChange={(kind) => update({ kind, method: kind === "graphql" ? "POST" : req.method })} options={KIND_OPTIONS} width={68} size="sm" ariaLabel="Request kind" />
          {(req.kind === "http" || req.kind === "graphql") && <Select variant="ghost" value={req.method} onChange={(method) => update({ method })} options={METHODS.map((m) => ({ value: m, label: <MethodBadge method={m} />, text: m }))} width={80} size="sm" ariaLabel="Method" />}
          <Input
            mono
            value={req.url}
            placeholder={req.kind === "ws" ? "wss://echo.example/ws" : "https://api.example.com/v1/users or paste a cURL command"}
            aria-label="URL"
            onChange={(e) => update({ url: e.target.value, params: paramsFromUrl(e.target.value) })}
            onPaste={(e) => {
              const t = e.clipboardData.getData("text");
              if (t.trim().startsWith("curl ")) {
                e.preventDefault();
                try {
                  const parsed = parseCurl(t);
                  update({ ...parsed, id: req.id, file: req.file, name: req.file ? req.name : parsed.name });
                  flashStatus("Imported cURL command");
                } catch (err) {
                  toast.error("Could not parse cURL", errorText(err));
                }
              }
            }}
            onKeyDown={(e) => e.key === "Enter" && send()}
          />
          {req.kind === "ws" || req.kind === "sse" ? (
            <Button variant={tab.connected ? "danger" : "primary"} icon={tab.connected ? <Unplug size={14} /> : <Plug size={14} />} onClick={() => send()}>
              {tab.connected ? "Disconnect" : "Connect"}
            </Button>
          ) : tab.sending ? (
            <Button icon={<Square size={12} />} onClick={() => http.cancel(req.id)}>
              Cancel
            </Button>
          ) : (
            <Button variant="primary" icon={<Send size={14} />} onClick={() => send()} data-testid="send">
              Send
            </Button>
          )}
        </div>
        <IconButton label="Save" shortcut="Mod+S" onClick={() => save()}>
          <Save size={15} />
        </IconButton>
        <IconButton label="Copy as cURL" onClick={copyCurl}>
          <Copy size={15} />
        </IconButton>
        <Select
          variant="ghost"
          size="sm"
          value={s.activeEnv ?? NO_ENV}
          onChange={(n) => s.setActiveEnv(n === NO_ENV ? null : n)}
          options={[{ value: NO_ENV, label: "No environment", text: "No environment", icon: <Globe2 size={12} className="muted" /> }, ...s.envs.map((e) => ({ value: e.name, label: e.name, icon: <Globe2 size={12} /> }))]}
          placeholder="No environment"
          searchable
          searchPlaceholder="Find environment…"
          ariaLabel="Environment"
          footer={
            <Button size="sm" variant="ghost" icon={<Globe2 size={12} />} onClick={() => setEnvOpen(true)}>
              Manage environments…
            </Button>
          }
        />
      </div>
      <ResolvedUrl req={req} />
    </div>
  );
  const requestPane = req && (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <div className="grow" style={{ minHeight: 0 }}>
        <RequestEditor key={req.id} req={req} onChange={(p) => update(p.params ? { ...p, url: urlWithParams(req.url, p.params) } : p)} />
      </div>
    </div>
  );

  const responsePane = tab && (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }} data-testid="response-pane">
      {req && (req.kind === "ws" || req.kind === "sse") ? (
        <>
          <div className="row" style={{ padding: "0 12px", borderBottom: "1px solid var(--border-subtle)", minHeight: 35 }}>
            <Badge tone={tab.connected ? "success" : "neutral"}>{tab.connected ? "CONNECTED" : "IDLE"}</Badge>
            <span className="small muted">{tab.log.filter((l) => l.kind === "message").length} received</span>
            <span className="grow" />
            <Button size="sm" variant="ghost" onClick={() => s.patchTab(req.id, { log: [] })}>
              Clear
            </Button>
          </div>
          {tab.error && <Callout tone="danger">{tab.error}</Callout>}
          <div className="grow" style={{ minHeight: 0 }}>
            <RealtimeLog log={tab.log} />
          </div>
          {req.kind === "ws" && <WsComposer id={req.id} disabled={!tab.connected} />}
        </>
      ) : tab.sending ? (
        <EmptyState icon={<Spinner size="lg" />} title="Sending…" description={tab.wire?.url} />
      ) : tab.error ? (
        <div style={{ padding: 16 }}>
          <Callout tone="danger">
            <b>Request failed</b>
            <div className="mono small dk-selectable" style={{ marginTop: 4 }}>
              {tab.error}
            </div>
          </Callout>
        </div>
      ) : tab.response ? (
        <div className="grow" style={{ minHeight: 0 }}>
        <ResponseView
          res={tab.response}
          curl={tab.wire ? toCurl(tab.wire) : ""}
          meta={
            <span className="dk-pills" data-testid="response-meta" title={`${tab.response.status} ${tab.response.statusText} · ${fmtMs(tab.response.timing.totalMs)} · ${fmtBytes(tab.response.decodedSize)} · ${tab.response.httpVersion}`}>
              <Badge tone={statusTone(tab.response.status)}>
                {tab.response.status} {tab.response.statusText}
              </Badge>
              <span>{fmtMs(tab.response.timing.totalMs)}</span>
              <span className="dk-pill-sep">·</span>
              <span>{fmtBytes(tab.response.decodedSize)}</span>
              <span className="dk-pill-sep dk-pill-optional">·</span>
              <span className="dk-pill-optional">{tab.response.httpVersion}</span>
              {tab.response.truncated && <Badge tone="warning">TRUNCATED</Badge>}
            </span>
          }
        />
        </div>
      ) : (
        <EmptyState size="sm" icon={<Send size={24} />} title={<>Send with <Kbd keys="Mod+Enter" /></>} />
      )}
    </div>
  );

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <Toolbar>
        <div className="grow" style={{ minWidth: 0 }}>
          <Tabs
            value={tab?.request.id ?? ""}
            onChange={(v) => s.activate(v)}
            onClose={(v) => s.closeTab(v)}
            tabs={s.tabs.map((t) => ({
              value: t.request.id,
              label: (
                <ContextMenu
                  items={[
                    ...(t.preview ? [{ label: "Keep open", icon: <Pin size={13} />, onSelect: () => s.pin(t.request.id) }] : []),
                    { label: "Close", shortcut: "Mod+W", onSelect: () => s.closeTab(t.request.id) },
                    { label: "Close others", onSelect: () => s.closeTabs(tabsToClose(s.tabs, t.request.id, "others").map((x) => x.request.id)) },
                    { label: "Close to the right", onSelect: () => s.closeTabs(tabsToClose(s.tabs, t.request.id, "right").map((x) => x.request.id)) },
                    { label: "Close saved", onSelect: () => s.closeTabs(tabsToClose(s.tabs, t.request.id, "saved").map((x) => x.request.id)) },
                  ]}
                >
                  <span className="row" style={{ gap: 6 }} data-preview={t.preview || undefined} title={t.preview ? "Preview: the next request you click replaces it. Edit it or double-click to keep it open." : undefined} onDoubleClick={() => t.preview && s.pin(t.request.id)}>
                    {t.request.kind === "http" ? <MethodBadge method={t.request.method} /> : <Badge>{t.request.kind === "graphql" ? "GQL" : t.request.kind.toUpperCase()}</Badge>}
                    <span style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", fontStyle: t.preview ? "italic" : undefined }}>{t.request.name}</span>
                    {t.dirty && <span style={{ width: 6, height: 6, borderRadius: 3, background: "var(--warning)" }} aria-label="unsaved" />}
                  </span>
                </ContextMenu>
              ),
              closable: true,
            }))}
          />
        </div>
        <IconButton label="New request" shortcut="Mod+T" onClick={() => s.newTab()}>
          <Plus size={15} />
        </IconButton>
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="api-main" sizes={["19%", "81%"]} minSizes={["12%", "50%"]}>
          {sidebar}
          {req ? (
            <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
              {requestBar}
              <div className="grow" style={{ minHeight: 0 }}>
                <Split id="api-work" sizes={["45%", "55%"]} minSizes={["25%", "25%"]}>
                  {requestPane}
                  {responsePane ?? <span />}
                </Split>
              </div>
            </div>
          ) : (
            <EmptyState title="No request open" />
          )}
        </Split>
      </div>
      <EnvDrawer open={envOpen} onOpenChange={setEnvOpen} />
      <ImportDialog open={importOpen} onOpenChange={setImportOpen} />
      {req && <SaveDialog open={saveOpen} onOpenChange={setSaveOpen} onSave={(c) => save(c)} collections={collections.length ? collections : ["default"]} name={req.name} onName={(name) => update({ name })} />}
    </div>
  );
}

function WsComposer({ id, disabled }: { id: string; disabled: boolean }) {
  const [text, setText] = useState('{"type":"ping"}');
  const sendMsg = () => realtime.wsSend(id, text).catch((e) => toast.error("Send failed", errorText(e)));
  return (
    <div className="col" style={{ borderTop: "1px solid var(--border-subtle)", padding: 8, gap: 6, height: 140 }}>
      <div className="grow" style={{ minHeight: 0 }}>
        <CodeEditor value={text} onChange={setText} language="json" lineNumbers={false} onRun={sendMsg} ariaLabel="WebSocket message" />
      </div>
      <div className="row">
        <span className="small muted grow">
          <Kbd keys="Mod+Enter" /> to send
        </span>
        <Button size="sm" variant="primary" icon={<Send size={12} />} disabled={disabled} onClick={sendMsg}>
          Send message
        </Button>
      </div>
    </div>
  );
}


/** Select value for "No environment"; variables then come from runtime values and built-ins only. */
const NO_ENV = "\u0000none";

/**
 * The URL exactly as it will be sent, with the environment it comes from. Values from the keychain or
 * from token files are masked, so a secret never appears on screen; unresolved variables are flagged.
 */
function ResolvedUrl({ req }: { req: ApiRequest }) {
  const { envs, activeEnv, runtime } = useApi();
  const [resolved, setResolved] = useState<{ url: string; missing: string[] } | null>(null);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      const vars = await useApi.getState().vars();
      const env = envs.find((e) => e.name === activeEnv);
      for (const k of [...Object.keys(env?.secrets ?? {}), ...Object.keys(env?.files ?? {})]) if (k in vars) vars[k] = "••••";
      try {
        const { wire, missing } = resolveRequest({ ...req, kind: req.kind === "ws" ? "ws" : "http", body: { type: "none", text: "", form: [] }, pre: [] }, vars);
        if (alive) setResolved({ url: wire.url, missing });
      } catch {
        if (alive) setResolved(null);
      }
    }, 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [req.url, req.params, req.auth, req.kind, envs, activeEnv, runtime]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!req.url.includes("{{") || !resolved) return null;
  const bad = resolved.missing.length > 0;
  const text = bad ? `${resolved.url}   (missing ${resolved.missing.join(", ")})` : resolved.url;
  return (
    <div className="mono dk-selectable" style={{ height: 20, lineHeight: "20px", padding: "0 12px", fontSize: "var(--text-xs)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: bad ? "var(--danger)" : "var(--text-muted)", flex: "none" }} title={text} data-testid="resolved-url">
      → {text}
    </div>
  );
}
