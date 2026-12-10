use super::split::split_statements;
use super::{build_schema, expect_one, ColumnMeta, DbConfig, DbSchema, ResultSet};
use crate::error::{AppError, AppResult};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::Value;
use std::sync::{Arc, Mutex};

pub struct LiteConn {
    conn: Arc<Mutex<Connection>>,
}

pub async fn connect(cfg: &DbConfig) -> AppResult<LiteConn> {
    let path = cfg.path.clone().filter(|p| !p.is_empty()).ok_or_else(|| AppError::msg("SQLite needs a file path (or :memory:)"))?;
    let ro = cfg.read_only;
    let conn = tokio::task::spawn_blocking(move || {
        if ro { Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) } else { Connection::open(path) }
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))??;
    Ok(LiteConn { conn: Arc::new(Mutex::new(conn)) })
}

fn to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).to_string()),
        ValueRef::Blob(b) => Value::String(format!("0x{}", b.iter().map(|x| format!("{x:02X}")).collect::<String>())),
    }
}

impl LiteConn {
    #[cfg(test)]
    pub fn memory() -> Self {
        LiteConn { conn: Arc::new(Mutex::new(Connection::open_in_memory().unwrap())) }
    }

    async fn with<T: Send + 'static>(&self, f: impl FnOnce(&mut Connection) -> AppResult<T> + Send + 'static) -> AppResult<T> {
        let c = self.conn.clone();
        tokio::task::spawn_blocking(move || f(&mut c.lock().unwrap())).await.map_err(|e| AppError::msg(e.to_string()))?
    }

    pub async fn version(&self) -> AppResult<String> {
        self.with(|c| Ok(format!("SQLite {}", c.query_row("select sqlite_version()", [], |r| r.get::<_, String>(0))?))).await
    }

    pub async fn query(&self, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
        let sql = sql.to_string();
        self.with(move |c| {
            let mut sets = vec![];
            for stmt_sql in split_statements(&sql) {
                let mut stmt = c.prepare(&stmt_sql)?;
                let cols: Vec<ColumnMeta> = stmt.columns().map(|col| ColumnMeta { name: col.name().to_string(), type_name: col.decl_type().unwrap_or("").to_lowercase() }).collect();
                let mut rs = ResultSet { statement: stmt_sql.clone(), ..Default::default() };
                if cols.is_empty() {
                    let n = stmt.execute([])?;
                    rs.rows_affected = Some(n as u64);
                } else {
                    let ncol = cols.len();
                    let mut rows = stmt.query([])?;
                    while let Some(row) = rows.next()? {
                        rs.row_count += 1;
                        if rs.rows.len() < limit {
                            rs.rows.push((0..ncol).map(|i| row.get_ref(i).map(to_json).unwrap_or(Value::Null)).collect());
                        } else {
                            rs.truncated = true;
                        }
                    }
                }
                rs.columns = cols;
                sets.push(rs);
            }
            Ok(sets)
        })
        .await
    }

    pub async fn schema(&self) -> AppResult<DbSchema> {
        self.with(|c| {
            let tables: Vec<(String, String)> = c
                .prepare("select name, type from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by name")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;
            let mut flat = vec![];
            for (t, kind) in tables {
                let mut st = c.prepare("select name, type, \"notnull\", pk from pragma_table_info(?1)")?;
                let cols = st.query_map([&t], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))?;
                for col in cols {
                    let (name, ty, notnull, pk) = col?;
                    flat.push(("main".to_string(), t.clone(), kind.clone(), name, ty.to_lowercase(), notnull == 0, pk > 0));
                }
            }
            Ok(build_schema(flat, vec!["main".into()], Some("main".into())))
        })
        .await
    }

    pub async fn run_in_tx(&self, statements: &[String]) -> AppResult<()> {
        let statements = statements.to_vec();
        self.with(move |c| {
            let tx = c.transaction()?;
            for s in &statements {
                let n = tx.execute(s, [])?;
                expect_one(s, n as u64)?; // dropping `tx` on error rolls back
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{edit_sql, DbKind, RowEdit};
    use serde_json::json;

    fn mem() -> LiteConn {
        LiteConn { conn: Arc::new(Mutex::new(Connection::open_in_memory().unwrap())) }
    }

    #[tokio::test]
    async fn query_schema_and_edits() {
        let c = mem();
        let out = c.query("create table t(id integer primary key, name text, score real); insert into t(name, score) values ('a', 1.5), ('b', null); select * from t order by id", 1).await.unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[1].rows_affected, Some(2));
        assert_eq!(out[2].columns.iter().map(|c| c.type_name.as_str()).collect::<Vec<_>>(), vec!["integer", "text", "real"]);
        assert_eq!(out[2].rows, vec![vec![json!(1), json!("a"), json!(1.5)]]);
        assert!(out[2].truncated);
        assert_eq!(out[2].row_count, 2);

        let s = c.schema().await.unwrap();
        let t = &s.schemas[0].tables[0];
        assert_eq!((t.name.as_str(), t.columns.len(), t.columns[0].pk), ("t", 3, true));

        let ok = RowEdit { op: "update".into(), schema: None, table: "t".into(), key: vec![("id".into(), json!(2))], values: vec![("name".into(), json!("b'2"))] };
        c.run_in_tx(&[edit_sql(DbKind::Sqlite, &ok).unwrap()]).await.unwrap();
        // A statement that matches no row must roll the whole batch back.
        let first = RowEdit { values: vec![("name".into(), json!("changed"))], key: vec![("id".into(), json!(1))], ..ok.clone() };
        let miss = RowEdit { key: vec![("id".into(), json!(99))], ..ok.clone() };
        let err = c.run_in_tx(&[edit_sql(DbKind::Sqlite, &first).unwrap(), edit_sql(DbKind::Sqlite, &miss).unwrap()]).await.unwrap_err();
        assert!(err.to_string().contains("expected 1 row"));
        let rows = c.query("select name from t order by id", 10).await.unwrap();
        assert_eq!(rows[0].rows, vec![vec![json!("a")], vec![json!("b'2")]]);
    }
}
