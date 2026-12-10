//! ClickHouse over its HTTP interface (port 8123, or 8443 with TLS), on DevKit's own hyper + rustls stack.
//!
//! The HTTP interface takes one statement per request, so a script is split and sent statement by statement in
//! one server session (`session_id`, so `USE` and `SET` carry over). Results come back as
//! JSONCompactEachRowWithNamesAndTypes: a names line, a types line, then one JSON array per row. A read-only
//! connection sends `readonly=1` with every request, so the server itself refuses writes and setting changes.
use super::split::split_statements;
use super::{build_schema, ColumnMeta, DbConfig, DbSchema, ResultSet};
use crate::error::{AppError, AppResult};
use crate::net::http::{build_request, connect as http_connect, handshake, Alpn, Sender};
use bytes::Bytes;
use http_body_util::BodyExt;
use serde_json::Value;
use url::Url;

pub struct ChConn {
    base: Url,
    verify_tls: bool,
    headers: Vec<(String, String)>,
    database: Option<String>,
    session: String,
    read_only: bool,
    /// One request at a time: a ClickHouse session refuses concurrent queries. Holds the kept-alive connection.
    conn: tokio::sync::Mutex<Option<Sender>>,
}

const FORMAT: &str = "JSONCompactEachRowWithNamesAndTypes";

pub async fn connect(cfg: &DbConfig) -> AppResult<ChConn> {
    open(cfg, cfg.password()?)
}

pub fn open(cfg: &DbConfig, password: Option<String>) -> AppResult<ChConn> {
    let mode = cfg.ssl.as_deref().unwrap_or("disable");
    let tls = mode != "disable";
    let host = cfg.host.as_deref().filter(|h| !h.is_empty()).unwrap_or("127.0.0.1");
    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_string() };
    let base = Url::parse(&format!("{}://{host}:{}/", if tls { "https" } else { "http" }, cfg.port.unwrap_or(if tls { 8443 } else { 8123 })))?;
    let mut headers = vec![("X-ClickHouse-User".to_string(), cfg.user.clone().filter(|u| !u.is_empty()).unwrap_or_else(|| "default".into())), ("X-ClickHouse-Format".to_string(), FORMAT.to_string())];
    if let Some(p) = password {
        headers.push(("X-ClickHouse-Key".into(), p));
    }
    Ok(ChConn {
        base,
        verify_tls: mode == "verify-full",
        headers,
        database: cfg.database.clone().filter(|d| !d.is_empty()),
        session: format!("devkit-{}", uuid::Uuid::new_v4()),
        read_only: cfg.read_only,
        conn: tokio::sync::Mutex::new(None),
    })
}

/// One parsed response: column names and types (empty for statements without output) and the rows.
#[derive(Debug, Default)]
pub struct Parsed {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: u64,
    pub truncated: bool,
}

/// `Nullable(T)` / `LowCardinality(T)` → `T`.
fn base_type(t: &str) -> &str {
    let mut t = t.trim();
    loop {
        let inner = ["Nullable(", "LowCardinality("].iter().find_map(|p| t.strip_prefix(p).and_then(|r| r.strip_suffix(')')));
        match inner {
            Some(i) => t = i.trim(),
            None => return t,
        }
    }
}

/// ClickHouse quotes 64- to 256-bit integers in JSON (JavaScript would round them); unquote those that fit 2^53.
pub fn to_json(v: Value, ty: &str) -> Value {
    if let Value::String(s) = &v {
        let t = base_type(ty);
        if matches!(t, "Int64" | "UInt64" | "Int128" | "UInt128" | "Int256" | "UInt256")
            && let Ok(i) = s.parse::<i64>()
            && i.unsigned_abs() <= (1u64 << 53)
        {
            return Value::from(i);
        }
    }
    v
}

/// Parses a JSONCompactEachRowWithNamesAndTypes body. A body in another format (the statement had its own
/// FORMAT clause) becomes one text column with a row per line. An exception the server writes mid-stream
/// (after the 200 status) is returned as an error.
pub fn parse_body(body: &str, limit: usize) -> AppResult<Parsed> {
    let mut lines = body.lines().filter(|l| !l.trim().is_empty());
    let Some(first) = lines.next() else { return Ok(Parsed::default()) };
    let arr = |l: &str| serde_json::from_str::<Vec<Value>>(l).ok();
    let mut out = Parsed::default();
    let (Some(names), Some(types)) = (arr(first), lines.clone().next().and_then(arr)) else {
        out.columns = vec![ColumnMeta { name: "result".into(), type_name: "String".into() }];
        for l in body.lines() {
            out.row_count += 1;
            if out.rows.len() < limit {
                out.rows.push(vec![Value::String(l.to_string())]);
            } else {
                out.truncated = true;
            }
        }
        return Ok(out);
    };
    lines.next();
    out.columns = names.iter().zip(types.iter()).map(|(n, t)| ColumnMeta { name: n.as_str().unwrap_or_default().into(), type_name: t.as_str().unwrap_or_default().into() }).collect();
    for l in lines {
        let Some(row) = arr(l) else {
            return Err(AppError::msg(format!("ClickHouse: {}", l.trim())));
        };
        out.row_count += 1;
        if out.rows.len() < limit {
            out.rows.push(row.into_iter().zip(out.columns.iter()).map(|(v, c)| to_json(v, &c.type_name)).collect());
        } else {
            out.truncated = true;
        }
    }
    Ok(out)
}

/// Rows written, from the X-ClickHouse-Summary header ({"written_rows":"3", …}).
pub fn written_rows(summary: Option<&str>) -> u64 {
    summary
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.get("written_rows").cloned())
        .and_then(|v| v.as_str().and_then(|s| s.parse().ok()).or_else(|| v.as_u64()))
        .unwrap_or(0)
}

