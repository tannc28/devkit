//! Microsoft SQL Server through tiberius (TDS, TLS with rustls/ring).
//!
//! A script is cut into batches on `GO` lines, then into statements, and each statement runs as its own batch so
//! every result set keeps its own SQL text. Two exceptions run a whole `GO` part as one batch: parts that declare
//! variables (a `DECLARE`d @var lives only as long as its batch) and CREATE/ALTER of a routine, trigger or view
//! (which must be alone in their batch and may hold `;`).
use super::split::{split_statements, strip_leading_comments};
use super::{build_schema, expect_one, ColumnMeta, DbConfig, DbSchema, ResultSet};
use crate::error::{AppError, AppResult};
use futures_util::TryStreamExt;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use tiberius::{AuthMethod, Client, ColumnData, ColumnType, Config, EncryptionLevel, QueryItem};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

type Tds = Client<Compat<TcpStream>>;

pub struct MsConn {
    client: tokio::sync::Mutex<Tds>,
    /// `SET SHOWPLAN_XML ON` is active: statements return their plan instead of running, so every statement
    /// goes through the plain batch path (the RPC path used for row counts would hide the plan).
    showplan: AtomicBool,
}

fn ms_err(e: tiberius::error::Error) -> AppError {
    match e {
        tiberius::error::Error::Server(t) => AppError::msg(format!("SQL Server: {} (error {}, line {})", t.message(), t.code(), t.line())),
        other => AppError::msg(format!("SQL Server: {other}")),
    }
}

pub async fn connect(cfg: &DbConfig) -> AppResult<MsConn> {
    open(cfg, cfg.password()?.unwrap_or_default()).await
}

pub async fn open(cfg: &DbConfig, password: String) -> AppResult<MsConn> {
    let mut c = Config::new();
    c.host(cfg.host.as_deref().filter(|h| !h.is_empty()).unwrap_or("127.0.0.1"));
    c.port(cfg.port.unwrap_or(1433));
    c.application_name("DevKit");
    if let Some(db) = cfg.database.as_deref().filter(|d| !d.is_empty()) {
        c.database(db);
    }
    c.authentication(AuthMethod::sql_server(cfg.user.as_deref().unwrap_or("sa"), password));
    // "disable": no TLS at all (the server must not force encryption). Otherwise the whole session is encrypted and
    // the certificate is validated against the system trust store unless "trust server certificate" is on.
    match cfg.ssl.as_deref().unwrap_or("disable") {
        "disable" => c.encryption(EncryptionLevel::NotSupported),
        _ => {
            c.encryption(EncryptionLevel::Required);
            if cfg.trust_server_cert {
                c.trust_cert();
            }
        }
    }
    // Routes to a readable secondary when the server is in an availability group; a hint, not enforcement.
    c.readonly(cfg.read_only);
    let tcp = tokio::time::timeout(std::time::Duration::from_secs(10), TcpStream::connect(c.get_addr()))
        .await
        .map_err(|_| AppError::msg("SQL Server: connect timed out"))??;
    tcp.set_nodelay(true)?;
    let client = Client::connect(c, tcp.compat_write()).await.map_err(ms_err)?;
    Ok(MsConn { client: tokio::sync::Mutex::new(client), showplan: AtomicBool::new(false) })
}

/// Splits a script on lines holding only `GO` (the batch separator of sqlcmd and SSMS; it is not T-SQL).
pub fn go_batches(sql: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    for line in sql.lines() {
        if line.trim().eq_ignore_ascii_case("go") {
            if !cur.trim().is_empty() {
                out.push(cur.trim().to_string());
            }
            cur.clear();
        } else {
            cur.push_str(line);
            cur.push('\n');
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur.trim().to_string());
    }
    out
}

fn first_words(s: &str, n: usize) -> Vec<String> {
    strip_leading_comments(s).split(|c: char| c.is_whitespace() || c == '(' || c == ';').filter(|w| !w.is_empty()).take(n).map(|w| w.to_ascii_lowercase()).collect()
}

/// Does this `GO` part have to run as one batch? (see the module comment)
pub fn whole_batch(part: &str) -> bool {
    let w = first_words(part, 4);
    let creates_module = matches!(w.first().map(String::as_str), Some("create" | "alter"))
        && w.iter().skip(1).take(3).any(|x| matches!(x.as_str(), "procedure" | "proc" | "function" | "trigger" | "view"));
    creates_module || part.to_ascii_lowercase().split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|t| t == "declare")
}

