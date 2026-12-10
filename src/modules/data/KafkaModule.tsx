import { useEffect, useMemo, useRef, useState } from "react";
import { Workflow, Plug, Plus, RefreshCw, Send, Download, Radio, Trash2, Users } from "lucide-react";
import { Badge, Button, Callout, DataGrid, Dialog, EmptyState, Field, IconButton, Input, JsonViewer, KeyValueEditor, Panel, Segmented, Select, Slider, Split, Tabs, Toolbar, toast, Toggle, useRegisterCommands, confirmDialog, type KV } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, kafka, secrets, uid, type KafkaConfigWire, type KGroup, type KMessage, type KTopic } from "../../lib/ipc";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { persisted } from "../../lib/settings";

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

  const left = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <div className="col" style={{ padding: 10, gap: 8, borderBottom: "1px solid var(--border-subtle)" }}>
          <div className="row">
            <Select value={activeId ?? undefined} onChange={setActiveId} options={conns.map((c) => ({ value: c.id, label: c.name, hint: c.config.bootstrap }))} placeholder="Cluster…" width="100%" ariaLabel="Kafka cluster" />
            <IconButton label="New connection" onClick={() => setEditing({ id: uid(), name: "Local Kafka", config: { bootstrap: "localhost:9092" } })}>
              <Plus size={14} />
            </IconButton>
          </div>
          {active && (
            <Button variant={cluster ? "default" : "primary"} icon={<Plug size={14} />} loading={connecting} onClick={() => connect(active)} data-testid="kafka-connect">
              {cluster ? "Reconnect" : "Connect"}
            </Button>
          )}
        </div>
        <div className="dk-panel-header">
          <span className="grow">Topics {cluster && `(${visible.length})`}</span>
          {cluster && (
            <>
              <IconButton label="Create topic" size="sm" onClick={() => setCreating(true)}>
                <Plus size={12} />
              </IconButton>
              <IconButton label="Refresh" size="sm" onClick={() => loadTopics()}>
                <RefreshCw size={12} />
              </IconButton>
            </>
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
            <Badge tone="success">{cluster.brokers.length} broker(s)</Badge>
            <span className="small muted mono">{cluster.brokers.map((b) => b[1]).join(", ")}</span>
          </>
        ) : (
          <span className="muted">Not connected</span>
        )}
        <span className="grow" />
        {t && (
          <IconButton
            label="Delete topic"
            onClick={async () => {
              if (!(await confirmDialog({ title: `Delete topic ${t.name}?`, description: "All its messages are deleted on the cluster.", danger: true, confirmLabel: "Delete topic" }))) return;
              try {
                await kafka.deleteTopic(connId, t.name);
                setTopic(null);
                setTimeout(() => loadTopics(), 500);
              } catch (e) {
                toast.error("Delete failed", errorText(e));
              }
            }}
          >
            <Trash2 size={14} />
          </IconButton>
        )}
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {!cluster ? (
          <EmptyState icon={<Workflow size={20} />} title="Connect to a cluster" />
        ) : (
          <Tabs
            value={tab}
            onChange={setTab}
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
              toast.success(`Created ${name}`);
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

function Messages({ connId, topic }: { connId: string; topic: KTopic }) {
  const [start, setStart] = useState<"earliest" | "latest" | "offset" | "tail">("tail");
  const [value, setValue] = useState("20");
  const [partition, setPartition] = useState("all");
  const [max, setMax] = useState(200);
  const [msgs, setMsgs] = useState<KMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(false);
  const [sel, setSel] = useState<number | undefined>();
  const tailId = useRef(uid());

  const consume = async () => {
    setLoading(true);
    try {
      const out = await kafka.consume(connId, { topic: topic.name, partitions: partition === "all" ? null : [Number(partition)], start, value: start === "offset" || start === "tail" ? Number(value) : null, maxMessages: max, timeoutMs: start === "latest" ? 5000 : 4000 });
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

  const selected = sel !== undefined ? msgs[sel] : undefined;
  const parsed = useMemo(() => {
    try {
      return selected?.value ? JSON.parse(selected.value) : undefined;
    } catch {
      return undefined;
    }
  }, [selected]);

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: 10, gap: 10, borderBottom: "1px solid var(--border-subtle)", flexWrap: "wrap" }}>
        <Segmented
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
        {(start === "offset" || start === "tail") && <Input mono size="sm" style={{ width: 90 }} value={value} onChange={(e) => setValue(e.target.value)} aria-label={start === "offset" ? "Offset" : "Messages per partition"} />}
        <Select size="sm" width={130} value={partition} onChange={setPartition} options={[{ value: "all", label: "All partitions" }, ...topic.partitions.map((p) => ({ value: String(p.id), label: `Partition ${p.id}`, hint: `${p.low}–${p.high}` }))]} ariaLabel="Partition" />
        <div style={{ width: 150 }} className="row">
          <span className="small muted">max {max}</span>
          <Slider value={max} min={10} max={2000} step={10} onChange={setMax} ariaLabel="Max messages" />
        </div>
        <Button size="sm" variant="primary" icon={<Download size={12} />} loading={loading} onClick={consume} data-testid="kafka-consume">
          Consume
        </Button>
        <Toggle checked={live} onChange={setLive} label={<span className="row small" style={{ gap: 4 }}><Radio size={12} style={{ color: live ? "var(--danger)" : undefined }} /> Live tail</span>} />
        <span className="grow" />
        <span className="small muted">{msgs.length} message(s)</span>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="kafka-msgs" orientation="vertical" sizes={["62%", "38%"]}>
          {msgs.length ? (
            <DataGrid
              columns={[{ name: "partition" }, { name: "offset" }, { name: "timestamp" }, { name: "key" }, { name: "value" }, { name: "size" }]}
              rows={msgs.map((m) => [m.partition, m.offset, m.timestamp ? new Date(m.timestamp).toISOString() : null, m.key, m.value, m.size])}
              selectedRow={sel}
              onSelectRow={setSel}
              ariaLabel="Messages"
            />
          ) : (
            <EmptyState title={loading ? "Reading…" : "No messages"} description="Change the start position or produce one." />
          )}
          <div style={{ overflow: "auto", height: "100%" }}>
            {selected ? (
              <div className="col" style={{ gap: 8, padding: 10 }}>
                <div className="row small" style={{ flexWrap: "wrap" }}>
                  <Badge>p{selected.partition}</Badge>
                  <Badge>offset {selected.offset}</Badge>
                  {selected.key && <span className="mono">key: {selected.key}</span>}
                  {selected.binary && <Badge tone="warning">binary (base64)</Badge>}
                  {selected.headers.map(([k, v]) => (
                    <Badge key={k} tone="info">
                      {k}={v}
                    </Badge>
                  ))}
                </div>
                {parsed !== undefined ? <JsonViewer value={parsed} /> : <pre className="mono small dk-selectable" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{selected.value}</pre>}
              </div>
            ) : (
              <EmptyState title="Select a message" />
            )}
          </div>
        </Split>
      </div>
    </div>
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
      toast.success("Produced", `partition ${r.partition}, offset ${r.offset}`);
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
              <div className="grow" style={{ minHeight: 0 }}>
                <DataGrid columns={[{ name: "topic" }, { name: "partition" }, { name: "committed" }, { name: "high" }, { name: "lag" }]} rows={g.offsets.map((o) => [o.topic, o.partition, o.committed, o.high, o.lag])} ariaLabel="Group offsets" />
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
