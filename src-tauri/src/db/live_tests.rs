//! Runs every dialect statement against the E2E test containers (`e2e/services.sh up`):
//! `cargo test live_ -- --ignored --test-threads=1`. Ignored by default because it needs the containers.
use super::dialect::dialect;
use super::{clickhouse, edit_sql, mssql, Conn, DbConfig, DbKind, Entry, RowEdit};
use crate::db::explorer::run;
use serde_json::{json, Value};

fn cfg(kind: DbKind, port: u16, user: &str, database: &str, read_only: bool) -> DbConfig {
    DbConfig {
        kind,
        host: Some("127.0.0.1".into()),
        port: Some(port),
        user: Some(user.into()),
        password_secret: None,
        database: Some(database.into()),
        path: None,
        ssl: Some("disable".into()),
        trust_server_cert: false,
        ssh: None,
        read_only,
    }
}

async fn ms(database: &str, read_only: bool) -> Entry {
    let c = mssql::open(&cfg(DbKind::Mssql, 51433, "sa", database, read_only), "Devkit-Passw0rd".into()).await.unwrap();
    Entry::new(Conn::Ms(Box::new(c)), DbKind::Mssql, read_only, None)
}

fn ch(read_only: bool) -> Entry {
    let c = clickhouse::open(&cfg(DbKind::Clickhouse, 58123, "default", "shop", read_only), Some("devkit".into())).unwrap();
    Entry::new(Conn::Ch(c), DbKind::Clickhouse, read_only, None)
}

async fn rows(e: &Entry, sql: &str) -> Vec<Vec<Value>> {
    match super::explorer::rows(e, sql).await {
        Ok(r) => r,
        Err(err) => panic!("{err}\n--- SQL:\n{sql}"),
    }
}

