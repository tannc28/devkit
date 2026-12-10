import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type TextareaHTMLAttributes } from "react";
import { KeyRound, Binary, Link2, Fingerprint, Clock, Braces, GitCompare, Regex, CalendarClock, Hash, Copy, RefreshCw } from "lucide-react";
import cronstrue from "cronstrue";
import { CronExpressionParser } from "cron-parser";
import { Badge, Button, Callout, Checkbox, Chips, EmptyState, Field, IconButton, Input, JsonViewer, Panel, Segmented, Slider, Split, Textarea, toast, Tooltip, useRegisterCommands } from "../../ds";
import { flashStatus } from "../../lib/status";
import { CodeEditor, DiffViewer } from "../../ds/components/code";
import { errorText, hashText } from "../../lib/ipc";
import { b64decode, b64encode, decodeJwt, formatJson, parseTimestamp, regexMatches, relative, uuidInfo, uuidv7 } from "./tools";

type ToolId = "jwt" | "base64" | "url" | "uuid" | "time" | "json" | "diff" | "regex" | "cron" | "hash";
const TOOLS: { id: ToolId; title: string; icon: ReactNode; hint: string }[] = [
  { id: "jwt", title: "JWT decoder", icon: <KeyRound size={15} />, hint: "header, payload, expiry" },
  { id: "base64", title: "Base64", icon: <Binary size={15} />, hint: "encode / decode, URL-safe" },
  { id: "url", title: "URL encode", icon: <Link2 size={15} />, hint: "component / full URL, parse" },
  { id: "uuid", title: "UUID", icon: <Fingerprint size={15} />, hint: "v4 / v7, inspect" },
  { id: "time", title: "Timestamp", icon: <Clock size={15} />, hint: "Unix s/ms/µs/ns ⇄ dates" },
  { id: "json", title: "JSON format", icon: <Braces size={15} />, hint: "pretty, minify, sort keys" },
  { id: "diff", title: "JSON / text diff", icon: <GitCompare size={15} />, hint: "side by side" },
  { id: "regex", title: "Regex tester", icon: <Regex size={15} />, hint: "matches, groups" },
  { id: "cron", title: "Cron explainer", icon: <CalendarClock size={15} />, hint: "in words + next runs" },
  { id: "hash", title: "Hash", icon: <Hash size={15} />, hint: "MD5, SHA-1/256/384/512, HMAC" },
];

const copy = (s: string) => navigator.clipboard.writeText(s).then(() => flashStatus("Copied"));

