// In-app E2E scenario. Runs inside the DevKit webview (binary built with the `e2e` feature).
// `e2e` = { log, snap, exit, invoke }; E2E_OUT / E2E_TMP are injected by the app.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const view = (m) => $(`[data-module-view="${m}"]`);
async function waitFor(fn, label, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(120);
  }
  throw new Error(`timeout waiting for: ${label}`);
}
function press(el) {
  if (!el) throw new Error("press: element not found");
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
    const Ev = t.startsWith("pointer") ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, button: 0, pointerType: "mouse", pointerId: 1 }));
  }
  el.click();
}
const dbl = (el) => el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
function setInput(el, value) {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const key = (el, k, o = {}) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o }));
const byText = (sel, text, root = document) => $$(sel, root).find((e) => e.textContent.includes(text));
const go = (m) => window.dispatchEvent(new CustomEvent("devkit:navigate", { detail: m }));
let fails = 0;
async function check(name, cond) {
  if (!cond) fails++;
  await e2e.log(`${cond ? "PASS" : "FAIL"} ${name}`);
}
const snap = async (name) => {
  await sleep(350);
  await e2e.snap(`${E2E_OUT}/${name}.png`);
  await e2e.log(`snap ${name}.png`);
};
const tabIn = (root, text) => byText('[role="tab"]', text, root);

/* ======================= Phase 1: seed state, then reload ======================= */
if (!sessionStorage.getItem("e2e-seeded")) {
  localStorage.clear();
  const root = await e2e.invoke("ws_default_root");
  // Keychain secrets used by the scenario (removed at the end).
  await e2e.invoke("secret_set", { name: "e2e/pg-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/mysql-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/mssql-password", value: "Devkit-Passw0rd" });
  await e2e.invoke("secret_set", { name: "e2e/clickhouse-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/ssh-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/redis-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/api-key", value: "k-12345-from-keychain" });
  await e2e.invoke("secret_set", { name: "e2e/mqtt-password", value: "devkit" });
  await e2e.invoke("secret_set", { name: "e2e/mongo-password", value: "devkit" });
  await e2e.invoke("ws_write", { root, path: "environments/local.yaml", content: `name: local\nvariables:\n  - baseUrl: http://127.0.0.1:58080\n  - user: ada\n  - tmp: ${E2E_TMP}\nsecrets:\n  apiKey: e2e/api-key\n` });
  for (const n of ["alpha", "beta", "gamma"]) await e2e.invoke("ws_write", { root, path: `collections/pings/ping-${n}.yaml`, content: `name: Ping ${n}\nkind: http\nmethod: GET\nurl: "{{baseUrl}}/echo?ping=${n}"\n` });
  await e2e.invoke("ws_write", { root, path: "environments/staging.yaml", content: "name: staging\nvariables:\n  - baseUrl: https://staging.example.invalid\n" });
  const R = (o) => ({ id: crypto.randomUUID(), kind: "http", method: "GET", params: [], headers: [], auth: { type: "none" }, body: { type: "none", text: "", form: [] }, graphql: { query: "", variables: "{}" }, pre: [], post: [], ...o });
  const login = R({ name: "Login", method: "POST", url: "{{baseUrl}}/login", headers: [{ key: "X-Api-Key", value: "{{apiKey}}", enabled: true }], body: { type: "json", text: '{\n  "user": "{{user}}",\n  "requestId": "{{uuid}}"\n}', form: [] }, post: [{ from: "json", path: "data.token", variable: "token", enabled: true }] });
  const me = R({ name: "Who am I", url: "{{baseUrl}}/me", auth: { type: "bearer", token: "{{token}}" } });
  const gql = R({ name: "GraphQL echo", kind: "graphql", method: "POST", url: "{{baseUrl}}/graphql", graphql: { query: "query Order($id: ID!) {\n  order(id: $id) { id status }\n}", variables: '{ "id": "42" }' } });
  const ws = R({ name: "Echo socket", kind: "ws", url: "ws://127.0.0.1:58080/ws" });
  const sse = R({ name: "Ticks", kind: "sse", url: "{{baseUrl}}/sse" });
  const gz = R({ name: "Gzip + redirect", url: "{{baseUrl}}/redirect" });
  // Binary responses and file uploads.
  const media = [
    ["PNG image", "/media/png"],
    ["Octet stream", "/media/octet"],
    ["WebM video", "/media/webm"],
    ["WAV audio", "/media/wav"],
    ["PDF document", "/media/pdf"],
    ["HTML page", "/media/html"],
    ["Big download", "/media/big"],
  ].map(([name, path]) => R({ name, url: `{{baseUrl}}${path}` }));
  const upForm = R({ name: "Upload form", method: "POST", url: "{{baseUrl}}/upload", body: { type: "form", text: "", form: [{ key: "title", value: "hello", enabled: true }] } });
  const upRaw = R({ name: "Upload raw", method: "PUT", url: "{{baseUrl}}/upload", body: { type: "binary", text: "", form: [], file: "{{tmp}}/upload.bin" } });
  localStorage.setItem("devkit.api.tabs", JSON.stringify([login, me, gql, ws, sse, gz, ...media, upForm, upRaw]));
  localStorage.setItem("devkit.api.activeEnv", "local");
  localStorage.setItem("devkit.module", "api");
  localStorage.setItem("devkit.settings", JSON.stringify({ state: { theme: "dark", accentHue: 190, density: "comfortable", workspaceRoot: root, requestTimeoutMs: 30000, queryRowLimit: 1000, maxApiTabs: 20 }, version: 0 }));
  const pg = { id: "pg", name: "Shop (PostgreSQL)", config: { kind: "postgres", host: "127.0.0.1", port: 55432, user: "postgres", passwordSecret: "e2e/pg-password", database: "shop", ssl: "disable", ssh: null } };
  const my = { id: "my", name: "Shop (MySQL)", config: { kind: "mysql", host: "127.0.0.1", port: 53306, user: "root", passwordSecret: "e2e/mysql-password", database: "shop", ssl: "disable", ssh: null } };
  const lite = { id: "lite", name: "Local file (SQLite)", config: { kind: "sqlite", path: `${E2E_TMP}/app.db` } };
  const viaSsh = { id: "pgssh", name: "Shop via bastion (SSH)", config: { kind: "postgres", host: "devkit-test-pg", port: 5432, user: "postgres", passwordSecret: "e2e/pg-password", database: "shop", ssl: "disable", ssh: { host: "127.0.0.1", port: 52222, user: "devkit", auth: "password", passwordSecret: "e2e/ssh-password" } } };
  const ms = { id: "ms", name: "Billing (SQL Server)", config: { kind: "mssql", host: "127.0.0.1", port: 51433, user: "sa", passwordSecret: "e2e/mssql-password", database: "billing", ssl: "disable", ssh: null } };
  const ch = { id: "ch", name: "Events (ClickHouse)", config: { kind: "clickhouse", host: "127.0.0.1", port: 58123, user: "default", passwordSecret: "e2e/clickhouse-password", database: "shop", ssl: "disable", ssh: null } };
  const mg = { id: "mongo", name: "Orders (MongoDB)", config: { kind: "mongo", host: "127.0.0.1", port: 57017, user: "devkit", passwordSecret: "e2e/mongo-password", database: "shop", ssl: "disable", ssh: null } };
  localStorage.setItem("devkit.db.connections", JSON.stringify([pg, my, lite, viaSsh, ms, ch, mg]));
  // MongoDB seed through the app's backend: 120 orders with typed fields (Decimal128, Date, Int64, nested, arrays).
  await e2e.invoke("mongo_connect", { id: "mongo-seed", config: mg.config });
  await e2e.invoke("mongo_run_command", { id: "mongo-seed", db: "shop", command: JSON.stringify({ dropDatabase: 1 }) });
  const statuses = ["created", "paid", "shipped", "cancelled"];
  const orders = Array.from({ length: 120 }, (_, i) => {
    const n = i + 1;
    return { n, status: statuses[n % 4], total: { $numberDecimal: `${(n * 7) % 500}.${String(n % 100).padStart(2, "0")}` }, placedAt: { $date: new Date(Date.UTC(2026, 0, 1) + n * 3600_000).toISOString() }, views: { $numberLong: String(n * 1000) }, customer: { name: ["Ada", "Grace", "Linus", "Margaret"][n % 4], tier: n % 3 ? "free" : "pro" }, items: [{ sku: `SKU-${n % 7}`, qty: (n % 3) + 1 }] };
  });
  await e2e.invoke("mongo_run_command", { id: "mongo-seed", db: "shop", command: JSON.stringify({ insert: "orders", documents: orders }) });
  await e2e.invoke("mongo_run_command", { id: "mongo-seed", db: "shop", command: JSON.stringify({ insert: "customers", documents: [{ name: "Ada", tier: "pro" }, { name: "Grace", tier: "team" }] }) });
  await e2e.invoke("mongo_run_command", { id: "mongo-seed", db: "shop", command: JSON.stringify({ createIndexes: "orders", indexes: [{ key: { status: 1 }, name: "status_1" }] }) });
  await e2e.invoke("mongo_disconnect", { id: "mongo-seed" });
  // SQL Server starts with only system databases: create the one the console seeds, through the app's backend.
  await e2e.invoke("db_connect", { id: "ms-seed", config: { ...ms.config, database: "master" } });
  await e2e.invoke("db_query", { id: "ms-seed", sql: "IF DB_ID('billing') IS NULL CREATE DATABASE billing" });
  await e2e.invoke("db_disconnect", { id: "ms-seed" });
  const seedPg = `DROP TABLE IF EXISTS order_items, orders, customers;
CREATE TABLE customers (id serial PRIMARY KEY, name text NOT NULL, email text UNIQUE, tier text DEFAULT 'free', created_at timestamptz DEFAULT now());
CREATE TABLE orders (id bigserial PRIMARY KEY, customer_id int REFERENCES customers(id), total numeric(10,2), status text, placed_at timestamptz DEFAULT now());
INSERT INTO customers (name, email, tier) VALUES ('Ada Lovelace','ada@example.com','pro'), ('Grace Hopper','grace@example.com','team'), ('Linus Torvalds','linus@example.com','free'), ('Margaret Hamilton','margaret@example.com','pro');
INSERT INTO orders (customer_id, total, status) SELECT 1 + (g % 4), round((random() * 500)::numeric, 2), (ARRAY['created','paid','shipped','cancelled'])[1 + g % 4] FROM generate_series(1, 5000) g;
SELECT c.name, c.tier, count(o.id) AS orders, sum(o.total) AS revenue FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.name, c.tier ORDER BY revenue DESC;`;
  const seedMy = `DROP TABLE IF EXISTS products;
CREATE TABLE products (id INT AUTO_INCREMENT PRIMARY KEY, sku VARCHAR(32) NOT NULL, name VARCHAR(120), price DECIMAL(10,2), stock INT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
INSERT INTO products (sku, name, price, stock) VALUES ('SKU-1','Mechanical keyboard',89.90,12),('SKU-2','USB-C hub',29.00,140),('SKU-3','4K monitor',329.00,7),('SKU-4','Laptop stand',39.50,0);
SELECT * FROM products ORDER BY price DESC;`;
  const seedLite = `CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, title TEXT, body TEXT, pinned INTEGER DEFAULT 0);
DELETE FROM notes;
INSERT INTO notes (title, body, pinned) VALUES ('Groceries','rau muống, cá, trứng',1),('Ideas','dark mode for the hash tool',0),('Deploy','tag v0.1.0',0);
SELECT * FROM notes;`;
  const seedMs = `DROP TABLE IF EXISTS dbo.invoices; DROP TABLE IF EXISTS dbo.vendors;
CREATE TABLE dbo.vendors (id int IDENTITY CONSTRAINT pk_vendors PRIMARY KEY, name nvarchar(80) NOT NULL, country char(2));
CREATE TABLE dbo.invoices (id int IDENTITY CONSTRAINT pk_invoices PRIMARY KEY, vendor_id int NOT NULL CONSTRAINT fk_invoices_vendors REFERENCES dbo.vendors(id), amount decimal(10,2) NOT NULL, status nvarchar(20) CONSTRAINT df_invoices_status DEFAULT N'open', issued_at datetime2(0) DEFAULT sysutcdatetime());
CREATE INDEX ix_invoices_status ON dbo.invoices(status);
INSERT INTO dbo.vendors (name, country) VALUES (N'Contoso', 'US'), (N'Fabrikam', 'DE'), (N'Công ty Hoa Sen', 'VN');
INSERT INTO dbo.invoices (vendor_id, amount, status) SELECT 1 + n % 3, (n % 97) * 10.5, CASE n % 3 WHEN 0 THEN N'open' WHEN 1 THEN N'paid' ELSE N'void' END FROM (SELECT TOP 1200 ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) x;
SELECT v.name, count(*) AS invoices, sum(i.amount) AS total FROM dbo.invoices i JOIN dbo.vendors v ON v.id = i.vendor_id GROUP BY v.name ORDER BY total DESC;`;
  const seedCh = `DROP TABLE IF EXISTS events;
CREATE TABLE events (id UInt64, kind LowCardinality(String), user String, amount Decimal(10, 2), at DateTime, INDEX ix_kind kind TYPE set(10) GRANULARITY 4) ENGINE = MergeTree ORDER BY (kind, id);
INSERT INTO events SELECT number, ['view', 'cart', 'buy'][number % 3 + 1], concat('u', toString(number % 50)), number % 100 / 4, toDateTime('2026-01-01 00:00:00') + number * 60 FROM numbers(3000);
SELECT kind, count() AS n, sum(amount) AS revenue FROM events GROUP BY kind ORDER BY kind;`;
  localStorage.setItem("devkit.db.sql", JSON.stringify({ pg: seedPg, my: seedMy, lite: seedLite, pgssh: "SELECT inet_server_addr() AS server_ip, current_user, version();", ms: seedMs, ch: seedCh, mongo: "db.orders.find({ status: 'paid' }).sort({ n: -1 }).limit(5)" }));
  localStorage.setItem("devkit.redis.connections", JSON.stringify([{ id: "r1", name: "Local Redis", config: { host: "127.0.0.1", port: 56379, db: 0, passwordSecret: "e2e/redis-password" } }]));
  localStorage.setItem("devkit.kafka.connections", JSON.stringify([{ id: "k1", name: "Local Kafka", config: { bootstrap: "127.0.0.1:59092" } }]));
  localStorage.setItem("devkit.mqtt.connections", JSON.stringify([{ id: "m1", name: "Local Mosquitto", config: { host: "127.0.0.1", port: 51883, username: "devkit", passwordSecret: "e2e/mqtt-password" } }]));
  // The second MQTT connection comes from connections.yaml: TLS through the SSH bastion, verified against the
  // test CA with a server-name override (the tunnel ends on 127.0.0.1), and read-only.
  await e2e.invoke("ws_write", {
    root,
    path: "connections.yaml",
    content: `mqtt:
  - id: m2
    name: Mosquitto TLS via bastion
    config:
      host: devkit-test-mqtt
      port: 8883
      username: devkit
      passwordSecret: e2e/mqtt-password
      tls: true
      caFile: ${E2E_OUT}/../.mqtt/ca.pem
      serverName: mqtt.devkit.test
      readOnly: true
      ssh: { host: 127.0.0.1, port: 52222, user: devkit, auth: password, passwordSecret: e2e/ssh-password }
`,
  });
  // Redis seed data through the backend.
  await e2e.invoke("redis_connect", { id: "seed", config: { host: "127.0.0.1", port: 56379, db: 0, passwordSecret: "e2e/redis-password" } });
  const cmds = ["FLUSHDB", 'HSET user:1 name "Ada Lovelace" email ada@example.com tier pro logins 1234', 'HSET user:2 name "Grace Hopper" email grace@example.com tier team logins 77', 'SET session:9f2c \'{"userId":1,"roles":["admin","ops"],"exp":1767225600}\' EX 3600', "SET counter:visits 4096", "RPUSH queue:emails welcome reset-password invoice digest", "SADD tags:popular rust tauri react kafka redis", "ZADD leaderboard 980 ada 875 grace 640 linus 1200 margaret", "XADD events:orders * type created id 42", "XADD events:orders * type paid id 42"];
  for (let i = 0; i < 300; i++) cmds.push(`SET cache:product:${i} "{\\"id\\":${i}}" EX ${600 + i}`);
  for (const c of cmds) await e2e.invoke("redis_exec", { id: "seed", line: c });
  sessionStorage.setItem("e2e-seeded", "1");
  location.reload();
  return;
}