#[tokio::test]
#[ignore]
async fn live_mssql() {
    let e = ms("master", false).await;
    run(&e, "IF DB_ID('devkit_live') IS NULL CREATE DATABASE devkit_live", 1).await.unwrap();
    let e = ms("devkit_live", false).await;
    let script = "DROP TABLE IF EXISTS dbo.lines; DROP TABLE IF EXISTS dbo.heads;
GO
CREATE TABLE dbo.heads (id int IDENTITY(1,1) CONSTRAINT pk_heads PRIMARY KEY, code nvarchar(20) NOT NULL CONSTRAINT uq_heads_code UNIQUE, note nvarchar(max) NULL, amount decimal(10,2) CONSTRAINT df_heads_amount DEFAULT 0, at datetime2(3) DEFAULT sysutcdatetime());
CREATE TABLE dbo.lines (id bigint IDENTITY PRIMARY KEY, head_id int NOT NULL CONSTRAINT fk_lines_heads REFERENCES dbo.heads(id) ON DELETE CASCADE, qty int CHECK (qty > 0));
CREATE INDEX ix_lines_head ON dbo.lines(head_id DESC) INCLUDE (qty);
GO
CREATE OR ALTER TRIGGER dbo.trg_heads ON dbo.heads AFTER UPDATE AS BEGIN SET NOCOUNT ON; UPDATE dbo.heads SET note = note WHERE 1 = 0; END
GO
INSERT INTO dbo.heads (code, note, amount) VALUES (N'A-1', N'Phở bò', 12.50), (N'B-2', NULL, 3);
INSERT INTO dbo.lines (head_id, qty) VALUES (1, 2), (1, 3), (2, 1);
GO
DECLARE @n int = 2; SELECT @n AS n, count(*) AS c FROM dbo.lines WHERE head_id = 1;";
    let out = run(&e, script, 100).await.unwrap();
    let last = out.last().unwrap();
    assert_eq!(last.rows, vec![vec![json!(2), json!(2)]], "{out:?}");
    let ins = out.iter().find(|r| r.statement.starts_with("INSERT INTO dbo.lines")).unwrap();
    assert_eq!(ins.rows_affected, Some(3));

    let d = dialect(DbKind::Mssql);
    assert!(rows(&e, d.databases().unwrap()).await.iter().any(|r| r[0] == json!("devkit_live")));
    let objs = rows(&e, &d.objects("dbo")[0]).await;
    assert!(objs.iter().any(|r| r[0] == json!("heads") && r[1] == json!("table")), "{objs:?}");
    let cols = rows(&e, &d.columns("dbo", "heads")).await;
    assert_eq!(cols[0], vec![json!("id"), json!("int identity"), json!(false), Value::Null, json!(true)]);
    assert_eq!(cols[1][1], json!("nvarchar(20)"));
    assert_eq!(cols[2][1], json!("nvarchar(max)"));
    assert_eq!(cols[3][3], json!("((0))"));
    let idx = rows(&e, &d.indexes("dbo", "lines")).await;
    assert!(idx.iter().any(|r| r[0] == json!("ix_lines_head") && r[1] == json!("head_id")), "{idx:?}");
    assert_eq!(idx[0][3], json!(true));
    let fks = rows(&e, &d.foreign_keys("dbo", None)).await;
    assert_eq!(fks, vec![vec![json!("fk_lines_heads"), json!("lines"), json!("head_id"), json!("dbo"), json!("heads"), json!("id")]]);
    let trg = rows(&e, &d.triggers("dbo", "heads")).await;
    assert_eq!((trg[0][0].clone(), trg[0][1].clone(), trg[0][2].clone()), (json!("trg_heads"), json!("AFTER"), json!("UPDATE")));
    let mut ddl = vec![];
    for (sql, col) in d.ddl("dbo", "lines", "table", None).unwrap() {
        ddl.extend(rows(&e, &sql).await.iter().map(|r| r[col].as_str().unwrap_or_default().to_string()));
    }
    let ddl = ddl.join("\n");
    assert!(ddl.starts_with("CREATE TABLE [dbo].[lines] (\n    [id] bigint IDENTITY(1,1) NOT NULL,"), "{ddl}");
    assert!(ddl.contains("FOREIGN KEY ([head_id]) REFERENCES [dbo].[heads] ([id]) ON DELETE CASCADE"), "{ddl}");
    assert!(ddl.contains("CHECK ([qty]>(0))") && ddl.contains("CREATE NONCLUSTERED INDEX [ix_lines_head] ON [dbo].[lines] ([head_id] DESC) INCLUDE ([qty]);"), "{ddl}");
    let trg_ddl = rows(&e, &d.ddl("dbo", "heads", "table", None).unwrap()[2].0).await;
    assert!(trg_ddl[0][0].as_str().unwrap().contains("TRIGGER dbo.trg_heads"), "{trg_ddl:?}");

    // Explain: showplan XML, then SHOWPLAN is off again and statements run.
    let (stmt, fmt) = d.explain("SELECT * FROM dbo.lines WHERE head_id = 1;");
    let plan = rows(&e, &stmt).await;
    assert_eq!(fmt, "xml");
    assert!(plan[0][0].as_str().unwrap().contains("<ShowPlanXML"));
    assert_eq!(run(&e, "SELECT 7 AS x", 1).await.unwrap()[0].rows, vec![vec![json!(7)]]);
    // A failing explain must not leave SHOWPLAN on: the cleanup statement runs after it.
    assert!(run(&e, &d.explain("SELECT * FROM no_such_table").0, 1).await.is_err());
    run(&e, d.explain_cleanup().unwrap(), 1).await.unwrap();
    assert_eq!(run(&e, "SELECT 8 AS x", 1).await.unwrap()[0].rows, vec![vec![json!(8)]]);

    // Paging and counting.
    let page = run(&e, &d.page(Some("dbo"), "lines", "qty > 1", "", 1, 1), 10).await.unwrap();
    assert_eq!(page[0].rows.len(), 1);
    assert_eq!(rows(&e, &d.count(Some("dbo"), "lines", "")).await[0][0], json!(3));

    // Row edits: quoting, N'' literals, one transaction, rollback when a row is missing.
    let up = RowEdit { op: "update".into(), schema: Some("dbo".into()), table: "heads".into(), key: vec![("id".into(), json!(2))], values: vec![("note".into(), json!("O'Brien – Hà Nội"))] };
    let Conn::Ms(c) = &e.conn else { unreachable!() };
    c.run_in_tx(&[edit_sql(DbKind::Mssql, &up).unwrap()]).await.unwrap();
    assert_eq!(rows(&e, "select note from dbo.heads where id = 2").await[0][0], json!("O'Brien – Hà Nội"));
    let miss = RowEdit { key: vec![("id".into(), json!(99))], values: vec![("note".into(), json!("x"))], ..up.clone() };
    let first = RowEdit { values: vec![("note".into(), json!("changed"))], ..up.clone() };
    let err = c.run_in_tx(&[edit_sql(DbKind::Mssql, &first).unwrap(), edit_sql(DbKind::Mssql, &miss).unwrap()]).await.unwrap_err();
    assert!(err.to_string().contains("expected 1 row"));
    assert_eq!(rows(&e, "select note from dbo.heads where id = 2").await[0][0], json!("O'Brien – Hà Nội"));
    assert_eq!(rows(&e, "select @@TRANCOUNT").await[0][0], json!(0));

    // Manual transactions through implicit transactions.
    run(&e, d.tx_mode(true).unwrap(), 1).await.unwrap();
    run(&e, "UPDATE dbo.heads SET amount = 99 WHERE id = 1", 1).await.unwrap();
    assert_eq!(rows(&e, "select @@TRANCOUNT").await[0][0], json!(1));
    run(&e, d.end_tx(false), 1).await.unwrap();
    run(&e, d.end_tx(false), 1).await.unwrap(); // nothing open: the guard keeps it quiet
    run(&e, d.tx_mode(false).unwrap(), 1).await.unwrap();
    assert_eq!(rows(&e, "select amount from dbo.heads where id = 1").await[0][0], json!("12.50"));

    // Schema snapshot.
    let Conn::Ms(c) = &e.conn else { unreachable!() };
    let s = c.schema().await.unwrap();
    assert_eq!(s.default_schema.as_deref(), Some("dbo"));
    assert!(s.schemas[0].tables.iter().any(|t| t.name == "heads" && t.columns[0].pk));
    // Read-only refusal.
    assert!(d.read_only_violation("select * from dbo.heads").is_none());
    assert!(d.read_only_violation("update dbo.heads set note = 'x'").is_some());
}

