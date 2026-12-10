use super::split::{returns_rows, split_statements};
use super::{build_schema, expect_one, typed, ColumnMeta, DbConfig, DbSchema, ResultSet};
use crate::error::AppResult;
use futures_util::StreamExt;
use std::time::Duration;
use tokio_postgres::config::SslMode;
use tokio_postgres::{CancelToken, Client, NoTls, SimpleQueryMessage};
use tokio_postgres_rustls::MakeRustlsConnect;

pub struct PgConn {
    client: Client,
    cancel: CancelToken,
    tls: Option<MakeRustlsConnect>,
    /// One statement batch at a time per connection (transactions must not interleave).
    lock: tokio::sync::Mutex<()>,
}

pub async fn connect(cfg: &DbConfig) -> AppResult<PgConn> {
    let mut pc = tokio_postgres::Config::new();
    pc.host(cfg.host.as_deref().unwrap_or("127.0.0.1"))
        .port(cfg.port.unwrap_or(5432))
        .user(cfg.user.as_deref().unwrap_or("postgres"))
        .dbname(cfg.database.as_deref().filter(|d| !d.is_empty()).unwrap_or("postgres"))
        .application_name("DevKit")
        .connect_timeout(Duration::from_secs(10));
    if let Some(p) = cfg.password()? {
        pc.password(p);
    }
    let mode = cfg.ssl.as_deref().unwrap_or("disable");
    let (client, tls) = if mode == "disable" {
        pc.ssl_mode(SslMode::Disable);
        let (client, conn) = pc.connect(NoTls).await?;
        tokio::spawn(conn);
        (client, None)
    } else {
        pc.ssl_mode(SslMode::Require);
        let tls = MakeRustlsConnect::new((*crate::net::tls::plain_config(mode != "verify-full")).clone());
        let (client, conn) = pc.connect(tls.clone()).await?;
        tokio::spawn(conn);
        (client, Some(tls))
    };
    if cfg.read_only {
        client.batch_execute("SET default_transaction_read_only = on").await?;
    }
    let cancel = client.cancel_token();
    Ok(PgConn { client, cancel, tls, lock: tokio::sync::Mutex::new(()) })
}

impl PgConn {
    async fn text_rows(&self, sql: &str) -> AppResult<Vec<Vec<Option<String>>>> {
        let msgs = self.client.simple_query(sql).await?;
        Ok(msgs
            .into_iter()
            .filter_map(|m| match m {
                SimpleQueryMessage::Row(r) => Some((0..r.len()).map(|i| r.get(i).map(str::to_string)).collect()),
                _ => None,
            })
            .collect())
    }

    pub async fn version(&self) -> AppResult<String> {
        let rows = self.text_rows("select version()").await?;
        Ok(rows.first().and_then(|r| r[0].clone()).unwrap_or_default())
    }

    pub async fn query(&self, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let _g = self.lock.lock().await;
        let stmts = split_statements(sql);
        // A single row-returning statement can be described first to learn real column types.
        let types: Vec<String> = if stmts.len() == 1 && returns_rows(&stmts[0]) {
            match self.client.prepare(&stmts[0]).await {
                Ok(s) => s.columns().iter().map(|c| c.type_().name().to_string()).collect(),
                Err(_) => vec![],
            }
        } else {
            vec![]
        };
        let stream = self.client.simple_query_raw(sql).await?;
        let mut stream = std::pin::pin!(stream);
        let mut sets = vec![];
        let mut cur: Option<ResultSet> = None;
        while let Some(msg) = stream.next().await {
            match msg? {
                SimpleQueryMessage::RowDescription(cols) => {
                    cur = Some(ResultSet {
                        columns: cols.iter().enumerate().map(|(i, c)| ColumnMeta { name: c.name().to_string(), type_name: types.get(i).cloned().unwrap_or_default() }).collect(),
                        ..Default::default()
                    });
                }
                SimpleQueryMessage::Row(r) => {
                    let rs = cur.get_or_insert_with(ResultSet::default);
                    rs.row_count += 1;
                    if rs.rows.len() < limit {
                        rs.rows.push((0..r.len()).map(|i| typed(r.get(i), rs.columns.get(i).map(|c| c.type_name.as_str()).unwrap_or(""))).collect());
                    } else {
                        rs.truncated = true;
                    }
                }
                SimpleQueryMessage::CommandComplete(n) => {
                    let mut rs = cur.take().unwrap_or_default();
                    if rs.columns.is_empty() {
                        rs.rows_affected = Some(n);
                    }
                    rs.statement = stmts.get(sets.len()).cloned().unwrap_or_default();
                    sets.push(rs);
                }
                _ => {}
            }
        }
        Ok(sets)
    }

    pub async fn schema(&self) -> AppResult<DbSchema> {
        let rows = self
            .text_rows(
                "select c.table_schema, c.table_name, case t.table_type when 'VIEW' then 'view' else 'table' end, c.column_name,
                        case when c.data_type in ('USER-DEFINED','ARRAY') then c.udt_name else c.data_type end, c.is_nullable,
                        exists(select 1 from information_schema.table_constraints tc join information_schema.key_column_usage k
                               on k.constraint_name = tc.constraint_name and k.table_schema = tc.table_schema and k.table_name = tc.table_name
                               where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = c.table_schema and tc.table_name = c.table_name and k.column_name = c.column_name)
                 from information_schema.columns c
                 join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
                 where c.table_schema not in ('pg_catalog', 'information_schema') and c.table_schema not like 'pg_toast%' and c.table_schema not like 'pg_temp%'
                 order by c.table_schema, c.table_name, c.ordinal_position",
            )
            .await?;
        let flat = rows
            .into_iter()
            .map(|r| {
                let g = |i: usize| r[i].clone().unwrap_or_default();
                (g(0), g(1), g(2), g(3), g(4), g(5) == "YES", g(6) == "t")
            })
            .collect();
        let extra = self
            .text_rows("select schema_name from information_schema.schemata where schema_name not in ('pg_catalog','information_schema') and schema_name not like 'pg_toast%' and schema_name not like 'pg_temp%'")
            .await?
            .into_iter()
            .filter_map(|r| r[0].clone())
            .collect();
        let default = self.text_rows("select current_schema()").await?.first().and_then(|r| r[0].clone());
        Ok(build_schema(flat, extra, default))
    }

    pub async fn run_in_tx(&self, statements: &[String]) -> AppResult<()> {
        let _g = self.lock.lock().await;
        self.client.batch_execute("BEGIN").await?;
        for s in statements {
            let res = self.client.simple_query(s).await;
            let n = match res {
                Ok(msgs) => msgs.iter().find_map(|m| if let SimpleQueryMessage::CommandComplete(n) = m { Some(*n) } else { None }).unwrap_or(0),
                Err(e) => {
                    self.client.batch_execute("ROLLBACK").await.ok();
                    return Err(e.into());
                }
            };
            if let Err(e) = expect_one(s, n) {
                self.client.batch_execute("ROLLBACK").await.ok();
                return Err(e);
            }
        }
        self.client.batch_execute("COMMIT").await?;
        Ok(())
    }

    pub async fn cancel(&self) -> AppResult<()> {
        match &self.tls {
            Some(t) => self.cancel.cancel_query(t.clone()).await?,
            None => self.cancel.cancel_query(NoTls).await?,
        }
        Ok(())
    }
}
