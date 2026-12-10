//! Database explorer commands (databases, objects, table details, DDL, explain, table pages).
//! Engine-specific SQL comes from `dialect`; this file only runs it and shapes the rows.
use super::dialect::dialect;
use super::split::split_statements;
use super::{Conn, DbState, Entry, ResultSet};
use crate::error::{AppError, AppResult};
use serde::Serialize;
use serde_json::Value;

/// Runs metadata SQL and returns the rows of its last result set.
pub(super) async fn rows(e: &Entry, sql: &str) -> AppResult<Vec<Vec<Value>>> {
    let sets = run(e, sql, 1_000_000).await?;
    Ok(sets.into_iter().rev().find(|s| !s.columns.is_empty()).map(|s| s.rows).unwrap_or_default())
}

pub(super) async fn run(e: &Entry, sql: &str, limit: usize) -> AppResult<Vec<ResultSet>> {
    match &e.conn {
        Conn::Pg(c) => c.query(sql, limit).await,
        Conn::My(c) => c.query(sql, limit).await,
        Conn::Lite(c) => c.query(sql, limit).await,
        Conn::Ms(c) => c.query(sql, limit).await,
        Conn::Ch(c) => c.query(sql, limit).await,
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}
fn opt_text(v: &Value) -> Option<String> {
    if v.is_null() { None } else { Some(text(v)) }
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_i64().unwrap_or(0) != 0,
        Value::String(s) => matches!(s.as_str(), "t" | "true" | "1" | "YES" | "yes"),
        _ => false,
    }
}
fn cell(r: &[Value], i: usize) -> &Value {
    r.get(i).unwrap_or(&Value::Null)
}

