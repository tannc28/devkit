import { useEffect, useMemo, useRef, useState } from "react";
import { RadioTower, Plug, Plus, Pencil, Pause, Play, Trash2, X, Send, Search, ShieldCheck, Unplug, FolderOpen, ChevronDown, ChevronUp, ChevronRight, Copy, FolderTree, Filter } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Badge, Button, Callout, DataGrid, Dialog, EmptyState, Field, IconButton, Input, JsonViewer, Panel, PanelHeader, Segmented, Select, Split, StatusDot, Toolbar, toast, Toggle, Tooltip, useRegisterCommands, type GridColumn } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, mqtt, secrets, uid, type MqttConfigWire, type MqttEvent } from "../../lib/ipc";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { persisted } from "../../lib/settings";
import { flashStatus, useModuleStatus } from "../../lib/status";
import { appendCapped, buildTopicTree, clock, filterError, formatBytes, formatPayload, inSubtree, messageQuery, nextSubColor, preview, topicMatches, visibleTopicRows, type PayloadFormat, type Received, type TopicNode } from "./mqtt";

interface SavedMqtt {
  id: string;
  name: string;
  config: MqttConfigWire;
  fromFile?: boolean;
}
interface Sub {
  filter: string;
  qos: number;
  granted?: number;
  color: string;
}
/** What the message list is narrowed to: one subscription (MQTTX) or one topic-tree node and its subtree. */
type Scope = { kind: "sub"; filter: string } | { kind: "node"; path: string } | null;
type Status = { state: "off" } | { state: "connecting" } | { state: "on"; route: string; clientId: string; readOnly: boolean } | { state: "retrying"; route: string; clientId: string; readOnly: boolean; error: string };

const store = persisted<SavedMqtt[]>("devkit.mqtt.connections", []);
/** Messages kept in memory; older ones drop off the end. */
const KEEP = 10_000;
const COLUMNS: GridColumn[] = [
  { name: "time", width: 104 },
  { name: "topic", width: 260 },
  { name: "qos", width: 52 },
  { name: "retained", width: 76 },
  { name: "size", width: 78 },
  { name: "payload", width: 320 },
];
const fresh = (): SavedMqtt => ({ id: uid(), name: "Local broker", config: { host: "127.0.0.1", port: 1883 } });