/// INSERT / UPDATE / DELETE / MERGE without OUTPUT: run through RPC, which reports the affected row count.
pub fn counts_rows(stmt: &str) -> bool {
    let w = first_words(stmt, 1);
    matches!(w.first().map(String::as_str), Some("insert" | "update" | "delete" | "merge")) && !stmt.to_ascii_lowercase().split_whitespace().any(|t| t == "output")
}

pub fn type_name(t: ColumnType) -> &'static str {
    use ColumnType::*;
    match t {
        Bit | Bitn => "bit",
        Int1 => "tinyint",
        Int2 => "smallint",
        Int4 | Intn => "int",
        Int8 => "bigint",
        Float4 => "real",
        Float8 | Floatn => "float",
        Money | Money4 => "money",
        Datetime | Datetimen => "datetime",
        Datetime4 => "smalldatetime",
        Daten => "date",
        Timen => "time",
        Datetime2 => "datetime2",
        DatetimeOffsetn => "datetimeoffset",
        Guid => "uniqueidentifier",
        Decimaln | Numericn => "decimal",
        BigVarChar => "varchar",
        BigChar => "char",
        NVarchar => "nvarchar",
        NChar => "nchar",
        Text => "text",
        NText => "ntext",
        BigVarBin => "varbinary",
        BigBinary => "binary",
        Image => "image",
        Xml => "xml",
        SSVariant => "sql_variant",
        Udt => "udt",
        Null => "",
    }
}

/// Days since 1970-01-01 → (year, month, day), proleptic Gregorian (H. Hinnant's civil_from_days).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

const DAYS_0001_TO_1970: i64 = 719_162;
const DAYS_1900_TO_1970: i64 = 25_567;

fn date_text(days_since_1970: i64) -> String {
    let (y, m, d) = civil(days_since_1970);
    format!("{y:04}-{m:02}-{d:02}")
}

/// `increments` of 10^-scale seconds since midnight → hh:mm:ss[.fraction with `scale` digits].
fn time_text(increments: u64, scale: u8) -> String {
    let div = 10u64.pow(scale as u32);
    let (secs, frac) = (increments / div, increments % div);
    let base = format!("{:02}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60);
    if scale == 0 { base } else { format!("{base}.{frac:0width$}", width = scale as usize) }
}

/// One TDS value → JSON. Integers beyond 2^53 and decimals stay text so JavaScript does not round them.
pub fn to_json(v: &ColumnData<'_>) -> Value {
    let num = |f: f64| serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null);
    let int = |i: i64| if i.unsigned_abs() <= (1u64 << 53) { Value::from(i) } else { Value::String(i.to_string()) };
    match v {
        ColumnData::U8(x) => x.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I16(x) => x.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I32(x) => x.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I64(x) => x.map(int).unwrap_or(Value::Null),
        ColumnData::F32(x) => x.map(|f| num(f as f64)).unwrap_or(Value::Null),
        ColumnData::F64(x) => x.map(num).unwrap_or(Value::Null),
        ColumnData::Bit(x) => x.map(Value::Bool).unwrap_or(Value::Null),
        ColumnData::String(x) => x.as_ref().map(|s| Value::String(s.to_string())).unwrap_or(Value::Null),
        ColumnData::Guid(x) => x.map(|g| Value::String(g.to_string().to_uppercase())).unwrap_or(Value::Null),
        ColumnData::Binary(x) => x.as_ref().map(|b| Value::String(format!("0x{}", b.iter().map(|x| format!("{x:02X}")).collect::<String>()))).unwrap_or(Value::Null),
        ColumnData::Numeric(x) => x.map(|n| Value::String(n.to_string())).unwrap_or(Value::Null),
        ColumnData::Xml(x) => x.as_ref().map(|s| Value::String(s.to_string())).unwrap_or(Value::Null),
        ColumnData::DateTime(x) => x
            .map(|d| {
                // 1/300 s ticks → milliseconds, as SQL Server itself rounds them.
                let ms = (d.seconds_fragments() as u64 * 10 + 1) / 3;
                Value::String(format!("{} {}", date_text(d.days() as i64 - DAYS_1900_TO_1970), time_text(ms, 3)))
            })
            .unwrap_or(Value::Null),
        ColumnData::SmallDateTime(x) => x.map(|d| Value::String(format!("{} {}", date_text(d.days() as i64 - DAYS_1900_TO_1970), time_text(d.seconds_fragments() as u64 * 60, 0)))).unwrap_or(Value::Null),
        ColumnData::Date(x) => x.map(|d| Value::String(date_text(d.days() as i64 - DAYS_0001_TO_1970))).unwrap_or(Value::Null),
        ColumnData::Time(x) => x.map(|t| Value::String(time_text(t.increments(), t.scale()))).unwrap_or(Value::Null),
        ColumnData::DateTime2(x) => x.map(|d| Value::String(format!("{} {}", date_text(d.date().days() as i64 - DAYS_0001_TO_1970), time_text(d.time().increments(), d.time().scale())))).unwrap_or(Value::Null),
        ColumnData::DateTimeOffset(x) => x
            .map(|d| {
                // The wire value is UTC; show it in the stored offset, like SQL Server does.
                let dt = d.datetime2();
                let scale = dt.time().scale();
                let per_min = 60 * 10u64.pow(scale as u32);
                let day_incr = 1440 * per_min as i128;
                let total = (dt.date().days() as i128) * day_incr + dt.time().increments() as i128 + d.offset() as i128 * per_min as i128;
                let (days, incr) = (total.div_euclid(day_incr), total.rem_euclid(day_incr));
                let off = d.offset();
                Value::String(format!(
                    "{} {} {}{:02}:{:02}",
                    date_text(days as i64 - DAYS_0001_TO_1970),
                    time_text(incr as u64, scale),
                    if off < 0 { '-' } else { '+' },
                    off.unsigned_abs() / 60,
                    off.unsigned_abs() % 60
                ))
            })
            .unwrap_or(Value::Null),
    }
}

