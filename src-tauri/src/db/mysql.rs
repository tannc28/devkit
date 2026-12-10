use super::split::split_statements;
use super::{build_schema, expect_one, typed, ColumnMeta, DbConfig, DbSchema, ResultSet};
use crate::error::AppResult;
use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, OptsBuilder, SslOpts, Value as MyValue};
use serde_json::Value;

pub struct MyConn {
    conn: tokio::sync::Mutex<Conn>,
}

pub async fn connect(cfg: &DbConfig) -> AppResult<MyConn> {
    let mut b = OptsBuilder::default()
        .ip_or_hostname(cfg.host.clone().unwrap_or_else(|| "127.0.0.1".into()))
        .tcp_port(cfg.port.unwrap_or(3306))
        .user(Some(cfg.user.clone().unwrap_or_else(|| "root".into())))
        .pass(cfg.password()?)
        .db_name(cfg.database.clone().filter(|d| !d.is_empty()))
        .prefer_socket(false)
        .stmt_cache_size(0);
    match cfg.ssl.as_deref().unwrap_or("disable") {
        "disable" => {}
        "verify-full" => b = b.ssl_opts(SslOpts::default()),
        _ => b = b.ssl_opts(SslOpts::default().with_danger_accept_invalid_certs(true).with_danger_skip_domain_validation(true)),
    }
    let mut conn = Conn::new(b).await?;
    if cfg.read_only {
        conn.query_drop("SET SESSION TRANSACTION READ ONLY").await?;
    }
    Ok(MyConn { conn: tokio::sync::Mutex::new(conn) })
}

fn type_name(t: ColumnType) -> &'static str {
    use ColumnType::*;
    match t {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => "varchar",
        MYSQL_TYPE_STRING => "char",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_BLOB | MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB => "blob",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_GEOMETRY => "geometry",
        _ => "",
    }
}

fn to_json(v: &MyValue, ty: &str) -> Value {
    match v {
        MyValue::NULL => Value::Null,
        MyValue::Bytes(b) => match std::str::from_utf8(b) {
            Ok(s) => typed(Some(s), ty),
            Err(_) => Value::String(format!("0x{}", b.iter().map(|x| format!("{x:02X}")).collect::<String>())),
        },
        MyValue::Int(i) => Value::from(*i),
        MyValue::UInt(u) => Value::from(*u),
        MyValue::Float(f) => serde_json::Number::from_f64(*f as f64).map(Value::Number).unwrap_or(Value::Null),
        MyValue::Double(f) => serde_json::Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null),
        other => Value::String(other.as_sql(true).trim_matches('\'').to_string()),
    }
}

impl MyConn {
    pub async fn version(&self) -> AppResult<String> {
        let mut c = self.conn.lock().await;
        let v: Option<String> = c.query_first("select version()").await?;
        Ok(v.unwrap_or_default())
    }

    pub async fn query(&self, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let mut c = self.conn.lock().await;
        let mut sets = vec![];
        // Statements run one by one so each result set is matched to its own SQL text.
        for stmt in split_statements(sql) {
            let mut res = c.query_iter(stmt.as_str()).await?;
            loop {
                let cols: Vec<ColumnMeta> = res.columns_ref().iter().map(|col| ColumnMeta { name: col.name_str().to_string(), type_name: type_name(col.column_type()).to_string() }).collect();
                let mut rs = ResultSet { statement: stmt.clone(), ..Default::default() };
                while let Some(row) = res.next().await? {
                    rs.row_count += 1;
                    if rs.rows.len() < limit {
                        let vals: Vec<Value> = (0..row.len()).map(|i| to_json(row.as_ref(i).unwrap_or(&MyValue::NULL), &cols[i].type_name)).collect();
                        rs.rows.push(vals);
                    } else {
                        rs.truncated = true;
                    }
                }
                if cols.is_empty() {
                    rs.rows_affected = Some(res.affected_rows());
                }
                rs.columns = cols;
                sets.push(rs);
                if res.is_empty() {
                    break;
                }
            }
        }
        Ok(sets)
    }

    pub async fn schema(&self) -> AppResult<DbSchema> {
        let mut c = self.conn.lock().await;
        let rows: Vec<(String, String, String, String, String, String, String)> = c
            .query(
                "select c.table_schema, c.table_name, if(t.table_type = 'VIEW', 'view', 'table'), c.column_name, c.column_type, c.is_nullable, c.column_key
                 from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
                 where c.table_schema not in ('mysql','information_schema','performance_schema','sys')
                 order by c.table_schema, c.table_name, c.ordinal_position",
            )
            .await?;
        let flat = rows.into_iter().map(|(s, t, k, col, ty, n, key)| (s, t, k, col, ty, n == "YES", key == "PRI")).collect();
        let extra: Vec<String> = c.query("select schema_name from information_schema.schemata where schema_name not in ('mysql','information_schema','performance_schema','sys')").await?;
        let default: Option<String> = c.query_first("select database()").await?.flatten();
        Ok(build_schema(flat, extra, default))
    }

    pub async fn run_in_tx(&self, statements: &[String]) -> AppResult<()> {
        let mut c = self.conn.lock().await;
        c.query_drop("START TRANSACTION").await?;
        for s in statements {
            let r = c.query_iter(s.as_str()).await;
            let n = match r {
                Ok(res) => {
                    let n = res.affected_rows();
                    res.drop_result().await?;
                    n
                }
                Err(e) => {
                    c.query_drop("ROLLBACK").await.ok();
                    return Err(e.into());
                }
            };
            if let Err(e) = expect_one(s, n) {
                c.query_drop("ROLLBACK").await.ok();
                return Err(e);
            }
        }
        c.query_drop("COMMIT").await?;
        Ok(())
    }
}