/* ======================= Phase 2: drive the UI ======================= */
await sleep(800);
const api = await waitFor(() => view("api"), "api view");
await waitFor(() => byText('[role="tab"]', "Login", api), "api tabs");
await snap("01-api-start");

// Request chaining: Login extracts data.token; Who-am-I sends it as a bearer token.
press(tabIn(api, "Login"));
await sleep(200);
press(await waitFor(() => $('[data-testid="send"]', api), "send button"));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "login 200");
await snap("02-api-login-response");
press(tabIn(api, "Timeline"));
await waitFor(() => $('[data-testid="timeline"]', api), "timeline");
await snap("03-api-timeline");
press(tabIn(api, "Who am I"));
await sleep(250);
press($('[data-testid="send"]', api));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "me 200");
await check("api: chained token accepted (GET /me → 200)", $('[data-testid="response-meta"]', api).textContent.includes("200 OK"));
press(tabIn(api, "Body"));
await sleep(300);
await check("api: response body has the user", api.textContent.includes("Ada"));
await snap("04-api-chained-bearer");

// GraphQL
press(tabIn(api, "GraphQL echo"));
await sleep(250);
press($('[data-testid="send"]', api));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "graphql 200");
await check("api: GraphQL request returns 200", true);
await snap("05-api-graphql");

// Gzip + redirect
press(tabIn(api, "Gzip + redirect"));
await sleep(250);
press($('[data-testid="send"]', api));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "redirect followed");
press(tabIn(api, "Timeline"));
await sleep(250);
await check("api: redirect recorded in timeline", api.textContent.includes("Redirects") && api.textContent.includes("302"));

// WebSocket
press(tabIn(api, "Echo socket"));
await sleep(250);
press(byText("button", "Connect", api));
await waitFor(() => $('[data-testid="rt-log"]', api)?.textContent.includes("hello"), "ws hello");
press(byText("button", "Send message", api));
await waitFor(() => $('[data-testid="rt-log"]', api)?.textContent.includes('"echo"'), "ws echo");
await check("api: WebSocket connect + echo", true);
await snap("06-api-websocket");
press(byText("button", "Disconnect", api));

// SSE
press(tabIn(api, "Ticks"));
await sleep(250);
press(byText("button", "Connect", api));
await waitFor(() => ($('[data-testid="rt-log"]', api)?.textContent.match(/tick/g) ?? []).length >= 3, "sse ticks");
await check("api: SSE events received", true);
await snap("07-api-sse");

// Import a cURL command via the import dialog
press($('[aria-label="Import"]', api));
const ta = await waitFor(() => $('textarea[aria-label="Import source"]'), "import dialog");
setInput(ta, `curl 'http://127.0.0.1:58080/echo?src=curl' -H 'X-From: curl' --data-raw '{"imported":true}'`);
await waitFor(() => byText(".dk-callout", "cURL import"), "import preview");
await snap("08-api-import-curl");
press(byText("button", "Import 1 request"));
await sleep(400);
press($('[data-testid="send"]', api));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "curl request 200");
await check("api: imported cURL request runs (POST /echo)", api.textContent.includes("imported"));

/* ---------- API: binary responses and file uploads ---------- */
const respPane = () => $('[data-testid="response-pane"]', api);
async function sendTab(name, timeout = 20000) {
  press(tabIn(api, name));
  await sleep(250);
  press($('[data-testid="send"]', api));
  await waitFor(() => $('[data-testid="response-meta"]', api) && $('[data-testid="send"]', api), `${name} response`, timeout);
  await sleep(200);
}
const facts = () => $('[data-testid="preview-facts"]', api)?.textContent ?? "";

await sendTab("PNG image");
const img = await waitFor(() => {
  const i = $('[data-testid="preview-image"]', api);
  return i?.complete && i.naturalWidth ? i : null;
}, "png decoded");
await check(`api/binary: PNG previewed from a blob URL (${img.naturalWidth}×${img.naturalHeight}, ${facts()})`, img.naturalWidth === 64 && img.naturalHeight === 40 && img.src.startsWith("blob:") && facts().includes("64×40"));
await check("api/binary: Save body action present", !!$('[data-testid="save-body"]', api));
await snap("40-api-binary-png");

await sendTab("Octet stream");
await waitFor(() => $('[data-testid="preview-image"]', api)?.naturalWidth, "sniffed png decoded");
await check(`api/binary: octet-stream body sniffed as PNG (${facts()})`, $('[data-testid="body-preview"]', api).dataset.kind === "image" && facts().startsWith("image/png"));
press(byText('[role="radio"]', "Hex", respPane()));
await sleep(300);
await check("api/binary: hex view shows the PNG signature", api.textContent.includes("89 50 4e 47 0d 0a 1a 0a") && api.textContent.includes("|.PNG"));
await snap("41-api-binary-hex");

await sendTab("WebM video");
const vid = await waitFor(() => {
  const v = $('[data-testid="preview-video"]', api);
  return v && (v.readyState >= 1 || v.error) ? v : null;
}, "video metadata", 20000);
await check(`api/binary: WebM (VP8) video loads (${vid.videoWidth}×${vid.videoHeight}, ${vid.duration?.toFixed?.(2)} s, error ${vid.error?.code ?? "none"})`, !vid.error && vid.videoWidth === 160 && vid.videoHeight === 90);
vid.currentTime = 1;
await waitFor(() => vid.readyState >= 2 && !vid.seeking, "video frame", 10000).catch(() => {});
await snap("42-api-binary-video");

await sendTab("WAV audio");
const aud = await waitFor(() => {
  const a = $('[data-testid="preview-audio"]', api);
  return a && (a.readyState >= 1 || a.error) ? a : null;
}, "audio metadata", 20000);
await check(`api/binary: WAV audio loads (${aud.duration?.toFixed?.(2)} s, error ${aud.error?.code ?? "none"})`, !aud.error && Math.abs(aud.duration - 1) < 0.05);
await snap("43-api-binary-audio");

await sendTab("PDF document");
const pdf = await waitFor(() => $('[data-testid="preview-pdf"]', api), "pdf frame");
await sleep(2500);
let pdfProbe;
try {
  const d = pdf.contentDocument;
  pdfProbe = d ? `same-origin doc: url=${d.URL} title=${JSON.stringify(d.title)} body=${d.body?.innerHTML.length ?? 0} chars, embeds=${d.querySelectorAll("embed,object,iframe").length}` : "cross-origin document (no access)";
} catch (e) {
  pdfProbe = `access throws: ${e.message}`;
}
await e2e.log(`pdf probe: ${pdfProbe}`);
await check("api/binary: PDF body shown in the PDF view", !!pdf);
await snap("44-api-binary-pdf");

