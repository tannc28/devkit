//! MongoDB. Documents are not rows, so MongoDB has its own state and commands; it shares the connection list,
//! keychain, SSH tunnel and read-only switch with the SQL engines.
//!
//! Values cross the IPC boundary as MongoDB Extended JSON v2 (relaxed), with two exceptions that keep a document
//! unchanged when the UI parses it with `JSON.parse` and sends it back: 64-bit integers stay `{"$numberLong"}`
//! and whole-number doubles stay `{"$numberDouble"}` (a JavaScript number cannot tell 5 from 5.0 or from a long).
use crate::error::{AppError, AppResult};
use crate::ssh::{SshConfig, Tunnel};
use mongodb::bson::{doc, Bson, Document};
use mongodb::options::{ClientOptions, ServerAddress, Tls, TlsOptions};
use mongodb::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::IntoFuture;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 27017;
/// Server-side time limit for reads started from the UI.
const MAX_TIME: Duration = Duration::from_secs(60);
/// Most documents one aggregate / console call returns to the UI.
const MAX_DOCS: usize = 1000;

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MongoConfig {
    /// mongodb:// or mongodb+srv:// connection string; when set, host/port/database come from it.
    pub uri: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    /// Keychain entry holding the password (never the password itself).
    pub password_secret: Option<String>,
    pub database: Option<String>,
    /// Database that holds the user (default "admin").
    pub auth_source: Option<String>,
    /// "disable", "require" (TLS without certificate checks) or "verify-full". With a URI, "disable" keeps
    /// whatever the URI says.
    pub ssl: Option<String>,
    /// PEM file with the CA that signed the server certificate.
    pub ca_file: Option<String>,
    pub ssh: Option<SshConfig>,
    #[serde(default)]
    pub read_only: bool,
}

pub struct MongoEntry {
    pub client: Client,
    pub read_only: bool,
    pub _tunnel: Option<Tunnel>,
}

#[derive(Default)]
pub struct MongoState {
    conns: Mutex<HashMap<String, Arc<MongoEntry>>>,
}

impl MongoState {
    fn get(&self, id: &str) -> AppResult<Arc<MongoEntry>> {
        self.conns.lock().unwrap().get(id).cloned().ok_or_else(|| AppError::msg("not connected"))
    }
}

impl MongoEntry {
    fn coll(&self, db: &str, coll: &str) -> mongodb::Collection<Document> {
        self.client.database(db).collection::<Document>(coll)
    }
    fn writable(&self) -> AppResult<()> {
        if self.read_only { Err(AppError::msg("this connection is read-only")) } else { Ok(()) }
    }
}

/* ---------------- Extended JSON ---------------- */

/// BSON → relaxed Extended JSON, except Int64 and whole-number doubles (see the module comment).
pub fn to_json(b: Bson) -> Value {
    match b {
        Bson::Int64(v) => json!({ "$numberLong": v.to_string() }),
        Bson::Double(v) if v.is_finite() && v.fract() == 0.0 => json!({ "$numberDouble": format!("{v:.1}") }),
        Bson::Document(d) => doc_to_json(d),
        Bson::Array(a) => Value::Array(a.into_iter().map(to_json).collect()),
        other => other.into_relaxed_extjson(),
    }
}

pub fn doc_to_json(d: Document) -> Value {
    Value::Object(d.into_iter().map(|(k, v)| (k, to_json(v))).collect())
}

/// Extended JSON text (canonical or relaxed) → BSON.
pub fn parse_ejson(text: &str, what: &str) -> AppResult<Bson> {
    let v: Value = serde_json::from_str(text).map_err(|e| AppError::msg(format!("{what}: not valid JSON ({e})")))?;
    Bson::try_from(v).map_err(|e| AppError::msg(format!("{what}: {e}")))
}

/// A document from Extended JSON text; empty text is `{}`.
pub fn parse_doc(text: &str, what: &str) -> AppResult<Document> {
    if text.trim().is_empty() {
        return Ok(Document::new());
    }
    match parse_ejson(text, what)? {
        Bson::Document(d) => Ok(d),
        _ => Err(AppError::msg(format!("{what}: expected a JSON object {{…}}"))),
    }
}

pub fn parse_pipeline(text: &str) -> AppResult<Vec<Document>> {
    if text.trim().is_empty() {
        return Ok(vec![]);
    }
    match parse_ejson(text, "pipeline")? {
        Bson::Array(stages) => stages
            .into_iter()
            .enumerate()
            .map(|(i, s)| match s {
                Bson::Document(d) if d.len() == 1 => Ok(d),
                Bson::Document(_) => Err(AppError::msg(format!("pipeline stage {}: a stage has exactly one operator, e.g. {{\"$match\": {{…}}}}", i + 1))),
                _ => Err(AppError::msg(format!("pipeline stage {}: expected an object", i + 1))),
            })
            .collect(),
        _ => Err(AppError::msg("pipeline: expected a JSON array [ {…}, … ]")),
    }
}

fn shell_json(d: &Document) -> String {
    serde_json::to_string(&doc_to_json(d.clone())).unwrap_or_default()
}

