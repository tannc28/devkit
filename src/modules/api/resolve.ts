import { render, type Vars } from "./template";
import { urlWithParams, type ApiRequest } from "./model";
import type { HttpRequestWire } from "../../lib/ipc";

export interface Resolved {
  wire: HttpRequestWire;
  missing: string[];
}

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/** Turns an editable request + variables into exactly what goes on the wire. */
export function resolveRequest(r: ApiRequest, vars: Vars, opts: { timeoutMs?: number; verifyTls?: boolean } = {}): Resolved {
  const missing = new Set<string>();
  const t = (s: string) => {
    const out = render(s, vars);
    out.missing.forEach((m) => missing.add(m));
    return out.text;
  };
  const params = r.params.filter((p) => p.enabled && p.key).map((p) => ({ ...p, key: t(p.key), value: t(p.value) }));
  const headers: [string, string][] = r.headers.filter((h) => h.enabled && h.key).map((h) => [t(h.key), t(h.value)]);
  const has = (n: string) => headers.some(([k]) => k.toLowerCase() === n);

  const a = r.auth;
  if (a.type === "bearer" && a.token) headers.push(["Authorization", `Bearer ${t(a.token)}`]);
  if (a.type === "basic") headers.push(["Authorization", `Basic ${b64(`${t(a.username ?? "")}:${t(a.password ?? "")}`)}`]);
  if (a.type === "apikey" && a.key) {
    if (a.in === "query") params.push({ key: t(a.key), value: t(a.value ?? ""), enabled: true });
    else headers.push([t(a.key), t(a.value ?? "")]);
  }

  let body: string | null = null;
  let method = r.method;
  if (r.kind === "graphql") {
    method = "POST";
    let variables: unknown = {};
    const vtext = t(r.graphql.variables || "{}").trim();
    try {
      variables = vtext ? JSON.parse(vtext) : {};
    } catch (e) {
      throw new Error(`GraphQL variables are not valid JSON: ${(e as Error).message}`);
    }
    body = JSON.stringify({ query: t(r.graphql.query), variables });
    if (!has("content-type")) headers.push(["Content-Type", "application/json"]);
  } else {
    switch (r.body.type) {
      case "json":
        body = t(r.body.text);
        if (!has("content-type")) headers.push(["Content-Type", "application/json"]);
        break;
      case "xml":
        body = t(r.body.text);
        if (!has("content-type")) headers.push(["Content-Type", "application/xml"]);
        break;
      case "text":
        body = t(r.body.text);
        if (!has("content-type")) headers.push(["Content-Type", "text/plain; charset=utf-8"]);
        break;
      case "urlencoded":
        body = r.body.form
          .filter((f) => f.enabled && f.key)
          .map((f) => `${encodeURIComponent(t(f.key))}=${encodeURIComponent(t(f.value))}`)
          .join("&");
        if (!has("content-type")) headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
        break;
      case "form": {
        const boundary = `----DevKitBoundary${Math.random().toString(16).slice(2)}`;
        body =
          r.body.form
            .filter((f) => f.enabled && f.key)
            .map((f) => `--${boundary}\r\nContent-Disposition: form-data; name="${t(f.key).replace(/"/g, "%22")}"\r\n\r\n${t(f.value)}\r\n`)
            .join("") + `--${boundary}--\r\n`;
        headers.push(["Content-Type", `multipart/form-data; boundary=${boundary}`]);
        break;
      }
    }
  }

  let url = t(r.url.trim());
  if (url && !/^[a-z]+:\/\//i.test(url)) url = (r.kind === "ws" ? "ws://" : "http://") + url;
  url = urlWithParams(url, params);

  return {
    wire: { method, url, headers, body, timeoutMs: opts.timeoutMs ?? 30000, followRedirects: true, maxRedirects: 10, verifyTls: opts.verifyTls ?? true },
    missing: [...missing],
  };
}