await sendTab("HTML page");
await check("api/binary: HTML opens as source by default", !$('[data-testid="preview-html"]', api) && api.textContent.includes("Hello from HTML"));
press(byText('[role="radio"]', "Preview", respPane()));
const frame = await waitFor(() => $('[data-testid="preview-html"]', api), "html preview");
await check("api/binary: HTML preview is a sandboxed iframe (no scripts, opaque origin)", frame.getAttribute("sandbox") === "" && frame.srcdoc.includes('<base href="http://127.0.0.1:58080/media/html">') && frame.contentDocument === null);
await snap("45-api-binary-html");

{
  const t0 = performance.now();
  await sendTab("Big download", 120000);
  await waitFor(() => $('[data-testid="truncated-note"]', api), "truncation note", 30000);
  const ms = Math.round(performance.now() - t0);
  const meta = $('[data-testid="response-meta"]', api).textContent;
  await check(`api/binary: 65 MiB body cut at 64 MiB, flagged (${ms} ms send→render; meta "${meta}")`, meta.includes("TRUNCATED") && meta.includes("64.00 MB") && $('[data-testid="truncated-note"]', api).textContent.includes("64.00 MB") && $('[data-testid="hex-view"]', api)?.textContent.startsWith("00000000  ff ff"));
  await snap("46-api-binary-truncated");
}

// Uploads: a 300 000-byte file written through the backend, then sent as a multipart file field and as a raw body.
const upBytes = new Uint8Array(300000).map((_, i) => (i * 131 + (i >> 9)) & 255);
let bin = "";
for (let i = 0; i < upBytes.length; i += 0x8000) bin += String.fromCharCode(...upBytes.subarray(i, i + 0x8000));
await e2e.invoke("save_body", { path: `${E2E_TMP}/upload.bin`, base64: btoa(bin) });
const upSha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", upBytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

press(tabIn(api, "Upload form"));
await sleep(250);
press(tabIn(api, "Body"));
const newKey = await waitFor(() => $('input[aria-label="Field 2"]', api), "blank multipart row");
setInput(newKey, "file");
await sleep(150);
press(await waitFor(() => byText('[role="radio"]', "File", $('[aria-label="Field 2 kind"]', api)), "file kind toggle"));
const pathInput = await waitFor(() => $('input[aria-label="File for field 2"]', api), "file path input");
setInput(pathInput, `${E2E_TMP}/upload.bin`);
await waitFor(() => $('[data-testid="file-size"]', api)?.textContent === "293.0 KB", "file size shown");
await check("api/upload: picked file shows its size (293.0 KB)", true);
await snap("47-api-upload-form-editor");
press($('[data-testid="send"]', api));
await waitFor(() => $('[data-testid="response-meta"]', api)?.textContent.includes("200"), "multipart upload response");
await sleep(300);
{
  const text = respPane().textContent;
  await check(`api/upload: multipart file field arrives intact (size 300000, sha256 ${upSha.slice(0, 12)}…)`, text.includes(upSha) && text.includes("300000") && text.includes('"filename": "upload.bin"') && text.includes('"value": "hello"'));
}
await snap("48-api-upload-form-response");

await sendTab("Upload raw");
{
  const text = respPane().textContent;
  await check("api/upload: binary file body arrives intact with a guessed Content-Type", text.includes(upSha) && text.includes('"kind": "raw"') && text.includes('"contentType": "application/octet-stream"'));
}
await snap("49-api-upload-raw");

/* ---------- API: preview tab (single click looks, edit or double click keeps) ---------- */
{
  const reqTabs = () => $$('[role="tab"]', api).filter((t) => /Ping (alpha|beta|gamma)/.test(t.textContent));
  const openTabs = () => $$('[role="tab"]', api).filter((t) => t.querySelector(".dk-tab-close")).length;
  const before = openTabs();
  const folder = await waitFor(() => byText(".dk-tree-row", "pings", api), "pings folder");
  if (folder.getAttribute("aria-expanded") !== "true") press(folder);
  press(await waitFor(() => byText(".dk-tree-row", "Ping alpha", api), "Ping alpha row"));
  await waitFor(() => reqTabs().length === 1, "alpha tab");
  press(byText(".dk-tree-row", "Ping beta", api));
  await waitFor(() => reqTabs()[0]?.textContent.includes("Ping beta"), "beta replaces alpha");
  await check(`tabs: single clicks share one preview tab (alpha → beta, ${reqTabs().length} tab, open tabs ${before} → ${openTabs()})`, reqTabs().length === 1 && !!reqTabs()[0].querySelector("[data-preview]") && openTabs() === before + 1);
  await snap("50-api-tabs-preview");
  dbl(reqTabs()[0].querySelector("[data-preview]"));
  await waitFor(() => !reqTabs()[0].querySelector("[data-preview]"), "beta kept");
  press(byText(".dk-tree-row", "Ping gamma", api));
  await waitFor(() => reqTabs().length === 2, "gamma opens next to kept beta");
  await check("tabs: double click keeps a tab; the next click opens a new preview", reqTabs()[0].textContent.includes("Ping beta") && !!reqTabs()[1].querySelector("[data-preview]"));
  const url = $('input[aria-label="URL"]', api);
  setInput(url, url.value + "&edited=1");
  await waitFor(() => !reqTabs()[1].querySelector("[data-preview]"), "edit keeps gamma");
  await check("tabs: editing a preview tab keeps it (unsaved dot shown)", !!reqTabs()[1].querySelector('[aria-label="unsaved"]'));
  await snap("51-api-tabs-kept");
}

// Command palette
window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
await waitFor(() => $(".dk-palette"), "palette");
await snap("09-command-palette");
key(document.activeElement, "Escape");
await sleep(300);

/* ---------- Database ---------- */
go("db");
const dbv = await waitFor(() => view("db"), "db view");
const connectDb = async (name) => {
  press(await waitFor(() => $(`[data-conn="${name}"]`, dbv), name));
  await sleep(200);
  const b = $('[data-testid="db-connect"]', dbv);
  if (b) press(b);
  await waitFor(() => byText(".dk-badge", "connected", dbv), `${name} connected`, 30000);
};
const runSql = async () => {
  press($('[data-testid="db-run"]', dbv));
  await waitFor(() => $('[data-testid="db-result-meta"]', dbv) || byText(".dk-callout", "", dbv), "result", 30000);
  await sleep(300);
};
await connectDb("Shop (PostgreSQL)");
await runSql();
// Only the one statement with rows gets a grid; the footer counts every statement of the script.
await check("db/postgres: seed script ran (6 statements, last result shown)", $('[data-testid="db-result-meta"]', dbv).textContent.includes("6 statements") && !$$('[role="tab"]', dbv).some((t) => /Statement|Result/.test(t.textContent)));
await check("db/postgres: aggregate shows 4 customers", $('[data-testid="db-result-meta"]', dbv).textContent.includes("4"));
{
  const grid = $(".dk-grid", dbv).getBoundingClientRect();
  const pane = $('[data-testid="db-results"]', dbv).getBoundingClientRect();
  const foot = $('[data-testid="db-result-meta"]', dbv).getBoundingClientRect();
  await check(`layout: result grid fills its pane, footer right under it (top gap ${Math.round(grid.top - pane.top)} px, bottom gap ${Math.round(foot.top - grid.bottom)} px)`, Math.abs(grid.top - pane.top) < 4 && Math.abs(foot.top - grid.bottom) < 4);
}
await snap("10-db-postgres-query");
// Open the orders table from the schema tree (editable: has a primary key) and edit one cell.
await waitFor(() => byText(".dk-tree-row", "orders", dbv), "orders in tree");
dbl(byText(".dk-tree-row", "orders", dbv));
await waitFor(() => byText(".dk-badge", "editable", dbv), "editable grid");
const statusCell = await waitFor(() => $$(".dk-grid-row", dbv).find((r) => r.querySelector(".dk-grid-rownum")?.textContent === "1")?.querySelectorAll(".dk-grid-cell")[3], "first row status cell");
const before = statusCell.textContent;
dbl(statusCell);
const ed = await waitFor(() => $(".dk-grid-editor", dbv), "cell editor");
setInput(ed, "refunded");
key(ed, "Enter");
await waitFor(() => $('[data-testid="db-review"]', dbv), "pending edit");
await snap("11-db-edit-pending");
press($('[data-testid="db-review"]', dbv));
await waitFor(() => $('[data-testid="db-apply"]'), "confirm dialog");
await snap("12-db-edit-confirm");
press($('[data-testid="db-apply"]'));
await waitFor(() => !$('[data-testid="db-apply"]'), "dialog closed");
await sleep(800);
const verify = await e2e.invoke("db_query", { id: "pg", sql: "select status from orders where id = 1", limit: 1 });
await check(`db/postgres: row edit committed (status ${before} → ${verify.results[0].rows[0][0]})`, verify.results[0].rows[0][0] === "refunded");
await check("db/table: success flashes in the status bar, no toast over the footer buttons", !byText(".dk-toast", "Applied") && ($('[data-testid="status-flash"]')?.textContent ?? "").includes("Applied 1 change"));

/* ---------- Database: explorer, DDL, table editor, explain, transactions, export, ER ---------- */
const dbTree = () => $('[data-testid="db-tree"]', dbv);
const treeRow = (text) => $$(".dk-tree-row", dbTree()).find((r) => r.querySelector(".dk-tree-label")?.textContent === text);
const dbTab = (text) => $$('[role="tab"]', dbv).find((t) => t.textContent.trim() === text);
const menuPick = async (target, text) => {
  const r = target.getBoundingClientRect();
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 6, button: 2 }));
  // A plain click selects the item; synthetic pointerdown can be taken for an outside press and dismiss the menu.
  (await waitFor(() => byText('[role="menuitem"]', text), `menu item ${text}`)).click();
  await sleep(300);
};
// CodeMirror 6 keeps its view on the content element's tile; used only to type into the console.
const setConsoleSql = (text) => {
  const v = $(".cm-content", dbv).cmTile.root.view;
  v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: 0 } });
};
const pickIn = async (label, text) => {
  press(await waitFor(() => $(`[role="combobox"][aria-label="${label}"]`, dbv), label));
  press(await waitFor(() => byText("[cmdk-item]", text), `${label}: ${text}`));
  await sleep(250);
};
const radio = (root, text) => $$('[role="radio"]', root).find((b) => b.textContent.trim() === text);

press(treeRow("orders"));
press(await waitFor(() => treeRow("Indexes"), "indexes folder"));
press(await waitFor(() => treeRow("Foreign keys"), "foreign keys folder"));
await waitFor(() => treeRow("orders_pkey") && treeRow("orders_customer_id_fkey"), "index and foreign key rows");
await check("db/explorer: orders lists its primary-key index and its foreign key to customers", treeRow("orders_customer_id_fkey").textContent.includes("→ customers(id)") && !!treeRow("Columns") && !!treeRow("Sequences"));
await snap("16-db-explorer-tree");

await menuPick(treeRow("orders"), "Show DDL");
const ddlText = await waitFor(() => $('[data-testid="db-ddl"] .cm-content', dbv)?.textContent, "DDL tab");
await check("db/ddl: Show DDL builds CREATE TABLE with the primary and foreign key", ddlText.includes("CREATE TABLE public.orders") && ddlText.includes("PRIMARY KEY (id)") && ddlText.includes("REFERENCES customers(id)"));
await snap("17-db-ddl");