/* ---------------- Read-only rules ---------------- */

/// Stages that write: refused on read-only connections.
fn writing_stage(pipeline: &[Document]) -> Option<&'static str> {
    pipeline.iter().find_map(|s| {
        if s.contains_key("$out") {
            Some("$out")
        } else if s.contains_key("$merge") {
            Some("$merge")
        } else {
            None
        }
    })
}

/// Commands a read-only connection may run through `runCommand` (compared case-insensitively).
const READ_COMMANDS: &[&str] = &[
    "ping", "buildinfo", "hello", "ismaster", "serverstatus", "dbstats", "collstats", "datasize", "listcollections", "listindexes", "listdatabases", "count",
    "distinct", "find", "aggregate", "explain", "connectionstatus", "hostinfo", "getcmdlineopts", "getparameter", "getlog", "replsetgetstatus", "replsetgetconfig",
    "currentop", "top", "usersinfo", "rolesinfo", "whatsmyuri", "listcommands", "dbhash", "features", "lockinfo", "getdefaultrwconcern",
];

/// Why a command is refused on a read-only connection, or None when it only reads.
pub fn read_only_violation(cmd: &Document) -> Option<String> {
    let Some((name, value)) = cmd.iter().next() else { return Some("empty command".into()) };
    let lower = name.to_ascii_lowercase();
    if !READ_COMMANDS.contains(&lower.as_str()) {
        return Some(format!("{name} is not a read command"));
    }
    match lower.as_str() {
        "aggregate" => {
            let stages: Vec<Document> = cmd.get_array("pipeline").map(|a| a.iter().filter_map(|s| s.as_document().cloned()).collect()).unwrap_or_default();
            writing_stage(&stages).map(|s| format!("aggregate with {s} writes"))
        }
        "explain" => value.as_document().and_then(read_only_violation),
        _ => None,
    }
}

/* ---------------- Connecting ---------------- */

/// Points a mongodb:// URI at the local end of an SSH tunnel. Returns the rewritten URI and the host:port the
/// tunnel must reach. A tunnel carries one server: SRV records and replica-set seed lists are refused.
pub fn tunnel_uri(uri: &str, local_port: u16) -> AppResult<(String, String, u16)> {
    if uri.starts_with("mongodb+srv://") {
        return Err(AppError::msg("mongodb+srv:// finds the servers through DNS and connects to each of them; through an SSH tunnel use mongodb://host:port of one server"));
    }
    let rest = uri.strip_prefix("mongodb://").ok_or_else(|| AppError::msg("the URI must start with mongodb:// or mongodb+srv://"))?;
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    let (userinfo, hosts) = match authority.rfind('@') {
        Some(i) => (&authority[..=i], &authority[i + 1..]),
        None => ("", authority),
    };
    if hosts.contains(',') {
        return Err(AppError::msg("a replica set (several hosts) cannot go through one SSH tunnel: connect to one member"));
    }
    let (host, port) = split_host_port(hosts)?;
    let tail = if tail.contains('?') {
        format!("{tail}&directConnection=true")
    } else if tail.starts_with('/') {
        format!("{tail}?directConnection=true")
    } else {
        "/?directConnection=true".to_string()
    };
    Ok((format!("mongodb://{userinfo}127.0.0.1:{local_port}{tail}"), host, port))
}

fn split_host_port(s: &str) -> AppResult<(String, u16)> {
    let (host, port) = if let Some(r) = s.strip_prefix('[') {
        let close = r.find(']').ok_or_else(|| AppError::msg(format!("bad host {s}")))?;
        (r[..close].to_string(), r[close + 1..].strip_prefix(':'))
    } else {
        match s.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (s.to_string(), None),
        }
    };
    let port = match port {
        Some(p) => p.parse().map_err(|_| AppError::msg(format!("bad port in {s}")))?,
        None => DEFAULT_PORT,
    };
    if host.is_empty() {
        return Err(AppError::msg("the URI has no host"));
    }
    Ok((host, port))
}

