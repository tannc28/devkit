import YAML from "yaml";
import type { KV } from "../../ds/components/layout";

export type RequestKind = "http" | "graphql" | "ws" | "sse";
export type BodyType = "none" | "json" | "text" | "xml" | "urlencoded" | "form" | "binary";
export type AuthType = "none" | "bearer" | "basic" | "apikey";

export interface Auth {
  type: AuthType;
  token?: string;
  username?: string;
  password?: string;
  key?: string;
  value?: string;
  in?: "header" | "query";
}

/** Post-response action: copy a value from the response into the active environment. */
export interface ExtractAction {
  from: "json" | "header" | "status" | "regex";
  /** JSON path like data.items[0].id, a header name, or a regex with one group. */
  path: string;
  variable: string;
  enabled: boolean;
}

/** Pre-request action: set a variable before the request is built. */
export interface SetAction {
  variable: string;
  value: string;
  enabled: boolean;
}

/** A multipart field; with `file` set, `value` is a file path read at send time. */
export interface FormField extends KV {
  file?: boolean;
}

export interface RequestBody {
  type: BodyType;
  text: string;
  form: FormField[];
  /** Path of the file sent as-is by the "binary" body type. */
  file?: string;
}

export interface ApiRequest {
  id: string;
  name: string;
  kind: RequestKind;
  method: string;
  url: string;
  params: KV[];
  headers: KV[];
  auth: Auth;
  body: RequestBody;
  graphql: { query: string; variables: string };
  pre: SetAction[];
  post: ExtractAction[];
  /** Workspace-relative YAML path once saved. */
  file?: string;
}

export interface Environment {
  name: string;
  file?: string;
  variables: KV[];
  /** variable name → keychain secret name */
  secrets: Record<string, string>;
  /** variable name → file read at send time (for tokens that rotate); `key` picks one KEY=value line. */
  files?: Record<string, { path: string; key?: string }>;
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

export function newRequest(patch: Partial<ApiRequest> = {}): ApiRequest {
  return {
    id: crypto.randomUUID(),
    name: "New request",
    kind: "http",
    method: "GET",
    url: "",
    params: [],
    headers: [],
    auth: { type: "none" },
    body: { type: "none", text: "", form: [] },
    graphql: { query: "query {\n  \n}", variables: "{}" },
    pre: [],
    post: [],
    ...patch,
  };
}

/* ---------------- URL ⇄ params ---------------- */

/** Splits the query string out of a URL into editable rows, keeping {{vars}} untouched. */
export function paramsFromUrl(url: string): KV[] {
  const q = url.indexOf("?");
  if (q < 0) return [];
  return url
    .slice(q + 1)
    .split("&")
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      const raw = (s: string) => {
        try {
          return decodeURIComponent(s.replace(/\+/g, " "));
        } catch {
          return s;
        }
      };
      return { key: raw(i < 0 ? p : p.slice(0, i)), value: i < 0 ? "" : raw(p.slice(i + 1)), enabled: true };
    });
}

const enc = (s: string) => encodeURIComponent(s).replace(/%7B%7B/g, "{{").replace(/%7D%7D/g, "}}");

export function urlWithParams(url: string, params: KV[]): string {
  const base = url.split("?")[0];
  const qs = params
    .filter((p) => p.enabled && p.key)
    .map((p) => (p.value === "" ? enc(p.key) : `${enc(p.key)}=${enc(p.value)}`))
    .join("&");
  return qs ? `${base}?${qs}` : base;
}

/* ---------------- YAML on disk ---------------- */

// A file field is stored as `name: { file: path }`, so a field literally called "file" stays unambiguous.
const kvOut = (rows: FormField[]) =>
  rows
    .filter((r) => r.key)
    .map((r) => {
      const value = r.file ? { file: r.value } : r.value;
      return r.enabled ? { [r.key]: value } : { [r.key]: value, disabled: true };
    });
const kvIn = (rows: unknown): FormField[] =>
  Array.isArray(rows)
    ? rows.map((r: Record<string, unknown>) => {
        const disabled = r.disabled === true;
        const key = Object.keys(r).find((k) => k !== "disabled") ?? "";
        const v = r[key];
        if (v && typeof v === "object" && "file" in v) return { key, value: String((v as { file: unknown }).file ?? ""), enabled: !disabled, file: true };
        return { key, value: String(v ?? ""), enabled: !disabled };
      })
    : [];