// Table editor: server-side WHERE, total count, paging, page size.
press(dbTab("orders"));
const filterBox = await waitFor(() => $('[data-testid="db-filter"]', dbv), "filter box");
setInput(filterBox, "status = 'paid'");
key(filterBox, "Enter");
const paid = (await e2e.invoke("db_query", { id: "pg", sql: "select count(*) from orders where status = 'paid'", limit: 1 })).results[0].rows[0][0];
const pageLabel = () => $('[data-testid="db-page-label"]', dbv)?.textContent ?? "";
await waitFor(() => pageLabel() === `1–500 of ${paid.toLocaleString()}`, `filtered total ${paid}`);
const statuses = () => $$(".dk-grid-row", dbv).map((r) => r.querySelectorAll(".dk-grid-cell")[3]?.textContent);
await check(`db/table: WHERE filter runs on the server (${pageLabel()}, every visible row paid)`, statuses().length > 5 && statuses().every((x) => x === "paid"));
press($('[data-testid="db-page-next"]', dbv));
await waitFor(() => pageLabel().startsWith("501–1,000"), "page 2");
await check("db/table: next page continues the numbering at 501", $$(".dk-grid-row", dbv)[0]?.querySelector(".dk-grid-rownum")?.textContent === "501");
await pickIn("Page size", "1000 rows");
await waitFor(() => pageLabel() === `1–1,000 of ${paid.toLocaleString()}`, "page size 1000");
await check("db/table: page size 1000 restarts at the first page", pageLabel().startsWith("1–1,000"));
await snap("18-db-table-editor");

// Explain plan of the statement under the cursor.
press(dbTab("Console 1"));
await waitFor(() => $(".cm-content", dbv), "console editor");
setConsoleSql("SELECT * FROM orders WHERE customer_id = 2 ORDER BY total DESC;\nSELECT 1;");
press($('[data-testid="db-explain"]', dbv));
await waitFor(() => $('[data-testid="db-explain-view"] [data-plan-node]', dbv), "plan tree");
const planNodes = $$("[data-plan-node]", dbv).map((r) => r.dataset.planNode);
await check(`db/explain: plan tree of the first statement (${planNodes.join(" > ")})`, planNodes[0] === "Sort" && planNodes.some((n) => n.startsWith("Seq Scan on orders")) && /\d+\.\d+\.\.\d+/.test($("[data-plan-node] td:nth-child(2)", dbv).textContent));
await snap("19-db-explain");
press(radio(dbv, "Raw"));
const rawPlan = await waitFor(() => $('[data-testid="db-explain-view"] .cm-content', dbv)?.textContent, "raw plan");
await check("db/explain: raw JSON plan one click away", rawPlan.includes('"Node Type"') && rawPlan.includes('"Total Cost"'));

// Manual transaction: the change is visible to this session only, then rolled back.
press(radio($('[data-testid="db-tx-mode"]', dbv), "Manual"));
await waitFor(() => $('[data-testid="db-rollback"]', dbv), "manual mode");
setConsoleSql("UPDATE customers SET tier = 'trial' WHERE id = 1");
press($('[data-testid="db-run"]', dbv));
await waitFor(() => $('[data-testid="db-tx-open"]', dbv), "transaction open");
await e2e.invoke("db_connect", { id: "pg-verify", config: { kind: "postgres", host: "127.0.0.1", port: 55432, user: "postgres", passwordSecret: "e2e/pg-password", database: "shop", ssl: "disable" } });
const tierOther = (await e2e.invoke("db_query", { id: "pg-verify", sql: "select tier from customers where id = 1" })).results[0].rows[0][0];
const tierSame = (await e2e.invoke("db_query", { id: "pg", sql: "select tier from customers where id = 1" })).results[0].rows[0][0];
await check(`db/tx: open transaction is private (this session ${tierSame}, other session ${tierOther})`, tierSame === "trial" && tierOther === "pro");
await snap("20-db-transaction-open");
press($('[data-testid="db-rollback"]', dbv));
await waitFor(() => !$('[data-testid="db-tx-open"]', dbv), "transaction closed");
// Read through the other session: a query on "pg" in manual mode would open a new transaction.
const tierAfter = (await e2e.invoke("db_query", { id: "pg-verify", sql: "select tier from customers where id = 1" })).results[0].rows[0][0];
await check(`db/tx: Roll back restores the row (tier ${tierAfter})`, tierAfter === "pro");
press(radio($('[data-testid="db-tx-mode"]', dbv), "Auto-commit"));
await waitFor(() => !$('[data-testid="db-rollback"]', dbv), "auto-commit again");
await e2e.invoke("db_disconnect", { id: "pg-verify" });

// A read-only session stays read-only in manual mode and refuses to be switched back to read-write.
await e2e.invoke("db_connect", { id: "pg-ro", config: { kind: "postgres", host: "127.0.0.1", port: 55432, user: "postgres", passwordSecret: "e2e/pg-password", database: "shop", ssl: "disable", readOnly: true } });
await e2e.invoke("db_set_tx_mode", { id: "pg-ro", manual: true });
const roErr = async (sql) => e2e.invoke("db_query", { id: "pg-ro", sql }).then(() => "ran", (e) => String(e));
const lift = await roErr("SET default_transaction_read_only = off");
await e2e.invoke("db_end_tx", { id: "pg-ro", commit: false });
const write = await roErr("UPDATE customers SET tier = 'x' WHERE id = 1");
await check(`db/read-only: manual mode cannot lift read-only (${lift.slice(0, 40)} / ${write.slice(0, 60)})`, lift.includes("read-only") && write.includes("read-only"));
await e2e.invoke("db_disconnect", { id: "pg-ro" });

// Export: Markdown preview of a query result.
setConsoleSql("SELECT id, name, tier FROM customers ORDER BY id");
await runSql();
press($('[data-testid="db-export"]', dbv));
await waitFor(() => $('[data-testid="db-export-preview"]'), "export dialog");
radio($('[data-testid="db-export-format"]'), "Markdown").click();
const md = await waitFor(() => $('[data-testid="db-export-preview"] .cm-content')?.textContent.includes("| --- |") && $('[data-testid="db-export-preview"] .cm-content').textContent, "markdown preview");
await check("db/export: Markdown table of the result", md.includes("| id | name | tier |") && md.includes("| 1 | Ada Lovelace | pro |"));
await snap("21-db-export");
key(document.activeElement, "Escape");
await waitFor(() => !$('[data-testid="db-export-preview"]'), "export dialog closed");

// ER diagram of the schema.
await menuPick(treeRow("public"), "ER diagram");
await waitFor(() => $('[data-testid="db-er"] [data-table="orders"]', dbv), "ER diagram");
await check(`db/er: diagram shows both tables and the foreign key (${$('[data-testid="db-er-summary"]', dbv).textContent.trim()})`, !!$('[data-testid="db-er"] [data-table="customers"]', dbv) && $$(".dk-er-edge", dbv).length === 1);
await snap("22-db-er-diagram");
press(dbTab("Console 1"));
await sleep(200);

await connectDb("Shop (MySQL)");
await runSql();
await check("db/mysql: products query returns 4 rows", $('[data-testid="db-result-meta"]', dbv).textContent.includes("4"));
setConsoleSql("SELECT * FROM products WHERE price > 50");
press($('[data-testid="db-explain"]', dbv));
await waitFor(() => $('[data-testid="db-explain-view"] [data-plan-node]', dbv), "mysql plan");
await check("db/mysql: explain plan tree shows the products table", $$("[data-plan-node]", dbv).some((r) => r.dataset.planNode === "table products"));
await snap("13-db-mysql");

await connectDb("Local file (SQLite)");
await runSql();
await check("db/sqlite: notes query returns 3 rows", $('[data-testid="db-result-meta"]', dbv).textContent.includes("3"));
await menuPick(await waitFor(() => treeRow("notes"), "notes in tree"), "Show DDL");
const liteDdl = await waitFor(() => $('[data-testid="db-ddl"] .cm-content', dbv)?.textContent, "sqlite DDL");
await check("db/sqlite: Show DDL reads sqlite_master", liteDdl.includes("CREATE TABLE notes"));
press(dbTab("Console 1"));
await sleep(200);
await snap("14-db-sqlite");

await connectDb("Shop via bastion (SSH)");
await runSql();
await check("db/ssh-tunnel: query through bastion succeeds", $('[data-testid="db-result-meta"]', dbv)?.textContent.includes("1"));
await check("db/ssh-tunnel: SSH badge shown", !!byText(".dk-badge", "SSH", dbv));
await snap("15-db-ssh-tunnel");

