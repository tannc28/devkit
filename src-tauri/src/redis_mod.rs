//! Redis browser: SCAN-based key listing (never KEYS), type-aware reads, TTL, and a raw command console.
use crate::error::{AppError, AppResult};
use redis::aio::MultiplexedConnection;
use redis::{FromRedisValue, Value as RValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Default)]
pub struct RedisState {
    /// The tunnel (if any) lives as long as its connection.
    conns: Mutex<HashMap<String, (MultiplexedConnection, Option<crate::ssh::Tunnel>)>>,
}

impl RedisState {
    fn get(&self, id: &str) -> AppResult<MultiplexedConnection> {
        self.conns.lock().unwrap().get(id).map(|(c, _)| c.clone()).ok_or_else(|| AppError::msg("not connected"))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisConfig {
    pub host: String,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password_secret: Option<String>,
    pub db: Option<i64>,
    pub tls: Option<bool>,
    pub ssh: Option<crate::ssh::SshConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisInfo {
    pub version: String,
    pub mode: String,
    pub db_size: i64,
    pub keyspace: Vec<(String, String)>,
}

fn url_for(cfg: &RedisConfig) -> AppResult<String> {
    let scheme = if cfg.tls.unwrap_or(false) { "rediss" } else { "redis" };
    let mut u = url::Url::parse(&format!("{scheme}://placeholder"))?;
    u.set_host(Some(&cfg.host)).map_err(|e| AppError::msg(e.to_string()))?;
    u.set_port(Some(cfg.port.unwrap_or(6379))).ok();
    if let Some(user) = cfg.username.as_deref().filter(|s| !s.is_empty()) {
        u.set_username(user).ok();
    }
    if let Some(name) = cfg.password_secret.as_deref().filter(|s| !s.is_empty()) {
        u.set_password(Some(&crate::secrets::require(name)?)).ok();
    }
    u.set_path(&format!("/{}", cfg.db.unwrap_or(0)));
    Ok(u.to_string())
}

fn info_field<'a>(info: &'a str, key: &str) -> Option<&'a str> {
    info.lines().find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix(':'))).map(str::trim)
}

#[tauri::command]
pub async fn redis_connect(state: tauri::State<'_, RedisState>, id: String, mut config: RedisConfig) -> AppResult<RedisInfo> {
    let mut tunnel = None;
    if let Some(ssh) = config.ssh.clone() {
        let t = crate::ssh::open(&ssh, config.host.clone(), config.port.unwrap_or(6379)).await?;
        config.host = "127.0.0.1".into();
        config.port = Some(t.local_port);
        tunnel = Some(t);
    }
    let client = redis::Client::open(url_for(&config)?)?;
    // redis-rs defaults to a 1 s connect / 500 ms response timeout: too tight for remote servers, tunnels and
    // slow commands (INFO on a big instance, SCAN pages), so DevKit sets its own.
    let cfg = redis::AsyncConnectionConfig::new()
        .set_connection_timeout(Some(std::time::Duration::from_secs(10)))
        .set_response_timeout(Some(std::time::Duration::from_secs(30)));
    let mut conn = client.get_multiplexed_async_connection_with_config(&cfg).await?;
    let info: String = redis::cmd("INFO").query_async(&mut conn).await?;
    let size: i64 = redis::cmd("DBSIZE").query_async(&mut conn).await?;
    let keyspace = info.lines().filter(|l| l.starts_with("db")).filter_map(|l| l.split_once(':')).map(|(a, b)| (a.to_string(), b.to_string())).collect();
    let out = RedisInfo {
        version: info_field(&info, "redis_version").or(info_field(&info, "valkey_version")).unwrap_or("?").to_string(),
        mode: info_field(&info, "redis_mode").unwrap_or("standalone").to_string(),
        db_size: size,
        keyspace,
    };
    state.conns.lock().unwrap().insert(id, (conn, tunnel));
    Ok(out)
}

#[tauri::command]
pub fn redis_disconnect(state: tauri::State<'_, RedisState>, id: String) {
    state.conns.lock().unwrap().remove(&id);
}

#[derive(Serialize)]
pub struct KeyEntry {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub ttl: i64,
}

