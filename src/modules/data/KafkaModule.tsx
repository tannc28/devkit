import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Workflow, Plug, Plus, RefreshCw, Send, Download, Radio, Trash2, Users, Search, MoreHorizontal, Server, Layers, Rows3, Copy, ChevronRight, AlertTriangle } from "lucide-react";
import { Badge, Button, Callout, DataGrid, Dialog, EmptyState, Field, IconButton, Input, JsonViewer, KeyValueEditor, Menu, Panel, PanelHeader, Segmented, Select, Slider, Split, StatusDot, Tabs, Toolbar, toast, Toggle, useRegisterCommands, confirmDialog, type KV } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, kafka, secrets, uid, type KafkaConfigWire, type KGroup, type KMessage, type KTopic } from "../../lib/ipc";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { persisted } from "../../lib/settings";
import { flashStatus, useModuleStatus } from "../../lib/status";
import { clusterTotals, filterTopics, groupRow, groupsOnTopic, leadersByBroker, messageMatches, topicRow, type GroupRow, type TopicRow } from "./kafka";
import { LagBar, SortTable } from "./SortTable";

interface SavedKafka {
  id: string;
  name: string;
  config: KafkaConfigWire;
}
type Cluster = { brokers: [number, string][]; topicCount: number };
type Section = "cluster" | "topics" | "groups";
const store = persisted<SavedKafka[]>("devkit.kafka.connections", []);
const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => flashStatus(`${what} copied`));