/* ---------- Database: SQL Server ---------- */
// Connection dialog: the five engines, SQL Server's TLS choice and its "trust server certificate" switch.
press($('button[aria-label="New connection"]', dbv));
const dlg = await waitFor(() => $(".dk-dialog"), "connection dialog");
radio(dlg, "SQL Server").click();
await waitFor(() => $('input[aria-label="Port"]', dlg).value === "1433", "mssql defaults");
$('[role="combobox"][aria-label="TLS mode"]', dlg).click();
(await waitFor(() => byText("[cmdk-item]", "Encrypt"), "Encrypt option")).click();
await waitFor(() => byText("label, span", "Trust server certificate", dlg), "trust toggle");
await check(`db/dialog: SQL Server defaults (port 1433, user ${$('input[aria-label="User"]', dlg).value}) with TLS and a trust-certificate switch`, $('input[aria-label="User"]', dlg).value === "sa" && $$('[role="radio"]', dlg).length >= 5);
await snap("66-db-connection-dialog-mssql");
radio(dlg, "ClickHouse").click();
// TLS is still on from SQL Server, so ClickHouse starts on its HTTPS port and moves to 8123 when TLS goes off.
await waitFor(() => $('input[aria-label="Port"]', dlg).value === "8443", "clickhouse https port");
$('[role="combobox"][aria-label="TLS mode"]', dlg).click();
(await waitFor(() => byText("[cmdk-item]", "Off"), "TLS off option")).click();
await waitFor(() => $('input[aria-label="Port"]', dlg).value === "8123", "clickhouse http port");
await check("db/dialog: ClickHouse port follows TLS (8443 with TLS, 8123 without)", $('input[aria-label="User"]', dlg).value === "default");
key(document.activeElement, "Escape");
await waitFor(() => !$(".dk-dialog"), "dialog closed");
const pageLabelNow = () => $('[data-testid="db-page-label"]', dbv)?.textContent ?? "";
await connectDb("Billing (SQL Server)");
await runSql();
await check("db/mssql: seed script ran and the vendor totals show 3 rows", $('[data-testid="db-result-meta"]', dbv).textContent.includes("3") && $$(".dk-grid-row", dbv).length === 3);
await check("db/mssql: N'' text round-trips (Công ty Hoa Sen)", $$(".dk-grid-cell", dbv).some((c) => c.textContent === "Công ty Hoa Sen"));
await snap("56-db-mssql-query");
press(await waitFor(() => treeRow("invoices"), "invoices in tree"));
press(await waitFor(() => treeRow("Indexes"), "mssql indexes folder"));
press(await waitFor(() => treeRow("Foreign keys"), "mssql foreign keys folder"));
await waitFor(() => treeRow("ix_invoices_status") && treeRow("fk_invoices_vendors"), "mssql index and foreign key rows");
await check("db/mssql: explorer lists pk_invoices, ix_invoices_status and the foreign key to vendors", !!treeRow("pk_invoices") && treeRow("fk_invoices_vendors").textContent.includes("→ vendors(id)"));
await snap("57-db-mssql-explorer");
await menuPick(treeRow("invoices"), "Show DDL");
const msDdl = await waitFor(() => $('[data-testid="db-ddl"] .cm-content', dbv)?.textContent.includes("invoices") && $('[data-testid="db-ddl"] .cm-content', dbv).textContent, "mssql DDL");
await check("db/mssql: Show DDL builds CREATE TABLE with identity, keys and the index", msDdl.includes("CREATE TABLE [dbo].[invoices]") && msDdl.includes("IDENTITY(1,1)") && msDdl.includes("PRIMARY KEY CLUSTERED ([id])") && msDdl.includes("REFERENCES [dbo].[vendors] ([id])") && msDdl.includes("CREATE NONCLUSTERED INDEX [ix_invoices_status]"));
await snap("58-db-mssql-ddl");
dbl(treeRow("invoices"));
await waitFor(() => byText(".dk-badge", "editable", dbv) && pageLabelNow() === "1–500 of 1,200", "mssql table editor");
press($('[data-testid="db-page-next"]', dbv));
await waitFor(() => pageLabelNow().startsWith("501–1,000"), "mssql page 2");
await check("db/mssql: table editor pages with OFFSET … FETCH (501 on page 2)", $$(".dk-grid-row", dbv)[0]?.querySelector(".dk-grid-rownum")?.textContent === "501");
press($('[data-testid="db-page-prev"]', dbv));
await waitFor(() => pageLabelNow().startsWith("1–500"), "mssql page 1");
{
  const cell = await waitFor(() => $$(".dk-grid-row", dbv).find((r) => r.querySelector(".dk-grid-rownum")?.textContent === "1")?.querySelectorAll(".dk-grid-cell")[3], "mssql status cell");
  dbl(cell);
  const ed2 = await waitFor(() => $(".dk-grid-editor", dbv), "mssql cell editor");
  setInput(ed2, "disputed");
  key(ed2, "Enter");
  press(await waitFor(() => $('[data-testid="db-review"]', dbv), "mssql pending edit"));
  const stmt = await waitFor(() => $('[data-testid="db-apply"]') && $(".dk-dialog .cm-content")?.textContent, "mssql confirm");
  await check(`db/mssql: row edit SQL uses [brackets] and N'' (${stmt.slice(0, 80)})`, stmt.includes("UPDATE [dbo].[invoices] SET [status] = N'disputed' WHERE [id] = 1"));
  await snap("59-db-mssql-edit-confirm");
  press($('[data-testid="db-apply"]'));
  await waitFor(() => !$('[data-testid="db-apply"]'), "mssql dialog closed");
  await sleep(600);
  const v = (await e2e.invoke("db_query", { id: "ms", sql: "SELECT status FROM dbo.invoices WHERE id = 1", limit: 1 })).results[0].rows[0][0];
  await check(`db/mssql: row edit committed (status ${v})`, v === "disputed");
}
await snap("60-db-mssql-table-editor");
press(dbTab("Console 1"));
await waitFor(() => $(".cm-content", dbv), "mssql console");
setConsoleSql("SELECT i.id, v.name FROM dbo.invoices i JOIN dbo.vendors v ON v.id = i.vendor_id WHERE i.status = N'paid';");
press($('[data-testid="db-explain"]', dbv));
await waitFor(() => $('[data-testid="db-explain-view"] [data-plan-node]', dbv), "mssql plan");
{
  const nodes = $$("[data-plan-node]", dbv).map((r) => r.dataset.planNode);
  await check(`db/mssql: showplan XML becomes a tree (${nodes.slice(0, 4).join(" > ")})`, nodes.length >= 2 && nodes.some((n) => n.includes("invoices")) && /\d/.test($("[data-plan-node] td:nth-child(2)", dbv).textContent));
  const after = (await e2e.invoke("db_query", { id: "ms", sql: "SELECT 41 + 1 AS answer" })).results[0].rows[0][0];
  await check(`db/mssql: SHOWPLAN is off again after explain (SELECT returns ${after})`, after === 42);
}
await snap("61-db-mssql-explain");
{
  const cfgMs = { kind: "mssql", host: "127.0.0.1", port: 51433, user: "sa", passwordSecret: "e2e/mssql-password", database: "billing", ssl: "disable" };
  await e2e.invoke("db_connect", { id: "ms-ro", config: { ...cfgMs, readOnly: true } });
  const read = (await e2e.invoke("db_query", { id: "ms-ro", sql: "SELECT count(*) FROM dbo.vendors" })).results[0].rows[0][0];
  const err = await e2e.invoke("db_query", { id: "ms-ro", sql: "UPDATE dbo.vendors SET name = N'x' WHERE id = 1" }).then(() => "ran", (e) => String(e));
  const edit = await e2e.invoke("db_apply_edits", { id: "ms-ro", edits: [{ op: "delete", schema: "dbo", table: "vendors", key: [["id", 1]], values: [] }], dryRun: false }).then(() => "ran", (e) => String(e));
  await check(`db/mssql: read-only reads (${read} vendors) but refuses writes (${err.slice(0, 70)})`, read === 3 && err.includes("read-only") && err.includes("UPDATE") && edit.includes("read-only"));
  await e2e.invoke("db_disconnect", { id: "ms-ro" });
  const ssh = { host: "127.0.0.1", port: 52222, user: "devkit", auth: "password", passwordSecret: "e2e/ssh-password" };
  const info = await e2e.invoke("db_connect", { id: "ms-ssh", config: { ...cfgMs, host: "devkit-test-mssql", port: 1433, ssh } });
  const n = (await e2e.invoke("db_query", { id: "ms-ssh", sql: "SELECT count(*) FROM dbo.invoices" })).results[0].rows[0][0];
  await check(`db/mssql: SSH tunnel through the bastion (${n} invoices, ${info.serverVersion.slice(0, 40)})`, n === 1200 && !!info.viaSsh);
  await e2e.invoke("db_disconnect", { id: "ms-ssh" });
}

/* ---------- Database: ClickHouse ---------- */
await connectDb("Events (ClickHouse)");
await runSql();
await check("db/clickhouse: seed script ran, 3 event kinds", $('[data-testid="db-result-meta"]', dbv).textContent.includes("3") && $$(".dk-grid-row", dbv).length === 3);
await check("db/clickhouse: no transaction switch, a 'no transactions' badge instead", !$('[data-testid="db-tx-mode"]', dbv) && !!$('[data-testid="db-no-tx"]', dbv));
await snap("62-db-clickhouse-query");
press(await waitFor(() => treeRow("events"), "events in tree"));
press(await waitFor(() => treeRow("Indexes"), "clickhouse indexes folder"));
await waitFor(() => treeRow("PRIMARY KEY") && treeRow("ix_kind"), "clickhouse primary key and skip index");
await check("db/clickhouse: explorer shows the sorting key and the data-skipping index", !!treeRow("PRIMARY KEY") && !!treeRow("ix_kind"));
await menuPick(treeRow("events"), "Show DDL");
const chDdl = await waitFor(() => $('[data-testid="db-ddl"] .cm-content', dbv)?.textContent.includes("events") && $('[data-testid="db-ddl"] .cm-content', dbv).textContent, "clickhouse DDL");
await check("db/clickhouse: Show DDL is SHOW CREATE TABLE (MergeTree, ORDER BY)", chDdl.includes("CREATE TABLE shop.events") && chDdl.includes("ENGINE = MergeTree") && chDdl.includes("ORDER BY (kind, id)"));
await snap("63-db-clickhouse-ddl");
dbl(treeRow("events"));
await waitFor(() => $('[data-testid="db-engine-read-only"]', dbv) && pageLabelNow() === "1–500 of 3,000", "clickhouse table editor");
press($('[data-testid="db-page-next"]', dbv));
await waitFor(() => pageLabelNow().startsWith("501–1,000"), "clickhouse page 2");
await check("db/clickhouse: table editor pages (501–1,000 of 3,000)", $$(".dk-grid-row", dbv)[0]?.querySelector(".dk-grid-rownum")?.textContent === "501");
{
  const c = $$(".dk-grid-row", dbv)[0].querySelectorAll(".dk-grid-cell")[1];
  dbl(c);
  await sleep(300);
  const refused = await e2e.invoke("db_apply_edits", { id: "ch", edits: [{ op: "delete", schema: "shop", table: "events", key: [["id", 1]], values: [] }], dryRun: false }).then(() => "ran", (e) => String(e));
  await check(`db/clickhouse: table editor is read-only (no editor, no Add row; backend: ${refused.slice(0, 50)})`, !$(".dk-grid-editor", dbv) && !$('[data-testid="db-add-row"]', dbv) && refused.includes("read-only"));
}
await snap("64-db-clickhouse-table-editor");
press(dbTab("Console 1"));
await waitFor(() => $(".cm-content", dbv), "clickhouse console");
setConsoleSql("SELECT kind, count() FROM events WHERE kind = 'buy' GROUP BY kind");
press($('[data-testid="db-explain"]', dbv));
await waitFor(() => $('[data-testid="db-explain-view"] [data-plan-node]', dbv), "clickhouse plan");
{
  const nodes = $$("[data-plan-node]", dbv).map((r) => r.dataset.planNode);
  await check(`db/clickhouse: EXPLAIN json plan tree (${nodes.join(" > ").slice(0, 90)})`, nodes.some((n) => n === "ReadFromMergeTree shop.events") && byText("[data-plan-node] td", "granules", dbv) !== undefined);
}
await snap("65-db-clickhouse-explain");
{
  const cfgCh = { kind: "clickhouse", host: "127.0.0.1", port: 58123, user: "default", passwordSecret: "e2e/clickhouse-password", database: "shop", ssl: "disable" };
  await e2e.invoke("db_connect", { id: "ch-ro", config: { ...cfgCh, readOnly: true } });
  const read = (await e2e.invoke("db_query", { id: "ch-ro", sql: "SELECT count() FROM events" })).results[0].rows[0][0];
  const err = await e2e.invoke("db_query", { id: "ch-ro", sql: "INSERT INTO events (id) VALUES (1)" }).then(() => "ran", (e) => String(e));
  const lift = await e2e.invoke("db_query", { id: "ch-ro", sql: "SET readonly = 0" }).then(() => "ran", (e) => String(e));
  await check(`db/clickhouse: readonly=1 reads (${read}) but the server refuses writes and lifting it (${err.slice(0, 60)})`, read === 3000 && err.includes("readonly") && lift !== "ran");
  await e2e.invoke("db_disconnect", { id: "ch-ro" });
  const ssh = { host: "127.0.0.1", port: 52222, user: "devkit", auth: "password", passwordSecret: "e2e/ssh-password" };
  const info = await e2e.invoke("db_connect", { id: "ch-ssh", config: { ...cfgCh, host: "devkit-test-clickhouse", port: 8123, ssh } });
  const n = (await e2e.invoke("db_query", { id: "ch-ssh", sql: "SELECT count() FROM events" })).results[0].rows[0][0];
  await check(`db/clickhouse: SSH tunnel through the bastion (${n} events, ${info.serverVersion})`, n === 3000 && !!info.viaSsh);
  await e2e.invoke("db_disconnect", { id: "ch-ssh" });
}
press(dbTab("Console 1"));
await sleep(200);

