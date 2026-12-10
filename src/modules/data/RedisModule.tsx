import { useEffect, useMemo, useRef, useState } from "react";
import { Layers, Plug, Plus, Search, RefreshCw, Clock, Terminal, Trash2, Timer, ChevronDown } from "lucide-react";
import { Badge, Button, Callout, Chips, DataGrid, Dialog, EmptyState, Field, IconButton, Input, JsonViewer, Panel, Select, Spinner, Split, Toolbar, toast, Toggle, useRegisterCommands, confirmDialog, promptDialog, Kbd } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import { errorText, redis, secrets, uid, type RedisConfigWire, type RedisKey, type RedisValue } from "../../lib/ipc";
import { loadWorkspaceConnections, mergeConnections } from "../../lib/connections";
import { persisted } from "../../lib/settings";

interface SavedRedis {
  id: string;
  name: string;
  config: RedisConfigWire;
}
const store = persisted<SavedRedis[]>("devkit.redis.connections", []);

const TYPES = ["", "string", "hash", "list", "set", "zset", "stream"];
const TYPE_TONE: Record<string, "accent" | "success" | "warning" | "info" | "danger" | "neutral"> = { string: "accent", hash: "success", list: "warning", set: "info", zset: "danger", stream: "neutral" };

export function fmtTtl(ms: number) {
  if (ms === -1) return "no expiry";
  if (ms === -2) return "expired";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export default function RedisModule() {
  const [conns, setConns] = useState<SavedRedis[]>(store.load);
  useEffect(() => {
    loadWorkspaceConnections<typeof conns[number]["config"]>("redis").then((ws) => ws.length && setConns((cur) => mergeConnections(cur, ws)));
  }, []);
  const [activeId, setActiveId] = useState<string | null>(conns[0]?.id ?? null);
  const [info, setInfo] = useState<Awaited<ReturnType<typeof redis.connect>> | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [editing, setEditing] = useState<SavedRedis | null>(null);
  const [pattern, setPattern] = useState("*");
  const [typeFilter, setTypeFilter] = useState("");
  const [keys, setKeys] = useState<RedisKey[]>([]);
  const [cursor, setCursor] = useState("0");
  const [scanning, setScanning] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [value, setValue] = useState<RedisValue | null>(null);
  const [valueError, setValueError] = useState<string | null>(null);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const active = conns.find((c) => c.id === activeId) ?? null;
  const connId = active ? `redis-${active.id}` : "";

  const connect = async (c: SavedRedis) => {
    setConnecting(true);
    try {
      const i = await redis.connect(`redis-${c.id}`, c.config);
      setInfo(i);
      setActiveId(c.id);
      setKeys([]);
      setSelected(null);
      setValue(null);
      await scan(true, `redis-${c.id}`);
    } catch (e) {
      toast.error(`Cannot connect to ${c.name}`, errorText(e));
    } finally {
      setConnecting(false);
    }
  };

  /** One SCAN page (COUNT 500). `fresh` restarts from cursor 0. Never uses KEYS. */
  const scan = async (fresh: boolean, id = connId) => {
    setScanning(true);
    try {
      let cur = fresh ? "0" : cursor;
      let got: RedisKey[] = fresh ? [] : keys;
      // Keep scanning until we have something to show or the cursor wraps (sparse matches).
      for (let i = 0; i < 20; i++) {
        const page = await redis.scan(id, cur, pattern, 500, typeFilter);
        got = [...got, ...page.keys];
        cur = page.cursor;
        if (cur === "0" || got.length >= (fresh ? 200 : keys.length + 200)) break;
      }
      const seen = new Set<string>();
      setKeys(got.filter((k) => (seen.has(k.key) ? false : (seen.add(k.key), true))));
      setCursor(cur);
    } catch (e) {
      toast.error("SCAN failed", errorText(e));
    } finally {
      setScanning(false);
    }
  };

  const open = async (key: string) => {
    setSelected(key);
    setValueError(null);
    try {
      setValue(await redis.get(connId, key));
    } catch (e) {
      setValue(null);
      setValueError(errorText(e));
    }
  };

  useRegisterCommands("redis", [{ id: "redis-new", title: "New Redis connection", group: "Redis", icon: <Plus size={15} />, run: () => setEditing({ id: uid(), name: "Local Redis", config: { host: "127.0.0.1", port: 6379, db: 0 } }) }, ...conns.map((c) => ({ id: `redis-c-${c.id}`, title: `Connect: ${c.name}`, group: "Redis", icon: <Layers size={15} />, run: () => connect(c) }))], [conns]);

  const tree = (
    <Panel>
      <div className="col fill" style={{ gap: 0 }}>
        <div className="col" style={{ padding: 10, gap: 8, borderBottom: "1px solid var(--border-subtle)" }}>
          <div className="row">
            <Select value={activeId ?? undefined} onChange={(id) => setActiveId(id)} options={conns.map((c) => ({ value: c.id, label: c.name, hint: `${c.config.host}:${c.config.port ?? 6379}/${c.config.db ?? 0}` }))} placeholder="Connection…" width="100%" ariaLabel="Redis connection" />
            <IconButton label="New connection" onClick={() => setEditing({ id: uid(), name: "Local Redis", config: { host: "127.0.0.1", port: 6379, db: 0 } })}>
              <Plus size={14} />
            </IconButton>
          </div>
          {active && (
            <Button variant={info ? "default" : "primary"} icon={<Plug size={14} />} loading={connecting} onClick={() => connect(active)} data-testid="redis-connect">
              {info ? "Reconnect" : "Connect"}
            </Button>
          )}
          {info && (
            <>
              <Input icon={<Search size={13} />} mono size="sm" value={pattern} onChange={(e) => setPattern(e.target.value)} onKeyDown={(e) => e.key === "Enter" && scan(true)} aria-label="Key pattern" placeholder="user:*" />
              <Chips value={typeFilter} onChange={(t) => (setTypeFilter(t), setTimeout(() => scan(true), 0))} options={TYPES.map((t) => ({ value: t, label: t || "all" }))} ariaLabel="Type filter" />
            </>
          )}
        </div>
        <div className="grow" style={{ overflow: "auto", padding: 4 }} data-testid="redis-keys">
          {keys.map((k) => (
            <button key={k.key} className="dk-tree-row" aria-selected={k.key === selected} style={{ border: 0, width: "100%", background: k.key === selected ? undefined : "transparent", paddingLeft: 6 }} onClick={() => open(k.key)}>
              <Badge tone={TYPE_TONE[k.type] ?? "neutral"}>{k.type.slice(0, 4).toUpperCase()}</Badge>
              <span className="dk-tree-label mono small">{k.key}</span>
              {k.ttl >= 0 && (
                <span className="dk-tree-meta" title={`TTL ${fmtTtl(k.ttl)}`}>
                  <Clock size={10} /> {fmtTtl(k.ttl)}
                </span>
              )}
            </button>
          ))}
          {info && !keys.length && !scanning && <EmptyState title="No keys match" description={`Pattern ${pattern}`} />}
          {!info && <EmptyState icon={<Layers size={20} />} title="Not connected" />}
        </div>
        {info && (
          <div className="row small" style={{ padding: "6px 10px", borderTop: "1px solid var(--border-subtle)" }}>
            <span className="muted grow">
              {keys.length} loaded · {cursor === "0" ? "scan complete" : `cursor ${cursor}`}
            </span>
            {scanning && <Spinner />}
            <Button size="sm" variant="ghost" icon={<ChevronDown size={12} />} disabled={cursor === "0" || scanning} onClick={() => scan(false)}>
              More
            </Button>
            <IconButton label="Rescan" size="sm" onClick={() => scan(true)}>
              <RefreshCw size={12} />
            </IconButton>
          </div>
        )}
      </div>
    </Panel>
  );

  const viewer = (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-surface)" }}>
      <Toolbar>
        {info ? (
          <>
            <Badge tone="success">Redis {info.version}</Badge>
            <span className="small muted">
              {info.mode} · {info.dbSize.toLocaleString()} keys in db {active?.config.db ?? 0}
            </span>
          </>
        ) : (
          <span className="muted">Not connected</span>
        )}
        <span className="grow" />
        <Toggle checked={consoleOpen} onChange={setConsoleOpen} label={<span className="row small" style={{ gap: 4 }}><Terminal size={13} /> Console</span>} />
      </Toolbar>
      <div className="grow" style={{ minHeight: 0 }}>
        {consoleOpen && info ? (
          <Split id="redis-viewer" orientation="vertical" sizes={["62%", "38%"]}>
            <KeyViewer value={value} error={valueError} connId={connId} onChanged={() => selected && open(selected)} onDeleted={() => (setSelected(null), setValue(null), scan(true))} />
            <RedisConsole connId={connId} onRan={() => selected && open(selected)} />
          </Split>
        ) : (
          <KeyViewer value={value} error={valueError} connId={connId} onChanged={() => selected && open(selected)} onDeleted={() => (setSelected(null), setValue(null), scan(true))} />
        )}
      </div>
    </div>
  );

  return (
    <div className="fill">
      <Split id="redis-main" sizes={["28%", "72%"]} minSizes={["15%", "40%"]}>
        {tree}
        {viewer}
      </Split>
      {editing && (
        <RedisConnDialog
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
    </div>
  );
}

function KeyViewer({ value, error, connId, onChanged, onDeleted }: { value: RedisValue | null; error: string | null; connId: string; onChanged: () => void; onDeleted: () => void }) {
  const parsedJson = useMemo(() => {
    if (value?.type !== "string" || typeof value.value !== "string") return undefined;
    try {
      const v = JSON.parse(value.value);
      return typeof v === "object" && v !== null ? v : undefined;
    } catch {
      return undefined;
    }
  }, [value]);
  if (error) return <div style={{ padding: 12 }}><Callout tone="danger">{error}</Callout></div>;
  if (!value) return <EmptyState icon={<Layers size={20} />} title="Pick a key" description="Keys are listed with SCAN, a page at a time, so large databases stay responsive." />;
  const v = value.value as unknown[];
  let body;
  if (value.type === "string") body = parsedJson !== undefined ? <div style={{ overflow: "auto", height: "100%" }}><JsonViewer value={parsedJson} /></div> : <CodeEditor value={String(value.value ?? "")} readOnly flat ariaLabel="String value" />;
  else if (value.type === "hash") body = <DataGrid columns={[{ name: "field" }, { name: "value" }]} rows={(v as [unknown, unknown][]).map(([f, x]) => [String(f), typeof x === "string" ? x : JSON.stringify(x)])} ariaLabel="Hash fields" />;
  else if (value.type === "list" || value.type === "set") body = <DataGrid columns={[{ name: value.type === "list" ? "index" : "#" }, { name: "value" }]} rows={v.map((x, i) => [i, typeof x === "string" ? x : JSON.stringify(x)])} ariaLabel="Items" />;
  else if (value.type === "zset") body = <DataGrid columns={[{ name: "member" }, { name: "score", type: "double" }]} rows={(v as [unknown, unknown][]).map(([m, s]) => [String(m), Number(s)])} ariaLabel="Sorted set" />;
  else body = <div style={{ overflow: "auto", height: "100%" }}><JsonViewer value={value.value} /></div>;

  return (
    <div className="col fill" style={{ gap: 0 }} data-testid="redis-value">
      <div className="row" style={{ padding: "8px 12px", borderBottom: "1px solid var(--border-subtle)", flexWrap: "wrap" }}>
        <Badge tone={TYPE_TONE[value.type] ?? "neutral"}>{value.type.toUpperCase()}</Badge>
        <span className="mono" style={{ fontWeight: 600 }}>{value.key}</span>
        <span className="small muted">
          {value.type === "string" ? `${value.length} bytes` : `${value.length.toLocaleString()} items`}
          {value.truncated && ` (first ${v.length} shown)`}
          {value.encoding && ` · ${value.encoding}`}
          {value.memory !== null && ` · ${value.memory} B in memory`}
        </span>
        <span className="grow" />
        <Badge tone={value.ttl >= 0 ? "warning" : "neutral"}>
          <Timer size={10} /> {fmtTtl(value.ttl)}
        </Badge>
        <Button
          size="sm"
          onClick={async () => {
            const s = await promptDialog({ title: `TTL for ${value.key}`, description: "Seconds until expiry. Empty or -1 removes the TTL (PERSIST).", initial: value.ttl > 0 ? String(Math.round(value.ttl / 1000)) : "" });
            if (s === null) return;
            const n = s.trim() === "" ? -1 : Number(s);
            if (Number.isNaN(n)) return toast.error("Not a number");
            await redis.setTtl(connId, value.key, n).catch((e) => toast.error("TTL failed", errorText(e)));
            onChanged();
          }}
        >
          Set TTL
        </Button>
        <IconButton
          label="Delete key"
          size="sm"
          onClick={async () => {
            if (!(await confirmDialog({ title: `Delete ${value.key}?`, description: "Runs DEL on the server. This cannot be undone.", danger: true, confirmLabel: "Delete" }))) return;
            const r = await redis.exec(connId, `DEL "${value.key.replace(/(["\\])/g, "\\$1")}"`);
            if (r.ok) onDeleted();
            else toast.error("DEL failed", String(r.value));
          }}
        >
          <Trash2 size={13} />
        </IconButton>
      </div>
      <div className="grow" style={{ minHeight: 0 }}>{body}</div>
    </div>
  );
}

interface ConsoleLine {
  cmd: string;
  ok: boolean;
  value: unknown;
  ms: number;
}

function RedisConsole({ connId, onRan }: { connId: string; onRan: () => void }) {
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [input, setInput] = useState("");
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [lines]);
  const exec = async () => {
    const cmd = input.trim();
    if (!cmd) return;
    setInput("");
    setHist((h) => [cmd, ...h.filter((x) => x !== cmd)].slice(0, 100));
    setHi(-1);
    try {
      const r = await redis.exec(connId, cmd);
      setLines((l) => [...l, { cmd, ok: r.ok, value: r.value, ms: r.elapsed_ms }]);
      if (r.ok && /^(set|del|expire|persist|hset|hdel|lpush|rpush|sadd|zadd|xadd|incr|decr|rename)/i.test(cmd)) onRan();
    } catch (e) {
      setLines((l) => [...l, { cmd, ok: false, value: errorText(e), ms: 0 }]);
    }
  };
  const fmt = (v: unknown): string => (v === null ? "(nil)" : typeof v === "string" ? JSON.stringify(v) : typeof v === "number" ? `(integer) ${v}` : JSON.stringify(v, null, 2));
  return (
    <div className="col fill" style={{ gap: 0, background: "var(--bg-sunken)" }}>
      <div className="grow mono small dk-selectable" style={{ overflow: "auto", padding: "8px 12px" }} data-testid="redis-console">
        {lines.length === 0 && <div className="muted">Type a command, e.g. INFO keyspace, HGETALL user:1, SCAN 0 MATCH order:* COUNT 100</div>}
        {lines.map((l, i) => (
          <div key={i} style={{ marginBottom: 6 }}>
            <div>
              <span style={{ color: "var(--accent-text)" }}>›</span> {l.cmd} <span className="muted">({l.ms.toFixed(1)} ms)</span>
            </div>
            <pre style={{ margin: 0, whiteSpace: "pre-wrap", color: l.ok ? "var(--text-primary)" : "var(--danger)" }}>{l.ok ? fmt(l.value) : `(error) ${String(l.value)}`}</pre>
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="row" style={{ padding: 8, borderTop: "1px solid var(--border-subtle)" }}>
        <Input
          mono
          wrapperClassName="grow"
          icon={<span style={{ color: "var(--accent-text)" }}>›</span>}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          aria-label="Redis command"
          placeholder="GET key"
          onKeyDown={(e) => {
            if (e.key === "Enter") exec();
            if (e.key === "ArrowUp" && hist.length) {
              const n = Math.min(hist.length - 1, hi + 1);
              setHi(n);
              setInput(hist[n]);
            }
            if (e.key === "ArrowDown") {
              const n = hi - 1;
              setHi(n);
              setInput(n >= 0 ? hist[n] : "");
            }
          }}
        />
        <span className="small muted"><Kbd keys="Enter" /></span>
      </div>
    </div>
  );
}

function RedisConnDialog({ conn, onClose, onSave }: { conn: SavedRedis; onClose: () => void; onSave: (c: SavedRedis) => void }) {
  const [c, setC] = useState(structuredClone(conn));
  const [pw, setPw] = useState("");
  const set = (p: Partial<RedisConfigWire>) => setC({ ...c, config: { ...c.config, ...p } });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Redis connection"
      footer={
        <Button
          variant="primary"
          data-testid="redis-save"
          onClick={async () => {
            const out = structuredClone(c);
            if (pw) {
              const name = out.config.passwordSecret || `redis/${out.id}/password`;
              await secrets.set(name, pw).catch((e) => toast.error("Keychain error", errorText(e)));
              out.config.passwordSecret = name;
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
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="grow">
            <Field label="Host">
              <Input mono value={c.config.host} onChange={(e) => set({ host: e.target.value })} aria-label="Host" />
            </Field>
          </div>
          <div style={{ width: 100 }}>
            <Field label="Port">
              <Input mono value={String(c.config.port ?? 6379)} onChange={(e) => set({ port: Number(e.target.value) || 6379 })} aria-label="Port" />
            </Field>
          </div>
          <div style={{ width: 110 }}>
            <Field label="Database">
              <Select value={String(c.config.db ?? 0)} onChange={(v) => set({ db: Number(v) })} options={Array.from({ length: 16 }, (_, i) => ({ value: String(i), label: `db ${i}` }))} ariaLabel="Database index" />
            </Field>
          </div>
        </div>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="grow">
            <Field label="Username (ACL)">
              <Input mono value={c.config.username ?? ""} onChange={(e) => set({ username: e.target.value })} placeholder="default" aria-label="Username" />
            </Field>
          </div>
          <div className="grow">
            <Field label="Password" hint={c.config.passwordSecret ? `In keychain as ${c.config.passwordSecret}` : "Saved to the OS keychain."}>
              <Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} aria-label="Password" />
            </Field>
          </div>
        </div>
        <Toggle checked={!!c.config.tls} onChange={(tls) => set({ tls })} label="TLS (rediss://)" />
      </div>
    </Dialog>
  );
}