/** Serialises a request to stable, diff-friendly YAML (empty sections omitted). */
export function requestToYaml(r: ApiRequest): string {
  const doc: Record<string, unknown> = { name: r.name, kind: r.kind, method: r.method, url: r.url };
  if (r.params.length) doc.params = kvOut(r.params);
  if (r.headers.length) doc.headers = kvOut(r.headers);
  if (r.auth.type !== "none") doc.auth = Object.fromEntries(Object.entries(r.auth).filter(([, v]) => v !== undefined && v !== ""));
  if (r.kind === "graphql") doc.graphql = r.graphql;
  else if (r.body.type === "urlencoded" || r.body.type === "form") doc.body = { type: r.body.type, form: kvOut(r.body.form) };
  else if (r.body.type === "binary") doc.body = { type: "binary", file: r.body.file ?? "" };
  else if (r.body.type !== "none") doc.body = { type: r.body.type, text: r.body.text };
  if (r.pre.length) doc.pre = r.pre;
  if (r.post.length) doc.post = r.post;
  return YAML.stringify(doc, { lineWidth: 0 });
}

export function requestFromYaml(text: string, file?: string): ApiRequest {
  const d = (YAML.parse(text) ?? {}) as Record<string, any>;
  const body = d.body ?? {};
  return newRequest({
    name: d.name ?? file?.split("/").pop()?.replace(/\.ya?ml$/, "") ?? "request",
    kind: d.kind ?? "http",
    method: (d.method ?? "GET").toUpperCase(),
    url: d.url ?? "",
    params: kvIn(d.params),
    headers: kvIn(d.headers),
    auth: d.auth ?? { type: "none" },
    body: { type: body.type ?? "none", text: body.text ?? "", form: kvIn(body.form), ...(body.file !== undefined ? { file: String(body.file) } : {}) },
    graphql: d.graphql ?? { query: "", variables: "{}" },
    pre: d.pre ?? [],
    post: d.post ?? [],
    file,
  });
}

export function envToYaml(e: Environment): string {
  const doc: Record<string, unknown> = { name: e.name, variables: kvOut(e.variables.filter((v) => !e.secrets[v.key])) };
  if (Object.keys(e.secrets).length) doc.secrets = e.secrets;
  if (e.files && Object.keys(e.files).length) doc.files = e.files;
  doc.variables = (doc.variables as unknown[]).filter((v) => !Object.keys(e.files ?? {}).includes(Object.keys(v as object)[0]));
  return YAML.stringify(doc, { lineWidth: 0 });
}

export function envFromYaml(text: string, file?: string): Environment {
  const d = (YAML.parse(text) ?? {}) as Record<string, any>;
  const secrets: Record<string, string> = d.secrets ?? {};
  const vars = kvIn(d.variables);
  for (const k of Object.keys(secrets)) if (!vars.some((v) => v.key === k)) vars.push({ key: k, value: "", enabled: true, secret: true });
  const fileVars: Record<string, { path: string; key?: string }> = d.files ?? {};
  for (const k of Object.keys(fileVars)) if (!vars.some((v) => v.key === k)) vars.push({ key: k, value: "", enabled: true });
  return { name: d.name ?? file ?? "env", variables: vars.map((v) => ({ ...v, secret: !!secrets[v.key] })), secrets, files: fileVars, file };
}

/** Reads one value from a dotenv-style file (KEY=value lines, # comments, optional quotes). Without `key` the whole file is the value. */
export function valueFromFile(text: string, key?: string): string | undefined {
  if (!key) return text.trim();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (m && m[1] === key) return m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

export function slug(s: string): string {
  return (
    s
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "request"
  );
}

/* ---------------- Post-response extraction ---------------- */

export function getPath(obj: unknown, path: string): unknown {
  const parts = path
    .replace(/^\$\.?/, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function extract(a: ExtractAction, res: { status: number; headers: [string, string][]; body: string | null }): string | undefined {
  switch (a.from) {
    case "status":
      return String(res.status);
    case "header":
      return res.headers.find(([k]) => k.toLowerCase() === a.path.toLowerCase())?.[1];
    case "regex": {
      const m = new RegExp(a.path).exec(res.body ?? "");
      return m ? (m[1] ?? m[0]) : undefined;
    }
    case "json": {
      try {
        const v = getPath(JSON.parse(res.body ?? ""), a.path);
        if (v === undefined) return undefined;
        return typeof v === "string" ? v : JSON.stringify(v);
      } catch {
        return undefined;
      }
    }
  }
}
