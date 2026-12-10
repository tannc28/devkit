import { newRequest, paramsFromUrl, type ApiRequest, type FormField } from "./model";
import type { KV } from "../../ds/components/layout";
import type { HttpRequestWire } from "../../lib/ipc";

/** Splits a shell command line into words (POSIX-ish: quotes, backslash escapes, line continuations). */
export function shellWords(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  const s = cmd.replace(/\\\r?\n/g, " ");
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error("unbalanced single quote");
      cur += s.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) i++;
        cur += s[i++];
      }
      if (i >= s.length) throw new Error("unbalanced double quote");
      has = true;
      i++;
    } else if (c === "$" && s[i + 1] === "'") {
      // ANSI-C quoting: $'...\n...'
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === "\\" && i + 1 < s.length) {
          const n = s[++i];
          cur += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          i++;
        } else cur += s[i++];
      }
      has = true;
      i++;
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      has = true;
      i += 2;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      i++;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** Parses a `curl ...` command (as copied from browser devtools) into a request. */
export function parseCurl(cmd: string): ApiRequest {
  const w = shellWords(cmd.trim());
  if (w[0] !== "curl") throw new Error("not a curl command");
  let method: string | undefined;
  let url = "";
  const headers: KV[] = [];
  const data: string[] = [];
  const form: FormField[] = [];
  let dataFile: string | undefined;
  let getMode = false;
  let user: string | undefined;
  for (let i = 1; i < w.length; i++) {
    const a = w[i];
    const next = () => w[++i] ?? "";
    if (a === "-X" || a === "--request") method = next().toUpperCase();
    else if (a.startsWith("-X") && a.length > 2) method = a.slice(2).toUpperCase();
    else if (a === "-H" || a === "--header") {
      const h = next();
      const j = h.indexOf(":");
      if (j > 0) headers.push({ key: h.slice(0, j).trim(), value: h.slice(j + 1).trim(), enabled: true });
    } else if (a === "--data-binary" && w[i + 1]?.startsWith("@")) {
      dataFile = next().slice(1);
    } else if (["-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json"].includes(a)) {
      const v = next();
      data.push(a === "--data-urlencode" ? encodeURIComponent(v).replace(/%3D/, "=") : v);
      if (a === "--json") {
        if (!headers.some((h) => h.key.toLowerCase() === "content-type")) headers.push({ key: "Content-Type", value: "application/json", enabled: true });
        if (!headers.some((h) => h.key.toLowerCase() === "accept")) headers.push({ key: "Accept", value: "application/json", enabled: true });
      }
    } else if (a === "--form-string") {
      const v = next();
      const j = v.indexOf("=");
      form.push({ key: v.slice(0, j), value: v.slice(j + 1), enabled: true });
    } else if (a === "-F" || a === "--form") {
      const v = next();
      const j = v.indexOf("=");
      const value = v.slice(j + 1);
      // name=@path uploads a file (curl's own ";type=" suffix is dropped: the backend guesses the type).
      if (value.startsWith("@")) form.push({ key: v.slice(0, j), value: value.slice(1).split(";")[0], enabled: true, file: true });
      else form.push({ key: v.slice(0, j), value, enabled: true });
    } else if (a === "-u" || a === "--user") user = next();
    else if (a === "-G" || a === "--get") getMode = true;
    else if (a === "-A" || a === "--user-agent") headers.push({ key: "User-Agent", value: next(), enabled: true });
    else if (a === "-b" || a === "--cookie") headers.push({ key: "Cookie", value: next(), enabled: true });
    else if (a === "-e" || a === "--referer") headers.push({ key: "Referer", value: next(), enabled: true });
    else if (a === "--url") url = next();
    else if (["-o", "--output", "-m", "--max-time", "--connect-timeout", "-w", "--write-out", "--retry", "-x", "--proxy"].includes(a)) next();
    else if (a.startsWith("-")) continue; // -s -L -k --compressed -i ...
    else if (!url) url = a;
  }
  if (getMode && data.length) {
    url += (url.includes("?") ? "&" : "?") + data.join("&");
    data.length = 0;
  }
  const ct = headers.find((h) => h.key.toLowerCase() === "content-type")?.value.toLowerCase() ?? "";
  const body = data.join("&");
  const req = newRequest({ url, headers: headers.filter((h) => !(form.length && h.key.toLowerCase() === "content-type")), params: paramsFromUrl(url) });
  req.method = method ?? (data.length || form.length || dataFile ? "POST" : "GET");
  if (form.length) req.body = { type: "form", text: "", form };
  else if (dataFile) req.body = { type: "binary", text: "", form: [], file: dataFile };
  else if (body) {
    const looksJson = /^\s*[[{]/.test(body);
    if (ct.includes("json") || (looksJson && !ct)) req.body = { type: "json", text: prettyJson(body), form: [] };
    else if (ct.includes("x-www-form-urlencoded") || (!ct && body.includes("="))) {
      req.body = { type: "urlencoded", text: "", form: paramsFromUrl("?" + body) };
      req.headers = req.headers.filter((h) => h.key.toLowerCase() !== "content-type");
    } else req.body = { type: ct.includes("xml") ? "xml" : "text", text: body, form: [] };
  }
  if (user) {
    const j = user.indexOf(":");
    req.auth = { type: "basic", username: j < 0 ? user : user.slice(0, j), password: j < 0 ? "" : user.slice(j + 1) };
  }
  try {
    req.name = `${req.method} ${new URL(url).pathname}`;
  } catch {
    req.name = `${req.method} ${url}`;
  }
  return req;
}

function prettyJson(s: string) {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Renders a fully resolved request (headers already include auth) as a curl command. */
export function toCurl(r: Pick<HttpRequestWire, "method" | "url" | "headers" | "body" | "bodyFile" | "multipart">): string {
  const hasBody = !!(r.body || r.bodyFile || r.multipart);
  const lines = [r.method === "GET" && !hasBody ? `curl ${q(r.url)}` : `curl -X ${r.method} ${q(r.url)}`];
  // curl -F writes its own multipart Content-Type (with its own boundary), so ours is left out.
  for (const [k, v] of r.headers) if (!(r.multipart && k.toLowerCase() === "content-type")) lines.push(`-H ${q(`${k}: ${v}`)}`);
  if (r.multipart) for (const p of r.multipart.parts) lines.push(p.file !== undefined ? `-F ${q(`${p.name}=@${p.file}`)}` : `--form-string ${q(`${p.name}=${p.value ?? ""}`)}`);
  else if (r.bodyFile) lines.push(`--data-binary ${q("@" + r.bodyFile)}`);
  else if (r.body) lines.push(`--data-raw ${q(r.body)}`);
  return lines.join(" \\\n  ");
}
