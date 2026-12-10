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