#[derive(Serialize)]
pub struct ScanPage {
    pub cursor: String,
    pub keys: Vec<KeyEntry>,
}

/// One SCAN step plus TYPE/PTTL for each key, pipelined in a single round trip.
#[tauri::command]
pub async fn redis_scan(state: tauri::State<'_, RedisState>, id: String, cursor: String, pattern: Option<String>, count: Option<u32>, type_filter: Option<String>) -> AppResult<ScanPage> {
    let mut conn = state.get(&id)?;
    let mut cmd = redis::cmd("SCAN");
    cmd.arg(cursor.parse::<u64>().unwrap_or(0)).arg("MATCH").arg(pattern.filter(|p| !p.is_empty()).unwrap_or_else(|| "*".into())).arg("COUNT").arg(count.unwrap_or(500));
    if let Some(t) = type_filter.filter(|t| !t.is_empty()) {
        cmd.arg("TYPE").arg(t);
    }
    let (next, keys): (String, Vec<Vec<u8>>) = cmd.query_async(&mut conn).await?;
    let mut pipe = redis::pipe();
    for k in &keys {
        pipe.cmd("TYPE").arg(k).cmd("PTTL").arg(k);
    }
    let meta: Vec<RValue> = if keys.is_empty() { vec![] } else { pipe.query_async(&mut conn).await? };
    let entries = keys
        .iter()
        .enumerate()
        .map(|(i, k)| KeyEntry {
            key: String::from_utf8_lossy(k).to_string(),
            kind: meta.get(i * 2).and_then(|v| String::from_redis_value(v.clone()).ok()).unwrap_or_default(),
            ttl: meta.get(i * 2 + 1).and_then(|v| i64::from_redis_value(v.clone()).ok()).unwrap_or(-1),
        })
        .collect();
    Ok(ScanPage { cursor: next, keys: entries })
}

fn bytes_to_json(b: &[u8]) -> Value {
    match std::str::from_utf8(b) {
        Ok(s) => Value::String(s.to_string()),
        Err(_) => json!({ "hex": b.iter().map(|x| format!("{x:02x}")).collect::<String>() }),
    }
}

/// Converts any reply to JSON while keeping the Redis reply type visible.
pub fn to_json(v: &RValue) -> Value {
    match v {
        RValue::Nil => Value::Null,
        RValue::Int(i) => json!(i),
        RValue::BulkString(b) => bytes_to_json(b),
        RValue::SimpleString(s) => json!(s),
        RValue::Okay => json!("OK"),
        RValue::Array(a) | RValue::Set(a) => Value::Array(a.iter().map(to_json).collect()),
        RValue::Map(m) => Value::Array(m.iter().map(|(k, v)| json!([to_json(k), to_json(v)])).collect()),
        RValue::Double(d) => json!(d),
        RValue::Boolean(b) => json!(b),
        RValue::VerbatimString { text, .. } => json!(text),
        RValue::BigNumber(n) => json!(String::from_utf8_lossy(n)),
        RValue::Push { data, .. } => Value::Array(data.iter().map(to_json).collect()),
        RValue::Attribute { data, .. } => to_json(data),
        RValue::ServerError(e) => json!({ "error": format!("{e:?}") }),
        _ => json!(format!("{v:?}")),
    }
}

#[derive(Serialize)]
pub struct KeyValue {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub ttl: i64,
    pub length: i64,
    /// string: the text; hash: [[field, value]]; list/set: [items]; zset: [[member, score]]; stream: [[id, [[f, v]]]]
    pub value: Value,
    pub truncated: bool,
    pub encoding: Option<String>,
    pub memory: Option<i64>,
}

const MAX_ITEMS: i64 = 1000;