/** A textarea as tall as its content (between 3 lines and `max` px), so three lines never sit in a 230 px box. */
function GrowTextarea({ max = 320, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { max?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(max, el.scrollHeight + 2)}px`;
  }, [props.value, max]);
  return <Textarea ref={ref} rows={3} {...props} style={{ minHeight: 0, resize: "vertical", ...props.style }} />;
}

export default function UtilsModule() {
  const [tool, setTool] = useState<ToolId>(() => (localStorage.getItem("devkit.utils.tool") as ToolId) || "jwt");
  const pick = (t: ToolId) => {
    setTool(t);
    localStorage.setItem("devkit.utils.tool", t);
  };
  useRegisterCommands("utils", TOOLS.map((t) => ({ id: `util-${t.id}`, title: t.title, group: "Utilities", icon: t.icon, keywords: [t.hint], run: () => pick(t.id) })), []);
  const body: Record<ToolId, ReactNode> = { jwt: <JwtTool />, base64: <Base64Tool />, url: <UrlTool />, uuid: <UuidTool />, time: <TimeTool />, json: <JsonTool />, diff: <DiffTool />, regex: <RegexTool />, cron: <CronTool />, hash: <HashTool /> };
  return (
    <Split id="utils-main" sizes={["200px", "80%"]} minSizes={["150px", "50%"]}>
      <Panel title="Utilities">
        <div className="col" style={{ padding: 6, gap: 2 }} role="listbox" aria-label="Tools">
          {TOOLS.map((t) => (
            <Tooltip key={t.id} content={t.hint} side="right">
              <button role="option" aria-selected={t.id === tool} aria-description={t.hint} className="dk-tree-row" style={{ border: 0, width: "100%", height: 28, background: t.id === tool ? undefined : "transparent", paddingLeft: 8, gap: 8 }} onClick={() => pick(t.id)} data-tool={t.id}>
                <span className="dk-tree-icon">{t.icon}</span>
                <span className="dk-tree-label">{t.title}</span>
              </button>
            </Tooltip>
          ))}
        </div>
      </Panel>
      <div className="fill" style={{ background: "var(--bg-surface)", overflow: "auto" }} data-testid={`tool-${tool}`}>
        {body[tool]}
      </div>
    </Split>
  );
}

function TwoPane({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="fill" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, padding: 14, minHeight: "100%" }}>
      <div className="col" style={{ minWidth: 0, gap: 10 }}>
        {left}
      </div>
      <div className="col" style={{ minWidth: 0, gap: 10 }}>
        {right}
      </div>
    </div>
  );
}

const SAMPLE_JWT = `${b64encode('{"alg":"HS256","typ":"JWT"}', true)}.${b64encode(JSON.stringify({ sub: "1234567890", name: "Ada Lovelace", role: "admin", iat: 1765324800, exp: 1765411200 }), true)}.c2lnbmF0dXJlLW5vdC12ZXJpZmllZA`;

function JwtTool() {
  const [t, setT] = useState(SAMPLE_JWT);
  const d = useMemo(() => {
    try {
      return { ok: decodeJwt(t) };
    } catch (e) {
      return { err: errorText(e) };
    }
  }, [t]);
  return (
    <TwoPane
      left={
        <Field label="Token">
          <GrowTextarea value={t} onChange={(e) => setT(e.target.value)} aria-label="JWT" />
          <span className="small muted">Decoded locally. The signature is not verified.</span>
        </Field>
      }
      right={
        d.err ? (
          <Callout tone="danger">{d.err}</Callout>
        ) : (
          <>
            <div className="row" style={{ flexWrap: "wrap" }}>
              {d.ok!.claims.map((c) => (
                <Badge key={c.name} tone={c.state === "expired" ? "danger" : c.state === "future" ? "warning" : c.state === "ok" ? "success" : "info"}>
                  {c.name}: {c.value} {c.state === "expired" ? "· EXPIRED" : c.state === "future" ? "· not yet valid" : ""}
                </Badge>
              ))}
            </div>
            <span className="dk-label">Header</span>
            <div className="dk-card" style={{ padding: 0 }}>
              <JsonViewer value={d.ok!.header} />
            </div>
            <span className="dk-label">Payload</span>
            <div className="dk-card" style={{ padding: 0 }}>
              <JsonViewer value={d.ok!.payload} />
            </div>
          </>
        )
      }
    />
  );
}

function Base64Tool() {
  const [mode, setMode] = useState<"encode" | "decode">("encode");
  const [urlSafe, setUrlSafe] = useState(false);
  const [input, setInput] = useState("Xin chào DevKit ✓");
  let out = "";
  let err = "";
  try {
    out = mode === "encode" ? b64encode(input, urlSafe) : b64decode(input);
  } catch (e) {
    err = errorText(e);
  }
  return (
    <TwoPane
      left={
        <>
          <div className="row">
            <Segmented value={mode} onChange={setMode} options={[{ value: "encode", label: "Encode" }, { value: "decode", label: "Decode" }]} />
            {mode === "encode" && <Checkbox checked={urlSafe} onChange={setUrlSafe} label="URL-safe (no padding)" />}
          </div>
          <GrowTextarea value={input} onChange={(e) => setInput(e.target.value)} aria-label="Input" />
        </>
      }
      right={
        <>
          <div className="row">
            <span className="dk-label grow">Output</span>
            <IconButton label="Copy" size="sm" onClick={() => copy(out)}>
              <Copy size={13} />
            </IconButton>
          </div>
          {err ? <Callout tone="danger">{err}</Callout> : <GrowTextarea value={out} readOnly aria-label="Output" />}
        </>
      }
    />
  );
}

function UrlTool() {
  const [mode, setMode] = useState<"encode" | "decode">("encode");
  const [whole, setWhole] = useState(false);
  const [input, setInput] = useState("https://example.com/search?q=xin chào&tag=a&b");
  let out = "";
  let err = "";
  try {
    out = mode === "encode" ? (whole ? encodeURI(input) : encodeURIComponent(input)) : decodeURIComponent(input.replace(/\+/g, " "));
  } catch (e) {
    err = errorText(e);
  }
  const parsed = useMemo(() => {
    try {
      return new URL(mode === "encode" ? input : out);
    } catch {
      return null;
    }
  }, [input, out, mode]);
  return (
    <TwoPane
      left={
        <>
          <div className="row">
            <Segmented value={mode} onChange={setMode} options={[{ value: "encode", label: "Encode" }, { value: "decode", label: "Decode" }]} />
            {mode === "encode" && <Checkbox checked={whole} onChange={setWhole} label="Whole URL (encodeURI)" />}
          </div>
          <GrowTextarea value={input} onChange={(e) => setInput(e.target.value)} aria-label="Input" />
          {err ? <Callout tone="danger">{err}</Callout> : <GrowTextarea value={out} readOnly aria-label="Output" />}
        </>
      }
      right={
        parsed ? (
          <>
            <span className="dk-label">Parsed URL</span>
            <table className="mono small" style={{ borderCollapse: "collapse" }}>
              <tbody>
                {(["protocol", "host", "pathname", "hash"] as const).map((k) => (
                  <tr key={k}>
                    <td className="muted" style={{ padding: "3px 10px 3px 0" }}>{k}</td>
                    <td>{parsed[k]}</td>
                  </tr>
                ))}
                {[...parsed.searchParams].map(([k, v], i) => (
                  <tr key={i}>
                    <td style={{ padding: "3px 10px 3px 0", color: "var(--syntax-key)" }}>?{k}</td>
                    <td>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <EmptyState title="Not a full URL" description="Query parameters show here when the input is a URL." />
        )
      }
    />
  );
}

function UuidTool() {
  const [ver, setVer] = useState<"v4" | "v7">("v7");
  const [count, setCount] = useState(5);
  const [upper, setUpper] = useState(false);
  const [list, setList] = useState<string[]>([]);
  const [inspect, setInspect] = useState("");
  const gen = () => setList(Array.from({ length: count }, () => (ver === "v4" ? crypto.randomUUID() : uuidv7())).map((u) => (upper ? u.toUpperCase() : u)));
  useEffect(gen, [ver, count, upper]); // eslint-disable-line react-hooks/exhaustive-deps
  const info = inspect ? uuidInfo(inspect) : null;
  return (
    <TwoPane
      left={
        <>
          <div className="row">
            <Segmented value={ver} onChange={setVer} options={[{ value: "v7", label: "v7 (time-ordered)" }, { value: "v4", label: "v4 (random)" }]} />
            <Checkbox checked={upper} onChange={setUpper} label="Uppercase" />
          </div>
          <Field label={`Count — ${count}`}>
            <Slider value={count} min={1} max={50} onChange={setCount} ariaLabel="How many" />
          </Field>
          <div className="row">
            <Button icon={<RefreshCw size={13} />} onClick={gen}>
              Regenerate
            </Button>
            <Button icon={<Copy size={13} />} onClick={() => copy(list.join("\n"))}>
              Copy all
            </Button>
          </div>
          <pre className="dk-card mono small dk-selectable" style={{ margin: 0 }}>{list.join("\n")}</pre>
        </>
      }
      right={
        <Field label="Inspect a UUID">
          <Input mono value={inspect} onChange={(e) => setInspect(e.target.value)} placeholder="0193…" aria-label="UUID to inspect" />
          {inspect && (info ? <Callout tone="success">Version {info.version}{info.timestamp && ` · created ${info.timestamp}`}</Callout> : <Callout tone="danger">Not a valid RFC 9562 UUID</Callout>)}
        </Field>
      }
    />
  );
}

function TimeTool() {
  const [input, setInput] = useState(String(Math.floor(Date.now() / 1000)));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const d = parseTimestamp(input);
  const rows: [string, string][] = d
    ? [
        ["ISO 8601 (UTC)", d.toISOString()],
        ["Local time", d.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" })],
        ["Unix seconds", String(Math.floor(d.getTime() / 1000))],
        ["Unix milliseconds", String(d.getTime())],
        ["RFC 2822", d.toUTCString()],
        ["Relative", relative(d, now)],
      ]
    : [];
  return (
    <TwoPane
      left={
        <>
          <Field label="Timestamp or date" hint="Seconds, milliseconds, microseconds and nanoseconds are detected by size.">
            <Input mono value={input} onChange={(e) => setInput(e.target.value)} aria-label="Timestamp" />
          </Field>
          <Chips
            value=""
            onChange={(v) => setInput(v)}
            options={[
              { value: String(Math.floor(now / 1000)), label: "Now (s)" },
              { value: String(now), label: "Now (ms)" },
              { value: new Date(now).toISOString(), label: "Now (ISO)" },
            ]}
          />
        </>
      }
      right={
        d ? (
          <table className="small" style={{ borderCollapse: "collapse" }} data-testid="time-out">
            <tbody>
              {rows.map(([k, v]) => (
                <tr key={k} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                  <td className="muted" style={{ padding: "6px 14px 6px 0", whiteSpace: "nowrap" }}>{k}</td>
                  <td className="mono dk-selectable">{v}</td>
                  <td>
                    <IconButton label={`Copy ${k}`} size="sm" onClick={() => copy(v)}>
                      <Copy size={12} />
                    </IconButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Callout tone="danger">Cannot read this as a date.</Callout>
        )
      }
    />
  );
}

function JsonTool() {
  const [input, setInput] = useState('{"name":"DevKit","modules":["api","db","redis","kafka","utils"],"light":true,"version":{"major":0,"minor":1}}');
  const [indent, setIndent] = useState("2");
  const [sort, setSort] = useState(false);
  const [view, setView] = useState<"text" | "tree">("text");
  let out = "";
  let err = "";
  try {
    out = indent === "min" ? JSON.stringify(JSON.parse(input)) : formatJson(input, indent === "tab" ? "\t" : Number(indent), sort);
  } catch (e) {
    err = errorText(e);
  }
  return (
    <div className="fill" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", height: "100%" }}>
      <div className="col" style={{ padding: 14, gap: 10, minWidth: 0, minHeight: 0 }}>
        <span className="dk-label">Input</span>
        <div className="grow" style={{ minHeight: 300 }}>
          <CodeEditor value={input} onChange={setInput} language="json" ariaLabel="JSON input" />
        </div>
      </div>
      <div className="col" style={{ padding: 14, gap: 10, minWidth: 0, minHeight: 0 }}>
        <div className="row">
          <Segmented value={indent} onChange={setIndent} options={[{ value: "2", label: "2 spaces" }, { value: "4", label: "4" }, { value: "tab", label: "Tab" }, { value: "min", label: "Minify" }]} ariaLabel="Indent" />
          <Checkbox checked={sort} onChange={setSort} label="Sort keys" />
          <span className="grow" />
          <Segmented value={view} onChange={setView} options={[{ value: "text", label: "Text" }, { value: "tree", label: "Tree" }]} />
          <IconButton label="Copy" size="sm" onClick={() => copy(out)}>
            <Copy size={13} />
          </IconButton>
        </div>
        <div className="grow" style={{ minHeight: 300, overflow: "auto" }}>
          {err ? <Callout tone="danger">{err}</Callout> : view === "tree" ? <JsonViewer value={JSON.parse(out)} /> : <CodeEditor value={out} language="json" readOnly ariaLabel="Formatted JSON" />}
        </div>
      </div>
    </div>
  );
}

function DiffTool() {
  const [a, setA] = useState('{\n  "name": "DevKit",\n  "version": "0.1.0",\n  "modules": ["api", "db"]\n}');
  const [b, setB] = useState('{\n  "name": "DevKit",\n  "version": "0.2.0",\n  "modules": ["api", "db", "redis"],\n  "light": true\n}');
  const [normalize, setNormalize] = useState(true);
  const norm = (s: string) => {
    if (!normalize) return s;
    try {
      return formatJson(s, 2, true);
    } catch {
      return s;
    }
  };
  return (
    <div className="col fill" style={{ padding: 14, gap: 10 }}>
      <div className="row">
        <Checkbox checked={normalize} onChange={setNormalize} label="Normalize JSON (pretty + sorted keys) before comparing" />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, height: 170 }}>
        <CodeEditor value={a} onChange={setA} language="json" ariaLabel="Original" />
        <CodeEditor value={b} onChange={setB} language="json" ariaLabel="Modified" />
      </div>
      <div className="grow" style={{ minHeight: 260 }}>
        <DiffViewer original={norm(a)} modified={norm(b)} language="json" />
      </div>
    </div>
  );
}

function RegexTool() {
  const [pattern, setPattern] = useState("(?<user>[\\w.+-]+)@(?<domain>[\\w-]+\\.[\\w.]+)");
  const [flags, setFlags] = useState<string[]>(["g", "i"]);
  const [input, setInput] = useState("Contact ada@example.com or grace.hopper@navy.mil.\nInvalid: bob@ and @nowhere");
  let matches: ReturnType<typeof regexMatches> = [];
  let err = "";
  try {
    matches = pattern ? regexMatches(pattern, flags.join(""), input) : [];
  } catch (e) {
    err = errorText(e);
  }
  const highlighted = useMemo(() => {
    const parts: ReactNode[] = [];
    let last = 0;
    matches.forEach((m, i) => {
      parts.push(input.slice(last, m.index));
      parts.push(<mark key={i} style={{ background: "var(--accent-subtle)", color: "var(--accent-text)", borderRadius: 3 }}>{m.text}</mark>);
      last = m.index + m.text.length;
    });
    parts.push(input.slice(last));
    return parts;
  }, [matches, input]);
  return (
    <TwoPane
      left={
        <>
          <Field label="Pattern">
            <Input mono value={pattern} onChange={(e) => setPattern(e.target.value)} invalid={!!err} icon={<span className="muted">/</span>} suffix={<span className="muted mono">/{flags.join("")}</span>} aria-label="Pattern" />
          </Field>
          <div className="row" style={{ flexWrap: "wrap" }}>
            {[["g", "global"], ["i", "ignore case"], ["m", "multiline"], ["s", "dotAll"], ["u", "unicode"]].map(([f, label]) => (
              <Checkbox key={f} checked={flags.includes(f)} onChange={(on) => setFlags(on ? [...flags, f] : flags.filter((x) => x !== f))} label={`${f} — ${label}`} />
            ))}
          </div>
          <Field label="Test text">
            <GrowTextarea value={input} onChange={(e) => setInput(e.target.value)} aria-label="Test text" />
          </Field>
          {err && <Callout tone="danger">{err}</Callout>}
        </>
      }
      right={
        <>
          <span className="dk-label">{matches.length} match(es)</span>
          <pre className="dk-card mono small dk-selectable" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{highlighted}</pre>
          {matches.slice(0, 50).map((m, i) => (
            <div key={i} className="mono small row" style={{ flexWrap: "wrap" }}>
              <Badge>#{i + 1} @{m.index}</Badge>
              <b>{m.text}</b>
              {m.named ? Object.entries(m.named).map(([k, v]) => <Badge key={k} tone="info">{k}={v}</Badge>) : m.groups.map((g, j) => <Badge key={j} tone="info">${j + 1}={g}</Badge>)}
            </div>
          ))}
        </>
      }
    />
  );
}

function CronTool() {
  const [expr, setExpr] = useState("*/15 9-17 * * MON-FRI");
  let text = "";
  let next: Date[] = [];
  let err = "";
  const now = Date.now();
  try {
    text = cronstrue.toString(expr, { use24HourTimeFormat: true, verbose: true });
    const it = CronExpressionParser.parse(expr, { currentDate: new Date(now) });
    next = it.take(8).map((d) => d.toDate());
  } catch (e) {
    err = errorText(e);
  }
  return (
    <TwoPane
      left={
        <>
          <Field label="Cron expression" hint="5 fields (minute hour day month weekday), or 6 with seconds first.">
            <Input mono value={expr} onChange={(e) => setExpr(e.target.value)} invalid={!!err} aria-label="Cron expression" />
          </Field>
          <Chips value={expr} onChange={setExpr} options={["* * * * *", "0 * * * *", "0 0 * * *", "0 9 * * MON-FRI", "*/15 9-17 * * MON-FRI", "0 0 1 * *", "30 2 * * SUN"].map((v) => ({ value: v, label: v }))} />
        </>
      }
      right={
        err ? (
          <Callout tone="danger">{err}</Callout>
        ) : (
          <>
            <Callout tone="success">
              <b data-testid="cron-text">{text}</b>
            </Callout>
            <span className="dk-label">Next runs (local time)</span>
            <table className="small" style={{ borderCollapse: "collapse", width: "100%" }} data-testid="cron-next">
              <tbody>
                {next.map((d, i) => (
                  <tr key={d.getTime()} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="muted mono" style={{ padding: "4px 10px 4px 0", width: 24, textAlign: "right" }}>
                      {i + 1}
                    </td>
                    <td className="mono dk-selectable" style={{ padding: "4px 10px", whiteSpace: "nowrap" }}>
                      {d.toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    </td>
                    <td className="muted" style={{ padding: "4px 0", whiteSpace: "nowrap" }}>
                      {relative(d, now)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )
      }
    />
  );
}

function HashTool() {
  const [text, setText] = useState("hello DevKit");
  const [key, setKey] = useState("");
  const [out, setOut] = useState<[string, string][]>([]);
  useEffect(() => {
    hashText(text, key).then(setOut).catch((e) => toast.error("Hash failed", errorText(e)));
  }, [text, key]);
  return (
    <TwoPane
      left={
        <>
          <Field label="Text (UTF-8)">
            <GrowTextarea value={text} onChange={(e) => setText(e.target.value)} aria-label="Text to hash" />
          </Field>
          <Field label="HMAC key" hint="Leave empty for plain digests.">
            <Input mono value={key} onChange={(e) => setKey(e.target.value)} aria-label="HMAC key" />
          </Field>
        </>
      }
      right={
        <table className="small" style={{ borderCollapse: "collapse", width: "100%" }} data-testid="hash-out">
          <tbody>
            {out.map(([a, h]) => (
              <tr key={a} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                <td style={{ padding: "8px 12px 8px 0", whiteSpace: "nowrap" }}>
                  <Badge tone="accent">{key ? `HMAC-${a.toUpperCase()}` : a.toUpperCase()}</Badge>
                </td>
                <td className="mono dk-selectable" style={{ wordBreak: "break-all" }}>{h}</td>
                <td>
                  <IconButton label={`Copy ${a}`} size="sm" onClick={() => copy(h)}>
                    <Copy size={12} />
                  </IconButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    />
  );
}
