import YAML from "yaml";
import { parseCurl } from "./curl";
import { newRequest, paramsFromUrl, type ApiRequest, type Auth, type FormField } from "./model";
import type { KV } from "../../ds/components/layout";

export interface ImportedCollection {
  name: string;
  /** folder path inside the collection → requests */
  requests: { folder: string; request: ApiRequest }[];
  variables: KV[];
}

/* ---------------- Postman Collection v2.1 ---------------- */

type PmKV = { key: string; value?: string; disabled?: boolean };
const pmKv = (list?: PmKV[]): KV[] => (list ?? []).map((h) => ({ key: h.key, value: h.value ?? "", enabled: !h.disabled }));

/** Postman keeps a file's path in `src` (a string, or an array when several files were picked). */
const pmSrc = (src: unknown): string => (Array.isArray(src) ? String(src[0] ?? "") : typeof src === "string" ? src : "");

function pmFormField(f: any): FormField {
  if (f.type === "file") return { key: f.key, value: pmSrc(f.src), enabled: !f.disabled, file: true };
  return { key: f.key, value: f.value ?? "", enabled: !f.disabled };
}

function pmAuth(a: any): Auth {
  if (!a || a.type === "noauth") return { type: "none" };
  const get = (arr: PmKV[] | undefined, k: string) => arr?.find((x) => x.key === k)?.value ?? "";
  if (a.type === "bearer") return { type: "bearer", token: get(a.bearer, "token") };
  if (a.type === "basic") return { type: "basic", username: get(a.basic, "username"), password: get(a.basic, "password") };
  if (a.type === "apikey") return { type: "apikey", key: get(a.apikey, "key"), value: get(a.apikey, "value"), in: get(a.apikey, "in") === "query" ? "query" : "header" };
  return { type: "none" };
}

function pmUrl(u: any): string {
  if (!u) return "";
  if (typeof u === "string") return u;
  if (u.raw) return u.raw;
  const host = Array.isArray(u.host) ? u.host.join(".") : (u.host ?? "");
  const path = Array.isArray(u.path) ? u.path.join("/") : (u.path ?? "");
  return `${u.protocol ? u.protocol + "://" : ""}${host}/${path}`;
}

export function importPostman(json: string): ImportedCollection {
  const c = JSON.parse(json);
  if (!c.info || !Array.isArray(c.item)) throw new Error("not a Postman collection (missing info/item)");
  const out: ImportedCollection = { name: c.info.name ?? "Postman import", requests: [], variables: pmKv(c.variable) };
  const walk = (items: any[], folder: string, inheritedAuth: any) => {
    for (const it of items) {
      if (Array.isArray(it.item)) {
        walk(it.item, folder ? `${folder}/${it.name}` : it.name, it.auth ?? inheritedAuth);
        continue;
      }
      const r = it.request;
      if (!r) continue;
      const url = pmUrl(r.url);
      const req = newRequest({ name: it.name ?? "request", method: (r.method ?? "GET").toUpperCase(), url, params: paramsFromUrl(url), headers: pmKv(r.header), auth: pmAuth(r.auth ?? inheritedAuth) });
      const b = r.body;
      if (b?.mode === "raw") {
        const lang = b.options?.raw?.language;
        req.body = { type: lang === "json" || /^\s*[[{]/.test(b.raw ?? "") ? "json" : lang === "xml" ? "xml" : "text", text: b.raw ?? "", form: [] };
      } else if (b?.mode === "urlencoded") req.body = { type: "urlencoded", text: "", form: pmKv(b.urlencoded) };
      else if (b?.mode === "formdata") req.body = { type: "form", text: "", form: (b.formdata ?? []).map(pmFormField) };
      else if (b?.mode === "file") req.body = { type: "binary", text: "", form: [], file: pmSrc(b.file?.src) };
      else if (b?.mode === "graphql") {
        req.kind = "graphql";
        req.graphql = { query: b.graphql?.query ?? "", variables: b.graphql?.variables || "{}" };
      }
      out.requests.push({ folder, request: req });
    }
  };
  walk(c.item, "", c.auth);
  return out;
}

/* ---------------- OpenAPI 3.x ---------------- */

function exampleFor(schema: any, spec: any, depth = 0): unknown {
  if (!schema || depth > 6) return null;
  if (schema.$ref) return exampleFor(resolveRef(spec, schema.$ref), spec, depth + 1);
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum?.length) return schema.enum[0];
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((s: any) => exampleFor(s, spec, depth + 1)));
  if (schema.oneOf || schema.anyOf) return exampleFor((schema.oneOf ?? schema.anyOf)[0], spec, depth + 1);
  switch (schema.type) {
    case "object":
    case undefined:
      if (!schema.properties) return schema.type === "object" ? {} : null;
      return Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, exampleFor(v, spec, depth + 1)]));
    case "array":
      return [exampleFor(schema.items, spec, depth + 1)];
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "string":
      return schema.format === "date-time" ? "2026-01-01T00:00:00Z" : schema.format === "uuid" ? "00000000-0000-0000-0000-000000000000" : "string";
    default:
      return null;
  }
}