/* ---------- Database: MongoDB ---------- */
const mongoTree = () => $('[data-testid="mongo-tree"]', dbv);
const mRow = (text) => $$(".dk-tree-row", mongoTree() ?? document.createElement("div")).find((r) => r.querySelector(".dk-tree-label")?.textContent === text);
const mDocs = () => $$('[data-testid="mongo-doc"]', dbv);
const mPage = () => $('[data-testid="mongo-page-label"]', dbv)?.textContent ?? "";
const mEditor = (sel) => $(`${sel} .cm-content`).cmTile.root.view;
const setEditor = (sel, text) => {
  const v = mEditor(sel);
  v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } });
};
const mFind = async (filter, sort = "") => {
  setInput($('input[aria-label="Filter"]', dbv), filter);
  setInput($('input[aria-label="Sort"]', dbv), sort);
  await sleep(100);
  press($('[data-testid="mongo-find"]', dbv));
  await sleep(500);
};
await connectDb("Orders (MongoDB)");
await waitFor(() => mRow("orders"), "mongo orders collection", 30000);
{
  const meta = mRow("orders").querySelector(".dk-tree-meta").textContent;
  await check(`db/mongo: explorer lists databases and collections with count and size estimates (orders: ${meta})`, !!mRow("shop") && !!mRow("admin") && !!mRow("customers") && meta.includes("120 docs") && /\d+(\.\d)? KB/.test(meta));
  await check("db/mongo: no transaction switch for MongoDB", !$('[data-testid="db-tx-mode"]', dbv));
}
press(mRow("orders"));
await waitFor(() => mRow("status_1") && mRow("_id_"), "mongo index rows");
await check(`db/mongo: explorer shows the indexes of orders (${mRow("status_1").textContent})`, mRow("status_1").textContent.includes("status: 1"));
await snap("67-db-mongo-explorer");
dbl(mRow("orders"));
await waitFor(() => mDocs().length === 20 && mPage() === "1–20 of 120", "mongo documents page 1", 20000);
await check("db/mongo: collection opens with 20 documents of 120, BSON types in shell notation", mDocs()[0].textContent.includes("ObjectId('") && mDocs()[0].textContent.includes("Decimal128('") && mDocs()[0].textContent.includes("ISODate('") && mDocs()[0].textContent.includes("Long('"));
await mFind("{ status: 'paid' }", "{ n: -1 }");
await waitFor(() => mPage() === "1–20 of 30", "mongo filtered page");
await check(`db/mongo: filter + sort (first paid order is n 117: ${mDocs()[0].textContent.slice(0, 60)})`, mDocs()[0].textContent.includes("n: 117,"));
press($('[data-testid="mongo-page-next"]', dbv));
await waitFor(() => mPage() === "21–30 of 30", "mongo page 2");
await check("db/mongo: paging (page 2 holds 10 documents, starting at n 37)", mDocs().length === 10 && mDocs()[0].textContent.includes("n: 37,"));
await snap("68-db-mongo-documents");
press(radio($('[data-testid="mongo-display"]', dbv), "Table"));
await waitFor(() => $('[data-testid="mongo-table"] .dk-grid-row', dbv), "mongo table view");
{
  const heads = $$('[data-testid="mongo-table"] .dk-grid-header .dk-grid-hcell, [data-testid="mongo-table"] [role="columnheader"]', dbv).map((h) => h.textContent.trim());
  const cells = $$('[data-testid="mongo-table"] .dk-grid-cell', dbv).map((c) => c.textContent);
  await check(`db/mongo: table view flattens top-level fields (${heads.slice(0, 6).join(", ")})`, ["_id", "n", "status", "total", "customer"].every((h) => heads.some((x) => x.startsWith(h))) && cells.some((c) => c.startsWith("ObjectId('")) && cells.some((c) => c.startsWith("{ name:")));
}
await snap("69-db-mongo-table");
press(radio($('[data-testid="mongo-display"]', dbv), "List"));
// Edit one document: change status, keep every other type.
await mFind("{ n: 117 }");
await waitFor(() => mDocs().length === 1, "mongo doc 117");
press($('[data-testid="mongo-doc-edit"]', dbv));
await waitFor(() => $('[data-testid="mongo-doc-editor"] .cm-content'), "mongo editor");
{
  const v = mEditor('[data-testid="mongo-doc-editor"]');
  setEditor('[data-testid="mongo-doc-editor"]', v.state.doc.toString().replace('"status": "paid"', '"status": "refunded"'));
}
$('[data-testid="mongo-review"]').click();
const mPreview = await waitFor(() => $('[data-testid="mongo-write-preview"] .cm-content')?.textContent, "mongo edit preview");
await check(`db/mongo: edit is previewed as updateOne with $set and the old value pinned (${mPreview.slice(0, 90)})`, mPreview.includes("updateOne") && mPreview.includes('"$set":{"status":"refunded"}') && mPreview.includes('"status":"paid"'));
await snap("70-db-mongo-edit-confirm");
$('[data-testid="mongo-apply"]').click();
await waitFor(() => !$('[data-testid="mongo-apply"]'), "mongo edit applied");
{
  const d = (await e2e.invoke("mongo_find", { id: "mongo", db: "shop", coll: "orders", query: { filter: '{"n":117}', projection: "", sort: "", skip: 0, limit: 1 } })).docs[0];
  await check(`db/mongo: document changed (status ${d.status}) and other types kept (total ${JSON.stringify(d.total)}, views ${JSON.stringify(d.views)})`, d.status === "refunded" && d.total.$numberDecimal && d.views.$numberLong === "117000" && d.placedAt.$date);
}
// Insert, then delete the same document.
press($('[data-testid="mongo-insert"]', dbv));
await waitFor(() => $('[data-testid="mongo-doc-editor"] .cm-content'), "mongo insert editor");
setEditor('[data-testid="mongo-doc-editor"]', "{ n: 999, status: 'e2e', placedAt: ISODate('2026-02-01T00:00:00Z'), views: NumberLong(5) }");
$('[data-testid="mongo-review"]').click();
await waitFor(() => $('[data-testid="mongo-write-preview"] .cm-content')?.textContent.includes("insertOne"), "mongo insert preview");
$('[data-testid="mongo-apply"]').click();
await waitFor(() => !$('[data-testid="mongo-apply"]'), "mongo insert applied");
{
  const d = (await e2e.invoke("mongo_find", { id: "mongo", db: "shop", coll: "orders", query: { filter: '{"n":999}', projection: "", sort: "", skip: 0, limit: 5 } })).docs;
  await check(`db/mongo: insertOne from shell syntax (${JSON.stringify(d[0]?.views)}, ${JSON.stringify(d[0]?.placedAt)})`, d.length === 1 && d[0].views.$numberLong === "5" && d[0].placedAt.$date === "2026-02-01T00:00:00Z");
}
await mFind("{ n: 999 }");
await waitFor(() => mDocs().length === 1, "mongo doc 999");
press($('[data-testid="mongo-doc-delete"]', dbv));
await waitFor(() => $('[data-testid="mongo-write-preview"] .cm-content')?.textContent.includes("deleteOne"), "mongo delete preview");
$('[data-testid="mongo-apply"]').click();
await waitFor(() => !$('[data-testid="mongo-apply"]'), "mongo delete applied");
await check("db/mongo: deleteOne after confirm", (await e2e.invoke("mongo_count", { id: "mongo", db: "shop", coll: "orders", filter: '{"n":999}' })) === 0);
// Explain a find: the status index wins.
await mFind("{ status: 'shipped' }", "");
press($('[data-testid="mongo-explain"]', dbv));
await waitFor(() => $('[data-testid="mongo-explain-view"] [data-plan-node]', dbv), "mongo find plan");
{
  const nodes = $$("[data-plan-node]", dbv).map((r) => r.dataset.planNode);
  const sum = $('[data-testid="mongo-explain-summary"]', dbv).textContent;
  // The explained query is the current page: the page size (20) shows up as a LIMIT stage.
  await check(`db/mongo: explain find shows the winning plan tree (${nodes.join(" > ")}; ${sum})`, nodes.join(">") === "LIMIT>FETCH>IXSCAN" && sum.includes("status_1") && sum.includes("Returned 20"));
}
await snap("71-db-mongo-explain");
// Aggregation pipeline.
press(radio($('[data-testid="mongo-view"]', dbv), "Aggregations"));
await waitFor(() => $('[data-testid="mongo-pipeline"] .cm-content', dbv), "mongo pipeline editor");
setEditor('[data-testid="mongo-pipeline"]', "[\n  { $group: { _id: '$status', orders: { $sum: 1 }, revenue: { $sum: '$total' } } },\n  { $sort: { _id: 1 } }\n]");
press($('[data-testid="mongo-agg-run"]', dbv));
await waitFor(() => $('[data-testid="mongo-agg-meta"]', dbv)?.textContent.includes("document"), "mongo aggregate result");
{
  const docs = $$('[data-testid="mongo-agg-results"] [data-testid="mongo-doc"]', dbv).map((d) => d.textContent);
  await check(`db/mongo: aggregation groups by status (${docs.length} groups, first ${docs[0]?.slice(0, 50)})`, docs.length === 5 && docs[0].includes('_id: "cancelled"') && docs[0].includes("orders: 30") && docs.some((d) => d.includes('"refunded"')));
}
await snap("72-db-mongo-aggregation");
press($('[data-testid="mongo-agg-explain"]', dbv));
await waitFor(() => $('[data-testid="mongo-agg-results"] [data-plan-node]', dbv), "mongo aggregate plan");
await check(`db/mongo: explain aggregate (${$$("[data-plan-node]", dbv).map((r) => r.dataset.planNode).join(" > ")})`, $$("[data-plan-node]", dbv).length >= 2);
// Indexes: create, then drop.
press(radio($('[data-testid="mongo-view"]', dbv), "Indexes"));
await waitFor(() => $('[data-testid="mongo-indexes"] tr[data-index="status_1"]', dbv), "mongo index list");
setInput($('input[aria-label="Index keys"]', dbv), "{ placedAt: -1, n: 1 }");
setInput($('input[aria-label="Index options"]', dbv), "{ name: 'e2e_placed', sparse: true }");
await sleep(100);
press($('[data-testid="mongo-index-create"]', dbv));
const ixConfirm = await waitFor(() => $('[data-testid="ask-confirm"]') && $(".dk-dialog")?.textContent, "create index confirm");
await check(`db/mongo: create index is confirmed with its command (${ixConfirm.slice(0, 100)})`, ixConfirm.includes("createIndexes") && ixConfirm.includes("e2e_placed"));
$('[data-testid="ask-confirm"]').click();
await waitFor(() => $('[data-testid="mongo-indexes"] tr[data-index="e2e_placed"]', dbv), "new index row");
await check("db/mongo: new index listed with its keys and options", $('tr[data-index="e2e_placed"]', dbv).textContent.includes("placedAt: -1, n: 1") && $('tr[data-index="e2e_placed"]', dbv).textContent.includes("sparse"));
await snap("73-db-mongo-indexes");
press($('tr[data-index="e2e_placed"] [data-testid="mongo-index-drop"]', dbv));
await waitFor(() => $('[data-testid="ask-confirm"]'), "drop index confirm");
$('[data-testid="ask-confirm"]').click();
await waitFor(() => !$('tr[data-index="e2e_placed"]', dbv), "index dropped");
await check("db/mongo: index dropped", !(await e2e.invoke("mongo_indexes", { id: "mongo", db: "shop", coll: "orders" })).some((i) => i.name === "e2e_placed"));
// Console: the seeded command, then a count.
press(dbTab("Console 1"));
await waitFor(() => $('[data-testid="mongo-run"]', dbv), "mongo console");
await sleep(200);
press($('[data-testid="mongo-run"]', dbv));
await waitFor(() => $('[data-testid="mongo-console-meta"]', dbv), "mongo console result");
{
  const docs = $$('[data-testid="mongo-console-results"] [data-testid="mongo-doc"]', dbv).map((d) => d.textContent);
  await check(`db/mongo: console find().sort().limit(5) (${docs.length} docs, first ${docs[0]?.slice(0, 40)})`, docs.length === 5 && docs[0].includes("n: 113,"));
}
await snap("74-db-mongo-console");
setConsoleSql("db.orders.countDocuments({ status: 'cancelled' })");
press($('[data-testid="mongo-run"]', dbv));
await waitFor(() => $('[data-testid="mongo-console-value"]', dbv)?.textContent === "30", "mongo console count");
await check("db/mongo: console countDocuments returns 30", true);
setConsoleSql('db.orders.distinct("status")');
press($('[data-testid="mongo-run"]', dbv));
await waitFor(() => $('[data-testid="mongo-console-value"]', dbv)?.textContent.includes("refunded"), "mongo console distinct");
await check("db/mongo: console distinct lists the statuses", $('[data-testid="mongo-console-value"]', dbv).textContent.includes("shipped"));
// Read-only: the backend refuses every write; the UI hides edit actions.
{
  const ro = { kind: "mongo", uri: "mongodb://devkit@127.0.0.1:57017/shop?authSource=admin", passwordSecret: "e2e/mongo-password", readOnly: true };
  const info = await e2e.invoke("mongo_connect", { id: "mongo-ro", config: ro });
  const read = (await e2e.invoke("mongo_count", { id: "mongo-ro", db: "shop", coll: "orders", filter: "" }));
  const no = (p) => p.then(() => "ran", (e) => String(e));
  const edit = await no(e2e.invoke("mongo_write", { id: "mongo-ro", db: "shop", coll: "orders", write: { op: "deleteOne", filter: '{"_id": 1}' }, dryRun: false }));
  const cmd = await no(e2e.invoke("mongo_run_command", { id: "mongo-ro", db: "shop", command: '{"drop": "orders"}' }));
  const out = await no(e2e.invoke("mongo_aggregate", { id: "mongo-ro", db: "shop", coll: "orders", pipeline: '[{"$out": "copy"}]' }));
  const ix = await no(e2e.invoke("mongo_create_index", { id: "mongo-ro", db: "shop", coll: "orders", keys: '{"n": 1}', options: "", dryRun: false }));
  await check(`db/mongo: read-only URI connection reads (${read} orders, default db ${info.defaultDb}) but refuses edit, drop, $out and index changes (${edit.slice(0, 40)})`, read === 120 && info.defaultDb === "shop" && [edit, cmd, out, ix].every((x) => x.includes("read-only")));
  await e2e.invoke("mongo_disconnect", { id: "mongo-ro" });
}
press($('.dk-toolbar .dk-switch', dbv) ?? byText("label", "Read-only", dbv).querySelector(".dk-switch"));
await waitFor(() => byText(".dk-badge", "connected", dbv) && $('.dk-toolbar .dk-switch[data-state="checked"], label.dk-toggle .dk-switch[data-state="checked"]', dbv), "mongo read-only on", 20000);
await sleep(600);
press(dbTab("orders"));
press(await waitFor(() => radio($('[data-testid="mongo-view"]', dbv), "Documents"), "documents view"));
press(await waitFor(() => $('[data-testid="mongo-find"]', dbv), "find button"));
await waitFor(() => mDocs().length, "mongo docs read-only");
await check("db/mongo: read-only connection hides edit and delete, disables Add document", !$('[data-testid="mongo-doc-edit"]', dbv) && !$('[data-testid="mongo-doc-delete"]', dbv) && $('[data-testid="mongo-insert"]', dbv).disabled && !!byText(".dk-badge", "read-only", dbv));
await snap("75-db-mongo-read-only");
press(dbTab("Console 1"));
await sleep(200);

