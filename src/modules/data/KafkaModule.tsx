import { useEffect, useMemo, useRef, useState } from "react";
import { Workflow, Plug, Plus, RefreshCw, Send, Download, Radio, Trash2, Users, Search, MoreHorizontal } from "lucide-react";
import { Badge, Button, Callout, DataGrid, Dialog, EmptyState, Field, IconButton, Input, JsonViewer, KeyValueEditor, Menu, Panel, PanelHeader, Segmented, Select, Slider, Split, StatusDot, Tabs, Toolbar, toast, Toggle, useRegisterCommands, confirmDialog, type KV } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, kafka, secrets, uid, type KafkaConfigWire, type KGroup, type KMessage, type KTopic } from "../../lib/ipc";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { persisted } from "../../lib/settings";
import { flashStatus, useModuleStatus } from "../../lib/status";

interface SavedKafka {
  id: string;
  name: string;
  config: KafkaConfigWire;
}
const store = persisted<SavedKafka[]>("devkit.kafka.connections", []);

export default function KafkaModule() {
  const [conns, setConns] = useState<SavedKafka[]>(store.load);
  useEffect(() => {
    loadWorkspaceConnections<typeof conns[number]["config"]>("kafka").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  const [cluster, setCluster] = useState<{ brokers: [number, string][]; topicCount: number } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [editing, setEditing] = useState<SavedKafka | null>(null);
  const [topics, setTopics] = useState<KTopic[]>([]);
  const [showInternal, setShowInternal] = useState(false);
  const [topic, setTopic] = useState<string | null>(null);
  const [tab, setTab] = useState("messages");
  const [groups, setGroups] = useState<KGroup[] | null>(null);
  const [creating, setCreating] = useState(false);
  const active = conns.find((c) => c.id === activeId) ?? null;
  const connId = active ? `kafka-${active.id}` : "";

  const connect = async (c: SavedKafka) => {
    setConnecting(true);
    try {
      setCluster(await kafka.connect(`kafka-${c.id}`, c.config));
      setActiveId(c.id);
      await loadTopics(`kafka-${c.id}`);
    } catch (e) {
      toast.error(`Cannot connect to ${c.name}`, errorText(e));
    } finally {
      setConnecting(false);
    }
  };
  const loadTopics = async (id = connId) => {
    try {
      setTopics(await kafka.topics(id));
    } catch (e) {
      toast.error("Cannot list topics", errorText(e));
    }
  };
  const loadGroups = async () => {
    try {
      setGroups(await kafka.groups(connId));
    } catch (e) {
      toast.error("Cannot list consumer groups", errorText(e));
    }
  };
  useEffect(() => {
    if (tab === "groups" && cluster) loadGroups();
  }, [tab, cluster]); // eslint-disable-line react-hooks/exhaustive-deps

  useRegisterCommands("kafka", [{ id: "kafka-new", title: "New Kafka connection", group: "Kafka", icon: <Plus size={15} />, run: () => setEditing({ id: uid(), name: "Local Kafka", config: { bootstrap: "localhost:9092" } }) }, ...conns.map((c) => ({ id: `kafka-c-${c.id}`, title: `Connect: ${c.name}`, group: "Kafka", icon: <Workflow size={15} />, run: () => connect(c) }))], [conns]);

  const t = topics.find((x) => x.name === topic);
  const visible = topics.filter((x) => showInternal || !x.internal);
  useModuleStatus(
    "kafka",
    () => ({
      left: active ? (
        <>
          <StatusDot tone={cluster ? "success" : "neutral"} /> {active.name}
          {cluster ? ` · ${cluster.brokers.length} broker(s)` : " (offline)"}
        </>
      ) : (
        "No connection"
      ),
      right: cluster ? [`${visible.length} topics`, ...(t ? [`${t.name}: ${t.messages.toLocaleString()} msgs`] : [])] : [],
    }),
    [active?.name, cluster, visible.length, t],
  );

  const left = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <PanelHeader
          title={cluster ? `Topics (${visible.length})` : "Topics"}
          actions={
            cluster && (
              <>
                <IconButton label="Create topic" size="sm" onClick={() => setCreating(true)}>
                  <Plus size={12} />
                </IconButton>
                <IconButton label="Refresh topics" size="sm" onClick={() => loadTopics()}>
                  <RefreshCw size={12} />
                </IconButton>
              </>
            )
          }
        />
        <div className="row" style={{ padding: 8, gap: 6, borderBottom: "1px solid var(--border-subtle)" }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <Select value={activeId ?? undefined} onChange={setActiveId} options={conns.map((c) => ({ value: c.id, label: c.name, hint: c.config.bootstrap }))} placeholder="Cluster…" width="100%" ariaLabel="Kafka cluster" />
          </div>
          <IconButton label="New connection" onClick={() => setEditing({ id: uid(), name: "Local Kafka", config: { bootstrap: "localhost:9092" } })}>
            <Plus size={14} />
          </IconButton>
          {active && (
            <Button variant={cluster ? "default" : "primary"} icon={<Plug size={14} />} loading={connecting} onClick={() => connect(active)} data-testid="kafka-connect">
              {cluster ? "Reconnect" : "Connect"}
            </Button>
          )}
        </div>
        <div className="grow" style={{ overflow: "auto", padding: 4 }} data-testid="kafka-topics">
          {visible.map((x) => (
            <button key={x.name} className="dk-tree-row" aria-selected={x.name === topic} style={{ border: 0, width: "100%", background: x.name === topic ? undefined : "transparent", paddingLeft: 8 }} onClick={() => setTopic(x.name)}>
              <Workflow size={12} className="muted" />
              <span className="dk-tree-label mono small">{x.name}</span>
              <span className="dk-tree-meta">
                {x.partitions.length}p · {x.messages.toLocaleString()}
              </span>
            </button>
          ))}
          {!cluster && <EmptyState icon={<Workflow size={20} />} title="Not connected" />}
        </div>
        {cluster && (
          <div style={{ padding: "6px 10px", borderTop: "1px solid var(--border-subtle)" }}>
            <Toggle checked={showInternal} onChange={setShowInternal} label={<span className="small">Show internal topics</span>} />
          </div>
        )}
      </div>
    </Panel>
  );

  const right = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {cluster ? (
          <>
            {t ? <span className="dk-toolbar-title mono">{t.name}</span> : <span className="muted">Pick a topic</span>}
            {t && <span className="small muted">{t.partitions.length} partition(s) · {t.messages.toLocaleString()} message(s)</span>}
          </>
        ) : (
          <span className="muted">Not connected</span>
        )}
        <span className="grow" />
        {cluster && <span className="small muted mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }} title="Brokers">{cluster.brokers.map((b) => b[1]).join(", ")}</span>}
        {t && (
          <Menu
            align="end"
            trigger={
              <button className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Topic actions">
                <MoreHorizontal size={14} />
              </button>
            }
            items={[
              {
                label: "Delete topic…",
                danger: true,
                icon: <Trash2 size={13} />,
                onSelect: async () => {
                  if (!(await confirmDialog({ title: `Delete topic ${t.name}?`, description: "All its messages are deleted on the cluster.", danger: true, confirmLabel: "Delete topic" }))) return;
                  try {
                    await kafka.deleteTopic(connId, t.name);
                    setTopic(null);
                    setTimeout(() => loadTopics(), 500);
                  } catch (e) {
                    toast.error("Delete failed", errorText(e));
                  }
                },
              },
            ]}
          />
        )}
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {!cluster ? (
          <EmptyState icon={<Workflow size={20} />} title="Connect to a cluster" />
        ) : (
          <Tabs
            value={tab}
            onChange={setTab}
            variant="compact"
            keepMounted
            tabs={[
              { value: "messages", label: "Messages", content: t ? <Messages key={t.name} connId={connId} topic={t} /> : <EmptyState title="Pick a topic" /> },
              { value: "produce", label: "Produce", content: t ? <Produce connId={connId} topic={t} onSent={() => loadTopics()} /> : <EmptyState title="Pick a topic" /> },
              {
                value: "partitions",
                label: "Partitions",
                count: t?.partitions.length,
                content: t ? <DataGrid columns={[{ name: "partition" }, { name: "leader" }, { name: "replicas" }, { name: "isr" }, { name: "low" }, { name: "high" }, { name: "messages" }]} rows={t.partitions.map((p) => [p.id, p.leader, p.replicas.join(","), p.isr.join(","), p.low, p.high, p.high - p.low])} ariaLabel="Partitions" /> : <EmptyState title="Pick a topic" />,
              },
              { value: "groups", label: "Consumer groups", icon: <Users size={13} />, content: <Groups groups={groups} onRefresh={loadGroups} /> },
            ]}
          />
        )}
      </div>
    </div>
  );

  return (
    <div className="fill">
      <Split id="kafka-main" sizes={["24%", "76%"]} minSizes={["14%", "40%"]}>
        {left}
        {right}
      </Split>
      {editing && (
        <KafkaConnDialog
          conn={editing}
          onClose={() => setEditing(null)}
          onSave={(c) => {
            const list = conns.some((x) => x.id === c.id) ? conns.map((x) => (x.id === c.id ? c : x)) : [...conns, c];
            setConns(list);
            store.save(list);
            setActiveId(c.id);
            setEditing(null);
          }}
        />
      )}
      {creating && (
        <CreateTopic
          onClose={() => setCreating(false)}
          onCreate={async (name, p, r) => {
            try {
              await kafka.createTopic(connId, name, p, r);
              flashStatus(`Created topic ${name}`);
              setCreating(false);
              await loadTopics();
              setTopic(name);
            } catch (e) {
              toast.error("Create failed", errorText(e));
            }
          }}
        />
      )}
    </div>
  );
}

const LIMITS = ["50", "200", "1000", "5000"];

function Messages({ connId, topic }: { connId: string; topic: KTopic }) {
  const [start, setStart] = useState<"earliest" | "latest" | "offset" | "tail">("tail");
  const [value, setValue] = useState("20");
  const [partition, setPartition] = useState("all");
  const [max, setMax] = useState("200");
  const [msgs, setMsgs] = useState<KMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(false);
  const [filter, setFilter] = useState("");
  const [sel, setSel] = useState<string | undefined>();
  const [detailTab, setDetailTab] = useState("value");
  const tailId = useRef(uid());
  const idOf = (m: KMessage) => `${m.partition}:${m.offset}`;

  const consume = async () => {
    setLoading(true);
    try {
      const out = await kafka.consume(connId, { topic: topic.name, partitions: partition === "all" ? null : [Number(partition)], start, value: start === "offset" || start === "tail" ? Number(value) : null, maxMessages: Number(max), timeoutMs: start === "latest" ? 5000 : 4000 });
      setMsgs(out);
      setSel(undefined);
    } catch (e) {
      toast.error("Consume failed", errorText(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!live) return;
    const id = tailId.current;
    kafka.tail(connId, id, topic.name, (m) => setMsgs((x) => [...x, m].slice(-5000))).catch((e) => toast.error("Tail failed", errorText(e)));
    return () => {
      kafka.stopTail(id);
    };
  }, [live, connId, topic.name]);
  useEffect(() => {
    consume();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const needle = filter.trim().toLowerCase();
  const shown = useMemo(() => (needle ? msgs.filter((m) => (m.key ?? "").toLowerCase().includes(needle) || (m.value ?? "").toLowerCase().includes(needle)) : msgs), [msgs, needle]);
  const selIndex = sel === undefined ? -1 : shown.findIndex((m) => idOf(m) === sel);
  const selected = selIndex >= 0 ? shown[selIndex] : undefined;
  const parsed = useMemo(() => {
    try {
      return selected?.value ? JSON.parse(selected.value) : undefined;
    } catch {
      return undefined;
    }
  }, [selected]);

  const detail = selected ? (
    <Tabs
      value={detailTab}
      onChange={setDetailTab}
      variant="compact"
      tabs={[
        {
          value: "value",
          label: "Value",
          content: (
            <div style={{ padding: 10 }} data-testid="kafka-detail">
              {selected.binary && (
                <div style={{ marginBottom: 8 }}>
                  <Badge tone="warning">binary (base64)</Badge>
                </div>
              )}
              {parsed !== undefined ? <JsonViewer value={parsed} /> : <pre className="mono small dk-selectable" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}>{selected.value}</pre>}
            </div>
          ),
        },
        {
          value: "headers",
          label: "Headers",
          count: selected.headers.length,
          content: selected.headers.length ? (
            <KvTable rows={selected.headers.map(([k, v]) => [k, v])} />
          ) : (
            <EmptyState size="sm" title="No headers" />
          ),
        },
        {
          value: "meta",
          label: "Metadata",
          content: (
            <KvTable
              rows={[
                ["partition", String(selected.partition)],
                ["offset", String(selected.offset)],
                ["timestamp", selected.timestamp ? new Date(selected.timestamp).toISOString() : "—"],
                ["key", selected.key ?? "(null)"],
                ["size", `${selected.size} B`],
              ]}
            />
          ),
        },
      ]}
    />
  ) : (
    <EmptyState size="sm" title="Select a message" />
  );

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: "6px 10px", gap: 8, borderBottom: "1px solid var(--border-subtle)", minWidth: 0 }}>
        <Segmented
          size="sm"
          value={start}
          onChange={setStart}
          options={[
            { value: "tail", label: "Last N" },
            { value: "earliest", label: "Earliest" },
            { value: "latest", label: "Latest" },
            { value: "offset", label: "Offset" },
          ]}
          ariaLabel="Start position"
        />
        {(start === "offset" || start === "tail") && <Input mono size="sm" style={{ width: 64 }} value={value} onChange={(e) => setValue(e.target.value)} aria-label={start === "offset" ? "Offset" : "Messages per partition"} />}
        <Select size="sm" width={124} value={partition} onChange={setPartition} options={[{ value: "all", label: "All partitions" }, ...topic.partitions.map((p) => ({ value: String(p.id), label: `Partition ${p.id}`, hint: `${p.low}–${p.high}` }))]} ariaLabel="Partition" />
        <Button size="sm" variant="primary" icon={<Download size={12} />} loading={loading} onClick={consume} data-testid="kafka-consume">
          Consume
        </Button>
        <div className="grow" style={{ minWidth: 120 }}>
          <Input size="sm" icon={<Search size={12} />} value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setFilter("")} placeholder="Filter key or value" aria-label="Filter messages" />
        </div>
        <span className="small muted" style={{ whiteSpace: "nowrap" }}>
          {needle ? `${shown.length} of ${msgs.length}` : `${msgs.length} message(s)`}
        </span>
        <Select size="sm" width={86} value={max} onChange={setMax} options={LIMITS.map((l) => ({ value: l, label: `Limit ${l}` }))} ariaLabel="Message limit" />
        <Toggle checked={live} onChange={setLive} label={<span className="row small" style={{ gap: 4, whiteSpace: "nowrap" }}><Radio size={12} style={{ color: live ? "var(--danger)" : undefined }} /> Live tail</span>} />
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="kafka-msgs" sizes={["64%", "36%"]} minSizes={["30%", "20%"]}>
          {shown.length ? (
            <DataGrid
              columns={[{ name: "partition" }, { name: "offset" }, { name: "timestamp" }, { name: "key" }, { name: "value" }, { name: "size" }]}
              rows={shown.map((m) => [m.partition, m.offset, m.timestamp ? new Date(m.timestamp).toISOString() : null, m.key, m.value, m.size])}
              selectedRow={selIndex >= 0 ? selIndex : undefined}
              onSelectRow={(i) => setSel(shown[i] ? idOf(shown[i]) : undefined)}
              ariaLabel="Messages"
            />
          ) : (
            <EmptyState size="sm" title={loading ? "Reading…" : msgs.length ? "No message matches the filter" : "No messages. Change the start position or produce one."} />
          )}
          <div className="fill" style={{ borderLeft: "1px solid var(--border-subtle)", height: "100%" }}>
            {detail}
          </div>
        </Split>
      </div>
    </div>
  );
}