#[tauri::command]
pub async fn db_databases(state: tauri::State<'_, DbState>, id: String) -> AppResult<Vec<String>> {
    let e = state.get(&id)?;
    match dialect(e.kind).databases() {
        Some(sql) => Ok(rows(&e, sql).await?.iter().map(|r| text(cell(r, 0))).collect()),
        None => Ok(vec![]),
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DbObject {
    pub name: String,
    pub kind: String,
    pub detail: String,
    pub ident: String,
}

#[tauri::command]
pub async fn db_objects(state: tauri::State<'_, DbState>, id: String, schema: String) -> AppResult<Vec<DbObject>> {
    let e = state.get(&id)?;
    let mut out = vec![];
    for sql in dialect(e.kind).objects(&schema) {
        for r in rows(&e, &sql).await? {
            out.push(DbObject { name: text(cell(&r, 0)), kind: text(cell(&r, 1)), detail: text(cell(&r, 2)), ident: text(cell(&r, 3)) });
        }
    }
    Ok(out)
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDetail {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub pk: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub columns: String,
    pub unique: bool,
    pub primary: bool,
    pub definition: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TriggerInfo {
    pub name: String,
    pub timing: String,
    pub event: String,
    pub definition: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TableDetails {
    pub columns: Vec<ColumnDetail>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKey>,
    pub triggers: Vec<TriggerInfo>,
}

fn split_list(v: &Value) -> Vec<String> {
    text(v).split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

async fn foreign_keys(e: &Entry, schema: &str, table: Option<&str>) -> AppResult<Vec<ForeignKey>> {
    Ok(rows(e, &dialect(e.kind).foreign_keys(schema, table))
        .await?
        .iter()
        .map(|r| ForeignKey { name: text(cell(r, 0)), table: text(cell(r, 1)), columns: split_list(cell(r, 2)), ref_schema: text(cell(r, 3)), ref_table: text(cell(r, 4)), ref_columns: split_list(cell(r, 5)) })
        .collect())
}

#[tauri::command]
pub async fn db_table_details(state: tauri::State<'_, DbState>, id: String, schema: String, table: String) -> AppResult<TableDetails> {
    let e = state.get(&id)?;
    let d = dialect(e.kind);
    let columns = rows(&e, &d.columns(&schema, &table))
        .await?
        .iter()
        .map(|r| ColumnDetail { name: text(cell(r, 0)), data_type: text(cell(r, 1)), nullable: truthy(cell(r, 2)), default: opt_text(cell(r, 3)), pk: truthy(cell(r, 4)) })
        .collect();
    let indexes = rows(&e, &d.indexes(&schema, &table))
        .await?
        .iter()
        .map(|r| IndexInfo { name: text(cell(r, 0)), columns: text(cell(r, 1)), unique: truthy(cell(r, 2)), primary: truthy(cell(r, 3)), definition: text(cell(r, 4)) })
        .collect();
    let triggers = rows(&e, &d.triggers(&schema, &table))
        .await?
        .iter()
        .map(|r| TriggerInfo { name: text(cell(r, 0)), timing: text(cell(r, 1)), event: text(cell(r, 2)), definition: text(cell(r, 3)) })
        .collect();
    Ok(TableDetails { columns, indexes, foreign_keys: foreign_keys(&e, &schema, Some(&table)).await?, triggers })
}

/// Every foreign key of a schema (for the ER diagram).
#[tauri::command]
pub async fn db_foreign_keys(state: tauri::State<'_, DbState>, id: String, schema: String) -> AppResult<Vec<ForeignKey>> {
    let e = state.get(&id)?;
    foreign_keys(&e, &schema, None).await
}

#[tauri::command]
pub async fn db_ddl(state: tauri::State<'_, DbState>, id: String, schema: String, name: String, kind: String, ident: Option<String>) -> AppResult<String> {
    let e = state.get(&id)?;
    let mut parts = vec![];
    for (sql, col) in dialect(e.kind).ddl(&schema, &name, &kind, ident.as_deref())? {
        let lines: Vec<String> = rows(&e, &sql).await?.iter().map(|r| text(cell(r, col))).filter(|s| !s.is_empty()).collect();
        if !lines.is_empty() {
            parts.push(lines.join("\n"));
        }
    }
    if parts.is_empty() {
        return Err(AppError::msg(format!("{name}: no definition found")));
    }
    let mut out = parts.join("\n\n");
    if !out.trim_end().ends_with(';') {
        out.push(';');
    }
    Ok(out)
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExplainOutput {
    /// "json" (PostgreSQL, MySQL, ClickHouse), "xml" (SQL Server showplan) or "rows" (SQLite: id, parent, notused, detail)
    pub format: String,
    pub statement: String,
    pub raw: String,
    pub rows: Vec<Vec<Value>>,
}

#[tauri::command]
pub async fn db_explain(state: tauri::State<'_, DbState>, id: String, sql: String) -> AppResult<ExplainOutput> {
    let e = state.get(&id)?;
    if split_statements(&sql).len() != 1 {
        return Err(AppError::msg("Explain needs exactly one statement (put the cursor on it or select it)"));
    }
    let d = dialect(e.kind);
    if e.read_only
        && let Some(why) = d.read_only_violation(&sql)
    {
        return Err(AppError::msg(format!("this connection is read-only: {why}")));
    }
    let (stmt, format) = d.explain(&sql);
    let result = rows(&e, &stmt).await;
    if let Some(cleanup) = d.explain_cleanup() {
        run(&e, cleanup, 1).await?;
    }
    let rows = result?;
    let raw = if format == "json" || format == "xml" {
        // ClickHouse prints its JSON plan one line per row.
        let t = rows.iter().map(|r| text(cell(r, 0))).collect::<Vec<_>>().join("\n");
        if format == "json" { serde_json::from_str::<Value>(&t).and_then(|v| serde_json::to_string_pretty(&v)).unwrap_or(t) } else { t }
    } else {
        rows.iter().map(|r| text(cell(r, 3))).collect::<Vec<_>>().join("\n")
    };
    // SQL Server's wrapper (SHOWPLAN on, GO, …) is plumbing: show the statement that was explained.
    let statement = if format == "xml" { super::dialect::strip_semicolon(&sql).to_string() } else { stmt };
    Ok(ExplainOutput { format: format.into(), statement, raw, rows })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TablePage {
    pub result: ResultSet,
    pub total: u64,
    pub sql: String,
}

/// One page of a table with a user filter (WHERE) and order (ORDER BY), plus the filtered row count.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_table_page(state: tauri::State<'_, DbState>, id: String, schema: Option<String>, table: String, filter: String, order: String, limit: u64, offset: u64) -> AppResult<TablePage> {
    let e = state.get(&id)?;
    let d = dialect(e.kind);
    let limit = limit.clamp(1, 100_000);
    let sql = d.page(schema.as_deref(), &table, &filter, &order, limit, offset);
    let count = d.count(schema.as_deref(), &table, &filter);
    // The fragments must not smuggle in a second statement.
    if split_statements(&sql).len() != 1 || split_statements(&count).len() != 1 {
        return Err(AppError::msg("the filter and order must not contain ';'"));
    }
    if e.read_only
        && let Some(why) = d.read_only_violation(&sql)
    {
        return Err(AppError::msg(format!("this connection is read-only: {why}")));
    }
    let total = rows(&e, &count).await?.first().map(|r| cell(r, 0).as_u64().unwrap_or_else(|| text(cell(r, 0)).parse().unwrap_or(0))).unwrap_or(0);
    let mut sets = run(&e, &sql, limit as usize).await?;
    let result = sets.pop().ok_or_else(|| AppError::msg("no result"))?;
    Ok(TablePage { result, total, sql })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::sqlite::LiteConn;
    use crate::db::DbKind;

    fn entry() -> Entry {
        Entry::new(Conn::Lite(LiteConn::memory()), DbKind::Sqlite, false, None)
    }

    #[tokio::test]
    async fn sqlite_metadata_ddl_explain_and_paging() {
        let e = entry();
        run(&e, "create table a(id integer primary key, name text not null default 'x');
                 create table b(id integer primary key, a_id integer references a(id), v text);
                 create unique index b_v on b(v);
                 create trigger b_ins after insert on b begin select 1; end;
                 insert into a(name) values ('p'), ('q'), ('r');", 10)
        .await
        .unwrap();
        let d = dialect(DbKind::Sqlite);
        let cols = rows(&e, &d.columns("main", "a")).await.unwrap();
        assert_eq!(cols.len(), 2);
        assert!(truthy(&cols[0][4]) && !truthy(&cols[1][2]));
        assert_eq!(text(&cols[1][3]), "'x'");
        let idx = rows(&e, &d.indexes("main", "b")).await.unwrap();
        assert!(idx.iter().any(|r| text(&r[0]) == "b_v" && truthy(&r[2]) && text(&r[1]) == "v"));
        let fks = foreign_keys(&e, "main", None).await.unwrap();
        assert_eq!((fks.len(), fks[0].table.as_str(), fks[0].ref_table.as_str(), fks[0].columns[0].as_str()), (1, "b", "a", "a_id"));
        let trg = rows(&e, &d.triggers("main", "b")).await.unwrap();
        assert_eq!(text(&trg[0][0]), "b_ins");
        let ddl = rows(&e, &d.ddl("main", "b", "table", None).unwrap()[0].0).await.unwrap();
        assert!(text(&ddl[0][0]).starts_with("CREATE TABLE b") && ddl.len() == 3);
        let (stmt, _) = d.explain("select * from b where v = 'x';");
        let plan = rows(&e, &stmt).await.unwrap();
        assert!(text(&plan[0][3]).contains("b_v"));
        let page = run(&e, &d.page(None, "a", "name <> 'q'", "id desc", 1, 1), 10).await.unwrap();
        assert_eq!(page[0].rows[0][1], Value::String("p".into()));
        let objs: Vec<_> = d.objects("main").iter().map(|s| s.to_string()).collect();
        assert_eq!(rows(&e, &objs[0]).await.unwrap().len(), 2);
    }
}
