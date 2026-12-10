/** Pure helpers behind the Utilities module (unit-tested in tools.test.ts). */

export function b64urlDecode(s: string): string {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signature: string;
  /** Human-readable notes about exp/nbf/iat relative to now. */
  claims: { name: string; value: string; state: "ok" | "expired" | "future" | "info" }[];
}

export function decodeJwt(token: string, nowSec = Date.now() / 1000): DecodedJwt {
  const parts = token.trim().replace(/^Bearer\s+/i, "").split(".");
  if (parts.length < 2) throw new Error("a JWT has three dot-separated parts");
  const header = JSON.parse(b64urlDecode(parts[0]));
  const payload = JSON.parse(b64urlDecode(parts[1]));
  const claims: DecodedJwt["claims"] = [];
  const time = (n: unknown) => (typeof n === "number" ? new Date(n * 1000).toISOString() : String(n));
  if (payload.exp !== undefined) claims.push({ name: "exp", value: time(payload.exp), state: payload.exp < nowSec ? "expired" : "ok" });
  if (payload.nbf !== undefined) claims.push({ name: "nbf", value: time(payload.nbf), state: payload.nbf > nowSec ? "future" : "ok" });
  if (payload.iat !== undefined) claims.push({ name: "iat", value: time(payload.iat), state: "info" });
  return { header, payload, signature: parts[2] ?? "", claims };
}

export function b64encode(text: string, urlSafe = false): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const out = btoa(bin);
  return urlSafe ? out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : out;
}

export function b64decode(text: string): string {
  return b64urlDecode(text.trim().replace(/\s+/g, ""));
}

/** UUID v7: 48-bit Unix ms timestamp + random (RFC 9562). */
export function uuidv7(now = Date.now()): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function uuidInfo(u: string): { version: number; timestamp?: string } | null {
  const m = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(u.trim());
  if (!m) return null;
  const version = parseInt(m[1], 16);
  if (version === 7) {
    const ms = parseInt(u.replace(/-/g, "").slice(0, 12), 16);
    return { version, timestamp: new Date(ms).toISOString() };
  }
  return { version };
}

/** Accepts Unix seconds, milliseconds, microseconds, nanoseconds or a date string. */
export function parseTimestamp(input: string): Date | null {
  const s = input.trim();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    const abs = Math.abs(n);
    const ms = abs < 1e11 ? n * 1000 : abs < 1e14 ? n : abs < 1e17 ? n / 1000 : n / 1e6;
    return new Date(ms);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function relative(d: Date, now = Date.now()): string {
  const diff = (d.getTime() - now) / 1000;
  const abs = Math.abs(diff);
  const [n, unit] = abs < 60 ? [abs, "second"] : abs < 3600 ? [abs / 60, "minute"] : abs < 86400 ? [abs / 3600, "hour"] : abs < 86400 * 365 ? [abs / 86400, "day"] : [abs / (86400 * 365), "year"];
  const v = Math.round(n);
  return new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(diff < 0 ? -v : v, unit as Intl.RelativeTimeFormatUnit);
}

export function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeysDeep((v as Record<string, unknown>)[k])]));
  return v;
}

/** Pretty JSON with an error that points at line:column. */
export function formatJson(text: string, indent: number | "\t" = 2, sort = false): string {
  try {
    const v = JSON.parse(text);
    return JSON.stringify(sort ? sortKeysDeep(v) : v, null, indent);
  } catch (e) {
    const msg = (e as Error).message;
    const pos = /position (\d+)/.exec(msg);
    if (pos) {
      const p = Number(pos[1]);
      const before = text.slice(0, p);
      const line = before.split("\n").length;
      const col = p - before.lastIndexOf("\n");
      throw new Error(`${msg.replace(/ in JSON at position \d+.*$/, "")} at line ${line}, column ${col}`);
    }
    throw e;
  }
}

export interface RegexMatch {
  index: number;
  text: string;
  groups: (string | undefined)[];
  named?: Record<string, string>;
}

export function regexMatches(pattern: string, flags: string, input: string, limit = 1000): RegexMatch[] {
  const f = flags.includes("g") ? flags : flags + "g";
  const re = new RegExp(pattern, f);
  const out: RegexMatch[] = [];
  for (const m of input.matchAll(re)) {
    out.push({ index: m.index ?? 0, text: m[0], groups: m.slice(1), named: m.groups as Record<string, string> | undefined });
    if (out.length >= limit) break;
  }
  return out;
}