#[tokio::test]
#[ignore]
async fn live_clickhouse() {
    let e = ch(false);
    let script = "DROP TABLE IF EXISTS shop.events;
CREATE TABLE shop.events (id UInt64, kind LowCardinality(String), user Nullable(String), amount Decimal(10, 2), at DateTime, INDEX ix_kind kind TYPE set(10) GRANULARITY 4) ENGINE = MergeTree ORDER BY (kind, id);
INSERT INTO shop.events SELECT number, ['view', 'cart', 'buy'][number % 3 + 1], if(number % 5 = 0, NULL, concat('u', toString(number % 7))), number / 10, toDateTime('2026-01-01 00:00:00') + number FROM numbers(1000);
SELECT kind, count() AS n FROM shop.events GROUP BY kind ORDER BY kind";
    let out = run(&e, script, 100).await.unwrap();
    assert_eq!(out.len(), 4);
    assert_eq!(out[2].rows_affected, Some(1000));
    assert_eq!(out[3].rows[0], vec![json!("buy"), json!(333)]);
    let d = dialect(DbKind::Clickhouse);
    assert!(rows(&e, d.databases().unwrap()).await.iter().any(|r| r[0] == json!("shop")));
    let objs = rows(&e, &d.objects("shop")[0]).await;
    assert!(objs.iter().any(|r| r[0] == json!("events") && r[2] == json!("MergeTree")));
    let cols = rows(&e, &d.columns("shop", "events")).await;
    assert_eq!(cols[2][1], json!("Nullable(String)"));
    let idx = rows(&e, &d.indexes("shop", "events")).await;
    assert!(idx.iter().any(|r| r[0] == json!("PRIMARY KEY") && r[1] == json!("kind, id")) && idx.iter().any(|r| r[0] == json!("ix_kind")), "{idx:?}");
    assert!(rows(&e, &d.foreign_keys("shop", None)).await.is_empty());
    assert!(rows(&e, &d.triggers("shop", "events")).await.is_empty());
    let ddl = rows(&e, &d.ddl("shop", "events", "table", None).unwrap()[0].0).await;
    assert!(ddl[0][0].as_str().unwrap().starts_with("CREATE TABLE shop.events"));
    let plan = rows(&e, &d.explain("SELECT * FROM shop.events WHERE kind = 'buy'").0).await;
    let doc: Value = serde_json::from_str(&plan.iter().map(|r| r[0].as_str().unwrap().to_string()).collect::<Vec<_>>().join("\n")).unwrap();
    assert!(doc[0]["Plan"]["Node Type"].is_string(), "{doc}");
    let page = run(&e, &d.page(Some("shop"), "events", "kind = 'buy'", "id DESC", 10, 5), 100).await.unwrap();
    assert_eq!(page[0].rows.len(), 10);
    assert_eq!(rows(&e, &d.count(Some("shop"), "events", "")).await[0][0], json!(1000));
    // Quoting: identifiers and literals with backslashes and quotes survive.
    let q = format!("SELECT {} AS {}", super::literal(DbKind::Clickhouse, &json!("a\\b'c")), super::quote_ident(DbKind::Clickhouse, "we`ird"));
    let r = run(&e, &q, 1).await.unwrap();
    assert_eq!((r[0].columns[0].name.as_str(), r[0].rows[0][0].clone()), ("we`ird", json!("a\\b'c")));
    let Conn::Ch(c) = &e.conn else { unreachable!() };
    let s = c.schema().await.unwrap();
    assert_eq!(s.default_schema.as_deref(), Some("shop"));

    // Read-only: the server refuses writes and setting changes.
    let ro = ch(true);
    assert_eq!(run(&ro, "SELECT count() FROM shop.events", 1).await.unwrap()[0].rows[0][0], json!(1000));
    let w = run(&ro, "INSERT INTO shop.events (id) VALUES (1)", 1).await.unwrap_err().to_string();
    assert!(w.contains("readonly"), "{w}");
    let s = run(&ro, "SET readonly = 0", 1).await.unwrap_err().to_string();
    assert!(s.contains("readonly"), "{s}");
}