export default function MqttModule() {
  const [conns, setConns] = useState<SavedMqtt[]>(store.load);
  useEffect(() => {
    loadWorkspaceConnections<MqttConfigWire>("mqtt").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  useEffect(() => {
    if (!activeId && conns.length) setActiveId(conns[0].id);
  }, [conns, activeId]);
  const [editing, setEditing] = useState<SavedMqtt | null>(null);
  const [status, setStatus] = useState<Status>({ state: "off" });
  const [subs, setSubs] = useState<Sub[]>([]);
  const [msgs, setMsgs] = useState<Received[]>([]);
  const [held, setHeld] = useState(0);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState<number | null>(null);
  const [scope, setScope] = useState<Scope>(null);
  const [format, setFormat] = useState<PayloadFormat>("auto");
  const [liveId, setLiveId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const seq = useRef(0);
  const total = useRef(0);
  const pausedRef = useRef(false);
  const heldRef = useRef<Received[]>([]);
  const connIdRef = useRef<string | null>(null);
  const generation = useRef(0);
  /** The connection whose messages the list holds. */
  const listOf = useRef<string | null>(null);

  const active = conns.find((c) => c.id === activeId) ?? null;
  const connId = connIdRef.current;
  const live = status.state === "on" || status.state === "retrying";

  const onEvent = (e: MqttEvent) => {
    if (e.kind === "messages") {
      const items = e.items.map((m) => ({ ...m, seq: ++seq.current }));
      total.current += items.length;
      if (pausedRef.current) {
        heldRef.current = appendCapped(heldRef.current, items, KEEP);
        setHeld(heldRef.current.length);
      } else setMsgs((cur) => appendCapped(cur, items, KEEP));
    } else if (e.kind === "error") {
      setStatus((s) => (s.state === "on" || s.state === "retrying" ? { ...s, state: "retrying", error: e.message } : s));
    } else {
      setStatus((s) => (s.state === "retrying" ? { state: "on", route: s.route, clientId: s.clientId, readOnly: s.readOnly } : s));
    }
  };

  const disconnect = async () => {
    const id = connIdRef.current;
    connIdRef.current = null;
    generation.current++; // late events from the closed connection are dropped
    setStatus({ state: "off" });
    setLiveId(null);
    setSubs([]);
    setScope(null);
    if (id) await mqtt.disconnect(id).catch(() => {});
  };

  const connect = async (c: SavedMqtt) => {
    await disconnect();
    // Reconnecting keeps the list; another broker starts from an empty one.
    if (listOf.current !== c.id) clear();
    listOf.current = c.id;
    setActiveId(c.id);
    setStatus({ state: "connecting" });
    const id = `mqtt-${c.id}`;
    const gen = generation.current;
    try {
      const info = await mqtt.connect(id, c.config, (e) => gen === generation.current && onEvent(e));
      connIdRef.current = id;
      setLiveId(c.id);
      setStatus({ state: "on", ...info });
    } catch (e) {
      setStatus({ state: "off" });
      toast.error(`Cannot connect to ${c.name}`, errorText(e));
    }
  };
  useEffect(() => () => void (connIdRef.current && mqtt.disconnect(connIdRef.current)), []);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);

  const subscribe = async (filter: string, qos: number) => {
    if (!connId) return;
    try {
      const granted = await mqtt.subscribe(connId, filter, qos);
      setSubs((s) => {
        const old = s.find((x) => x.filter === filter);
        return [...s.filter((x) => x.filter !== filter), { filter, qos, granted, color: old?.color ?? nextSubColor(s.map((x) => x.color)) }];
      });
    } catch (e) {
      toast.error(`Cannot subscribe to ${filter}`, errorText(e));
    }
  };
  const unsubscribe = async (filter: string) => {
    if (connId) await mqtt.unsubscribe(connId, filter).catch((e) => toast.error("Unsubscribe failed", errorText(e)));
    setSubs((s) => s.filter((x) => x.filter !== filter));
    setScope((sc) => (sc?.kind === "sub" && sc.filter === filter ? null : sc));
  };

  const setPause = (p: boolean) => {
    pausedRef.current = p;
    setPaused(p);
    if (!p && heldRef.current.length) {
      const h = heldRef.current;
      heldRef.current = [];
      setHeld(0);
      setMsgs((cur) => appendCapped(cur, h, KEEP));
    }
  };
  const clear = () => {
    heldRef.current = [];
    setHeld(0);
    setMsgs([]);
    setSel(null);
    setScope(null);
    total.current = 0;
  };

  useRegisterCommands(
    "mqtt",
    [
      { id: "mqtt-new", title: "New MQTT connection", group: "MQTT", icon: <Plus size={15} />, run: () => setEditing(fresh()) },
      ...(live
        ? [
            { id: "mqtt-pause", title: paused ? "MQTT: resume message stream" : "MQTT: pause message stream", group: "MQTT", icon: paused ? <Play size={15} /> : <Pause size={15} />, run: () => setPause(!paused) },
            { id: "mqtt-clear", title: "MQTT: clear messages", group: "MQTT", icon: <Trash2 size={15} />, run: clear },
            { id: "mqtt-disconnect", title: "MQTT: disconnect", group: "MQTT", icon: <Unplug size={15} />, run: disconnect },
          ]
        : []),
      ...conns.map((c) => ({ id: `mqtt-c-${c.id}`, title: `Connect: ${c.name}`, group: "MQTT", icon: <RadioTower size={15} />, run: () => connect(c) })),
    ],
    [conns, live, paused],
  );

  const matches = useMemo(() => messageQuery(query), [query]);
  const inScope = useMemo(() => (!scope ? () => true : scope.kind === "sub" ? (t: string) => topicMatches(scope.filter, t) : (t: string) => inSubtree(scope.path, t)), [scope]);
  const shown = useMemo(() => msgs.filter((m) => inScope(m.topic) && matches(m)).reverse(), [msgs, matches, inScope]); // newest first
  const tree = useMemo(() => buildTopicTree(msgs), [msgs]);
  const rows = useMemo(() => shown.map((m) => [clock(m.atMs), m.topic, m.qos, m.retain ? "yes" : "", formatBytes(m.size), preview(m)]), [shown]);
  const selectedRow = sel === null ? undefined : shown.findIndex((m) => m.seq === sel);
  const selected = selectedRow !== undefined && selectedRow >= 0 ? shown[selectedRow] : undefined;
  const shownPayload = useMemo(() => (selected ? formatPayload(selected, format) : undefined), [selected, format]);
  const counts = useMemo(() => subs.map((s) => msgs.reduce((n, m) => n + (topicMatches(s.filter, m.topic) ? 1 : 0), 0)), [subs, msgs]);
  const rate = useMemo(() => msgs.reduce((n, m) => n + (m.atMs > now - 5000 ? 1 : 0), 0) / 5, [msgs, now]);
  const readOnly = (status.state === "on" || status.state === "retrying") && status.readOnly;
  const liveConn = conns.find((c) => c.id === liveId);
  useModuleStatus(
    "mqtt",
    () => ({
      left: liveConn ? (
        <>
          <StatusDot tone={status.state === "retrying" ? "warning" : "success"} /> {liveConn.name}
          {status.state === "retrying" ? " (reconnecting)" : ""}
        </>
      ) : status.state === "connecting" ? (
        "Connecting…"
      ) : (
        <>
          <StatusDot /> Not connected
        </>
      ),
      right: live ? [<span data-testid="mqtt-count">{`${shown.length.toLocaleString()} shown · ${total.current.toLocaleString()} received · ${rate.toFixed(1)}/s`}</span>] : [],
    }),
    [liveConn?.name, status.state, live, shown.length, msgs.length, rate],
  );

  const left = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <PanelHeader title={live ? `Subscriptions (${subs.length})` : "Subscriptions"} />
        <div className="row" style={{ padding: 8, gap: 4, borderBottom: "1px solid var(--border-subtle)" }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <Select value={activeId ?? undefined} onChange={setActiveId} options={conns.map((c) => ({ value: c.id, label: c.name, hint: c.config.host }))} placeholder="Broker…" width="100%" ariaLabel="MQTT connection" />
          </div>
          <IconButton label="Edit connection" disabled={!active} onClick={() => active && setEditing(structuredClone(active))}>
            <Pencil size={13} />
          </IconButton>
          <IconButton label="New connection" onClick={() => setEditing(fresh())}>
            <Plus size={14} />
          </IconButton>
          {/* One button: the selected broker is either the live one (disconnect) or not (connect, which switches). */}
          {active &&
            (live && liveId === active.id ? (
              <Button icon={<Unplug size={14} />} onClick={disconnect} data-testid="mqtt-disconnect">
                Disconnect
              </Button>
            ) : (
              <Button variant="primary" icon={<Plug size={14} />} loading={status.state === "connecting"} onClick={() => connect(active)} data-testid="mqtt-connect">
                Connect
              </Button>
            ))}
        </div>
        {live ? (
          <>
            <SubscribeBar onSubscribe={subscribe} />
            <div className="grow" style={{ minHeight: 0 }}>
              <Split id="mqtt-left" orientation="vertical" sizes={["24%", "76%"]} minSizes={["12%", "25%"]}>
                <div style={{ overflow: "auto", height: "100%", padding: 4 }} data-testid="mqtt-subs">
                  {subs.map((s, i) => {
                    const on = scope?.kind === "sub" && scope.filter === s.filter;
                    return (
                      <div
                        key={s.filter}
                        className="dk-tree-row"
                        role="button"
                        tabIndex={0}
                        aria-pressed={on}
                        aria-selected={on}
                        title={on ? "Showing only this subscription. Click to show all." : "Show only messages of this subscription"}
                        style={{ paddingLeft: 8 }}
                        onClick={() => setScope(on ? null : { kind: "sub", filter: s.filter })}
                        onKeyDown={(e) => e.key === "Enter" && setScope(on ? null : { kind: "sub", filter: s.filter })}
                      >
                        <span className="dk-dot" style={{ background: s.color }} aria-hidden />
                        <span className="dk-tree-label mono small" title={s.filter}>
                          {s.filter}
                        </span>
                        <span className="dk-tree-meta row" style={{ gap: 6 }}>
                          <Tooltip content={`Requested QoS ${s.qos}, broker granted QoS ${s.granted}`}>
                            <span>q{s.granted}</span>
                          </Tooltip>
                          <span className="dk-tree-count" title="Messages in the list">
                            {counts[i].toLocaleString()}
                          </span>
                        </span>
                        <IconButton
                          label={`Unsubscribe ${s.filter}`}
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            unsubscribe(s.filter);
                          }}
                        >
                          <X size={12} />
                        </IconButton>
                      </div>
                    );
                  })}
                  {subs.length === 0 && <EmptyState size="sm" title="No subscriptions" description="Subscribe to # to see everything the account may read." />}
                </div>
                <TopicTree root={tree} scopePath={scope?.kind === "node" ? scope.path : null} onPick={(path) => setScope(path ? { kind: "node", path } : null)} />
              </Split>
            </div>
          </>
        ) : (
          <div className="grow">
            <EmptyState icon={<RadioTower size={20} />} title={status.state === "connecting" ? "Connecting…" : "Not connected"} />
          </div>
        )}
      </div>
    </Panel>
  );

  const right = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {status.state === "on" && <Badge tone="success">Connected</Badge>}
        {status.state === "retrying" && (
          <Tooltip content={status.error}>
            <span>
              <Badge tone="warning">Reconnecting</Badge>
            </span>
          </Tooltip>
        )}
        {(status.state === "on" || status.state === "retrying") && (
          <>
            {status.readOnly && (
              <Badge tone="info">
                <ShieldCheck size={11} /> read-only
              </Badge>
            )}
            <span className="small muted mono" data-testid="mqtt-route" title={`client id ${status.clientId}`}>
              {status.route}
            </span>
          </>
        )}
        {status.state === "off" && <span className="muted">Not connected</span>}
        {status.state === "connecting" && <span className="muted">Connecting…</span>}
        <span className="grow" />
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {!live ? (
          <EmptyState icon={<RadioTower size={20} />} title="Connect to a broker" description="Pick a connection on the left, or add one with +." />
        ) : (
          <div className="col fill" style={{ gap: 0 }}>
            <div className="row" style={{ padding: "6px 10px", gap: 8, borderBottom: "1px solid var(--border-subtle)" }}>
              <div className="grow">
                <Input icon={<Search size={13} />} mono size="sm" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} placeholder="Search topic or payload, or a filter like devices/+/events/#" aria-label="Search messages" />
              </div>
              {scope && (
                <span className="dk-badge row" data-tone="accent" style={{ gap: 4, maxWidth: 280 }} data-testid="mqtt-scope">
                  <Filter size={11} />
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={scope.kind === "sub" ? scope.filter : `${scope.path}/…`}>
                    {scope.kind === "sub" ? scope.filter : `${scope.path}/…`}
                  </span>
                  <button className="dk-crumb" style={{ padding: 0, display: "inline-grid" }} aria-label="Show all topics" onClick={() => setScope(null)}>
                    <X size={11} />
                  </button>
                </span>
              )}
              <Button size="sm" icon={paused ? <Play size={12} /> : <Pause size={12} />} onClick={() => setPause(!paused)} data-testid="mqtt-pause">
                {paused ? `Resume${held ? ` (${held} held)` : ""}` : "Pause"}
              </Button>
              <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={clear} data-testid="mqtt-clear">
                Clear
              </Button>
            </div>
            <div className="grow" style={{ minHeight: 0 }}>
              <Split id="mqtt-msgs" sizes={["64%", "36%"]} minSizes={["30%", "20%"]}>
                <div style={{ height: "100%" }} data-testid="mqtt-messages">
                  {rows.length ? (
                    <DataGrid columns={COLUMNS} rows={rows} selectedRow={selectedRow} onSelectRow={(i) => setSel(shown[i]?.seq ?? null)} ariaLabel="MQTT messages" />
                  ) : (
                    <EmptyState size="sm" title={paused ? "Paused" : msgs.length ? "No message matches the search or the selected topic" : subs.length ? "Waiting for messages…" : "Subscribe to a topic filter first"} />
                  )}
                </div>
                <div style={{ overflow: "auto", height: "100%", borderLeft: "1px solid var(--border-subtle)" }} data-testid="mqtt-detail">
                  {selected && shownPayload ? (
                    <div className="col" style={{ gap: 8, padding: 10 }}>
                      <div className="row" style={{ gap: 6, alignItems: "flex-start" }}>
                        <span className="mono small dk-selectable grow" style={{ wordBreak: "break-all" }}>
                          {selected.topic}
                        </span>
                        <IconButton label="Copy topic" size="sm" onClick={() => navigator.clipboard.writeText(selected.topic).then(() => flashStatus("Topic copied"))}>
                          <Copy size={12} />
                        </IconButton>
                      </div>
                      <div className="row small" style={{ flexWrap: "wrap", gap: 6 }}>
                        <Badge>QoS {selected.qos}</Badge>
                        {selected.retain && <Badge tone="info">retained</Badge>}
                        {selected.dup && <Badge tone="warning">duplicate</Badge>}
                        {selected.binary && <Badge tone="warning">binary</Badge>}
                        {selected.truncated && <Badge tone="warning">truncated</Badge>}
                        <span className="muted">
                          {formatBytes(selected.size)} · {new Date(selected.atMs).toISOString()}
                        </span>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <Segmented
                          size="sm"
                          value={format}
                          onChange={setFormat}
                          options={[
                            { value: "auto", label: "Auto" },
                            { value: "json", label: "JSON" },
                            { value: "text", label: "Text" },
                            { value: "hex", label: "Hex" },
                            { value: "base64", label: "Base64" },
                          ]}
                          ariaLabel="Payload format"
                        />
                        <span className="grow" />
                        <IconButton
                          label="Copy payload"
                          size="sm"
                          onClick={() => navigator.clipboard.writeText(shownPayload.json !== undefined ? JSON.stringify(shownPayload.json, null, 2) : shownPayload.text).then(() => flashStatus("Payload copied"))}
                        >
                          <Copy size={12} />
                        </IconButton>
                      </div>
                      {shownPayload.error && <Callout tone="warning">{shownPayload.error}: showing the text.</Callout>}
                      {shownPayload.json !== undefined ? <JsonViewer value={shownPayload.json} /> : <pre className="mono small dk-selectable" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}>{shownPayload.text}</pre>}
                    </div>
                  ) : (
                    <EmptyState size="sm" title="Select a message" />
                  )}
                </div>
              </Split>
            </div>
            <Publish connId={connId} readOnly={readOnly} />
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="fill">
      <Split id="mqtt-main" sizes={["28%", "72%"]} minSizes={["16%", "40%"]}>
        {left}
        {right}
      </Split>
      {editing && (
        <MqttConnDialog
          conn={editing}
          onClose={() => setEditing(null)}
          onSave={(c) => {
            const list = conns.some((x) => x.id === c.id) ? conns.map((x) => (x.id === c.id ? c : x)) : [...conns, c];
            setConns(list);
            store.save(list.filter((x) => !x.fromFile || x.id === c.id).map(({ fromFile: _f, ...x }) => x));
            setActiveId(c.id);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/** Topics grouped by "/", with message counts and the newest value per topic (MQTT Explorer); picking a node narrows the list to its subtree. */
function TopicTree({ root, scopePath, onPick }: { root: TopicNode; scopePath: string | null; onPick: (path: string | null) => void }) {
  const [query, setQuery] = useState("");
  // Explicit open/closed per path; anything not toggled yet is open down to the fourth level.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const open = (path: string, depth: number) => toggled[path] ?? depth < 3;
  const rows = useMemo(() => visibleTopicRows(root, query, open), [root, query, toggled]); // eslint-disable-line react-hooks/exhaustive-deps
  const LIMIT = 2000;
  return (
    <div className="col fill" style={{ gap: 0, borderTop: "1px solid var(--border-subtle)" }}>
      <div className="row" style={{ padding: "6px 8px", gap: 6 }}>
        <FolderTree size={13} className="muted" />
        <span className="small" style={{ fontWeight: 500 }}>
          Topics
        </span>
        <span className="small muted">{root.children.size ? `${root.count.toLocaleString()} msgs` : ""}</span>
        <div className="grow" style={{ minWidth: 60 }}>
          <Input size="sm" icon={<Search size={12} />} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} placeholder="Find topic" aria-label="Find topic in tree" />
        </div>
      </div>
      <div className="grow" style={{ overflow: "auto", padding: "0 4px 4px" }} data-testid="mqtt-tree" role="tree" aria-label="Topic tree">
        {rows.slice(0, LIMIT).map((n) => {
          const isOpen = query.trim() ? true : open(n.path, n.depth);
          const on = scopePath === n.path;
          return (
            <div
              key={n.path}
              className="dk-tree-row"
              role="treeitem"
              aria-level={n.depth + 1}
              aria-expanded={n.children.size ? isOpen : undefined}
              aria-selected={on}
              tabIndex={0}
              data-path={n.path}
              style={{ paddingLeft: 4 + n.depth * 12 }}
              title={n.path}
              onClick={() => onPick(on ? null : n.path)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onPick(on ? null : n.path);
                else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && n.children.size) setToggled((t) => ({ ...t, [n.path]: e.key === "ArrowRight" }));
              }}
            >
              <span
                className="dk-tree-twisty"
                aria-hidden
                onClick={(e) => {
                  if (!n.children.size) return;
                  e.stopPropagation();
                  setToggled((t) => ({ ...t, [n.path]: !isOpen }));
                }}
              >
                {n.children.size > 0 && <ChevronRight size={12} style={{ transform: isOpen ? "rotate(90deg)" : undefined, transition: "transform var(--dur-fast)" }} />}
              </span>
              <span className="mono small" style={{ flex: "none", maxWidth: "60%", overflow: "hidden", textOverflow: "ellipsis" }}>
                {n.name || "(empty)"}
              </span>
              {n.last && <span className="dk-tree-preview grow">= {preview(n.last, 80)}</span>}
              <span className="dk-tree-count" style={{ marginLeft: "auto" }} title={`${n.count} message(s) here and below${n.children.size ? `, ${n.children.size} sub-topic(s)` : ""}`}>
                {n.count.toLocaleString()}
              </span>
            </div>
          );
        })}
        {rows.length > LIMIT && <div className="small muted" style={{ padding: 8 }}>{(rows.length - LIMIT).toLocaleString()} more: narrow with the search.</div>}
        {rows.length === 0 && <EmptyState size="sm" title={query.trim() ? "No topic matches" : "No messages yet"} />}
      </div>
    </div>
  );
}

function SubscribeBar({ onSubscribe }: { onSubscribe: (filter: string, qos: number) => Promise<void> }) {
  const [filter, setFilter] = useState("#");
  const [qos, setQos] = useState("0");
  const [busy, setBusy] = useState(false);
  const err = filterError(filter.trim());
  const go = async () => {
    if (err) return;
    setBusy(true);
    await onSubscribe(filter.trim(), Number(qos));
    setBusy(false);
  };
  return (
    <div className="col" style={{ padding: "8px 10px", gap: 6, borderBottom: "1px solid var(--border-subtle)" }}>
      <Input mono size="sm" value={filter} invalid={!!filter && !!err} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} placeholder="sensors/+/temperature" aria-label="Topic filter" />
      <div className="row">
        <Segmented
          value={qos}
          onChange={setQos}
          options={[
            { value: "0", label: "QoS 0" },
            { value: "1", label: "QoS 1" },
          ]}
          ariaLabel="Subscription QoS"
        />
        <span className="grow" />
        <Button size="sm" variant="primary" disabled={!!err} loading={busy} onClick={go} data-testid="mqtt-subscribe">
          Subscribe
        </Button>
      </div>
      {filter && err && <span className="small" style={{ color: "var(--danger)" }}>{err}</span>}
    </div>
  );
}

const COMPOSER_KEY = "devkit.mqtt.composer";

/** Publish composer docked under the message list; collapsed to one row by default, state remembered. */
function Publish({ connId, readOnly }: { connId: string | null; readOnly: boolean }) {
  const [open, setOpenState] = useState(() => localStorage.getItem(COMPOSER_KEY) === "1");
  const setOpen = (o: boolean) => {
    setOpenState(o);
    localStorage.setItem(COMPOSER_KEY, o ? "1" : "0");
  };
  const [topic, setTopic] = useState("devkit/test");
  const [payload, setPayload] = useState('{\n  "id": 1,\n  "event": "created"\n}');
  const [qos, setQos] = useState("1");
  const [retain, setRetain] = useState(false);
  const [sending, setSending] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  const bad = topic.includes("+") || topic.includes("#") || !topic;
  const send = async () => {
    if (!connId || readOnly || bad) return;
    setSending(true);
    try {
      await mqtt.publish(connId, { topic, payload, qos: Number(qos), retain });
      setLast(`${new Date().toLocaleTimeString()} · ${topic} · QoS ${qos}${retain ? " · retained" : ""}`);
    } catch (e) {
      toast.error("Publish failed", errorText(e));
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="col" style={{ gap: 0, borderTop: "1px solid var(--border-default)", flex: "none", background: "var(--bg-sidebar)" }} aria-label="Publish">
      <div className="row" style={{ height: 36, padding: "0 10px 0 4px", gap: 8 }}>
        <Button size="sm" variant="ghost" icon={open ? <ChevronDown size={13} /> : <ChevronUp size={13} />} aria-expanded={open} onClick={() => setOpen(!open)} data-testid="mqtt-composer-toggle">
          Publish
        </Button>
        {open ? (
          <>
            <div className="grow" style={{ minWidth: 0 }}>
              <Input mono size="sm" value={topic} invalid={!!topic && bad} onChange={(e) => setTopic(e.target.value)} aria-label="Publish topic" title={topic && bad ? "A publish topic cannot contain + or #" : undefined} />
            </div>
            <Segmented
              size="sm"
              value={qos}
              onChange={setQos}
              options={[
                { value: "0", label: "QoS 0" },
                { value: "1", label: "QoS 1" },
              ]}
              ariaLabel="Publish QoS"
            />
            <Toggle checked={retain} onChange={setRetain} label={<span className="small">Retain</span>} />
            <Button size="sm" variant="primary" icon={<Send size={12} />} disabled={readOnly || bad} loading={sending} onClick={send} data-testid="mqtt-publish">
              Publish
            </Button>
          </>
        ) : (
          <span className="small muted grow">{readOnly ? "Read-only connection" : "Send a message to a topic"}</span>
        )}
      </div>
      {open && (
        <div className="col" style={{ gap: 6, padding: "0 10px 10px" }}>
          {readOnly && (
            <Callout tone="warning" icon={<ShieldCheck size={14} />}>
              This connection is read-only: publishing is disabled. Turn off "Read-only" in the connection settings to publish.
            </Callout>
          )}
          {last && <Callout tone="success">Published: {last}</Callout>}
          <div style={{ height: 118 }}>
            <CodeEditor value={payload} onChange={setPayload} language="json" onRun={send} ariaLabel="Publish payload" />
          </div>
        </div>
      )}
    </section>
  );
}

function MqttConnDialog({ conn, onClose, onSave }: { conn: SavedMqtt; onClose: () => void; onSave: (c: SavedMqtt) => void }) {
  const [c, setC] = useState(structuredClone(conn));
  const [pw, setPw] = useState("");
  const [sshPw, setSshPw] = useState("");
  const cfg = c.config;
  const ssh = cfg.ssh;
  const set = (p: Partial<MqttConfigWire>) => setC({ ...c, config: { ...cfg, ...p } });
  const save = async () => {
    const out = structuredClone(c);
    try {
      if (pw) {
        const name = out.config.passwordSecret || `mqtt/${out.id}/password`;
        await secrets.set(name, pw);
        out.config.passwordSecret = name;
      }
      if (out.config.ssh && out.config.ssh.auth === "password" && sshPw) {
        const name = out.config.ssh.passwordSecret || `mqtt/${out.id}/ssh-password`;
        await secrets.set(name, sshPw);
        out.config.ssh.passwordSecret = name;
      }
    } catch (e) {
      toast.error("Keychain error", errorText(e));
      return;
    }
    onSave(out);
  };
  const browse = async () => {
    const f = await openDialog({ multiple: false, directory: false, filters: [{ name: "PEM certificate", extensions: ["pem", "crt", "cer"] }] });
    if (typeof f === "string") set({ caFile: f });
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="MQTT connection"
      size="lg"
      footer={
        <Button variant="primary" data-testid="mqtt-save" onClick={save}>
          Save
        </Button>
      }
    >
      <div className="col" style={{ gap: 12 }}>
        {conn.fromFile && <Callout tone="info">From connections.yaml. Saving keeps an in-app copy that takes precedence over the file entry.</Callout>}
        <Field label="Name">
          <Input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} aria-label="Name" />
        </Field>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="grow">
            <Field label="Host">
              <Input mono value={cfg.host} onChange={(e) => set({ host: e.target.value })} aria-label="Host" />
            </Field>
          </div>
          <div style={{ width: 100 }}>
            <Field label="Port">
              <Input mono value={String(cfg.port ?? "")} placeholder={cfg.tls ? "8883" : "1883"} onChange={(e) => set({ port: Number(e.target.value) || undefined })} aria-label="Port" />
            </Field>
          </div>
          <div className="grow">
            <Field label="Client id" hint="Empty = a new devkit-… id each time.">
              <Input mono value={cfg.clientId ?? ""} onChange={(e) => set({ clientId: e.target.value })} placeholder="random" aria-label="Client id" />
            </Field>
          </div>
        </div>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="grow">
            <Field label="Username">
              <Input mono value={cfg.username ?? ""} onChange={(e) => set({ username: e.target.value })} aria-label="Username" />
            </Field>
          </div>
          <div className="grow">
            <Field label="Password" hint={cfg.passwordSecret ? `In keychain as ${cfg.passwordSecret}. Leave empty to keep it.` : "Saved to the OS keychain."}>
              <Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} aria-label="Password" />
            </Field>
          </div>
        </div>
        <Toggle checked={!!cfg.readOnly} onChange={(readOnly) => set({ readOnly })} label="Read-only: never publish (recommended for shared environments)" />
        <Toggle checked={!!cfg.tls} onChange={(tls) => set({ tls })} label="TLS" />
        {cfg.tls && (
          <div className="dk-card col" style={{ gap: 12, padding: 14 }}>
            <Field label="CA certificate (PEM)" hint="Empty = the system trust store.">
              <div className="row">
                <div className="grow">
                  <Input mono value={cfg.caFile ?? ""} onChange={(e) => set({ caFile: e.target.value })} placeholder="~/certs/ca.pem" aria-label="CA file" />
                </div>
                <IconButton label="Choose file" onClick={browse}>
                  <FolderOpen size={14} />
                </IconButton>
              </div>
            </Field>
            <Field label="Server name (SNI)" hint="The name in the broker certificate, when it differs from Host (for example behind an SSH tunnel).">
              <Input mono value={cfg.serverName ?? ""} onChange={(e) => set({ serverName: e.target.value })} placeholder={cfg.host} aria-label="Server name" />
            </Field>
            <Toggle checked={cfg.verifyCert !== false} onChange={(verifyCert) => set({ verifyCert })} label="Verify the broker certificate" />
          </div>
        )}
        <Toggle checked={!!ssh} onChange={(on) => set({ ssh: on ? { host: "", port: 22, user: "", auth: "key", keyPath: "~/.ssh/id_ed25519" } : null })} label="Connect through an SSH tunnel" />
        {ssh && (
          <div className="dk-card col" style={{ gap: 12, padding: 14 }}>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <div className="grow">
                <Field label="SSH host">
                  <Input mono value={ssh.host} onChange={(e) => set({ ssh: { ...ssh, host: e.target.value } })} aria-label="SSH host" />
                </Field>
              </div>
              <div style={{ width: 90 }}>
                <Field label="Port">
                  <Input mono value={String(ssh.port ?? 22)} onChange={(e) => set({ ssh: { ...ssh, port: Number(e.target.value) || 22 } })} aria-label="SSH port" />
                </Field>
              </div>
              <div className="grow">
                <Field label="SSH user">
                  <Input mono value={ssh.user} onChange={(e) => set({ ssh: { ...ssh, user: e.target.value } })} aria-label="SSH user" />
                </Field>
              </div>
            </div>
            <div className="row" style={{ alignItems: "flex-end" }}>
              <Segmented
                value={ssh.auth}
                onChange={(auth) => set({ ssh: { ...ssh, auth } })}
                options={[
                  { value: "key", label: "Private key" },
                  { value: "password", label: "Password" },
                ]}
                ariaLabel="SSH auth"
              />
              <div className="grow">
                {ssh.auth === "password" ? (
                  <Field label="SSH password" hint={ssh.passwordSecret ? `In keychain as ${ssh.passwordSecret}` : undefined}>
                    <Input type="password" value={sshPw} onChange={(e) => setSshPw(e.target.value)} aria-label="SSH password" />
                  </Field>
                ) : (
                  <Field label="Key file">
                    <Input mono value={ssh.keyPath ?? ""} placeholder="~/.ssh/id_ed25519" onChange={(e) => set({ ssh: { ...ssh, keyPath: e.target.value } })} aria-label="SSH key path" />
                  </Field>
                )}
              </div>
            </div>
            <span className="small muted">Host and port above are resolved from the SSH server, as with ssh -L.</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}