impl MsConn {
    pub async fn version(&self) -> AppResult<String> {
        let sets = self.query("SELECT @@VERSION", 1).await?;
        let v = sets.first().and_then(|s| s.rows.first()).and_then(|r| r.first()).and_then(|v| v.as_str()).unwrap_or_default();
        Ok(v.lines().next().unwrap_or_default().trim().to_string())
    }

    /// Runs one batch and collects every result set it returns.
    async fn batch(c: &mut Tds, text: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let mut stream = c.simple_query(text).await.map_err(ms_err)?;
        let mut sets: Vec<ResultSet> = vec![];
        while let Some(item) = stream.try_next().await.map_err(ms_err)? {
            match item {
                QueryItem::Metadata(m) => sets.push(ResultSet {
                    columns: m.columns().iter().map(|col| ColumnMeta { name: col.name().to_string(), type_name: type_name(col.column_type()).to_string() }).collect(),
                    statement: text.to_string(),
                    ..Default::default()
                }),
                QueryItem::Row(row) => {
                    let Some(rs) = sets.last_mut() else { continue };
                    rs.row_count += 1;
                    if rs.rows.len() < limit {
                        rs.rows.push(row.cells().map(|(_, v)| to_json(v)).collect());
                    } else {
                        rs.truncated = true;
                    }
                }
            }
        }
        Ok(sets)
    }

    pub async fn query(&self, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let mut c = self.client.lock().await;
        let mut sets = vec![];
        for part in go_batches(sql) {
            let whole = whole_batch(&part);
            let stmts = if whole { vec![part] } else { split_statements(&part) };
            for stmt in stmts {
                let lower = strip_leading_comments(&stmt).to_ascii_lowercase();
                if lower.starts_with("set showplan_") {
                    self.showplan.store(lower.split_whitespace().last() == Some("on"), Ordering::SeqCst);
                }
                if !whole && counts_rows(&stmt) && !self.showplan.load(Ordering::SeqCst) {
                    let n = c.execute(stmt.as_str(), &[]).await.map_err(ms_err)?.total();
                    sets.push(ResultSet { rows_affected: Some(n), statement: stmt, ..Default::default() });
                    continue;
                }
                let got = Self::batch(&mut c, &stmt, limit).await?;
                if got.is_empty() {
                    sets.push(ResultSet { rows_affected: Some(0), statement: stmt, ..Default::default() });
                } else {
                    sets.extend(got);
                }
            }
        }
        Ok(sets)
    }

    pub async fn schema(&self) -> AppResult<DbSchema> {
        let sets = self
            .query(
                "select s.name, o.name, case o.type when 'V' then 'view' else 'table' end, c.name, t.name, c.is_nullable,
                        cast(case when exists(select 1 from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
                                              where i.object_id = o.object_id and i.is_primary_key = 1 and ic.column_id = c.column_id) then 1 else 0 end as bit)
                 from sys.objects o join sys.schemas s on s.schema_id = o.schema_id join sys.columns c on c.object_id = o.object_id
                 join sys.types t on t.user_type_id = c.user_type_id
                 where o.type in ('U', 'V') and o.is_ms_shipped = 0
                 order by s.name, o.name, c.column_id;
                 select name from sys.schemas where name not in ('sys', 'INFORMATION_SCHEMA', 'guest') and name not like 'db[_]%';
                 select schema_name()",
                usize::MAX,
            )
            .await?;
        let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let b = |v: &Value| v.as_bool().unwrap_or(false);
        let flat = sets.first().map(|rs| rs.rows.iter().map(|r| (s(&r[0]), s(&r[1]), s(&r[2]), s(&r[3]), s(&r[4]), b(&r[5]), b(&r[6]))).collect()).unwrap_or_default();
        let extra = sets.get(1).map(|rs| rs.rows.iter().map(|r| s(&r[0])).collect()).unwrap_or_default();
        let default = sets.get(2).and_then(|rs| rs.rows.first()).map(|r| s(&r[0]));
        Ok(build_schema(flat, extra, default))
    }