#[tauri::command]
pub async fn redis_get(state: tauri::State<'_, RedisState>, id: String, key: String) -> AppResult<KeyValue> {
    let mut c = state.get(&id)?;
    let kind: String = redis::cmd("TYPE").arg(&key).query_async(&mut c).await?;
    let ttl: i64 = redis::cmd("PTTL").arg(&key).query_async(&mut c).await?;
    let encoding: Option<String> = redis::cmd("OBJECT").arg("ENCODING").arg(&key).query_async(&mut c).await.ok();
    let memory: Option<i64> = redis::cmd("MEMORY").arg("USAGE").arg(&key).query_async(&mut c).await.ok();
    let (length, value): (i64, Value) = match kind.as_str() {
        "string" => {
            let v: RValue = redis::cmd("GET").arg(&key).query_async(&mut c).await?;
            let len: i64 = redis::cmd("STRLEN").arg(&key).query_async(&mut c).await?;
            (len, to_json(&v))
        }
        "hash" => {
            let len: i64 = redis::cmd("HLEN").arg(&key).query_async(&mut c).await?;
            let (_, items): (String, Vec<RValue>) = redis::cmd("HSCAN").arg(&key).arg(0).arg("COUNT").arg(MAX_ITEMS).query_async(&mut c).await?;
            let pairs = items.chunks(2).map(|p| json!([to_json(&p[0]), p.get(1).map(to_json).unwrap_or(Value::Null)])).collect();
            (len, Value::Array(pairs))
        }
        "list" => {
            let len: i64 = redis::cmd("LLEN").arg(&key).query_async(&mut c).await?;
            let items: Vec<RValue> = redis::cmd("LRANGE").arg(&key).arg(0).arg(MAX_ITEMS - 1).query_async(&mut c).await?;
            (len, Value::Array(items.iter().map(to_json).collect()))
        }
        "set" => {
            let len: i64 = redis::cmd("SCARD").arg(&key).query_async(&mut c).await?;
            let (_, items): (String, Vec<RValue>) = redis::cmd("SSCAN").arg(&key).arg(0).arg("COUNT").arg(MAX_ITEMS).query_async(&mut c).await?;
            (len, Value::Array(items.iter().map(to_json).collect()))
        }
        "zset" => {
            let len: i64 = redis::cmd("ZCARD").arg(&key).query_async(&mut c).await?;
            let items: Vec<RValue> = redis::cmd("ZRANGE").arg(&key).arg(0).arg(MAX_ITEMS - 1).arg("WITHSCORES").query_async(&mut c).await?;
            let pairs = if items.iter().all(|v| matches!(v, RValue::Array(_))) {
                items.iter().map(to_json).collect() // RESP3 returns [member, score] pairs already
            } else {
                items.chunks(2).map(|p| json!([to_json(&p[0]), p.get(1).map(to_json).unwrap_or(Value::Null)])).collect()
            };
            (len, Value::Array(pairs))
        }
        "stream" => {
            let len: i64 = redis::cmd("XLEN").arg(&key).query_async(&mut c).await?;
            let items: RValue = redis::cmd("XREVRANGE").arg(&key).arg("+").arg("-").arg("COUNT").arg(MAX_ITEMS).query_async(&mut c).await?;
            (len, to_json(&items))
        }
        "none" => return Err(AppError::msg(format!("key '{key}' does not exist"))),
        other => (0, json!(format!("type {other} is not supported by the viewer; use the console"))),
    };
    Ok(KeyValue { key, kind, ttl, truncated: length > MAX_ITEMS && kind_is_collection(&value), length, value, encoding, memory })
}

fn kind_is_collection(v: &Value) -> bool {
    v.is_array()
}

/// Sets TTL in seconds; a negative value removes it (PERSIST).
#[tauri::command]
pub async fn redis_set_ttl(state: tauri::State<'_, RedisState>, id: String, key: String, seconds: i64) -> AppResult<bool> {
    let mut c = state.get(&id)?;
    let r: i64 = if seconds < 0 { redis::cmd("PERSIST").arg(&key).query_async(&mut c).await? } else { redis::cmd("EXPIRE").arg(&key).arg(seconds).query_async(&mut c).await? };
    Ok(r == 1)
}