function KvTable({ rows }: { rows: [string, string][] }) {
  return (
    <table className="mono small" style={{ borderCollapse: "collapse", width: "100%" }}>
      <tbody>
        {rows.map(([k, v], i) => (
          <tr key={i} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
            <td style={{ padding: "5px 12px", color: "var(--syntax-key)", whiteSpace: "nowrap", verticalAlign: "top" }}>{k}</td>
            <td style={{ padding: "5px 12px", wordBreak: "break-all" }} className="dk-selectable">
              {v}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Produce({ connId, topic, onSent }: { connId: string; topic: KTopic; onSent: () => void }) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState('{\n  "id": 1,\n  "event": "created"\n}');
  const [headers, setHeaders] = useState<KV[]>([]);
  const [partition, setPartition] = useState("auto");
  const [last, setLast] = useState<{ partition: number; offset: number } | null>(null);
  const [sending, setSending] = useState(false);
  const send = async () => {
    setSending(true);
    try {
      const r = await kafka.produce(connId, { topic: topic.name, partition: partition === "auto" ? null : Number(partition), key, value, headers: headers.filter((h) => h.enabled && h.key).map((h) => [h.key, h.value]) });
      setLast(r);
      flashStatus(`Produced to partition ${r.partition}, offset ${r.offset}`);
      onSent();
    } catch (e) {
      toast.error("Produce failed", errorText(e));
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="col fill" style={{ padding: 12, gap: 12 }}>
      <div className="row" style={{ alignItems: "flex-end" }}>
        <div className="grow">
          <Field label="Key">
            <Input mono value={key} onChange={(e) => setKey(e.target.value)} placeholder="order-42 (optional)" aria-label="Message key" />
          </Field>
        </div>
        <div style={{ width: 170 }}>
          <Field label="Partition">
            <Select value={partition} onChange={setPartition} options={[{ value: "auto", label: "By key (default)" }, ...topic.partitions.map((p) => ({ value: String(p.id), label: `Partition ${p.id}` }))]} ariaLabel="Target partition" />
          </Field>
        </div>
        <Button variant="primary" icon={<Send size={14} />} loading={sending} onClick={send} data-testid="kafka-produce">
          Produce
        </Button>
      </div>
      {last && <Callout tone="success">Last message: partition {last.partition}, offset {last.offset}</Callout>}
      <div className="grow" style={{ minHeight: 160 }}>
        <CodeEditor value={value} onChange={setValue} language="json" onRun={send} ariaLabel="Message value" />
      </div>
      <div>
        <span className="dk-label">Headers</span>
        <KeyValueEditor rows={headers} onChange={setHeaders} keyPlaceholder="Header" />
      </div>
    </div>
  );
}

function Groups({ groups, onRefresh }: { groups: KGroup[] | null; onRefresh: () => void }) {
  const [sel, setSel] = useState<string | null>(null);
  if (!groups) return <EmptyState title="Loading consumer groups…" />;
  const g = groups.find((x) => x.name === sel) ?? groups[0];
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: 8, borderBottom: "1px solid var(--border-subtle)" }}>
        <span className="small muted grow">{groups.length} group(s) · lag = high watermark − committed offset</span>
        <Button size="sm" icon={<RefreshCw size={12} />} onClick={onRefresh}>
          Refresh
        </Button>
      </div>
      {groups.length === 0 ? (
        <EmptyState icon={<Users size={20} />} title="No consumer groups" />
      ) : (
        <Split id="kafka-groups" sizes={["35%", "65%"]}>
          <div style={{ overflow: "auto", height: "100%", padding: 4 }} data-testid="kafka-groups">
            {groups.map((x) => (
              <button key={x.name} className="dk-tree-row" aria-selected={x.name === g?.name} style={{ border: 0, width: "100%", background: x.name === g?.name ? undefined : "transparent", paddingLeft: 8 }} onClick={() => setSel(x.name)}>
                <Users size={12} className="muted" />
                <span className="dk-tree-label mono small">{x.name}</span>
                <span className="dk-tree-meta">
                  <Badge tone={x.totalLag > 0 ? "warning" : "success"}>lag {x.totalLag}</Badge>
                </span>
              </button>
            ))}
          </div>
          {g ? (
            <div className="col fill" style={{ gap: 0 }}>
              <div className="row small" style={{ padding: 8 }}>
                <Badge tone="info">{g.state || "?"}</Badge>
                <span>{g.members.length} member(s)</span>
                {g.protocol && <span className="muted">{g.protocol}</span>}
                <span className="grow" />
                <b>total lag {g.totalLag.toLocaleString()}</b>
              </div>
              <div className="grow" style={{ minHeight: 0, overflow: "auto" }}>
                <LagTable offsets={g.offsets} />
              </div>
            </div>
          ) : (
            <span />
          )}
        </Split>
      )}
    </div>
  );
}

function CreateTopic({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, partitions: number, replication: number) => void }) {
  const [name, setName] = useState("");
  const [p, setP] = useState(3);
  const [r, setR] = useState("1");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Create topic" footer={<Button variant="primary" disabled={!name.trim()} onClick={() => onCreate(name.trim(), p, Number(r))}>Create</Button>}>
      <div className="col" style={{ gap: 12 }}>
        <Field label="Name">
          <Input mono value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-label="Topic name" />
        </Field>
        <Field label={`Partitions — ${p}`}>
          <Slider value={p} min={1} max={48} onChange={setP} ariaLabel="Partitions" />
        </Field>
        <Field label="Replication factor">
          <Segmented value={r} onChange={setR} options={["1", "2", "3"].map((v) => ({ value: v, label: v }))} ariaLabel="Replication factor" />
        </Field>
      </div>
    </Dialog>
  );
}