function resolveRef(spec: any, ref: string): any {
  if (!ref.startsWith("#/")) return undefined;
  return ref
    .slice(2)
    .split("/")
    .reduce((o, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
}

export function importOpenApi(text: string): ImportedCollection {
  const spec = text.trim().startsWith("{") ? JSON.parse(text) : YAML.parse(text);
  if (!spec?.openapi || !spec.paths) throw new Error("not an OpenAPI 3 document (missing openapi/paths)");
  const server: string = spec.servers?.[0]?.url ?? "http://localhost";
  const out: ImportedCollection = { name: spec.info?.title ?? "OpenAPI import", requests: [], variables: [{ key: "baseUrl", value: server.replace(/\/$/, ""), enabled: true }] };
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of ["get", "post", "put", "patch", "delete", "head", "options"]) {
      const op = item[method];
      if (!op) continue;
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p: any) => (p.$ref ? resolveRef(spec, p.$ref) : p));
      const url = "{{baseUrl}}" + path.replace(/\{(\w+)\}/g, "{{$1}}");
      const req = newRequest({
        name: op.summary || op.operationId || `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        url,
        params: params.filter((p: any) => p.in === "query").map((p: any) => ({ key: p.name, value: String(p.example ?? p.schema?.example ?? ""), enabled: !!p.required })),
        headers: params.filter((p: any) => p.in === "header").map((p: any) => ({ key: p.name, value: String(p.example ?? ""), enabled: !!p.required })),
      });
      const content = (op.requestBody?.$ref ? resolveRef(spec, op.requestBody.$ref) : op.requestBody)?.content;
      if (content?.["application/json"]) {
        const media = content["application/json"];
        const ex = media.example ?? exampleFor(media.schema, spec);
        req.body = { type: "json", text: JSON.stringify(ex, null, 2), form: [] };
        req.headers.push({ key: "Content-Type", value: "application/json", enabled: true });
      } else if (content?.["application/x-www-form-urlencoded"]) {
        const props = Object.keys(exampleFor(content["application/x-www-form-urlencoded"].schema, spec) ?? {});
        req.body = { type: "urlencoded", text: "", form: props.map((k) => ({ key: k, value: "", enabled: true })) };
      }
      out.requests.push({ folder: op.tags?.[0] ?? "", request: req });
    }
  }
  return out;
}

/** Detects the format and imports. */
export function importAny(text: string): ImportedCollection {
  const t = text.trim();
  if (t.startsWith("curl ")) {
    return { name: "cURL import", requests: [{ folder: "", request: parseCurl(t) }], variables: [] };
  }
  if (t.startsWith("{")) {
    const j = JSON.parse(t);
    if (j.info && j.item) return importPostman(t);
    if (j.openapi) return importOpenApi(t);
  } else if (/^openapi\s*:/m.test(t)) return importOpenApi(t);
  throw new Error("unrecognised format: expected a cURL command, a Postman v2.1 collection or an OpenAPI 3 document");
}