/// Splits a console line like redis-cli does: whitespace separates, "double" and 'single' quotes group,
/// and \n \t \" \\ \xHH escapes work inside double quotes.
pub fn parse_command_line(line: &str) -> AppResult<Vec<Vec<u8>>> {
    let mut args = vec![];
    let mut cur: Vec<u8> = vec![];
    let mut in_arg = false;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            if in_arg {
                args.push(std::mem::take(&mut cur));
                in_arg = false;
            }
            i += 1;
            continue;
        }
        in_arg = true;
        if ch == '"' || ch == '\'' {
            let q = ch;
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                let c = chars[i];
                if c == q {
                    closed = true;
                    break;
                }
                if c == '\\' && q == '"' && i + 1 < chars.len() {
                    i += 1;
                    match chars[i] {
                        'n' => cur.push(b'\n'),
                        't' => cur.push(b'\t'),
                        'r' => cur.push(b'\r'),
                        'x' if i + 2 < chars.len() => {
                            let h: String = chars[i + 1..i + 3].iter().collect();
                            cur.push(u8::from_str_radix(&h, 16).map_err(|_| AppError::msg(format!("bad \\x escape: {h}")))?);
                            i += 2;
                        }
                        other => {
                            let mut b = [0; 4];
                            cur.extend_from_slice(other.encode_utf8(&mut b).as_bytes());
                        }
                    }
                } else if c == '\\' && q == '\'' && chars.get(i + 1) == Some(&'\'') {
                    i += 1;
                    cur.push(b'\'');
                } else {
                    let mut b = [0; 4];
                    cur.extend_from_slice(c.encode_utf8(&mut b).as_bytes());
                }
                i += 1;
            }
            if !closed {
                return Err(AppError::msg("unbalanced quotes"));
            }
            i += 1;
            continue;
        }
        let mut b = [0; 4];
        cur.extend_from_slice(ch.encode_utf8(&mut b).as_bytes());
        i += 1;
    }
    if in_arg {
        args.push(cur);
    }
    Ok(args)
}

const BLOCKED: &[&str] = &["MONITOR", "SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "SYNC", "PSYNC"];

#[derive(Serialize)]
pub struct ConsoleReply {
    pub ok: bool,
    pub value: Value,
    pub elapsed_ms: f64,
}

#[tauri::command]
pub async fn redis_exec(state: tauri::State<'_, RedisState>, id: String, line: String) -> AppResult<ConsoleReply> {
    let args = parse_command_line(&line)?;
    let Some(first) = args.first() else { return Err(AppError::msg("empty command")) };
    let name = String::from_utf8_lossy(first).to_ascii_uppercase();
    if BLOCKED.contains(&name.as_str()) {
        return Err(AppError::msg(format!("{name} keeps the connection busy and is not supported in the console")));
    }
    let mut c = state.get(&id)?;
    let mut cmd = redis::cmd(&name);
    for a in &args[1..] {
        cmd.arg(a.as_slice());
    }
    let t = std::time::Instant::now();
    let res: Result<RValue, _> = cmd.query_async(&mut c).await;
    let elapsed_ms = t.elapsed().as_secs_f64() * 1000.0;
    Ok(match res {
        Ok(v) => ConsoleReply { ok: true, value: to_json(&v), elapsed_ms },
        Err(e) => ConsoleReply { ok: false, value: json!(e.to_string()), elapsed_ms },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn s(v: Vec<Vec<u8>>) -> Vec<String> {
        v.into_iter().map(|b| String::from_utf8(b).unwrap()).collect()
    }
    #[test]
    fn parses_like_redis_cli() {
        assert_eq!(s(parse_command_line("SET  k  v").unwrap()), vec!["SET", "k", "v"]);
        assert_eq!(s(parse_command_line(r#"SET greeting "hello world\n" "#).unwrap()), vec!["SET", "greeting", "hello world\n"]);
        assert_eq!(s(parse_command_line(r#"HSET h 'it\'s' "q\"x""#).unwrap()), vec!["HSET", "h", "it's", "q\"x"]);
        assert_eq!(parse_command_line(r#"SET k "\x41\x42""#).unwrap()[2], b"AB".to_vec());
        assert!(parse_command_line("GET \"open").is_err());
        assert!(parse_command_line("   ").unwrap().is_empty());
    }
    #[test]
    fn json_conversion() {
        assert_eq!(to_json(&RValue::Nil), Value::Null);
        assert_eq!(to_json(&RValue::Array(vec![RValue::Int(1), RValue::BulkString(b"a".to_vec())])), json!([1, "a"]));
        assert_eq!(to_json(&RValue::BulkString(vec![0xff, 0x00])), json!({"hex": "ff00"}));
    }
}