impl ChConn {
    fn url(&self) -> Url {
        let mut u = self.base.clone();
        {
            let mut q = u.query_pairs_mut();
            q.append_pair("session_id", &self.session);
            if let Some(db) = &self.database {
                q.append_pair("database", db);
            }
            if self.read_only {
                q.append_pair("readonly", "1");
            }
        }
        u
    }

    async fn send(&self, slot: &mut Option<Sender>, sql: &str) -> AppResult<hyper::Response<hyper::body::Incoming>> {
        let url = self.url();
        // A kept-alive connection the server has closed meanwhile is replaced before sending, never after a failed
        // send: retrying a statement that may have run would run it twice.
        if let Some(Sender::H1(s)) = slot.as_mut()
            && s.ready().await.is_err()
        {
            *slot = None;
        }
        if slot.is_none() {
            let c = http_connect(&url, self.verify_tls, Alpn::H1).await?;
            *slot = Some(handshake(c.io, false).await?);
        }
        let req = build_request("POST", &url, &self.headers, Bytes::from(sql.to_string()), false, false)?;
        slot.as_mut().expect("connected above").send(req).await
    }

    /// Runs one statement: (parsed output, rows written).
    async fn statement(&self, slot: &mut Option<Sender>, sql: &str, limit: usize) -> AppResult<(Parsed, u64)> {
        let resp = self.send(slot, sql).await.inspect_err(|_| *slot = None)?;
        let status = resp.status();
        let summary = resp.headers().get("x-clickhouse-summary").and_then(|v| v.to_str().ok()).map(str::to_string);
        let body = resp.into_body().collect().await.inspect_err(|_| *slot = None)?.to_bytes();
        let text = String::from_utf8_lossy(&body);
        if !status.is_success() {
            return Err(AppError::msg(format!("ClickHouse: {}", text.trim())));
        }
        Ok((parse_body(&text, limit)?, written_rows(summary.as_deref())))
    }

    pub async fn version(&self) -> AppResult<String> {
        let sets = self.query("SELECT version()", 1).await?;
        Ok(format!("ClickHouse {}", sets.first().and_then(|s| s.rows.first()).and_then(|r| r.first()).and_then(|v| v.as_str()).unwrap_or_default()))
    }

    pub async fn query(&self, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let mut slot = self.conn.lock().await;
        let mut sets = vec![];
        for stmt in split_statements(sql) {
            let (p, written) = self.statement(&mut slot, &stmt, limit).await?;
            let rows_affected = p.columns.is_empty().then_some(written);
            sets.push(ResultSet { columns: p.columns, rows: p.rows, rows_affected, row_count: p.row_count, truncated: p.truncated, statement: stmt });
        }
        Ok(sets)
    }

    pub async fn schema(&self) -> AppResult<DbSchema> {
        let sets = self
            .query(
                "select c.database, c.table, if(t.engine in ('View', 'MaterializedView'), 'view', 'table'), c.name, c.type, startsWith(c.type, 'Nullable('), c.is_in_primary_key
                 from system.columns c join system.tables t on t.database = c.database and t.name = c.table
                 where c.database not in ('system', 'INFORMATION_SCHEMA', 'information_schema')
                 order by c.database, c.table, c.position;
                 select name from system.databases where name not in ('system', 'INFORMATION_SCHEMA', 'information_schema');
                 select currentDatabase()",
                usize::MAX,
            )
            .await?;
        let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let b = |v: &Value| v.as_bool().unwrap_or_else(|| v.as_u64().unwrap_or(0) != 0);
        let flat = sets.first().map(|rs| rs.rows.iter().map(|r| (s(&r[0]), s(&r[1]), s(&r[2]), s(&r[3]), s(&r[4]), b(&r[5]), b(&r[6]))).collect()).unwrap_or_default();
        let extra = sets.get(1).map(|rs| rs.rows.iter().map(|r| s(&r[0])).collect()).unwrap_or_default();
        let default = sets.get(2).and_then(|rs| rs.rows.first()).map(|r| s(&r[0]));
        Ok(build_schema(flat, extra, default))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_names_types_and_rows() {
        let body = "[\"id\",\"name\",\"big\",\"price\"]\n[\"UInt64\",\"Nullable(String)\",\"Int64\",\"Decimal(10, 2)\"]\n[\"1\",\"a\",\"9007199254740993\",12.5]\n[\"2\",null,\"-3\",1]\n";
        let p = parse_body(body, 1).unwrap();
        assert_eq!(p.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "name", "big", "price"]);
        assert_eq!(p.rows, vec![vec![json!(1), json!("a"), json!("9007199254740993"), json!(12.5)]]);
        assert_eq!((p.row_count, p.truncated), (2, true));
        assert_eq!(to_json(json!("-3"), "LowCardinality(Nullable(Int64))"), json!(-3));
        assert_eq!(to_json(json!("7"), "String"), json!("7"));
    }

    #[test]
    fn empty_other_format_and_midstream_errors() {
        let empty = parse_body("", 10).unwrap();
        assert!(empty.columns.is_empty() && empty.rows.is_empty());
        let csv = parse_body("1,\"a\"\n2,\"b\"\n", 10).unwrap();
        assert_eq!((csv.columns[0].name.as_str(), csv.rows.len()), ("result", 2));
        let err = parse_body("[\"n\"]\n[\"UInt8\"]\n[1]\nCode: 395. DB::Exception: Value passed to 'throwIf' function is non-zero\n", 10).unwrap_err();
        assert!(err.to_string().contains("Code: 395"));
        assert_eq!(written_rows(Some(r#"{"read_rows":"0","written_rows":"3"}"#)), 3);
        assert_eq!(written_rows(None), 0);
    }
}