async fn client_options(cfg: &MongoConfig, tunnel_port: Option<u16>) -> AppResult<ClientOptions> {
    let uri = cfg.uri.as_deref().map(str::trim).filter(|u| !u.is_empty());
    let mut o = match uri {
        Some(u) => {
            let u = match tunnel_port {
                Some(p) => tunnel_uri(u, p)?.0,
                None => u.to_string(),
            };
            ClientOptions::parse(u).await?
        }
        None => {
            let mut o = ClientOptions::builder().build();
            let addr = match tunnel_port {
                Some(p) => format!("127.0.0.1:{p}"),
                None => {
                    let host = cfg.host.as_deref().filter(|h| !h.is_empty()).unwrap_or("127.0.0.1");
                    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_string() };
                    format!("{host}:{}", cfg.port.unwrap_or(DEFAULT_PORT))
                }
            };
            o.hosts = vec![ServerAddress::parse(addr)?];
            // One host given: talk to that server only, even when it is a replica-set member.
            o.direct_connection = Some(true);
            o
        }
    };
    let password = match cfg.password_secret.as_deref().filter(|s| !s.is_empty()) {
        Some(name) => Some(crate::secrets::require(name)?),
        None => None,
    };
    let user = cfg.user.clone().filter(|u| !u.is_empty());
    if user.is_some() || password.is_some() || o.credential.is_some() {
        let mut c = o.credential.take().unwrap_or_default();
        if let Some(u) = user {
            c.username = Some(u);
        }
        if password.is_some() {
            c.password = password;
        }
        if let Some(src) = cfg.auth_source.clone().filter(|s| !s.is_empty()) {
            c.source = Some(src);
        } else if uri.is_none() && c.source.is_none() {
            c.source = Some("admin".into());
        }
        if c.username.is_some() {
            o.credential = Some(c);
        }
    }
    let ca = cfg.ca_file.clone().filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
    match cfg.ssl.as_deref() {
        Some("require") => o.tls = Some(Tls::Enabled(TlsOptions::builder().allow_invalid_certificates(true).ca_file_path(ca).build())),
        Some("verify-full") => o.tls = Some(Tls::Enabled(TlsOptions::builder().ca_file_path(ca).build())),
        _ if uri.is_none() => o.tls = Some(Tls::Disabled),
        _ => {}
    }
    o.app_name = Some("DevKit".into());
    o.server_selection_timeout = Some(Duration::from_secs(10));
    o.connect_timeout = Some(Duration::from_secs(10));
    if let Some(db) = cfg.database.clone().filter(|d| !d.is_empty()) {
        o.default_database = Some(db);
    }
    Ok(o)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoConnectInfo {
    pub server_version: String,
    pub via_ssh: Option<String>,
    /// Database to open first: from the config or the URI, else "test".
    pub default_db: String,
}

pub async fn open(cfg: &MongoConfig) -> AppResult<(MongoEntry, MongoConnectInfo)> {
    let mut tunnel = None;
    let mut via = None;
    if let Some(ssh) = cfg.ssh.clone() {
        let (host, port) = match cfg.uri.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            Some(u) => {
                let (_, h, p) = tunnel_uri(u, 0)?;
                (h, p)
            }
            None => (cfg.host.clone().filter(|h| !h.is_empty()).unwrap_or_else(|| "127.0.0.1".into()), cfg.port.unwrap_or(DEFAULT_PORT)),
        };
        let t = crate::ssh::open(&ssh, host, port).await?;
        via = Some(format!("{}@{}:{} (host key {}{})", ssh.user, ssh.host, ssh.port.unwrap_or(22), t.fingerprint, if t.known { "" } else { ", not in known_hosts" }));
        tunnel = Some(t);
    }
    let opts = client_options(cfg, tunnel.as_ref().map(|t| t.local_port)).await?;
    let default_db = opts.default_database.clone().unwrap_or_else(|| "test".into());
    let client = Client::with_options(opts)?;
    // The driver connects lazily: ping now so a wrong password or host fails here, not on the first click.
    client.database("admin").run_command(doc! { "ping": 1 }).await?;
    let info = client.database("admin").run_command(doc! { "buildInfo": 1 }).await?;
    let version = format!("MongoDB {}", info.get_str("version").unwrap_or("?"));
    Ok((MongoEntry { client, read_only: cfg.read_only, _tunnel: tunnel }, MongoConnectInfo { server_version: version, via_ssh: via, default_db }))
}

#[tauri::command]
pub async fn mongo_connect(state: tauri::State<'_, MongoState>, id: String, config: MongoConfig) -> AppResult<MongoConnectInfo> {
    let (entry, info) = open(&config).await?;
    state.conns.lock().unwrap().insert(id, Arc::new(entry));
    Ok(info)
}

#[tauri::command]
pub fn mongo_disconnect(state: tauri::State<'_, MongoState>, id: String) {
    state.conns.lock().unwrap().remove(&id);
}