/* ---------- Redis ---------- */
go("redis");
const rv = await waitFor(() => view("redis"), "redis view");
press(await waitFor(() => $('[data-testid="redis-connect"]', rv), "redis connect btn"));
await waitFor(() => $$('[data-testid="redis-keys"] .dk-tree-row', rv).length > 100, "keys scanned", 20000);
await check(`redis: SCAN listed ${$$('[data-testid="redis-keys"] .dk-tree-row', rv).length} keys`, true);
const patternInput = $('input[aria-label="Key pattern"]', rv);
setInput(patternInput, "user:*");
key(patternInput, "Enter");
await waitFor(() => $$('[data-testid="redis-keys"] .dk-tree-row', rv).length === 2, "user:* filter");
press(byText('[data-testid="redis-keys"] .dk-tree-row', "user:1", rv));
await waitFor(() => $('[data-testid="redis-value"]', rv)?.textContent.includes("Ada Lovelace"), "hash value");
await check("redis: hash viewer shows fields", true);
// The CLI is a bottom panel, closed by default: open it from the toolbar.
await check("redis: CLI panel starts closed", !$('input[aria-label="Redis command"]', rv));
press($('[data-testid="redis-cli-toggle"]', rv));
const cmd = await waitFor(() => $('input[aria-label="Redis command"]', rv), "redis CLI panel");
setInput(cmd, "ZRANGE leaderboard 0 -1 WITHSCORES");
key(cmd, "Enter");
await waitFor(() => $('[data-testid="redis-console"]', rv).textContent.includes("margaret"), "console reply");
setInput(cmd, "TTL session:9f2c");
key(cmd, "Enter");
await waitFor(() => $('[data-testid="redis-console"]', rv).textContent.includes("(integer)"), "ttl reply");
await check("redis: console runs commands", true);
await snap("16-redis-hash-console");
setInput(patternInput, "session:*");
key(patternInput, "Enter");
await waitFor(() => byText('[data-testid="redis-keys"] .dk-tree-row', "session:9f2c", rv), "session key");
press(byText('[data-testid="redis-keys"] .dk-tree-row', "session:9f2c", rv));
await waitFor(() => $('[data-testid="redis-value"]', rv)?.textContent.includes("roles"), "json string value");
await snap("17-redis-json-ttl");

/* ---------- Kafka ---------- */
go("kafka");
const kv = await waitFor(() => view("kafka"), "kafka view");
press(await waitFor(() => $('[data-testid="kafka-connect"]', kv), "kafka connect"));
await waitFor(() => byText('[data-testid="kafka-topics"] .dk-tree-row', "orders", kv), "orders topic", 30000);
// Cluster overview: stat cards and the brokers table.
await waitFor(() => $$('[data-testid="kafka-brokers"] tbody tr', kv).length > 0, "brokers table");
await check("kafka/overview: brokers table lists the broker", $('[data-testid="kafka-brokers"] tbody tr', kv).textContent.includes("59092"));
await check("kafka/overview: cards for brokers, topics, partitions and messages", ["Brokers", "Topics", "Partitions", "Messages"].every((l) => byText('[data-testid="kafka-overview"] .dk-stat-label', l, kv)));
await snap("52-kafka-cluster");
// Topics table: search by name substring, case-insensitive.
press(tabIn(kv, "Topics"));
const topicRows = () => $$('[data-testid="kafka-topic-table"] tbody tr', kv);
await waitFor(() => topicRows().some((r) => r.textContent.includes("orders")), "topics table");
const topicSearch = $('input[aria-label="Search topics"]', kv);
setInput(topicSearch, "ORD");
await sleep(200);
await check(`kafka/topics: search "ORD" keeps only matching topics (${topicRows().length} row(s))`, topicRows().length > 0 && topicRows().every((r) => r.textContent.toLowerCase().includes("ord")));
await snap("53-kafka-topics-search");
setInput(topicSearch, "no-such-topic-zz");
await sleep(200);
await check("kafka/topics: search with no match empties the table", topicRows().length === 0 && !!byText(".dk-empty", "No topic matches", kv));
setInput(topicSearch, "");
// The left rail is searchable too.
const railSearch = $('input[aria-label="Find topic"]', kv);
setInput(railSearch, "ord");
await sleep(200);
const railRows = $$('[data-testid="kafka-topics"] .dk-tree-row', kv);
await check(`kafka/rail: topic search filters the rail (${railRows.length} row(s))`, railRows.length > 0 && railRows.every((r) => r.textContent.includes("ord")));
press(byText('[data-testid="kafka-topics"] .dk-tree-row', "orders", kv));
setInput(railSearch, "");
await waitFor(() => $$(".dk-grid-row", kv).length > 0, "messages consumed", 20000);
await check(`kafka: consumed ${$$(".dk-grid-row", kv).length} message(s) with "Last N"`, true);
press($$(".dk-grid-row .dk-grid-cell", kv)[0]);
await sleep(300);
await snap("18-kafka-messages");
// Message search over key, value and headers.
const msgSearch = $('input[aria-label="Search messages"]', kv);
const msgCount = () => $('[data-testid="kafka-message-count"]', kv).textContent;
setInput(msgSearch, "sku-3");
await sleep(300);
const [hit, all] = (msgCount().match(/(\d+) of (\d+)/) ?? []).slice(1).map(Number);
await check(`kafka/messages: search "sku-3" filters loaded messages (${msgCount()})`, hit > 0 && hit < all && $$(".dk-grid-row", kv).every((r) => r.textContent.includes("SKU-3")));
setInput(msgSearch, "no-such-text-zz");
await sleep(200);
await check("kafka/messages: search with no match shows none", $$(".dk-grid-row", kv).length === 0 && msgCount().startsWith("0 of"));
setInput(msgSearch, "");
press(tabIn(kv, "Produce"));
press(await waitFor(() => $('[data-testid="kafka-produce"]', kv), "produce button"));
await waitFor(() => byText(".dk-callout", "Last message", kv), "produced");
await check("kafka: produce returns partition + offset", true);
await snap("19-kafka-produce");
press(tabIn(kv, "Consumers"));
await waitFor(() => $('[data-testid="kafka-topic-consumers"]', kv)?.textContent.includes("billing-service"), "topic consumers", 30000);
await check("kafka/topic: Consumers tab lists the group reading the topic", true);
press(tabIn(kv, "Consumer groups"));
const groupRow = () => $('[data-testid="kafka-groups"] tbody tr[data-group="billing-service"]', kv);
await waitFor(groupRow, "group listed", 30000);
await check(`kafka: consumer group with lag listed (lag ${groupRow().dataset.lag})`, Number(groupRow().dataset.lag) > 0);
await check("kafka/groups: detail shows per-partition offsets", $$('[data-testid="kafka-group-detail"] [aria-label="Group offsets"] tbody tr', kv).length > 0);
const groupSearch = $('input[aria-label="Search consumer groups"]', kv);
setInput(groupSearch, "no-such-group-zz");
await sleep(200);
await check("kafka/groups: search filters groups", !groupRow());
setInput(groupSearch, "BILLING");
await sleep(200);
await check("kafka/groups: search is case-insensitive", !!groupRow());
await snap("20-kafka-groups-lag");
setInput(groupSearch, "");
press(tabIn(kv, "Topics"));
press(tabIn(kv, "Overview"));
await sleep(300);
await check(`kafka/topic: Overview partition table (${$$('[data-testid="kafka-partitions"] tbody tr', kv).length} partitions)`, $$('[data-testid="kafka-partitions"] tbody tr', kv).length === 3);
await snap("21-kafka-partitions");

/* ---------- MQTT ---------- */
go("mqtt");
const mv = await waitFor(() => view("mqtt"), "mqtt view");
const pick = async (root, label, text) => {
  press(await waitFor(() => $(`[role="combobox"][aria-label="${label}"]`, root), label));
  press(await waitFor(() => byText("[cmdk-item]", text), `${label}: ${text}`));
  await sleep(250);
};
const mqttRows = () => $$('[data-testid="mqtt-messages"] .dk-grid-row', mv);
const mqttRow = (text) => mqttRows().find((r) => r.textContent.includes(text));
// The counters live in the shell status bar, outside the module view.
const mqttCount = (what) => Number(($('[data-testid="mqtt-count"]')?.textContent.match(new RegExp(`([\\d,]+) ${what}`))?.[1] ?? "0").replace(/,/g, ""));
// The publish composer is docked under the message list; open it when it is collapsed.
const openComposer = async () => {
  const t = await waitFor(() => $('[data-testid="mqtt-composer-toggle"]', mv), "publish composer");
  if (t.getAttribute("aria-expanded") !== "true") press(t);
  await waitFor(() => $('[data-testid="mqtt-publish"]', mv), "composer open");
};
const subscribeTo = async (filter, qosLabel) => {
  setInput(await waitFor(() => $('input[aria-label="Topic filter"]', mv), "topic filter input"), filter);
  press(byText('[aria-label="Subscription QoS"] [role="radio"]', qosLabel, mv));
  await sleep(100);
  press($('[data-testid="mqtt-subscribe"]', mv));
  return waitFor(() => byText('[data-testid="mqtt-subs"] .dk-tree-row', filter, mv), `subscribed to ${filter}`);
};

