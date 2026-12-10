import type { MqttMessage } from "../../lib/ipc";

/** A received message plus a sequence number, so selection survives new arrivals. */
export interface Received extends MqttMessage {
  seq: number;
}

/** MQTT 3.1.1 §4.7: `+` and `#` only as whole levels, `#` only last. Returns an error text, or null when valid. */
export function filterError(filter: string): string | null {
  if (!filter) return "Topic filter is empty";
  const levels = filter.split("/");
  for (let i = 0; i < levels.length; i++) {
    const l = levels[i];
    if (l.includes("#") && (l !== "#" || i !== levels.length - 1)) return "'#' must be a whole level and the last one";
    if (l.includes("+") && l !== "+") return "'+' must be a whole level";
  }
  return null;
}

/** Does `topic` match the subscription `filter`? Topics starting with `$` need a filter that names that level. */
export function topicMatches(filter: string, topic: string): boolean {
  if (topic.startsWith("$") && !filter.startsWith("$")) return false;
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/**
 * The message list's filter box: text with `+` or `#` is read as an MQTT filter, anything else as a
 * case-insensitive substring of the topic. Empty shows everything.
 */
export function topicQuery(query: string): (topic: string) => boolean {
  const q = query.trim();
  if (!q) return () => true;
  if (/[+#]/.test(q) && !filterError(q)) return (t) => topicMatches(q, t);
  const lower = q.toLowerCase();
  return (t) => t.toLowerCase().includes(lower);
}

/** Appends and keeps the newest `cap` items. */
export function appendCapped<T>(list: T[], items: T[], cap: number): T[] {
  const out = list.length + items.length > cap ? [...list, ...items].slice(-cap) : [...list, ...items];
  return out;
}

/** The parsed JSON value of a text payload, or undefined when it is not JSON. */
export function jsonPayload(m: Pick<MqttMessage, "payload" | "binary">): unknown {
  if (m.binary) return undefined;
  const s = m.payload.trimStart();
  if (!s.startsWith("{") && !s.startsWith("[")) return undefined;
  try {
    return JSON.parse(m.payload);
  } catch {
    return undefined;
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** Local wall-clock time with milliseconds, e.g. 14:03:27.091. */
export function clock(ms: number): string {
  const d = new Date(ms);
  const p = (x: number, w = 2) => String(x).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** One line for the list's payload column. */
export function preview(m: Pick<MqttMessage, "payload" | "binary">, max = 200): string {
  if (m.binary) return `base64 ${m.payload.slice(0, max)}`;
  const one = m.payload.replace(/\s+/g, " ");
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** One level of the topic tree: `a/b/c` makes nodes `a`, `a/b`, `a/b/c`. */
export interface TopicNode {
  name: string;
  path: string;
  depth: number;
  /** Messages on this exact topic. */
  own: number;
  /** Messages on this topic and everything under it. */
  count: number;
  /** The newest message on this exact topic. */
  last?: Received;
  children: Map<string, TopicNode>;
}

/** Groups messages by `/` into a tree (MQTT Explorer style), counting messages per node and keeping each topic's newest one. */
export function buildTopicTree(msgs: Received[]): TopicNode {
  const root: TopicNode = { name: "", path: "", depth: -1, own: 0, count: 0, children: new Map() };
  for (const m of msgs) {
    let node = root;
    node.count++;
    const levels = m.topic.split("/");
    for (let i = 0; i < levels.length; i++) {
      const name = levels[i];
      let next = node.children.get(name);
      if (!next) {
        next = { name, path: levels.slice(0, i + 1).join("/"), depth: i, own: 0, count: 0, children: new Map() };
        node.children.set(name, next);
      }
      next.count++;
      node = next;
    }
    node.own++;
    if (!node.last || node.last.seq < m.seq) node.last = m;
  }
  return root;
}

/**
 * The rows to draw, depth-first in name order. Without a query a node is open when `open(path, depth)` says so;
 * with a query only nodes whose path contains it (case-insensitive) and their ancestors are kept, all expanded.
 */
export function visibleTopicRows(root: TopicNode, query: string, open: (path: string, depth: number) => boolean): TopicNode[] {
  const q = query.trim().toLowerCase();
  const out: TopicNode[] = [];
  const keep = (n: TopicNode): boolean => n.path.toLowerCase().includes(q) || [...n.children.values()].some(keep);
  const walk = (n: TopicNode) => {
    const kids = [...n.children.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const c of kids) {
      if (q && !keep(c)) continue;
      out.push(c);
      if (c.children.size && (q || open(c.path, c.depth))) walk(c);
    }
  };
  walk(root);
  return out;
}

/** Is `topic` the node `path` or below it? */
export function inSubtree(path: string, topic: string): boolean {
  return topic === path || topic.startsWith(path + "/");
}

/**
 * The message list's search box. Text with `+` or `#` that forms a valid filter matches topics as an MQTT filter;
 * anything else is a case-insensitive substring of the topic or the payload text.
 */
export function messageQuery(query: string): (m: Pick<MqttMessage, "topic" | "payload">) => boolean {
  const q = query.trim();
  if (!q) return () => true;
  if (/[+#]/.test(q) && !filterError(q)) return (m) => topicMatches(q, m.topic);
  const lower = q.toLowerCase();
  return (m) => m.topic.toLowerCase().includes(lower) || m.payload.toLowerCase().includes(lower);
}

export type PayloadFormat = "auto" | "json" | "text" | "hex" | "base64";

function payloadBytes(m: Pick<MqttMessage, "payload" | "binary">): Uint8Array {
  if (!m.binary) return new TextEncoder().encode(m.payload);
  try {
    return Uint8Array.from(atob(m.payload), (c) => c.charCodeAt(0));
  } catch {
    return new TextEncoder().encode(m.payload);
  }
}

/**
 * The payload shown in the detail view (MQTTX's format switch). "auto" is JSON when it parses, else the text.
 * Returns the parsed value for JSON so the JSON viewer can draw it, or the text to show; `error` when JSON was asked
 * for but the payload is not JSON.
 */
export function formatPayload(m: Pick<MqttMessage, "payload" | "binary">, format: PayloadFormat): { json?: unknown; text: string; error?: string } {
  const bytes = () => payloadBytes(m);
  switch (format) {
    case "hex":
      return { text: [...bytes()].map((b) => b.toString(16).padStart(2, "0")).join(" ") };
    case "base64":
      return { text: m.binary ? m.payload : btoa(String.fromCharCode(...bytes())) };
    case "text":
      return { text: m.binary ? new TextDecoder().decode(bytes()) : m.payload };
    case "json": {
      const text = m.binary ? new TextDecoder().decode(bytes()) : m.payload;
      try {
        return { json: JSON.parse(text), text };
      } catch {
        return { text, error: "Not valid JSON" };
      }
    }
    default: {
      const json = jsonPayload(m);
      return json !== undefined ? { json, text: m.payload } : { text: m.payload };
    }
  }
}

/** Colours for subscriptions (MQTTX gives each one a colour): the first one not in use, cycling when all are. */
export const SUB_COLORS = ["var(--accent)", "var(--success)", "var(--warning)", "var(--info)", "var(--syntax-keyword)", "var(--syntax-string)", "var(--syntax-number)", "var(--danger)"];
export function nextSubColor(used: string[]): string {
  return SUB_COLORS.find((c) => !used.includes(c)) ?? SUB_COLORS[used.length % SUB_COLORS.length];
}