    pub async fn run_in_tx(&self, statements: &[String]) -> AppResult<()> {
        let mut c = self.client.lock().await;
        Self::batch(&mut c, "SET XACT_ABORT ON; BEGIN TRANSACTION", 1).await?;
        for s in statements {
            let n = match c.execute(s.as_str(), &[]).await {
                // A trigger's own statements are reported too: the edited statement's count is the first.
                Ok(r) => r.rows_affected().first().copied().unwrap_or(0),
                Err(e) => {
                    Self::batch(&mut c, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", 1).await.ok();
                    return Err(ms_err(e));
                }
            };
            if let Err(e) = expect_one(s, n) {
                Self::batch(&mut c, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", 1).await.ok();
                return Err(e);
            }
        }
        Self::batch(&mut c, "COMMIT TRANSACTION", 1).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::borrow::Cow;
    use tiberius::numeric::Numeric;
    use tiberius::time::{Date, DateTime, DateTime2, DateTimeOffset, SmallDateTime, Time};

    #[test]
    fn go_and_batch_rules() {
        let b = go_batches("create table t(a int)\nGO\n  go  \nselect 1; select 2\nGo");
        assert_eq!(b, vec!["create table t(a int)", "select 1; select 2"]);
        assert!(whole_batch("DECLARE @n int = 1; SELECT @n"));
        assert!(whole_batch("-- c\nCREATE OR ALTER PROCEDURE dbo.p AS SELECT 1; SELECT 2"));
        assert!(whole_batch("create view v as select 1 x"));
        assert!(!whole_batch("select declared_at from t; select 1"));
        assert!(counts_rows("UPDATE t SET a = 1"));
        assert!(!counts_rows("insert into t output inserted.id values (1)"));
        assert!(!counts_rows("select * from t"));
    }

    #[test]
    fn values_to_json() {
        assert_eq!(to_json(&ColumnData::I64(Some(9_007_199_254_740_993))), json!("9007199254740993"));
        assert_eq!(to_json(&ColumnData::I32(Some(-4))), json!(-4));
        assert_eq!(to_json(&ColumnData::Bit(Some(true))), json!(true));
        assert_eq!(to_json(&ColumnData::String(None)), Value::Null);
        assert_eq!(to_json(&ColumnData::Binary(Some(Cow::Borrowed(&[0xde, 0xad])))), json!("0xDEAD"));
        assert_eq!(to_json(&ColumnData::Numeric(Some(Numeric::new_with_scale(1250, 2)))), json!("12.50"));
        // 2024-02-29 is 45 349 days after 1900-01-01; 300 ticks per second.
        assert_eq!(to_json(&ColumnData::DateTime(Some(DateTime::new(45_349, 300 * 3600 * 12 + 150)))), json!("2024-02-29 12:00:00.500"));
        assert_eq!(to_json(&ColumnData::SmallDateTime(Some(SmallDateTime::new(45_349, 61)))), json!("2024-02-29 01:01:00"));
        // 2023-01-01 is 738 520 days after 0001-01-01.
        assert_eq!(to_json(&ColumnData::Date(Some(Date::new(738_520)))), json!("2023-01-01"));
        assert_eq!(to_json(&ColumnData::Time(Some(Time::new(452_961_234_567, 7)))), json!("12:34:56.1234567"));
        let dt2 = DateTime2::new(Date::new(738_520), Time::new(3_600_000, 3));
        assert_eq!(to_json(&ColumnData::DateTime2(Some(dt2))), json!("2023-01-01 01:00:00.000"));
        // 23:30 UTC shown at +07:00 rolls over to the next day.
        let utc = DateTime2::new(Date::new(738_520), Time::new(23 * 3600 + 1800, 0));
        assert_eq!(to_json(&ColumnData::DateTimeOffset(Some(DateTimeOffset::new(utc, 420)))), json!("2023-01-02 06:30:00 +07:00"));
        assert_eq!(to_json(&ColumnData::DateTimeOffset(Some(DateTimeOffset::new(utc, -90)))), json!("2023-01-01 22:00:00 -01:30"));
    }
}