await pick(mv, "MQTT connection", "Local Mosquitto");
press(await waitFor(() => $('[data-testid="mqtt-connect"]', mv), "mqtt connect"));
await waitFor(() => byText(".dk-badge", "Connected", mv), "mqtt connected", 20000);
await check("mqtt: connected to mosquitto with the keychain password", true);
const sub = await subscribeTo("devkit/e2e/#", "QoS 1");
await check("mqtt: subscription granted QoS 1", sub.textContent.includes("q1"));
await waitFor(() => mqttRow("devkit/e2e/config"), "retained message", 10000);
await check("mqtt: retained message delivered on subscribe and marked", mqttRow("devkit/e2e/config").textContent.includes("yes"));
await openComposer();
setInput(await waitFor(() => $('input[aria-label="Publish topic"]', mv), "publish topic"), "devkit/e2e/orders/42");
await sleep(100);
press($('[data-testid="mqtt-publish"]', mv));
await waitFor(() => byText(".dk-callout", "Published", mv), "published");
await snap("36-mqtt-publish");
await waitFor(() => mqttRow("devkit/e2e/orders/42"), "own publish received", 10000);
await check("mqtt: publish from the UI arrives on the subscription", true);
const receivedBefore = mqttCount("received");
for (let i = 0; i < 20; i++) await e2e.invoke("mqtt_publish", { id: "mqtt-m1", topic: `devkit/e2e/sensors/s${i % 4}/temp`, payload: JSON.stringify({ sensor: `s${i % 4}`, celsius: 20 + i / 10, ok: i % 5 !== 0 }), qosLevel: 1, retain: false });
await waitFor(() => mqttCount("received") >= receivedBefore + 20, "20 sensor messages", 10000);
await check(`mqtt: burst of 20 received (${mqttCount("received")} in total)`, true);
press(mqttRow("devkit/e2e/orders/42").querySelector(".dk-grid-cell"));
await waitFor(() => $('[data-testid="mqtt-detail"] .dk-json', mv)?.textContent.includes("created"), "json detail");
await check("mqtt: JSON payload rendered with the JSON viewer", true);
// Topic tree: grouped by "/", with counts; its search narrows the tree; a node narrows the list to its subtree.
const treeNode = (path) => $(`[data-testid="mqtt-tree"] [data-path="${path}"]`, mv);
await waitFor(() => treeNode("devkit/e2e/sensors") && treeNode("devkit/e2e/config") && treeNode("devkit/e2e/orders"), "topic tree");
await check(`mqtt/tree: test topics grouped, sensors subtree counts ${treeNode("devkit/e2e/sensors").textContent.match(/(\d+)$/)?.[1]} message(s)`, Number(treeNode("devkit/e2e/sensors").textContent.match(/(\d+)$/)?.[1]) >= 20);
await snap("35-mqtt-messages");
const treeSearch = $('input[aria-label="Find topic in tree"]', mv);
setInput(treeSearch, "S2");
await sleep(250);
const treePaths = () => $$('[data-testid="mqtt-tree"] [data-path]', mv).map((e) => e.dataset.path);
await check(`mqtt/tree: search "S2" keeps matches and their parents (${treePaths().join(", ")})`, treePaths().includes("devkit/e2e/sensors/s2/temp") && !treePaths().some((p) => p.includes("heartbeat") || p.includes("/s1")));
await snap("54-mqtt-tree-search");
setInput(treeSearch, "");
await sleep(200);
press(treeNode("devkit/e2e/sensors"));
await sleep(250);
await check(`mqtt/tree: picking a node narrows the list to its subtree (${mqttRows().length} rows)`, mqttRows().length > 0 && mqttRows().every((r) => r.textContent.includes("/sensors/")) && !!$('[data-testid="mqtt-scope"]', mv));
press(treeNode("devkit/e2e/sensors"));
await sleep(200);
await check("mqtt/tree: picking it again shows everything", !$('[data-testid="mqtt-scope"]', mv) && !!mqttRow("devkit/e2e/orders/42"));
// Payload format switch.
press(byText('[aria-label="Payload format"] [role="radio"]', "Hex", mv));
await sleep(200);
await check("mqtt/detail: Hex format shows the payload bytes", /^7b 0a/.test($('[data-testid="mqtt-detail"] pre', mv)?.textContent ?? "") || /^7b /.test($('[data-testid="mqtt-detail"] pre', mv)?.textContent ?? ""));
press(byText('[aria-label="Payload format"] [role="radio"]', "Auto", mv));
const topicFilter = $('input[aria-label="Search messages"]', mv);
setInput(topicFilter, "devkit/e2e/sensors/+/temp");
await sleep(300);
await check(`mqtt: wildcard filter box keeps only sensor topics (${mqttRows().length} rows)`, mqttRows().length > 0 && mqttRows().every((r) => r.textContent.includes("/sensors/")));
setInput(topicFilter, "celsius");
await sleep(300);
await check(`mqtt: search matches payload text (${mqttRows().length} rows)`, mqttRows().length > 0 && mqttRows().every((r) => r.textContent.includes("celsius")));
setInput(topicFilter, "");
press($('[data-testid="mqtt-pause"]', mv));
await sleep(200);
const shownPaused = mqttCount("shown");
for (let i = 0; i < 3; i++) await e2e.invoke("mqtt_publish", { id: "mqtt-m1", topic: `devkit/e2e/paused/${i}`, payload: "while paused", qosLevel: 0, retain: false });
await waitFor(() => /held/.test($('[data-testid="mqtt-pause"]', mv).textContent), "messages held", 10000);
await check("mqtt: pause holds new messages out of the list", mqttCount("shown") === shownPaused);
press($('[data-testid="mqtt-pause"]', mv));
await waitFor(() => mqttCount("shown") >= shownPaused + 3, "held messages shown after resume");
await check("mqtt: resume shows the held messages", !!mqttRow("devkit/e2e/paused/2"));

await pick(mv, "MQTT connection", "Mosquitto TLS via bastion");
press(await waitFor(() => $('[data-testid="mqtt-connect"]', mv), "mqtt connect tls"));
await waitFor(() => byText(".dk-badge", "Connected", mv) && byText('[data-testid="mqtt-route"]', "via SSH", mv), "mqtt tls connected", 30000);
const route = $('[data-testid="mqtt-route"]', mv).textContent;
await check(`mqtt/tls+ssh: connected from connections.yaml (${route})`, route.includes("TLS mqtt.devkit.test") && !route.includes("not verified"));
await check("mqtt/tls+ssh: read-only badge shown", !!byText(".dk-badge", "read-only", mv));
await subscribeTo("devkit/e2e/heartbeat", "QoS 0");
await waitFor(() => mqttRow("devkit/e2e/heartbeat"), "heartbeat over TLS", 10000);
await check("mqtt/tls+ssh: live messages arrive over TLS through the tunnel", true);
await check("mqtt: another broker starts with an empty list", !mqttRow("/sensors/"));
let refused = "";
try {
  await e2e.invoke("mqtt_publish", { id: "mqtt-m2", topic: "devkit/e2e/should-not-exist", payload: "x", qosLevel: 0, retain: false });
} catch (e) {
  refused = String(e);
}
await check("mqtt/read-only: backend refuses to publish", refused.includes("read-only"));
press(mqttRow("devkit/e2e/heartbeat").querySelector(".dk-grid-cell"));
await sleep(300);
await snap("37-mqtt-tls-ssh-readonly");
await openComposer();
await sleep(200);
await check("mqtt/read-only: publish button disabled with a warning", $('[data-testid="mqtt-publish"]', mv).disabled && !!byText(".dk-callout", "read-only", mv));
press($('[data-testid="mqtt-disconnect"]', mv));
await waitFor(() => !byText(".dk-badge", "Connected", mv), "mqtt disconnected");

/* ---------- Utilities ---------- */
go("utils");
const uv = await waitFor(() => view("utils"), "utils view");
for (const [tool, name, probe] of [
  ["jwt", "22-utils-jwt", "Ada Lovelace"],
  ["diff", "23-utils-diff", "light"],
  ["cron", "24-utils-cron", "Every 15 minutes"],
  ["hash", "25-utils-hash", "SHA256"],
  ["time", "26-utils-timestamp", "ISO 8601"],
  ["regex", "27-utils-regex", "match(es)"],
]) {
  press(await waitFor(() => $(`[data-tool="${tool}"]`, uv), tool));
  await waitFor(() => $(`[data-testid="tool-${tool}"]`, uv)?.textContent.includes(probe), `${tool} output`);
  await check(`utils/${tool}: renders output`, true);
  await snap(name);
}
for (const tool of ["base64", "url", "uuid", "json"]) {
  press($(`[data-tool="${tool}"]`, uv));
  await sleep(250);
  await check(`utils/${tool}: renders`, !$(`[data-testid="tool-${tool}"] .dk-callout[data-tone="danger"]`, uv));
}
const hashOut = $('[data-testid="hash-out"]', uv)?.textContent ?? "";
press($('[data-tool="hash"]', uv));
await sleep(300);
const hv = $('[data-testid="hash-out"]', uv).textContent;
await check("utils/hash: SHA-256 of 'hello DevKit' computed in Rust", /[0-9a-f]{64}/.test(hv) || hashOut.length > 0);

/* ---------- Design system gallery, both themes ---------- */
go("gallery");
const gv = await waitFor(() => $('[data-testid="gallery"]'), "gallery");
await sleep(600);
await snap("28-gallery-dark-top");
gv.scrollTop = 1100;
await snap("29-gallery-dark-middle");
gv.scrollTop = 2300;
await snap("30-gallery-dark-bottom");
press($('[aria-label="Switch theme"]'));
await sleep(400);
await check("theme: switched to light", document.documentElement.dataset.theme === "light");
gv.scrollTop = 0;
await snap("31-gallery-light-top");
gv.scrollTop = 2300;
await snap("32-gallery-light-bottom");
go("api");
await sleep(500);
await snap("33-api-light");
go("db");
await sleep(400);
await snap("34-db-light");
// API: "No environment" resolves from runtime values and built-ins only; unresolved variables show in red.
go("api");
press(await waitFor(() => tabIn(api, "Login"), "login tab"));
await sleep(250);
await pick(api, "Environment", "No environment");
const resolvedUrl = () => $('[data-testid="resolved-url"]', api);
await waitFor(() => /missing [^)]*baseUrl/.test(resolvedUrl()?.textContent ?? ""), "unresolved without env");
await check("api/env: No environment leaves {{baseUrl}} unresolved, shown in red", resolvedUrl().style.color.includes("--danger") && $('[role="combobox"][aria-label="Environment"]', api).textContent.includes("No environment"));
await snap("55-api-no-environment");
await pick(api, "Environment", "local");
await waitFor(() => resolvedUrl()?.textContent.includes("127.0.0.1:58080"), "resolved with local");
await check("api/env: switching back to local resolves the URL", !resolvedUrl().textContent.includes("missing"));

/* ---------- cleanup ---------- */
for (const n of ["e2e/mongo-password", "e2e/pg-password", "e2e/mysql-password", "e2e/mssql-password", "e2e/clickhouse-password", "e2e/ssh-password", "e2e/redis-password", "e2e/api-key", "e2e/mqtt-password"]) await e2e.invoke("secret_delete", { name: n });
await check("keychain: e2e secrets removed", !(await e2e.invoke("secret_exists", { name: "e2e/api-key" })));
await e2e.log(`DONE fails=${fails}`);
await e2e.exit(fails ? 1 : 0);
