//! Database connections: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server and ClickHouse behind one small
//! interface, optionally reached through an SSH tunnel. MongoDB (documents, not rows) lives in `mongo`.
pub mod clickhouse;
pub mod dialect;
pub mod explorer;
pub mod mongo;
pub mod mssql;
pub mod mysql;
pub mod pg;
pub mod sqlite;
pub mod split;
#[cfg(test)]
mod live_tests;

use crate::error::{AppError, AppResult};
use crate::ssh::{SshConfig, Tunnel};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DbKind {
    Postgres,
    Mysql,
    Sqlite,
    Mssql,
    Clickhouse,
}

impl DbKind {
    /// Port used when the config leaves it empty (ClickHouse: the HTTP interface, 8443 with TLS).
    pub fn default_port(self, tls: bool) -> u16 {
        match self {
            DbKind::Postgres => 5432,
            DbKind::Mysql => 3306,
            DbKind::Mssql => 1433,
            DbKind::Clickhouse => if tls { 8443 } else { 8123 },
            DbKind::Sqlite => 0,
        }
    }
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DbConfig {
    pub kind: DbKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    /// Name of the keychain entry holding the password (never the password itself).
    pub password_secret: Option<String>,
    pub database: Option<String>,
    /// SQLite file path.
    pub path: Option<String>,
    /// "disable" (default), "require" (TLS without verification) or "verify-full".
    /// SQL Server: anything but "disable" encrypts the whole session; see `trust_server_cert`.
    pub ssl: Option<String>,
    /// SQL Server: accept the server certificate without validating it (TrustServerCertificate=true).
    #[serde(default)]
    pub trust_server_cert: bool,
    pub ssh: Option<SshConfig>,
    /// Session is read-only (for shared environments): writes fail on the server, row edits are refused.
    #[serde(default)]
    pub read_only: bool,
}

impl DbConfig {
    pub fn password(&self) -> AppResult<Option<String>> {
        match self.password_secret.as_deref().filter(|s| !s.is_empty()) {
            Some(name) => Ok(Some(crate::secrets::require(name)?)),
            None => Ok(None),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct ColumnMeta {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub rows_affected: Option<u64>,
    /// Total rows the statement produced (can exceed `rows.len()` when truncated).
    pub row_count: u64,
    pub truncated: bool,
    pub statement: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QueryOutput {
    pub results: Vec<ResultSet>,
    pub elapsed_ms: f64,
    /// Manual transaction mode: a transaction is open and waits for Commit or Rollback.
    pub in_tx: bool,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub pk: bool,
}

#[derive(Serialize, Debug, Clone)]
pub struct TableInfo {
    pub name: String,
    /// "table" or "view"
    pub kind: String,
    pub columns: Vec<ColumnInfo>,
}

#[derive(Serialize, Debug, Clone)]
pub struct SchemaInfo {
    pub name: String,
    pub tables: Vec<TableInfo>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DbSchema {
    pub schemas: Vec<SchemaInfo>,
    pub default_schema: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConnectInfo {
    pub server_version: String,
    pub via_ssh: Option<String>,
}

/// Groups flat (schema, table, kind, column, type, nullable, pk) rows into a tree.
pub fn build_schema(rows: Vec<(String, String, String, String, String, bool, bool)>, extra_schemas: Vec<String>, default_schema: Option<String>) -> DbSchema {
    let mut schemas: Vec<SchemaInfo> = vec![];
    for (s, t, kind, c, ty, nullable, pk) in rows {
        if schemas.last().map(|x| x.name != s).unwrap_or(true) {
            schemas.push(SchemaInfo { name: s.clone(), tables: vec![] });
        }
        let sch = schemas.last_mut().unwrap();
        if sch.tables.last().map(|x| x.name != t).unwrap_or(true) {
            sch.tables.push(TableInfo { name: t.clone(), kind: kind.clone(), columns: vec![] });
        }
        sch.tables.last_mut().unwrap().columns.push(ColumnInfo { name: c, data_type: ty, nullable, pk });
    }
    for s in extra_schemas {
        if !schemas.iter().any(|x| x.name == s) {
            schemas.push(SchemaInfo { name: s, tables: vec![] });
        }
    }
    schemas.sort_by(|a, b| {
        let da = Some(&a.name) == default_schema.as_ref();
        let db = Some(&b.name) == default_schema.as_ref();
        db.cmp(&da).then(a.name.cmp(&b.name))
    });
    DbSchema { schemas, default_schema }
}

pub enum Conn {
    Pg(pg::PgConn),
    My(mysql::MyConn),
    Lite(sqlite::LiteConn),
    // Boxed: the TDS client is several times larger than the other connections.
    Ms(Box<mssql::MsConn>),
    Ch(clickhouse::ChConn),
}

pub struct Entry {
    pub conn: Conn,
    pub kind: DbKind,
    pub read_only: bool,
    pub _tunnel: Option<Tunnel>,
    /// Manual transaction mode (auto-commit off).
    pub manual: AtomicBool,
    pub in_tx: AtomicBool,
}

impl Entry {
    pub fn new(conn: Conn, kind: DbKind, read_only: bool, tunnel: Option<Tunnel>) -> Self {
        Entry { conn, kind, read_only, _tunnel: tunnel, manual: AtomicBool::new(false), in_tx: AtomicBool::new(false) }
    }
}

#[derive(Default)]
pub struct DbState {
    conns: Mutex<HashMap<String, Arc<Entry>>>,
}

impl DbState {
    fn get(&self, id: &str) -> AppResult<Arc<Entry>> {
        self.conns.lock().unwrap().get(id).cloned().ok_or_else(|| AppError::msg("not connected"))
    }
}

#[tauri::command]
pub async fn db_connect(state: tauri::State<'_, DbState>, id: String, config: DbConfig) -> AppResult<ConnectInfo> {
    let mut cfg = config.clone();
    let mut tunnel = None;
    let mut via = None;
    if let (Some(ssh), true) = (config.ssh.clone(), config.kind != DbKind::Sqlite) {
        let target_host = config.host.clone().unwrap_or_else(|| "127.0.0.1".into());
        let target_port = config.port.unwrap_or(config.kind.default_port(config.ssl.as_deref().is_some_and(|m| m != "disable")));
        let t = crate::ssh::open(&ssh, target_host, target_port).await?;
        via = Some(format!("{}@{}:{} (host key {}{})", ssh.user, ssh.host, ssh.port.unwrap_or(22), t.fingerprint, if t.known { "" } else { ", not in known_hosts" }));
        cfg.host = Some("127.0.0.1".into());
        cfg.port = Some(t.local_port);
        tunnel = Some(t);
    }
    let (conn, version) = match cfg.kind {
        DbKind::Postgres => {
            let c = pg::connect(&cfg).await?;
            let v = c.version().await?;
            (Conn::Pg(c), v)
        }
        DbKind::Mysql => {
            let c = mysql::connect(&cfg).await?;
            let v = c.version().await?;
            (Conn::My(c), v)
        }
        DbKind::Sqlite => {
            let c = sqlite::connect(&cfg).await?;
            let v = c.version().await?;
            (Conn::Lite(c), v)
        }
        DbKind::Mssql => {
            let c = mssql::connect(&cfg).await?;
            let v = c.version().await?;
            (Conn::Ms(Box::new(c)), v)
        }
        DbKind::Clickhouse => {
            let c = clickhouse::connect(&cfg).await?;
            let v = c.version().await?;
            (Conn::Ch(c), v)
        }
    };
    let entry = Arc::new(Entry::new(conn, cfg.kind, cfg.read_only, tunnel));
    state.conns.lock().unwrap().insert(id, entry);
    Ok(ConnectInfo { server_version: version, via_ssh: via })
}

#[tauri::command]
pub fn db_disconnect(state: tauri::State<'_, DbState>, id: String) {
    state.conns.lock().unwrap().remove(&id);
}

#[tauri::command]
pub async fn db_schema(state: tauri::State<'_, DbState>, id: String) -> AppResult<DbSchema> {
    let e = state.get(&id)?;
    match &e.conn {
        Conn::Pg(c) => c.schema().await,
        Conn::My(c) => c.schema().await,
        Conn::Lite(c) => c.schema().await,
        Conn::Ms(c) => c.schema().await,
        Conn::Ch(c) => c.schema().await,
    }
}

#[tauri::command]
pub async fn db_query(state: tauri::State<'_, DbState>, id: String, sql: String, limit: Option<usize>) -> AppResult<QueryOutput> {
    let e = state.get(&id)?;
    let limit = limit.unwrap_or(1000).clamp(1, 1_000_000);
    let d = dialect::dialect(e.kind);
    if e.read_only
        && let Some(why) = d.read_only_violation(&sql)
    {
        return Err(AppError::msg(format!("this connection is read-only: {why}")));
    }
    let t = Instant::now();
    if e.manual.load(Ordering::SeqCst) && !e.in_tx.load(Ordering::SeqCst) {
        // MySQL (autocommit=0) and SQL Server (IMPLICIT_TRANSACTIONS ON) open the transaction themselves.
        if let Some(begin) = d.begin() {
            explorer::run(&e, begin, 1).await?;
        }
        e.in_tx.store(true, Ordering::SeqCst);
    }
    let out = explorer::run(&e, &sql, limit).await;
    // A script that ends the transaction itself (COMMIT / ROLLBACK typed in the console) closes it here too.
    if e.manual.load(Ordering::SeqCst) {
        let last = split::split_statements(&sql).last().map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
        if out.is_ok() && ["commit", "rollback", "end", "abort"].iter().any(|k| last == *k || last.starts_with(&format!("{k} "))) {
            e.in_tx.store(false, Ordering::SeqCst);
        }
    }
    Ok(QueryOutput { results: out?, elapsed_ms: t.elapsed().as_secs_f64() * 1000.0, in_tx: e.in_tx.load(Ordering::SeqCst) })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TxState {
    pub manual: bool,
    pub in_tx: bool,
}

fn tx_state(e: &Entry) -> TxState {
    TxState { manual: e.manual.load(Ordering::SeqCst), in_tx: e.in_tx.load(Ordering::SeqCst) }
}

/// Auto-commit (false) or manual transactions (true). Read-only sessions stay read-only either way:
/// the transactions they open are read-only on the server.
#[tauri::command]
pub async fn db_set_tx_mode(state: tauri::State<'_, DbState>, id: String, manual: bool) -> AppResult<TxState> {
    let e = state.get(&id)?;
    if !manual && e.in_tx.load(Ordering::SeqCst) {
        return Err(AppError::msg("a transaction is open: commit or roll it back first"));
    }
    let d = dialect::dialect(e.kind);
    if manual && !d.transactions() {
        return Err(AppError::msg("this engine has no transactions: every statement takes effect at once"));
    }
    if let Some(sql) = d.tx_mode(manual) {
        explorer::run(&e, sql, 1).await?;
    }
    e.manual.store(manual, Ordering::SeqCst);
    Ok(tx_state(&e))
}

/// Ends the open manual transaction with COMMIT or ROLLBACK.
#[tauri::command]
pub async fn db_end_tx(state: tauri::State<'_, DbState>, id: String, commit: bool) -> AppResult<TxState> {
    let e = state.get(&id)?;
    explorer::run(&e, dialect::dialect(e.kind).end_tx(commit), 1).await?;
    e.in_tx.store(false, Ordering::SeqCst);
    Ok(tx_state(&e))
}

#[tauri::command]
pub async fn db_cancel(state: tauri::State<'_, DbState>, id: String) -> AppResult<()> {
    let e = state.get(&id)?;
    match &e.conn {
        Conn::Pg(c) => c.cancel().await,
        _ => Err(AppError::msg("cancel is only supported for PostgreSQL")),
    }
}

/* ---------------- Row edits: preview exactly what will run, then run it in one transaction ---------------- */

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RowEdit {
    /// "update", "delete" or "insert"
    pub op: String,
    pub schema: Option<String>,
    pub table: String,
    /// Primary-key columns and their current values (update/delete).
    #[serde(default)]
    pub key: Vec<(String, Value)>,
    /// New values (update/insert).
    #[serde(default)]
    pub values: Vec<(String, Value)>,
}

pub fn quote_ident(kind: DbKind, s: &str) -> String {
    match kind {
        DbKind::Mysql => format!("`{}`", s.replace('`', "``")),
        DbKind::Mssql => format!("[{}]", s.replace(']', "]]")),
        DbKind::Clickhouse => format!("`{}`", s.replace('\\', "\\\\").replace('`', "\\`")),
        _ => format!("\"{}\"", s.replace('"', "\"\"")),
    }
}

pub fn literal(kind: DbKind, v: &Value) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::Bool(b) => match kind {
            DbKind::Sqlite | DbKind::Mssql => if *b { "1" } else { "0" }.into(),
            _ => if *b { "TRUE" } else { "FALSE" }.into(),
        },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            match kind {
                // MySQL treats backslash as an escape character in string literals by default.
                DbKind::Mysql => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''")),
                DbKind::Clickhouse => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'")),
                // N'…': without the prefix SQL Server converts the text to the database code page.
                DbKind::Mssql => format!("N'{}'", s.replace('\'', "''")),
                _ => format!("'{}'", s.replace('\'', "''")),
            }
        }
        other => format!("'{}'", other.to_string().replace('\'', "''")),
    }
}

pub fn edit_sql(kind: DbKind, e: &RowEdit) -> AppResult<String> {
    let table = match e.schema.as_deref().filter(|s| !s.is_empty()) {
        Some(s) => format!("{}.{}", quote_ident(kind, s), quote_ident(kind, &e.table)),
        None => quote_ident(kind, &e.table),
    };
    let cond = |key: &[(String, Value)]| -> AppResult<String> {
        if key.is_empty() {
            return Err(AppError::msg(format!("{}: no primary key, refusing to edit (it could hit several rows)", e.table)));
        }
        Ok(key
            .iter()
            .map(|(c, v)| if v.is_null() { format!("{} IS NULL", quote_ident(kind, c)) } else { format!("{} = {}", quote_ident(kind, c), literal(kind, v)) })
            .collect::<Vec<_>>()
            .join(" AND "))
    };
    Ok(match e.op.as_str() {
        "update" => {
            if e.values.is_empty() {
                return Err(AppError::msg("nothing to update"));
            }
            let set = e.values.iter().map(|(c, v)| format!("{} = {}", quote_ident(kind, c), literal(kind, v))).collect::<Vec<_>>().join(", ");
            format!("UPDATE {table} SET {set} WHERE {}", cond(&e.key)?)
        }
        "delete" => format!("DELETE FROM {table} WHERE {}", cond(&e.key)?),
        "insert" => {
            let cols = e.values.iter().map(|(c, _)| quote_ident(kind, c)).collect::<Vec<_>>().join(", ");
            let vals = e.values.iter().map(|(_, v)| literal(kind, v)).collect::<Vec<_>>().join(", ");
            format!("INSERT INTO {table} ({cols}) VALUES ({vals})")
        }
        other => return Err(AppError::msg(format!("unknown edit op {other}"))),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOutcome {
    pub statements: Vec<String>,
    pub applied: bool,
}

/// With `dryRun` the SQL is only generated (for the confirm dialog). Otherwise every statement runs in one
/// transaction and each must touch exactly one row, or everything is rolled back.
#[tauri::command]
pub async fn db_apply_edits(state: tauri::State<'_, DbState>, id: String, edits: Vec<RowEdit>, dry_run: bool) -> AppResult<EditOutcome> {
    let e = state.get(&id)?;
    let statements = edits.iter().map(|x| edit_sql(e.kind, x)).collect::<AppResult<Vec<_>>>()?;
    if dry_run {
        return Ok(EditOutcome { statements, applied: false });
    }
    if e.read_only {
        return Err(AppError::msg("this connection is read-only"));
    }
    if e.kind == DbKind::Clickhouse {
        return Err(AppError::msg("ClickHouse tables are read-only here: there are no transactions, and changes are ALTER TABLE … UPDATE/DELETE mutations"));
    }
    if e.in_tx.load(Ordering::SeqCst) {
        return Err(AppError::msg("a manual transaction is open: commit or roll it back before applying row edits"));
    }
    match &e.conn {
        Conn::Pg(c) => c.run_in_tx(&statements).await?,
        Conn::My(c) => c.run_in_tx(&statements).await?,
        Conn::Lite(c) => c.run_in_tx(&statements).await?,
        Conn::Ms(c) => c.run_in_tx(&statements).await?,
        Conn::Ch(_) => unreachable!("refused above"),
    }
    Ok(EditOutcome { statements, applied: true })
}

pub fn expect_one(stmt: &str, n: u64) -> AppResult<()> {
    if n == 1 { Ok(()) } else { Err(AppError::msg(format!("expected 1 row, statement touched {n}; rolled back: {stmt}"))) }
}

/// Text value → JSON value, using the column type name to decide when it is a number or boolean.
pub fn typed(text: Option<&str>, type_name: &str) -> Value {
    let Some(s) = text else { return Value::Null };
    let t = type_name.to_ascii_lowercase();
    let is_int = matches!(t.as_str(), "int2" | "int4" | "int8" | "smallint" | "integer" | "int" | "bigint" | "tinyint" | "mediumint" | "oid" | "year" | "long" | "longlong" | "short" | "tiny" | "int24");
    let is_float = matches!(t.as_str(), "float4" | "float8" | "real" | "double precision" | "double" | "float");
    if is_int {
        if let Ok(i) = s.parse::<i64>() {
            // Beyond 2^53 a JS number loses precision: keep it as text.
            if i.unsigned_abs() <= (1u64 << 53) {
                return Value::from(i);
            }
        }
    } else if is_float {
        if let Some(n) = s.parse::<f64>().ok().and_then(serde_json::Number::from_f64) {
            return Value::Number(n);
        }
    } else if t == "bool" || t == "boolean" {
        return match s {
            "t" | "true" | "1" => Value::Bool(true),
            "f" | "false" | "0" => Value::Bool(false),
            _ => Value::String(s.into()),
        };
    }
    Value::String(s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn edit_sql_quotes_identifiers_and_literals() {
        let e = RowEdit { op: "update".into(), schema: Some("public".into()), table: "user\"s".into(), key: vec![("id".into(), json!(7))], values: vec![("name".into(), json!("O'Brien")), ("note".into(), Value::Null)] };
        assert_eq!(edit_sql(DbKind::Postgres, &e).unwrap(), r#"UPDATE "public"."user""s" SET "name" = 'O''Brien', "note" = NULL WHERE "id" = 7"#);
        let m = RowEdit { schema: Some("app".into()), table: "t".into(), values: vec![("p".into(), json!("a\\b'c"))], ..e.clone() };
        assert_eq!(edit_sql(DbKind::Mysql, &m).unwrap(), r#"UPDATE `app`.`t` SET `p` = 'a\\b''c' WHERE `id` = 7"#);
    }

    #[test]
    fn edit_sql_for_mssql_and_clickhouse() {
        let e = RowEdit { op: "update".into(), schema: Some("dbo".into()), table: "or]ders".into(), key: vec![("id".into(), json!(7))], values: vec![("note".into(), json!("Phở 'bò'")), ("paid".into(), json!(true))] };
        assert_eq!(edit_sql(DbKind::Mssql, &e).unwrap(), "UPDATE [dbo].[or]]ders] SET [note] = N'Phở ''bò''', [paid] = 1 WHERE [id] = 7");
        assert_eq!(quote_ident(DbKind::Clickhouse, "a`b\\c"), "`a\\`b\\\\c`");
        assert_eq!(literal(DbKind::Clickhouse, &json!("it's a\\b")), "'it\\'s a\\\\b'");
        assert_eq!(DbKind::Clickhouse.default_port(true), 8443);
        assert_eq!(DbKind::Mssql.default_port(false), 1433);
    }

    #[test]
    fn edit_requires_key() {
        let e = RowEdit { op: "delete".into(), schema: None, table: "t".into(), key: vec![], values: vec![] };
        assert!(edit_sql(DbKind::Sqlite, &e).unwrap_err().to_string().contains("no primary key"));
        let i = RowEdit { op: "insert".into(), schema: None, table: "t".into(), key: vec![], values: vec![("a".into(), json!(true)), ("b".into(), json!(1.5))] };
        assert_eq!(edit_sql(DbKind::Sqlite, &i).unwrap(), r#"INSERT INTO "t" ("a", "b") VALUES (1, 1.5)"#);
    }

    #[test]
    fn typed_values() {
        assert_eq!(typed(Some("42"), "int4"), json!(42));
        assert_eq!(typed(Some("9007199254740993"), "int8"), json!("9007199254740993"));
        assert_eq!(typed(Some("t"), "bool"), json!(true));
        assert_eq!(typed(Some("1.5"), "float8"), json!(1.5));
        assert_eq!(typed(Some("12.50"), "numeric"), json!("12.50"));
        assert_eq!(typed(None, "text"), Value::Null);
    }

    #[test]
    fn schema_grouping_puts_default_first() {
        let r = |s: &str, t: &str, c: &str| (s.to_string(), t.to_string(), "table".to_string(), c.to_string(), "int".to_string(), false, c == "id");
        let s = build_schema(vec![r("a", "t1", "id"), r("a", "t1", "x"), r("b", "t2", "id")], vec!["c".into()], Some("b".into()));
        let names: Vec<_> = s.schemas.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(names, vec!["b", "a", "c"]);
        assert_eq!(s.schemas[1].tables[0].columns.len(), 2);
        assert!(s.schemas[1].tables[0].columns[0].pk);
    }
}