/* ---------------- Explorer ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoDatabase {
    pub name: String,
    pub size_on_disk: Option<f64>,
}

#[tauri::command]
pub async fn mongo_databases(state: tauri::State<'_, MongoState>, id: String) -> AppResult<Vec<MongoDatabase>> {
    let e = state.get(&id)?;
    let out = e.client.database("admin").run_command(doc! { "listDatabases": 1, "authorizedDatabases": true }).await?;
    let mut list: Vec<MongoDatabase> = out
        .get_array("databases")
        .map(|a| {
            a.iter()
                .filter_map(|d| d.as_document())
                .map(|d| MongoDatabase { name: d.get_str("name").unwrap_or_default().to_string(), size_on_disk: num(d.get("sizeOnDisk")) })
                .collect()
        })
        .unwrap_or_default();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(list)
}

fn num(b: Option<&Bson>) -> Option<f64> {
    match b? {
        Bson::Int32(v) => Some(*v as f64),
        Bson::Int64(v) => Some(*v as f64),
        Bson::Double(v) => Some(*v),
        _ => None,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCollection {
    pub name: String,
    /// "collection", "view" or "timeseries"
    pub kind: String,
    /// Estimated from collection metadata (like Compass), not counted.
    pub count: Option<f64>,
    pub size: Option<f64>,
    pub storage_size: Option<f64>,
    pub avg_obj_size: Option<f64>,
    pub index_count: Option<f64>,
    pub total_index_size: Option<f64>,
}

#[tauri::command]
pub async fn mongo_collections(state: tauri::State<'_, MongoState>, id: String, db: String) -> AppResult<Vec<MongoCollection>> {
    let e = state.get(&id)?;
    let database = e.client.database(&db);
    let mut cur = database.run_command(doc! { "listCollections": 1, "authorizedCollections": true, "nameOnly": false }).await?;
    let batch = cur.get_document_mut("cursor").ok().and_then(|c| c.remove("firstBatch")).and_then(|b| b.as_array().cloned()).unwrap_or_default();
    let mut names: Vec<(String, String)> = batch
        .iter()
        .filter_map(|d| d.as_document())
        .map(|d| (d.get_str("name").unwrap_or_default().to_string(), d.get_str("type").unwrap_or("collection").to_string()))
        .collect();
    names.sort();
    let stats = futures_util::future::join_all(names.iter().map(|(name, kind)| {
        let database = database.clone();
        async move {
            if kind == "view" {
                return None;
            }
            let pipeline = vec![doc! { "$collStats": { "storageStats": {} } }];
            let mut cur = database.collection::<Document>(name).aggregate(pipeline).await.ok()?;
            if !cur.advance().await.ok()? {
                return None;
            }
            let d: Document = cur.deserialize_current().ok()?;
            d.get_document("storageStats").ok().cloned()
        }
    }))
    .await;
    Ok(names
        .into_iter()
        .zip(stats)
        .map(|((name, kind), s)| {
            let g = |k: &str| s.as_ref().and_then(|s| num(s.get(k)));
            MongoCollection { name, kind, count: g("count"), size: g("size"), storage_size: g("storageSize"), avg_obj_size: g("avgObjSize"), index_count: g("nindexes"), total_index_size: g("totalIndexSize") }
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoIndex {
    pub name: String,
    /// Key pattern, e.g. {"status": 1, "placedAt": -1}.
    pub keys: Value,
    /// Everything else of the index spec: unique, sparse, expireAfterSeconds, partialFilterExpression, …
    pub options: Value,
    pub size: Option<f64>,
    /// Operations that used the index since the server started ($indexStats).
    pub ops: Option<f64>,
}

#[tauri::command]
pub async fn mongo_indexes(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String) -> AppResult<Vec<MongoIndex>> {
    let e = state.get(&id)?;
    let database = e.client.database(&db);
    let mut out = database.run_command(doc! { "listIndexes": coll.as_str() }).await?;
    let batch = out.get_document_mut("cursor").ok().and_then(|c| c.remove("firstBatch")).and_then(|b| b.as_array().cloned()).unwrap_or_default();
    let c = e.coll(&db, &coll);
    let sizes = async {
        let mut cur = c.aggregate(vec![doc! { "$collStats": { "storageStats": {} } }]).await.ok()?;
        if !cur.advance().await.ok()? {
            return None;
        }
        let d: Document = cur.deserialize_current().ok()?;
        d.get_document("storageStats").ok()?.get_document("indexSizes").ok().cloned()
    }
    .await;
    let usage: HashMap<String, f64> = async {
        let mut m = HashMap::new();
        if let Ok(mut cur) = c.aggregate(vec![doc! { "$indexStats": {} }]).await {
            while let Ok(true) = cur.advance().await {
                if let Ok(d) = cur.deserialize_current() {
                    let ops = d.get_document("accesses").ok().and_then(|a| num(a.get("ops")));
                    if let (Ok(name), Some(ops)) = (d.get_str("name"), ops) {
                        m.insert(name.to_string(), ops);
                    }
                }
            }
        }
        m
    }
    .await;
    Ok(batch
        .into_iter()
        .filter_map(|b| match b {
            Bson::Document(d) => Some(d),
            _ => None,
        })
        .map(|mut d| {
            let name = d.get_str("name").unwrap_or_default().to_string();
            let keys = d.remove("key").map(to_json).unwrap_or(Value::Null);
            for k in ["name", "v", "ns"] {
                d.remove(k);
            }
            let size = sizes.as_ref().and_then(|s| num(s.get(&name)));
            let ops = usage.get(&name).copied();
            MongoIndex { name, keys, options: doc_to_json(d), size, ops }
        })
        .collect())
}

/* ---------------- Reading ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindOutput {
    pub docs: Vec<Value>,
    /// Documents matching the filter (metadata estimate when the filter is empty); None when counting failed.
    pub total: Option<u64>,
    pub elapsed_ms: f64,
}

#[derive(Deserialize, Debug, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FindQuery {
    #[serde(default)]
    pub filter: String,
    #[serde(default)]
    pub projection: String,
    #[serde(default)]
    pub sort: String,
    #[serde(default)]
    pub skip: u64,
    #[serde(default)]
    pub limit: i64,
}

async fn drain(mut cur: mongodb::Cursor<Document>, max: usize) -> AppResult<(Vec<Value>, bool)> {
    let mut docs = vec![];
    while cur.advance().await? {
        if docs.len() == max {
            return Ok((docs, true));
        }
        docs.push(doc_to_json(cur.deserialize_current()?));
    }
    Ok((docs, false))
}

#[tauri::command]
pub async fn mongo_find(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, query: FindQuery) -> AppResult<FindOutput> {
    let e = state.get(&id)?;
    let c = e.coll(&db, &coll);
    let filter = parse_doc(&query.filter, "filter")?;
    let projection = parse_doc(&query.projection, "projection")?;
    let sort = parse_doc(&query.sort, "sort")?;
    let limit = query.limit.clamp(1, MAX_DOCS as i64);
    let t = Instant::now();
    let mut find = c.find(filter.clone()).skip(query.skip).limit(limit).max_time(MAX_TIME);
    if !projection.is_empty() {
        find = find.projection(projection);
    }
    if !sort.is_empty() {
        find = find.sort(sort);
    }
    let count = async {
        if filter.is_empty() { c.estimated_document_count().max_time(MAX_TIME).await.ok() } else { c.count_documents(filter.clone()).max_time(MAX_TIME).await.ok() }
    };
    let (cursor, total) = tokio::join!(find.into_future(), count);
    let (docs, _) = drain(cursor?, MAX_DOCS).await?;
    Ok(FindOutput { docs, total, elapsed_ms: t.elapsed().as_secs_f64() * 1000.0 })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateOutput {
    pub docs: Vec<Value>,
    pub truncated: bool,
    pub elapsed_ms: f64,
}

#[tauri::command]
pub async fn mongo_aggregate(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, pipeline: String) -> AppResult<AggregateOutput> {
    let e = state.get(&id)?;
    let stages = parse_pipeline(&pipeline)?;
    if e.read_only
        && let Some(s) = writing_stage(&stages)
    {
        return Err(AppError::msg(format!("this connection is read-only: {s} writes to a collection")));
    }
    let t = Instant::now();
    let cur = e.coll(&db, &coll).aggregate(stages).max_time(MAX_TIME).allow_disk_use(true).await?;
    let (docs, truncated) = drain(cur, MAX_DOCS).await?;
    Ok(AggregateOutput { docs, truncated, elapsed_ms: t.elapsed().as_secs_f64() * 1000.0 })
}

#[tauri::command]
pub async fn mongo_count(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, filter: String) -> AppResult<u64> {
    let e = state.get(&id)?;
    Ok(e.coll(&db, &coll).count_documents(parse_doc(&filter, "filter")?).max_time(MAX_TIME).await?)
}

#[tauri::command]
pub async fn mongo_distinct(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, field: String, filter: String) -> AppResult<Vec<Value>> {
    let e = state.get(&id)?;
    let values = e.coll(&db, &coll).distinct(&field, parse_doc(&filter, "filter")?).max_time(MAX_TIME).await?;
    Ok(values.into_iter().map(to_json).collect())
}

#[tauri::command]
pub async fn mongo_run_command(state: tauri::State<'_, MongoState>, id: String, db: String, command: String) -> AppResult<Value> {
    let e = state.get(&id)?;
    let cmd = parse_doc(&command, "command")?;
    if cmd.is_empty() {
        return Err(AppError::msg("command: empty document"));
    }
    if e.read_only
        && let Some(why) = read_only_violation(&cmd)
    {
        return Err(AppError::msg(format!("this connection is read-only: {why}")));
    }
    Ok(doc_to_json(e.client.database(&db).run_command(cmd).await?))
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExplainRequest {
    /// "find" or "aggregate"
    pub kind: String,
    #[serde(default)]
    pub find: FindQuery,
    #[serde(default)]
    pub pipeline: String,
}

/// The explain command for a find or an aggregate. `executionStats` runs the plan to measure it, so a pipeline
/// that writes ($out / $merge) is only planned.
pub fn explain_command(coll: &str, req: &ExplainRequest) -> AppResult<Document> {
    let (inner, verbosity) = match req.kind.as_str() {
        "find" => {
            let mut f = doc! { "find": coll, "filter": parse_doc(&req.find.filter, "filter")? };
            let p = parse_doc(&req.find.projection, "projection")?;
            let s = parse_doc(&req.find.sort, "sort")?;
            if !p.is_empty() {
                f.insert("projection", p);
            }
            if !s.is_empty() {
                f.insert("sort", s);
            }
            if req.find.skip > 0 {
                f.insert("skip", req.find.skip as i64);
            }
            if req.find.limit > 0 {
                f.insert("limit", req.find.limit);
            }
            (f, "executionStats")
        }
        "aggregate" => {
            let stages = parse_pipeline(&req.pipeline)?;
            let verbosity = if writing_stage(&stages).is_some() { "queryPlanner" } else { "executionStats" };
            (doc! { "aggregate": coll, "pipeline": stages, "cursor": {} }, verbosity)
        }
        other => return Err(AppError::msg(format!("cannot explain {other}"))),
    };
    Ok(doc! { "explain": inner, "verbosity": verbosity })
}

#[tauri::command]
pub async fn mongo_explain(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, req: ExplainRequest) -> AppResult<Value> {
    let e = state.get(&id)?;
    let cmd = explain_command(&coll, &req)?;
    Ok(doc_to_json(e.client.database(&db).run_command(cmd).await?))
}

/* ---------------- Writing: preview exactly what will run, then run it ---------------- */

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MongoWrite {
    /// "insertOne", "replaceOne", "updateOne" or "deleteOne"
    pub op: String,
    /// Extended JSON; must select by _id for replace / update / delete.
    #[serde(default)]
    pub filter: String,
    /// The new document (insertOne, replaceOne) or the update document (updateOne).
    #[serde(default)]
    pub doc: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WriteOutcome {
    /// The operation in shell syntax, for the confirm dialog.
    pub preview: String,
    pub applied: bool,
    pub inserted_id: Option<Value>,
}

struct PlannedWrite {
    op: String,
    filter: Document,
    doc: Document,
}

fn plan_write(w: &MongoWrite) -> AppResult<PlannedWrite> {
    let filter = parse_doc(&w.filter, "filter")?;
    let doc = parse_doc(&w.doc, "document")?;
    match w.op.as_str() {
        "insertOne" => {}
        "replaceOne" | "updateOne" | "deleteOne" => {
            // Edits from the UI address one document: refuse a filter that could match another one.
            if !filter.contains_key("_id") {
                return Err(AppError::msg(format!("{}: the filter must contain _id", w.op)));
            }
            if w.op == "updateOne" && (doc.is_empty() || !doc.keys().all(|k| k.starts_with('$'))) {
                return Err(AppError::msg("updateOne: the update must use operators such as $set and $unset"));
            }
            if w.op == "replaceOne" && doc.keys().any(|k| k.starts_with('$')) {
                return Err(AppError::msg("replaceOne: the replacement cannot contain update operators"));
            }
        }
        other => return Err(AppError::msg(format!("unknown write {other}"))),
    }
    Ok(PlannedWrite { op: w.op.clone(), filter, doc })
}

pub fn write_preview(coll: &str, w: &MongoWrite) -> AppResult<String> {
    let p = plan_write(w)?;
    let target = format!("db.getCollection({})", serde_json::to_string(coll)?);
    Ok(match p.op.as_str() {
        "insertOne" => format!("{target}.insertOne(\n  {}\n)", shell_json(&p.doc)),
        "deleteOne" => format!("{target}.deleteOne(\n  {}\n)", shell_json(&p.filter)),
        op => format!("{target}.{op}(\n  {},\n  {}\n)", shell_json(&p.filter), shell_json(&p.doc)),
    })
}

#[tauri::command]
pub async fn mongo_write(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, write: MongoWrite, dry_run: bool) -> AppResult<WriteOutcome> {
    let e = state.get(&id)?;
    let preview = write_preview(&coll, &write)?;
    if dry_run {
        return Ok(WriteOutcome { preview, applied: false, inserted_id: None });
    }
    e.writable()?;
    let p = plan_write(&write)?;
    let c = e.coll(&db, &coll);
    let gone = || AppError::msg("no document matched: it was changed or deleted since it was loaded. Reload and try again.");
    let mut inserted_id = None;
    match p.op.as_str() {
        "insertOne" => inserted_id = Some(to_json(c.insert_one(p.doc).await?.inserted_id)),
        "replaceOne" => {
            if c.replace_one(p.filter, p.doc).await?.matched_count != 1 {
                return Err(gone());
            }
        }
        "updateOne" => {
            if c.update_one(p.filter, p.doc).await?.matched_count != 1 {
                return Err(gone());
            }
        }
        "deleteOne" => {
            if c.delete_one(p.filter).await?.deleted_count != 1 {
                return Err(gone());
            }
        }
        _ => unreachable!("checked by plan_write"),
    }
    Ok(WriteOutcome { preview, applied: true, inserted_id })
}

/* ---------------- Indexes ---------------- */

/// The name the server would give: field_direction pairs joined by "_" (e.g. status_1_placedAt_-1).
pub fn default_index_name(keys: &Document) -> String {
    keys.iter()
        .map(|(k, v)| {
            let v = match v {
                Bson::String(s) => s.clone(),
                Bson::Int32(i) => i.to_string(),
                Bson::Int64(i) => i.to_string(),
                Bson::Double(d) => (*d as i64).to_string(),
                other => other.to_string(),
            };
            format!("{k}_{v}")
        })
        .collect::<Vec<_>>()
        .join("_")
}

pub fn create_index_command(coll: &str, keys: &str, options: &str) -> AppResult<(Document, String)> {
    let keys = parse_doc(keys, "keys")?;
    if keys.is_empty() {
        return Err(AppError::msg("keys: name at least one field, e.g. {\"status\": 1}"));
    }
    let mut spec = parse_doc(options, "options")?;
    let name = match spec.get_str("name") {
        Ok(n) if !n.is_empty() => n.to_string(),
        _ => default_index_name(&keys),
    };
    spec.remove("name");
    let mut index = doc! { "key": keys, "name": name.as_str() };
    index.extend(spec);
    Ok((doc! { "createIndexes": coll, "indexes": [index] }, name))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexOutcome {
    pub preview: String,
    pub name: String,
    pub applied: bool,
}

#[tauri::command]
pub async fn mongo_create_index(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, keys: String, options: String, dry_run: bool) -> AppResult<IndexOutcome> {
    let e = state.get(&id)?;
    let (cmd, name) = create_index_command(&coll, &keys, &options)?;
    let preview = format!("db.runCommand({})", shell_json(&cmd));
    if !dry_run {
        e.writable()?;
        e.client.database(&db).run_command(cmd).await?;
    }
    Ok(IndexOutcome { preview, name, applied: !dry_run })
}

#[tauri::command]
pub async fn mongo_drop_index(state: tauri::State<'_, MongoState>, id: String, db: String, coll: String, name: String, dry_run: bool) -> AppResult<IndexOutcome> {
    let e = state.get(&id)?;
    if name == "_id_" {
        return Err(AppError::msg("the _id index cannot be dropped"));
    }
    let cmd = doc! { "dropIndexes": coll.as_str(), "index": name.as_str() };
    let preview = format!("db.runCommand({})", shell_json(&cmd));
    if !dry_run {
        e.writable()?;
        e.client.database(&db).run_command(cmd).await?;
    }
    Ok(IndexOutcome { preview, name, applied: !dry_run })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::{oid::ObjectId, spec::BinarySubtype, Binary, DateTime, Decimal128};

    #[test]
    fn ejson_keeps_types_through_a_json_round_trip() {
        let oid = ObjectId::parse_str("65f1a2b3c4d5e6f708192a3b").unwrap();
        let d = doc! {
            "_id": oid,
            "at": DateTime::from_millis(1_767_225_600_000),
            "total": "12.50".parse::<Decimal128>().unwrap(),
            "views": 9_007_199_254_740_993_i64,
            "qty": 3_i32,
            "ratio": 2.0_f64,
            "score": 0.25_f64,
            "blob": Binary { subtype: BinarySubtype::Generic, bytes: vec![1, 2, 3] },
            "tags": ["a", { "n": 5_i64 }],
        };
        let v = doc_to_json(d.clone());
        assert_eq!(v["_id"], json!({ "$oid": "65f1a2b3c4d5e6f708192a3b" }));
        assert_eq!(v["at"], json!({ "$date": "2026-01-01T00:00:00Z" }));
        assert_eq!(v["total"], json!({ "$numberDecimal": "12.50" }));
        assert_eq!(v["views"], json!({ "$numberLong": "9007199254740993" }));
        assert_eq!(v["qty"], json!(3));
        assert_eq!(v["ratio"], json!({ "$numberDouble": "2.0" }));
        assert_eq!(v["score"], json!(0.25));
        assert_eq!(v["blob"], json!({ "$binary": { "base64": "AQID", "subType": "00" } }));
        assert_eq!(v["tags"][1]["n"], json!({ "$numberLong": "5" }));
        // Field order survives, and parsing the text back gives the identical document (types included).
        let text = serde_json::to_string(&v).unwrap();
        assert!(text.starts_with(r#"{"_id":"#) && text.find("\"at\"").unwrap() < text.find("\"total\"").unwrap());
        assert_eq!(parse_doc(&text, "doc").unwrap(), d);
    }

    #[test]
    fn ejson_accepts_canonical_and_relaxed_input() {
        let d = parse_doc(r#"{"n": {"$numberInt": "7"}, "d": {"$date": {"$numberLong": "0"}}, "x": 1.5, "big": 3000000000}"#, "f").unwrap();
        assert_eq!(d.get("n"), Some(&Bson::Int32(7)));
        assert_eq!(d.get("d"), Some(&Bson::DateTime(DateTime::from_millis(0))));
        assert_eq!(d.get("x"), Some(&Bson::Double(1.5)));
        assert_eq!(d.get("big"), Some(&Bson::Int64(3_000_000_000)));
        assert!(parse_doc("", "filter").unwrap().is_empty());
        assert!(parse_doc("[1]", "filter").unwrap_err().to_string().contains("expected a JSON object"));
        assert!(parse_doc("{status: 1}", "filter").unwrap_err().to_string().contains("not valid JSON"));
    }

    #[test]
    fn pipeline_checks_and_read_only_rules() {
        let p = parse_pipeline(r#"[{"$match": {"s": 1}}, {"$out": "copy"}]"#).unwrap();
        assert_eq!(writing_stage(&p), Some("$out"));
        assert!(parse_pipeline(r#"[{"$match": {}, "$limit": 1}]"#).unwrap_err().to_string().contains("exactly one operator"));
        assert!(parse_pipeline(r#"{"$match": {}}"#).is_err());
        assert_eq!(read_only_violation(&doc! { "ping": 1 }), None);
        assert_eq!(read_only_violation(&doc! { "collStats": "orders" }), None);
        assert!(read_only_violation(&doc! { "drop": "orders" }).unwrap().contains("drop"));
        assert!(read_only_violation(&doc! { "aggregate": "o", "pipeline": [{ "$merge": "x" }], "cursor": {} }).unwrap().contains("$merge"));
        assert!(read_only_violation(&doc! { "explain": { "delete": "o", "deletes": [] } }).is_some());
        assert_eq!(read_only_violation(&doc! { "explain": { "find": "o" } }), None);
    }

    #[test]
    fn writes_need_an_id_and_preview_in_shell_syntax() {
        let w = MongoWrite { op: "updateOne".into(), filter: r#"{"_id": {"$oid": "65f1a2b3c4d5e6f708192a3b"}, "status": "paid"}"#.into(), doc: r#"{"$set": {"status": "refunded"}}"#.into() };
        assert_eq!(
            write_preview("orders", &w).unwrap(),
            "db.getCollection(\"orders\").updateOne(\n  {\"_id\":{\"$oid\":\"65f1a2b3c4d5e6f708192a3b\"},\"status\":\"paid\"},\n  {\"$set\":{\"status\":\"refunded\"}}\n)"
        );
        let no_id = MongoWrite { filter: r#"{"status": "paid"}"#.into(), ..w.clone() };
        assert!(write_preview("orders", &no_id).unwrap_err().to_string().contains("_id"));
        let bad_update = MongoWrite { doc: r#"{"status": "x"}"#.into(), ..w.clone() };
        assert!(write_preview("orders", &bad_update).unwrap_err().to_string().contains("operators"));
        let replace_ops = MongoWrite { op: "replaceOne".into(), ..w };
        assert!(write_preview("orders", &replace_ops).unwrap_err().to_string().contains("replacement"));
    }

    #[test]
    fn index_commands() {
        let (cmd, name) = create_index_command("orders", r#"{"status": 1, "placedAt": -1}"#, r#"{"unique": true}"#).unwrap();
        assert_eq!(name, "status_1_placedAt_-1");
        assert_eq!(cmd, doc! { "createIndexes": "orders", "indexes": [{ "key": { "status": 1, "placedAt": -1 }, "name": "status_1_placedAt_-1", "unique": true }] });
        assert_eq!(create_index_command("o", r#"{"loc": "2dsphere"}"#, r#"{"name": "geo"}"#).unwrap().1, "geo");
        assert!(create_index_command("o", "{}", "").is_err());
    }

    #[test]
    fn explain_commands() {
        let req = ExplainRequest { kind: "find".into(), find: FindQuery { filter: r#"{"s": 1}"#.into(), sort: r#"{"t": -1}"#.into(), limit: 5, ..Default::default() }, pipeline: String::new() };
        assert_eq!(explain_command("o", &req).unwrap(), doc! { "explain": { "find": "o", "filter": { "s": 1 }, "sort": { "t": -1 }, "limit": 5_i64 }, "verbosity": "executionStats" });
        let agg = ExplainRequest { kind: "aggregate".into(), find: FindQuery::default(), pipeline: r#"[{"$out": "x"}]"#.into() };
        assert_eq!(explain_command("o", &agg).unwrap().get_str("verbosity").unwrap(), "queryPlanner");
    }

    #[test]
    fn tunnel_uri_rewrites_one_host() {
        assert_eq!(tunnel_uri("mongodb://devkit:pw@db.internal:27018/shop?authSource=admin", 40001).unwrap(), ("mongodb://devkit:pw@127.0.0.1:40001/shop?authSource=admin&directConnection=true".into(), "db.internal".into(), 27018));
        assert_eq!(tunnel_uri("mongodb://db.internal", 1).unwrap(), ("mongodb://127.0.0.1:1/?directConnection=true".into(), "db.internal".into(), 27017));
        assert_eq!(tunnel_uri("mongodb://[::1]:27019/x", 2).unwrap().1, "::1");
        assert!(tunnel_uri("mongodb://a:1,b:2/?replicaSet=rs0", 1).unwrap_err().to_string().contains("replica set"));
        assert!(tunnel_uri("mongodb+srv://cluster0.example.net", 1).is_err());
    }

    /// Needs the E2E container (`e2e/services.sh up`): `cargo test live_mongo -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn live_mongo_connect_and_explain() {
        let cfg = MongoConfig { uri: Some("mongodb://devkit:devkit@127.0.0.1:57017/devkit_live?authSource=admin".into()), ..Default::default() };
        let (e, info) = open(&cfg).await.unwrap();
        assert!(info.server_version.starts_with("MongoDB 7"), "{}", info.server_version);
        assert_eq!(info.default_db, "devkit_live");
        let c = e.coll("devkit_live", "t");
        c.drop().await.unwrap();
        c.insert_one(doc! { "n": 1_i64, "s": "a" }).await.unwrap();
        let req = ExplainRequest { kind: "find".into(), find: FindQuery { filter: r#"{"s": "a"}"#.into(), ..Default::default() }, pipeline: String::new() };
        let plan = e.client.database("devkit_live").run_command(explain_command("t", &req).unwrap()).await.unwrap();
        assert!(plan.get_document("queryPlanner").is_ok());
        let host = MongoConfig { host: Some("127.0.0.1".into()), port: Some(57017), user: Some("wrong".into()), ..Default::default() };
        assert!(open(&host).await.is_err());
        c.drop().await.unwrap();
    }
}