export default function KafkaModule() {
  const [conns, setConns] = useState<SavedKafka[]>(store.load);
  useEffect(() => {
    loadWorkspaceConnections<typeof conns[number]["config"]>("kafka").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  const [cluster, setCluster] = useState<Cluster | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [editing, setEditing] = useState<SavedKafka | null>(null);
  const [topics, setTopics] = useState<KTopic[]>([]);
  const [showInternal, setShowInternal] = useState(false);
  const [railQuery, setRailQuery] = useState("");
  const [topic, setTopic] = useState<string | null>(null);
  const [section, setSection] = useState<Section>("cluster");
  const [topicTab, setTopicTab] = useState("messages");
  const [groups, setGroups] = useState<KGroup[] | null>(null);
  const [creating, setCreating] = useState(false);
  const active = conns.find((c) => c.id === activeId) ?? null;
  const connId = active ? `kafka-${active.id}` : "";

  const connect = async (c: SavedKafka) => {
    setConnecting(true);
    try {
      setCluster(await kafka.connect(`kafka-${c.id}`, c.config));
      setActiveId(c.id);
      setGroups(null);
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
  // Groups are fetched when a screen that shows them opens; Refresh fetches again.
  const needGroups = section === "groups" || section === "cluster" || (section === "topics" && !!topic && topicTab === "consumers");
  useEffect(() => {
    if (needGroups && cluster) loadGroups();
  }, [needGroups, cluster]); // eslint-disable-line react-hooks/exhaustive-deps

  const openTopic = (name: string) => {
    setTopic(name);
    setSection("topics");
  };
  const newConn = () => setEditing({ id: uid(), name: "Local Kafka", config: { bootstrap: "localhost:9092" } });
  useRegisterCommands("kafka", [{ id: "kafka-new", title: "New Kafka connection", group: "Kafka", icon: <Plus size={15} />, run: newConn }, ...conns.map((c) => ({ id: `kafka-c-${c.id}`, title: `Connect: ${c.name}`, group: "Kafka", icon: <Workflow size={15} />, run: () => connect(c) }))], [conns]);

  const t = topics.find((x) => x.name === topic);
  const visible = filterTopics(topics, "", showInternal);
  const railTopics = filterTopics(topics, railQuery, showInternal);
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
          title={cluster ? `Topics (${railQuery ? `${railTopics.length}/` : ""}${visible.length})` : "Topics"}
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
          <IconButton label="New connection" onClick={newConn}>
            <Plus size={14} />
          </IconButton>
          {active && (
            <Button variant={cluster ? "default" : "primary"} icon={<Plug size={14} />} loading={connecting} onClick={() => connect(active)} data-testid="kafka-connect">
              {cluster ? "Reconnect" : "Connect"}
            </Button>
          )}
        </div>
        {cluster && (
          <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--border-subtle)" }}>
            <Input size="sm" icon={<Search size={12} />} value={railQuery} onChange={(e) => setRailQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setRailQuery("")} placeholder="Find topic" aria-label="Find topic" />
          </div>
        )}
        <div className="grow" style={{ overflow: "auto", padding: 4 }} data-testid="kafka-topics">
          {railTopics.map((x) => (
            <button key={x.name} className="dk-tree-row" aria-selected={x.name === topic && section === "topics"} style={{ border: 0, width: "100%", background: x.name === topic && section === "topics" ? undefined : "transparent", paddingLeft: 8 }} onClick={() => openTopic(x.name)}>
              <Workflow size={12} className="muted" />
              <span className="dk-tree-label mono small">{x.name}</span>
              <span className="dk-tree-meta">
                {x.partitions.length}p · {x.messages.toLocaleString()}
              </span>
            </button>
          ))}
          {cluster && railQuery && railTopics.length === 0 && <EmptyState size="sm" title="No topic matches" />}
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

  const deleteTopic = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete topic ${name}?`, description: "All its messages are deleted on the cluster.", danger: true, confirmLabel: "Delete topic" }))) return;
    try {
      await kafka.deleteTopic(connId, name);
      setTopic(null);
      setTimeout(() => loadTopics(), 500);
    } catch (e) {
      toast.error("Delete failed", errorText(e));
    }
  };

  const crumbs = (
    <nav className="dk-crumbs" aria-label="Breadcrumb">
      <span className="mono" style={{ color: "var(--text-secondary)" }}>
        {active?.name}
      </span>
      {section === "topics" && (
        <>
          <ChevronRight size={12} />
          {t ? (
            <button className="dk-crumb" onClick={() => setTopic(null)}>
              Topics
            </button>
          ) : (
            <span className="dk-crumb" aria-current="page">
              Topics
            </span>
          )}
          {t && (
            <>
              <ChevronRight size={12} />
              <span className="dk-crumb mono" aria-current="page" title={t.name}>
                {t.name}
              </span>
            </>
          )}
        </>
      )}
    </nav>
  );

  const right = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {cluster ? crumbs : <span className="muted">Not connected</span>}
        <span className="grow" />
        {cluster && (
          <span className="small muted mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }} title="Brokers">
            {cluster.brokers.map((b) => b[1]).join(", ")}
          </span>
        )}
        {t && section === "topics" && (
          <Menu
            align="end"
            trigger={
              <button className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Topic actions">
                <MoreHorizontal size={14} />
              </button>
            }
            items={[
              { label: "Copy topic name", icon: <Copy size={13} />, onSelect: () => copy(t.name, "Topic name") },
              { label: "Delete topic…", danger: true, icon: <Trash2 size={13} />, onSelect: () => deleteTopic(t.name) },
            ]}
          />
        )}
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {!cluster ? (
          <EmptyState icon={<Workflow size={20} />} title="Connect to a cluster" description="Pick a cluster on the left, or add one with +." />
        ) : (
          <Tabs
            value={section}
            onChange={(v) => setSection(v as Section)}
            keepMounted
            tabs={[
              { value: "cluster", label: "Cluster", icon: <Server size={13} />, content: <ClusterOverview cluster={cluster} topics={visible} groups={groups} onOpenTopic={openTopic} onOpenGroups={() => setSection("groups")} /> },
              {
                value: "topics",
                label: "Topics",
                icon: <Workflow size={13} />,
                count: visible.length,
                content: t ? (
                  <TopicDetail key={t.name} connId={connId} topic={t} tab={topicTab} onTab={setTopicTab} groups={groups} onRefreshGroups={loadGroups} onSent={() => loadTopics()} />
                ) : (
                  <TopicsTable topics={topics} showInternal={showInternal} onShowInternal={setShowInternal} onOpen={openTopic} onCreate={() => setCreating(true)} onRefresh={() => loadTopics()} />
                ),
              },
              { value: "groups", label: "Consumer groups", icon: <Users size={13} />, count: groups?.length, content: <GroupsPage groups={groups} onRefresh={loadGroups} onOpenTopic={openTopic} /> },
            ]}
          />
        )}
      </div>
    </div>
  );

  return (
    <div className="fill">
      <Split id="kafka-main" sizes={["22%", "78%"]} minSizes={["14%", "40%"]}>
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
              openTopic(name);
            } catch (e) {
              toast.error("Create failed", errorText(e));
            }
          }}
        />
      )}
    </div>
  );
}

function Stat({ icon, label, value, tone }: { icon?: ReactNode; label: string; value: number | string; tone?: "warning" }) {
  return (
    <div className="dk-stat" data-tone={tone}>
      <span className="dk-stat-label">
        {icon}
        {label}
      </span>
      <span className="dk-stat-value">{typeof value === "number" ? value.toLocaleString() : value}</span>
    </div>
  );
}

/** Cluster at a glance: totals, then the brokers and the largest topics. */
/** `topics` is what the rail shows: internal topics count only while "Show internal topics" is on. */
function ClusterOverview({ cluster, topics, groups, onOpenTopic, onOpenGroups }: { cluster: Cluster; topics: KTopic[]; groups: KGroup[] | null; onOpenTopic: (name: string) => void; onOpenGroups: () => void }) {
  const totals = clusterTotals(cluster.brokers.length, topics);
  const leaders = leadersByBroker(topics);
  const biggest = useMemo(() => topics.filter((x) => !x.internal).map(topicRow).sort((a, b) => b.messages - a.messages).slice(0, 8), [topics]);
  const maxMsgs = Math.max(1, ...biggest.map((r) => r.messages));
  const groupRows = (groups ?? []).map(groupRow).sort((a, b) => b.lag - a.lag).slice(0, 8);
  const maxLag = Math.max(1, ...groupRows.map((r) => r.lag));
  return (
    <div className="col" style={{ gap: 16, padding: 16, overflow: "auto", height: "100%" }} data-testid="kafka-overview">
      <div className="dk-stats">
        <Stat icon={<Server size={12} />} label="Brokers" value={totals.brokers} />
        <Stat icon={<Workflow size={12} />} label="Topics" value={totals.topics} />
        <Stat icon={<Layers size={12} />} label="Partitions" value={totals.partitions} />
        <Stat icon={<Rows3 size={12} />} label="Messages" value={totals.messages} />
        <Stat icon={<AlertTriangle size={12} />} label="Under-replicated partitions" value={totals.underReplicated} tone={totals.underReplicated > 0 ? "warning" : undefined} />
      </div>
      <div className="row" style={{ gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
        <section className="col" style={{ gap: 8, flex: "1 1 320px", minWidth: 0 }}>
          <h3 className="dk-section-title">Brokers</h3>
          <div className="dk-card" style={{ padding: 0, overflow: "hidden" }}>
            <SortTable
              ariaLabel="Brokers"
              testId="kafka-brokers"
              rows={cluster.brokers}
              rowKey={(b) => String(b[0])}
              initialSort={{ key: "id", dir: 1 }}
              columns={[
                { key: "id", label: "id", num: true, width: 60, value: (b) => b[0] },
                { key: "host", label: "host:port", value: (b) => b[1], render: (b) => <span className="mono">{b[1]}</span> },
                { key: "leaders", label: "partition leaders", num: true, value: (b) => leaders.get(b[0]) ?? 0 },
              ]}
            />
          </div>
        </section>
        <section className="col" style={{ gap: 8, flex: "1 1 360px", minWidth: 0 }}>
          <h3 className="dk-section-title">Consumer groups by lag</h3>
          <div className="dk-card" style={{ padding: 0, overflow: "hidden" }}>
            {!groups ? (
              <EmptyState size="sm" title="Loading consumer groups…" />
            ) : groupRows.length ? (
              <SortTable
                ariaLabel="Consumer groups by lag"
                rows={groupRows}
                rowKey={(r) => r.name}
                onOpen={onOpenGroups}
                columns={[
                  { key: "name", label: "group", value: (r) => r.name, render: (r) => <span className="mono">{r.name}</span> },
                  { key: "state", label: "state", width: 90, value: (r) => r.state, render: (r) => <Badge tone={stateTone(r.state)}>{r.state || "?"}</Badge> },
                  { key: "lag", label: "total lag", width: "40%", value: (r) => r.lag, render: (r) => <LagBar lag={r.lag} max={maxLag} /> },
                ]}
              />
            ) : (
              <EmptyState size="sm" title="No consumer groups" />
            )}
          </div>
        </section>
      </div>
      <section className="col" style={{ gap: 8, minWidth: 0 }}>
        <h3 className="dk-section-title">Largest topics</h3>
        <div className="dk-card" style={{ padding: 0, overflow: "hidden" }}>
          {biggest.length ? (
            <SortTable
              ariaLabel="Largest topics"
              rows={biggest}
              rowKey={(r) => r.name}
              onOpen={(r) => onOpenTopic(r.name)}
              columns={[
                { key: "name", label: "topic", value: (r) => r.name, render: (r) => <span className="mono">{r.name}</span> },
                { key: "partitions", label: "partitions", num: true, width: 90, value: (r) => r.partitions },
                { key: "messages", label: "messages", width: "40%", value: (r) => r.messages, render: (r) => <ShareBar value={r.messages} max={maxMsgs} /> },
              ]}
            />
          ) : (
            <EmptyState size="sm" title="No topics yet" />
          )}
        </div>
      </section>
    </div>
  );
}

/** A neutral bar for sizes (messages per topic); lag keeps its own warning colour. */
function ShareBar({ value, max }: { value: number; max: number }) {
  return (
    <div className="dk-lag">
      <div className="dk-lag-track">
        <div className="dk-lag-bar" style={{ width: `${(value / Math.max(1, max)) * 100}%`, background: "var(--accent)" }} />
      </div>
      <span className="num">{value.toLocaleString()}</span>
    </div>
  );
}

function TopicsTable({ topics, showInternal, onShowInternal, onOpen, onCreate, onRefresh }: { topics: KTopic[]; showInternal: boolean; onShowInternal: (v: boolean) => void; onOpen: (name: string) => void; onCreate: () => void; onRefresh: () => void }) {
  const [query, setQuery] = useState("");
  const all = useMemo(() => topics.map(topicRow), [topics]);
  const rows = filterTopics(all, query, showInternal);
  const total = filterTopics(all, "", showInternal).length;
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: "8px 12px", gap: 10, borderBottom: "1px solid var(--border-subtle)" }}>
        <div style={{ width: 320, minWidth: 160 }}>
          <Input size="sm" icon={<Search size={12} />} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} placeholder="Search by topic name" aria-label="Search topics" autoFocus />
        </div>
        <Toggle checked={showInternal} onChange={onShowInternal} label={<span className="small">Show internal</span>} />
        <span className="small muted" data-testid="kafka-topic-count">
          {query ? `${rows.length} of ${total} topic(s)` : `${total} topic(s)`}
        </span>
        <span className="grow" />
        <Button size="sm" icon={<RefreshCw size={12} />} onClick={onRefresh}>
          Refresh
        </Button>
        <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={onCreate}>
          Create topic
        </Button>
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "auto" }}>
        {rows.length ? (
          <SortTable
            ariaLabel="Topics"
            testId="kafka-topic-table"
            rows={rows}
            rowKey={(r: TopicRow) => r.name}
            onOpen={(r) => onOpen(r.name)}
            initialSort={{ key: "name", dir: 1 }}
            columns={[
              {
                key: "name",
                label: "topic",
                value: (r) => r.name,
                render: (r) => (
                  <span className="row" style={{ gap: 6 }}>
                    <span className="mono">{r.name}</span>
                    {r.internal && <Badge>internal</Badge>}
                  </span>
                ),
              },
              { key: "partitions", label: "partitions", num: true, width: 110, value: (r) => r.partitions },
              { key: "replication", label: "replication", num: true, width: 110, value: (r) => r.replication },
              { key: "messages", label: "messages", num: true, width: 130, value: (r) => r.messages, render: (r) => r.messages.toLocaleString() },
              { key: "urp", label: "under-replicated", num: true, width: 150, value: (r) => r.underReplicated, render: (r) => (r.underReplicated ? <Badge tone="warning">{r.underReplicated}</Badge> : <span className="muted">0</span>) },
            ]}
          />
        ) : (
          <EmptyState icon={<Search size={18} />} title={query ? `No topic matches “${query}”` : "No topics"} description={query ? "The search is a case-insensitive part of the name." : undefined} />
        )}
      </div>
    </div>
  );
}

function TopicDetail({ connId, topic, tab, onTab, groups, onRefreshGroups, onSent }: { connId: string; topic: KTopic; tab: string; onTab: (v: string) => void; groups: KGroup[] | null; onRefreshGroups: () => void; onSent: () => void }) {
  const consumers = groups ? groupsOnTopic(groups, topic.name) : null;
  return (
    <Tabs
      value={tab}
      onChange={onTab}
      variant="compact"
      keepMounted
      tabs={[
        { value: "overview", label: "Overview", content: <TopicOverview topic={topic} /> },
        { value: "messages", label: "Messages", content: <Messages connId={connId} topic={topic} /> },
        { value: "consumers", label: "Consumers", count: consumers?.length, content: <TopicConsumers groups={consumers} onRefresh={onRefreshGroups} /> },
        { value: "produce", label: "Produce", content: <Produce connId={connId} topic={topic} onSent={onSent} /> },
      ]}
    />
  );
}

function TopicOverview({ topic }: { topic: KTopic }) {
  const r = topicRow(topic);
  const parts = topic.partitions;
  const maxMsgs = Math.max(1, ...parts.map((p) => p.high - p.low));
  return (
    <div className="col" style={{ gap: 16, padding: 16, overflow: "auto", height: "100%" }}>
      <div className="dk-stats">
        <Stat icon={<Layers size={12} />} label="Partitions" value={r.partitions} />
        <Stat icon={<Server size={12} />} label="Replication factor" value={r.replication} />
        <Stat icon={<Rows3 size={12} />} label="Messages" value={r.messages} />
        <Stat icon={<AlertTriangle size={12} />} label="Under-replicated" value={r.underReplicated} tone={r.underReplicated ? "warning" : undefined} />
      </div>
      <div className="dk-card" style={{ padding: 0, overflow: "hidden" }}>
        <SortTable
          ariaLabel="Partitions"
          testId="kafka-partitions"
          rows={parts}
          rowKey={(p) => String(p.id)}
          initialSort={{ key: "id", dir: 1 }}
          columns={[
            { key: "id", label: "partition", num: true, width: 90, value: (p) => p.id },
            { key: "leader", label: "leader", num: true, width: 80, value: (p) => p.leader },
            { key: "replicas", label: "replicas", value: (p) => p.replicas.join(","), render: (p) => <span className="mono">{p.replicas.join(", ")}</span> },
            {
              key: "isr",
              label: "isr",
              value: (p) => p.isr.join(","),
              render: (p) => (
                <span className="mono" style={{ color: p.isr.length < p.replicas.length ? "var(--warning)" : undefined }} title={p.isr.length < p.replicas.length ? "Under-replicated" : undefined}>
                  {p.isr.join(", ")}
                </span>
              ),
            },
            { key: "low", label: "low", num: true, width: 100, value: (p) => p.low },
            { key: "high", label: "high", num: true, width: 100, value: (p) => p.high },
            { key: "messages", label: "messages", width: "26%", value: (p) => p.high - p.low, render: (p) => <ShareBar value={p.high - p.low} max={maxMsgs} /> },
          ]}
          footer={
            <tfoot>
              <tr>
                <td colSpan={4}>Total · {parts.length} partition(s)</td>
                <td className="num">{parts.reduce((n, p) => n + p.low, 0).toLocaleString()}</td>
                <td className="num">{parts.reduce((n, p) => n + p.high, 0).toLocaleString()}</td>
                <td className="num">{r.messages.toLocaleString()}</td>
              </tr>
            </tfoot>
          }
        />
      </div>
    </div>
  );
}

function TopicConsumers({ groups, onRefresh }: { groups: KGroup[] | null; onRefresh: () => void }) {
  if (!groups) return <EmptyState title="Loading consumer groups…" />;
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: "8px 12px", borderBottom: "1px solid var(--border-subtle)" }}>
        <span className="small muted grow">{groups.length} group(s) with committed offsets on this topic · lag = high watermark − committed offset</span>
        <Button size="sm" icon={<RefreshCw size={12} />} onClick={onRefresh}>
          Refresh
        </Button>
      </div>
      <div className="grow col" style={{ minHeight: 0, overflow: "auto", gap: 12, padding: 12 }} data-testid="kafka-topic-consumers">
        {groups.length === 0 && <EmptyState icon={<Users size={20} />} title="No consumer group reads this topic" />}
        {groups.map((g) => (
          <section key={g.name} className="dk-card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="row small" style={{ padding: "8px 12px", gap: 8, borderBottom: "1px solid var(--border-subtle)" }}>
              <Users size={13} className="muted" />
              <b className="mono">{g.name}</b>
              <Badge tone={stateTone(g.state)}>{g.state || "?"}</Badge>
              <span className="muted">{g.members.length} member(s)</span>
              <span className="grow" />
              <span>
                lag <b>{g.totalLag.toLocaleString()}</b>
              </span>
            </div>
            <LagTable offsets={g.offsets} hideTopic />
          </section>
        ))}
      </div>
    </div>
  );
}

const stateTone = (s: string) => (s === "Stable" ? "success" : s === "Empty" ? "neutral" : s === "Dead" ? "danger" : "warning");

function GroupsPage({ groups, onRefresh, onOpenTopic }: { groups: KGroup[] | null; onRefresh: () => void; onOpenTopic: (name: string) => void }) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  if (!groups) return <EmptyState title="Loading consumer groups…" />;
  const q = query.trim().toLowerCase();
  const rows = groups.map(groupRow).filter((r) => !q || r.name.toLowerCase().includes(q) || r.state.toLowerCase().includes(q));
  const maxLag = Math.max(1, ...rows.map((r) => r.lag));
  // Without a pick, the detail shows the group with the most lag: the one worth looking at first.
  const top = rows.reduce<GroupRow | undefined>((best, r) => (!best || r.lag > best.lag ? r : best), undefined);
  const g = groups.find((x) => x.name === sel) ?? groups.find((x) => x.name === top?.name);
  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row" style={{ padding: "8px 12px", gap: 10, borderBottom: "1px solid var(--border-subtle)" }}>
        <div style={{ width: 320, minWidth: 160 }}>
          <Input size="sm" icon={<Search size={12} />} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} placeholder="Search by group id or state" aria-label="Search consumer groups" />
        </div>
        <span className="small muted grow">{q ? `${rows.length} of ${groups.length}` : groups.length} group(s) · lag = high watermark − committed offset</span>
        <Button size="sm" icon={<RefreshCw size={12} />} onClick={onRefresh}>
          Refresh
        </Button>
      </div>
      {groups.length === 0 ? (
        <EmptyState icon={<Users size={20} />} title="No consumer groups" />
      ) : (
        <div className="grow" style={{ minHeight: 0 }}>
          <Split id="kafka-groups-v2" sizes={["52%", "48%"]} minSizes={["30%", "25%"]}>
            <div style={{ overflow: "auto", height: "100%" }}>
              {rows.length ? (
                <SortTable
                  ariaLabel="Consumer groups"
                  testId="kafka-groups"
                  rows={rows}
                  rowKey={(r: GroupRow) => r.name}
                  selected={g?.name ?? null}
                  onOpen={(r) => setSel(r.name)}
                  rowData={(r) => ({ lag: r.lag, group: r.name })}
                  initialSort={{ key: "lag", dir: -1 }}
                  columns={[
                    { key: "name", label: "group", value: (r) => r.name, render: (r) => <span className="mono">{r.name}</span> },
                    { key: "state", label: "state", width: 90, value: (r) => r.state, render: (r) => <Badge tone={stateTone(r.state)}>{r.state || "?"}</Badge> },
                    { key: "members", label: "members", num: true, width: 90, value: (r) => r.members },
                    { key: "topics", label: "topics", num: true, width: 70, value: (r) => r.topics },
                    { key: "lag", label: "total lag", width: "30%", value: (r) => r.lag, render: (r) => <LagBar lag={r.lag} max={maxLag} /> },
                  ]}
                />
              ) : (
                <EmptyState size="sm" icon={<Search size={16} />} title={`No group matches “${query}”`} />
              )}
            </div>
            {g ? (
              <div className="col fill" style={{ gap: 0, borderLeft: "1px solid var(--border-subtle)" }} data-testid="kafka-group-detail">
                <div className="row small" style={{ padding: "8px 12px", gap: 8, borderBottom: "1px solid var(--border-subtle)" }}>
                  <b className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {g.name}
                  </b>
                  <Badge tone={stateTone(g.state)}>{g.state || "?"}</Badge>
                  <span className="muted">{g.members.length} member(s)</span>
                  {g.protocol && <span className="muted">{g.protocol}</span>}
                  <span className="grow" />
                  <span>
                    total lag <b>{g.totalLag.toLocaleString()}</b>
                  </span>
                </div>
                <div className="grow" style={{ minHeight: 0, overflow: "auto" }}>
                  <LagTable offsets={g.offsets} onOpenTopic={onOpenTopic} />
                  {g.members.length > 0 && (
                    <>
                      <h3 className="dk-section-title" style={{ padding: "12px 12px 6px" }}>
                        Members
                      </h3>
                      <KvTable rows={g.members.map(([id, client, host]) => [id, `${client} · ${host}`])} />
                    </>
                  )}
                </div>
              </div>
            ) : (
              <span />
            )}
          </Split>
        </div>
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

  const shown = useMemo(() => (filter.trim() ? msgs.filter((m) => messageMatches(m, filter)) : msgs), [msgs, filter]);
  const selIndex = sel === undefined ? -1 : shown.findIndex((m) => idOf(m) === sel);
  const selected = selIndex >= 0 ? shown[selIndex] : undefined;
  const parsed = useMemo(() => {
    try {
      return selected?.value ? JSON.parse(selected.value) : undefined;
    } catch {
      return undefined;
    }
  }, [selected]);
  const pretty = parsed !== undefined ? JSON.stringify(parsed, null, 2) : (selected?.value ?? "");

  const detail = selected ? (
    <Tabs
      value={detailTab}
      onChange={setDetailTab}
      variant="compact"
      actions={
        <>
          <IconButton label="Copy value" size="sm" onClick={() => copy(pretty, "Value")}>
            <Copy size={12} />
          </IconButton>
          <IconButton label="Copy message as JSON" size="sm" onClick={() => copy(JSON.stringify({ ...selected, value: parsed ?? selected.value }, null, 2), "Message")}>
            <Rows3 size={12} />
          </IconButton>
        </>
      }
      tabs={[
        {
          value: "value",
          label: "Value",
          content: (
            <div style={{ padding: 10, overflow: "auto", height: "100%" }} data-testid="kafka-detail">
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
          content: selected.headers.length ? <KvTable rows={selected.headers.map(([k, v]) => [k, v])} /> : <EmptyState size="sm" title="No headers" />,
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
        <Select size="sm" width={92} value={max} onChange={setMax} options={LIMITS.map((l) => ({ value: l, label: `Limit ${l}` }))} ariaLabel="Message limit" />
        <Button size="sm" variant="primary" icon={<Download size={12} />} loading={loading} onClick={consume} data-testid="kafka-consume">
          Consume
        </Button>
        <Toggle checked={live} onChange={setLive} label={<span className="row small" style={{ gap: 4, whiteSpace: "nowrap" }}><Radio size={12} style={{ color: live ? "var(--danger)" : undefined }} /> Live tail</span>} />
        <div className="grow" style={{ minWidth: 140 }}>
          <Input size="sm" icon={<Search size={12} />} value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setFilter("")} placeholder="Search key, value or headers" aria-label="Search messages" />
        </div>
        <span className="small muted" style={{ whiteSpace: "nowrap" }} data-testid="kafka-message-count">
          {filter.trim() ? `${shown.length} of ${msgs.length}` : `${msgs.length} message(s)`}
        </span>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>
        <Split id="kafka-msgs" sizes={["62%", "38%"]} minSizes={["30%", "20%"]}>
          {shown.length ? (
            <DataGrid
              columns={[{ name: "partition", width: 80 }, { name: "offset", width: 72 }, { name: "key", width: 110 }, { name: "value", width: 320 }, { name: "headers", width: 76 }, { name: "size", width: 64 }, { name: "timestamp", width: 196 }]}
              rows={shown.map((m) => [m.partition, m.offset, m.key, m.value, m.headers.length, m.size, m.timestamp ? new Date(m.timestamp).toISOString() : null])}
              selectedRow={selIndex >= 0 ? selIndex : undefined}
              onSelectRow={(i) => setSel(shown[i] ? idOf(shown[i]) : undefined)}
              ariaLabel="Messages"
            />
          ) : (
            <EmptyState size="sm" title={loading ? "Reading…" : msgs.length ? `No message matches “${filter.trim()}”` : "No messages. Change the start position or produce one."} />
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

/** Committed offsets per partition, with the lag drawn as a bar scaled to the largest lag in the list. */
function LagTable({ offsets, hideTopic, onOpenTopic }: { offsets: KGroup["offsets"]; hideTopic?: boolean; onOpenTopic?: (name: string) => void }) {
  const maxLag = Math.max(1, ...offsets.map((o) => o.lag));
  return (
    <table className="dk-lag-table" aria-label="Group offsets">
      <thead>
        <tr>
          {!hideTopic && <th>topic</th>}
          <th className="num">partition</th>
          <th className="num">committed</th>
          <th className="num">high</th>
          <th style={{ width: "40%" }}>lag</th>
        </tr>
      </thead>
      <tbody>
        {offsets.map((o) => (
          <tr key={`${o.topic}:${o.partition}`}>
            {!hideTopic && (
              <td className="mono">
                {onOpenTopic ? (
                  <button className="dk-crumb mono" style={{ padding: 0 }} onClick={() => onOpenTopic(o.topic)} title={`Open ${o.topic}`}>
                    {o.topic}
                  </button>
                ) : (
                  o.topic
                )}
              </td>
            )}
            <td className="num">{o.partition}</td>
            <td className="num">{o.committed.toLocaleString()}</td>
            <td className="num">{o.high.toLocaleString()}</td>
            <td>
              <LagBar lag={o.lag} max={maxLag} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