function KafkaConnDialog({ conn, onClose, onSave }: { conn: SavedKafka; onClose: () => void; onSave: (c: SavedKafka) => void }) {
  const [c, setC] = useState(structuredClone(conn));
  const [pw, setPw] = useState("");
  const proto = c.config.securityProtocol ?? "PLAINTEXT";
  const sasl = proto.startsWith("SASL");
  const ssl = proto.endsWith("SSL");
  const set = (p: Partial<KafkaConfigWire>) => setC({ ...c, config: { ...c.config, ...p } });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Kafka cluster"
      footer={
        <Button
          variant="primary"
          data-testid="kafka-save"
          onClick={async () => {
            const out = structuredClone(c);
            if (pw) {
              const name = out.config.saslPasswordSecret || `kafka/${out.id}/sasl-password`;
              await secrets.set(name, pw);
              out.config.saslPasswordSecret = name;
            }
            onSave(out);
          }}
        >
          Save
        </Button>
      }
    >
      <div className="col" style={{ gap: 12 }}>
        <Field label="Name">
          <Input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} aria-label="Name" />
        </Field>
        <Field label="Bootstrap servers" hint="Comma-separated host:port list.">
          <Input mono value={c.config.bootstrap} onChange={(e) => set({ bootstrap: e.target.value })} aria-label="Bootstrap servers" />
        </Field>
        <Field label="Security">
          <Segmented
            value={proto}
            onChange={(v) => set({ securityProtocol: v })}
            options={[
              { value: "PLAINTEXT", label: "Plaintext" },
              { value: "SSL", label: "TLS" },
              { value: "SASL_PLAINTEXT", label: "SASL" },
              { value: "SASL_SSL", label: "SASL + TLS" },
            ]}
            ariaLabel="Security protocol"
          />
        </Field>
        {sasl && (
          <div className="row" style={{ alignItems: "flex-start" }}>
            <div style={{ width: 170 }}>
              <Field label="Mechanism">
                <Select value={c.config.saslMechanism ?? "SCRAM-SHA-512"} onChange={(v) => set({ saslMechanism: v })} options={["PLAIN", "SCRAM-SHA-256", "SCRAM-SHA-512"].map((v) => ({ value: v, label: v }))} ariaLabel="SASL mechanism" />
              </Field>
            </div>
            <div className="grow">
              <Field label="Username">
                <Input mono value={c.config.saslUsername ?? ""} onChange={(e) => set({ saslUsername: e.target.value })} aria-label="SASL username" />
              </Field>
            </div>
            <div className="grow">
              <Field label="Password" hint={c.config.saslPasswordSecret ? `In keychain as ${c.config.saslPasswordSecret}` : "Saved to the OS keychain."}>
                <Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} aria-label="SASL password" />
              </Field>
            </div>
          </div>
        )}
        {ssl && (
          <>
            <Field label="CA certificate (PEM)" hint="For clusters signed by their own CA. Empty = system trust store.">
              <Input mono value={c.config.sslCaFile ?? ""} onChange={(e) => set({ sslCaFile: e.target.value })} placeholder="~/certs/kafka-ca.pem" aria-label="CA file" />
            </Field>
            <div className="row">
              <Toggle checked={c.config.verifyTls !== false} onChange={(v) => set({ verifyTls: v })} label="Verify certificate" />
              <Toggle checked={c.config.verifyHostname !== false} onChange={(v) => set({ verifyHostname: v })} label="Check host name" />
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** Committed offsets per partition, with the lag drawn as a bar scaled to the largest lag in the group. */
function LagTable({ offsets }: { offsets: KGroup["offsets"] }) {
  const maxLag = Math.max(1, ...offsets.map((o) => o.lag));
  return (
    <table className="dk-lag-table" aria-label="Group offsets">
      <thead>
        <tr>
          <th>topic</th>
          <th className="num">partition</th>
          <th className="num">committed</th>
          <th className="num">high</th>
          <th style={{ width: "40%" }}>lag</th>
        </tr>
      </thead>
      <tbody>
        {offsets.map((o) => (
          <tr key={`${o.topic}:${o.partition}`}>
            <td className="mono">{o.topic}</td>
            <td className="num">{o.partition}</td>
            <td className="num">{o.committed}</td>
            <td className="num">{o.high}</td>
            <td>
              <div className="dk-lag">
                <div className="dk-lag-track">
                  <div className="dk-lag-bar" data-zero={o.lag === 0 || undefined} style={{ width: `${(o.lag / maxLag) * 100}%` }} />
                </div>
                <span className="num">{o.lag.toLocaleString()}</span>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
