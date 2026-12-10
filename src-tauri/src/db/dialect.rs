//! Engine-specific SQL for the database explorer, DDL, explain and table paging.
//!
//! Commands never build engine SQL themselves: they ask `dialect(kind)` for the statements and run them through
//! the connection's ordinary query path. A new engine (SQL Server, ClickHouse, Oracle…) adds one `Dialect` impl;
//! every query returns columns in the positional shape documented on each method.
use super::{literal, quote_ident, DbKind};
use crate::error::{AppError, AppResult};
use serde_json::Value;

/// Statements whose rows are concatenated to produce DDL: (sql, column index holding the text).
pub type DdlPlan = Vec<(String, usize)>;

pub trait Dialect: Sync {
    fn kind(&self) -> DbKind;

    fn q(&self, ident: &str) -> String {
        quote_ident(self.kind(), ident)
    }
    fn lit(&self, s: &str) -> String {
        literal(self.kind(), &Value::String(s.to_string()))
    }
    fn qualified(&self, schema: &str, name: &str) -> String {
        format!("{}.{}", self.q(schema), self.q(name))
    }

    /// Rows: (name). `None` when the engine has no database level (SQLite).
    fn databases(&self) -> Option<&'static str>;
    /// Rows: (name, kind, detail, ident). kind ∈ table | view | matview | function | procedure | sequence;
    /// `ident` is what `ddl` needs to find the object again (an oid for PostgreSQL routines).
    fn objects(&self, schema: &str) -> Vec<String>;
    /// Rows: (name, type, nullable, default, pk).
    fn columns(&self, schema: &str, table: &str) -> String;
    /// Rows: (name, columns, unique, primary, definition).
    fn indexes(&self, schema: &str, table: &str) -> String;
    /// Rows: (name, table, columns, ref_schema, ref_table, ref_columns). `table = None` lists the whole schema.
    fn foreign_keys(&self, schema: &str, table: Option<&str>) -> String;
    /// Rows: (name, timing, event, definition).
    fn triggers(&self, schema: &str, table: &str) -> String;
    fn ddl(&self, schema: &str, name: &str, kind: &str, ident: Option<&str>) -> AppResult<DdlPlan>;
    /// (statement, format): "json" → one row holding a JSON document, "rows" → SQLite's (id, parent, notused, detail).
    fn explain(&self, sql: &str) -> (String, &'static str);

    /// One page of a table. `filter` and `order` are raw SQL fragments typed by the user; the trailing newline
    /// keeps a `--` comment in them from swallowing the rest of the statement.
    fn page(&self, schema: Option<&str>, table: &str, filter: &str, order: &str, limit: u64, offset: u64) -> String {
        format!("SELECT * FROM {}{}{} LIMIT {limit} OFFSET {offset}", self.from(schema, table), where_clause(filter), order_clause(order))
    }
    fn count(&self, schema: Option<&str>, table: &str, filter: &str) -> String {
        format!("SELECT count(*) FROM {}{}", self.from(schema, table), where_clause(filter))
    }
    fn from(&self, schema: Option<&str>, table: &str) -> String {
        match schema.filter(|s| !s.is_empty()) {
            Some(s) => self.qualified(s, table),
            None => self.q(table),
        }
    }
}

fn where_clause(f: &str) -> String {
    if f.trim().is_empty() { String::new() } else { format!(" WHERE ({}\n)", f.trim()) }
}
fn order_clause(o: &str) -> String {
    if o.trim().is_empty() { String::new() } else { format!(" ORDER BY {}\n", o.trim()) }
}

pub fn dialect(kind: DbKind) -> &'static dyn Dialect {
    match kind {
        DbKind::Postgres => &Pg,
        DbKind::Mysql => &My,
        DbKind::Sqlite => &Lite,
    }
}

/// Strips one trailing `;` so a statement can be wrapped (EXPLAIN …).
pub fn strip_semicolon(sql: &str) -> &str {
    sql.trim().trim_end_matches(';').trim_end()
}

pub struct Pg;
pub struct My;
pub struct Lite;

impl Dialect for Pg {
    fn kind(&self) -> DbKind {
        DbKind::Postgres
    }
    fn databases(&self) -> Option<&'static str> {
        Some("select datname from pg_database where not datistemplate and datallowconn order by 1")
    }
    fn objects(&self, schema: &str) -> Vec<String> {
        let s = self.lit(schema);
        vec![
            format!(
                "select c.relname, case c.relkind when 'v' then 'view' when 'm' then 'matview' when 'S' then 'sequence' else 'table' end,
                        coalesce(obj_description(c.oid, 'pg_class'), ''), ''
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = {s} and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and not c.relispartition
                 order by 1"
            ),
            format!(
                "select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', case p.prokind when 'p' then 'procedure' else 'function' end,
                        coalesce(pg_get_function_result(p.oid), ''), p.oid::text
                 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 left join pg_depend d on d.objid = p.oid and d.deptype = 'e'
                 where n.nspname = {s} and p.prokind in ('f', 'p') and d.objid is null
                 order by 1"
            ),
        ]
    }
    fn columns(&self, schema: &str, table: &str) -> String {
        format!(
            "select a.attname, format_type(a.atttypid, a.atttypmod), not a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
                    coalesce(a.attnum = any(i.indkey::int2[]), false)
             from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
             left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
             left join pg_index i on i.indrelid = c.oid and i.indisprimary
             where n.nspname = {} and c.relname = {} and a.attnum > 0 and not a.attisdropped
             order by a.attnum",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn indexes(&self, schema: &str, table: &str) -> String {
        format!(
            "select ic.relname, array_to_string(array(select pg_get_indexdef(i.indexrelid, k + 1, true) from generate_subscripts(i.indkey, 1) k order by k), ', '),
                    i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid)
             from pg_index i join pg_class ic on ic.oid = i.indexrelid join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = {} and c.relname = {}
             order by i.indisprimary desc, ic.relname",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn foreign_keys(&self, schema: &str, table: Option<&str>) -> String {
        let cols = |key: &str, rel: &str| format!("array_to_string(array(select a.attname from unnest(con.{key}) with ordinality k(n, o) join pg_attribute a on a.attrelid = con.{rel} and a.attnum = k.n order by k.o), ', ')");
        format!(
            "select con.conname, c.relname, {}, rn.nspname, rc.relname, {}
             from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
             join pg_class rc on rc.oid = con.confrelid join pg_namespace rn on rn.oid = rc.relnamespace
             where con.contype = 'f' and n.nspname = {}{}
             order by c.relname, con.conname",
            cols("conkey", "conrelid"),
            cols("confkey", "confrelid"),
            self.lit(schema),
            table.map(|t| format!(" and c.relname = {}", self.lit(t))).unwrap_or_default()
        )
    }
    fn triggers(&self, schema: &str, table: &str) -> String {
        format!(
            "select t.tgname,
                    case when t.tgtype & 2 <> 0 then 'BEFORE' when t.tgtype & 64 <> 0 then 'INSTEAD OF' else 'AFTER' end,
                    concat_ws(' OR ', case when t.tgtype & 4 <> 0 then 'INSERT' end, case when t.tgtype & 16 <> 0 then 'UPDATE' end,
                              case when t.tgtype & 8 <> 0 then 'DELETE' end, case when t.tgtype & 32 <> 0 then 'TRUNCATE' end),
                    pg_get_triggerdef(t.oid, true)
             from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
             where not t.tgisinternal and n.nspname = {} and c.relname = {}
             order by t.tgname",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn ddl(&self, schema: &str, name: &str, kind: &str, ident: Option<&str>) -> AppResult<DdlPlan> {
        let (s, n) = (self.lit(schema), self.lit(name));
        let rel = format!("(select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = {s} and c.relname = {n})");
        Ok(match kind {
            "table" => vec![
                (
                    format!(
                        "select 'CREATE TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) || E' (\\n' || array_to_string(
                            array(select '    ' || quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod)
                                         || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') || case when a.attnotnull then ' NOT NULL' else '' end
                                  from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                                  where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped order by a.attnum)
                            || array(select '    CONSTRAINT ' || quote_ident(con.conname) || ' ' || pg_get_constraintdef(con.oid, true)
                                     from pg_constraint con where con.conrelid = c.oid and con.contype in ('p', 'u', 'f', 'c', 'x')
                                     order by con.contype = 'p' desc, con.contype = 'f', con.conname),
                            E',\\n') || E'\\n);'
                         from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = {rel}"
                    ),
                    0,
                ),
                (format!("select pg_get_indexdef(i.indexrelid) || ';' from pg_index i where i.indrelid = {rel} and not exists (select 1 from pg_constraint x where x.conindid = i.indexrelid) order by 1"), 0),
                (format!("select pg_get_triggerdef(t.oid, true) || ';' from pg_trigger t where t.tgrelid = {rel} and not t.tgisinternal order by t.tgname"), 0),
                (format!("select 'COMMENT ON TABLE ' || {} || ' IS ' || quote_literal(d) || ';' from obj_description({rel}, 'pg_class') d where d is not null", self.lit(&self.qualified(schema, name))), 0),
            ],
            "view" => vec![(format!("select 'CREATE OR REPLACE VIEW ' || {} || E' AS\\n' || pg_get_viewdef({rel}, true)", self.lit(&self.qualified(schema, name))), 0)],
            "matview" => vec![(format!("select 'CREATE MATERIALIZED VIEW ' || {} || E' AS\\n' || pg_get_viewdef({rel}, true)", self.lit(&self.qualified(schema, name))), 0)],
            "function" | "procedure" => {
                let oid = ident.filter(|i| !i.is_empty() && i.chars().all(|c| c.is_ascii_digit())).ok_or_else(|| AppError::msg("routine oid missing"))?;
                vec![(format!("select pg_get_functiondef({oid}) || ';'"), 0)]
            }
            "sequence" => vec![(
                format!(
                    "select format('CREATE SEQUENCE %s.%s AS %s INCREMENT BY %s MINVALUE %s MAXVALUE %s START WITH %s CACHE %s%s;',
                                   quote_ident(schemaname), quote_ident(sequencename), data_type, increment_by, min_value, max_value, start_value, cache_size,
                                   case when cycle then ' CYCLE' else '' end)
                     from pg_sequences where schemaname = {s} and sequencename = {n}"
                ),
                0,
            )],
            other => return Err(AppError::msg(format!("no DDL for {other}"))),
        })
    }
    fn explain(&self, sql: &str) -> (String, &'static str) {
        (format!("EXPLAIN (FORMAT JSON) {}", strip_semicolon(sql)), "json")
    }
}

impl Dialect for My {
    fn kind(&self) -> DbKind {
        DbKind::Mysql
    }
    fn databases(&self) -> Option<&'static str> {
        Some("select schema_name from information_schema.schemata where schema_name not in ('mysql','information_schema','performance_schema','sys') order by 1")
    }
    fn objects(&self, schema: &str) -> Vec<String> {
        let s = self.lit(schema);
        // Separate statements: a UNION across information_schema views can fail on mixed collations.
        vec![
            format!("select table_name, if(table_type = 'VIEW', 'view', 'table'), coalesce(table_comment, ''), '' from information_schema.tables where table_schema = {s} order by 1"),
            format!("select routine_name, lower(routine_type), coalesce(dtd_identifier, ''), '' from information_schema.routines where routine_schema = {s} order by 1"),
        ]
    }
    fn columns(&self, schema: &str, table: &str) -> String {
        format!(
            "select column_name, column_type, is_nullable = 'YES', column_default, column_key = 'PRI' from information_schema.columns
             where table_schema = {} and table_name = {} order by ordinal_position",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn indexes(&self, schema: &str, table: &str) -> String {
        format!(
            "select index_name, group_concat(column_name order by seq_in_index separator ', '), max(non_unique) = 0, index_name = 'PRIMARY', ''
             from information_schema.statistics where table_schema = {} and table_name = {}
             group by index_name order by index_name = 'PRIMARY' desc, index_name",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn foreign_keys(&self, schema: &str, table: Option<&str>) -> String {
        format!(
            "select constraint_name, table_name, group_concat(column_name order by ordinal_position separator ', '), referenced_table_schema, referenced_table_name,
                    group_concat(referenced_column_name order by ordinal_position separator ', ')
             from information_schema.key_column_usage
             where table_schema = {} and referenced_table_name is not null{}
             group by constraint_name, table_name, referenced_table_schema, referenced_table_name order by table_name, constraint_name",
            self.lit(schema),
            table.map(|t| format!(" and table_name = {}", self.lit(t))).unwrap_or_default()
        )
    }
    fn triggers(&self, schema: &str, table: &str) -> String {
        format!(
            "select trigger_name, action_timing, event_manipulation, action_statement from information_schema.triggers
             where event_object_schema = {} and event_object_table = {} order by trigger_name",
            self.lit(schema),
            self.lit(table)
        )
    }
    fn ddl(&self, schema: &str, name: &str, kind: &str, _ident: Option<&str>) -> AppResult<DdlPlan> {
        let q = self.qualified(schema, name);
        Ok(match kind {
            "table" => vec![(format!("SHOW CREATE TABLE {q}"), 1)],
            "view" => vec![(format!("SHOW CREATE VIEW {q}"), 1)],
            "procedure" => vec![(format!("SHOW CREATE PROCEDURE {q}"), 2)],
            "function" => vec![(format!("SHOW CREATE FUNCTION {q}"), 2)],
            other => return Err(AppError::msg(format!("no DDL for {other}"))),
        })
    }
    fn explain(&self, sql: &str) -> (String, &'static str) {
        (format!("EXPLAIN FORMAT=JSON {}", strip_semicolon(sql)), "json")
    }
}

impl Dialect for Lite {
    fn kind(&self) -> DbKind {
        DbKind::Sqlite
    }
    fn databases(&self) -> Option<&'static str> {
        None
    }
    fn objects(&self, schema: &str) -> Vec<String> {
        vec![format!("select name, type, '', '' from {}.sqlite_master where type in ('table', 'view') and name not like 'sqlite_%' order by name", self.q(schema))]
    }
    fn columns(&self, schema: &str, table: &str) -> String {
        format!("select name, type, \"notnull\" = 0, dflt_value, pk > 0 from pragma_table_info({}, {}) order by cid", self.lit(table), self.lit(schema))
    }
    fn indexes(&self, schema: &str, table: &str) -> String {
        format!(
            "select il.name, (select group_concat(ii.name, ', ') from pragma_index_info(il.name, {s}) ii), il.\"unique\", il.origin = 'pk', coalesce(m.sql, '')
             from pragma_index_list({t}, {s}) il left join {qs}.sqlite_master m on m.type = 'index' and m.name = il.name order by il.origin = 'pk' desc, il.name",
            s = self.lit(schema),
            t = self.lit(table),
            qs = self.q(schema)
        )
    }
    fn foreign_keys(&self, schema: &str, table: Option<&str>) -> String {
        format!(
            "select 'fk_' || m.name || '_' || f.id, m.name, group_concat(f.\"from\", ', '), {s}, f.\"table\", group_concat(coalesce(f.\"to\", ''), ', ')
             from {qs}.sqlite_master m join pragma_foreign_key_list(m.name, {s}) f
             where m.type = 'table'{t} group by m.name, f.id order by m.name, f.id",
            s = self.lit(schema),
            qs = self.q(schema),
            t = table.map(|t| format!(" and m.name = {}", self.lit(t))).unwrap_or_default()
        )
    }
    fn triggers(&self, schema: &str, table: &str) -> String {
        format!("select name, '', '', sql from {}.sqlite_master where type = 'trigger' and tbl_name = {} order by name", self.q(schema), self.lit(table))
    }
    fn ddl(&self, schema: &str, name: &str, kind: &str, _ident: Option<&str>) -> AppResult<DdlPlan> {
        if !matches!(kind, "table" | "view") {
            return Err(AppError::msg(format!("no DDL for {kind}")));
        }
        let n = self.lit(name);
        Ok(vec![(
            format!(
                "select sql || ';' from {}.sqlite_master where sql is not null and (name = {n} or (tbl_name = {n} and type in ('index', 'trigger')))
                 order by type in ('table', 'view') desc, type, name",
                self.q(schema)
            ),
            0,
        )])
    }
    fn explain(&self, sql: &str) -> (String, &'static str) {
        (format!("EXPLAIN QUERY PLAN {}", strip_semicolon(sql)), "rows")
    }
}

/// Statements a read-only session must refuse, because they would switch the session (or the next
/// transaction) back to read-write. The server enforces read-only; this closes the doors around it.
pub fn lifts_read_only(sql: &str) -> bool {
    let s = sql.to_ascii_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    ["read write", "default_transaction_read_only", "transaction_read_only", "tx_read_only", "reset all", "discard all", "set session characteristics", "set session authorization", "set role"]
        .iter()
        .any(|p| s.contains(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paging_wraps_user_fragments() {
        let d = dialect(DbKind::Postgres);
        assert_eq!(d.page(Some("public"), "orders", "status = 'paid' -- x", "id desc", 100, 200), "SELECT * FROM \"public\".\"orders\" WHERE (status = 'paid' -- x\n) ORDER BY id desc\n LIMIT 100 OFFSET 200");
        assert_eq!(dialect(DbKind::Mysql).count(Some("shop"), "t", " "), "SELECT count(*) FROM `shop`.`t`");
        assert_eq!(dialect(DbKind::Sqlite).page(None, "notes", "", "", 10, 0), "SELECT * FROM \"notes\" LIMIT 10 OFFSET 0");
    }

    #[test]
    fn explain_and_literals() {
        assert_eq!(dialect(DbKind::Postgres).explain("select 1;\n").0, "EXPLAIN (FORMAT JSON) select 1");
        assert_eq!(dialect(DbKind::Sqlite).explain("select 1").1, "rows");
        assert!(dialect(DbKind::Mysql).columns("a'b", "t").contains("'a''b'"));
        assert!(dialect(DbKind::Postgres).ddl("s", "f", "function", Some("1; drop")).is_err());
    }

    #[test]
    fn read_only_escape_hatches_are_detected() {
        assert!(lifts_read_only("SET default_transaction_read_only = off"));
        assert!(lifts_read_only("begin  READ\n WRITE"));
        assert!(lifts_read_only("SET SESSION TRANSACTION READ WRITE"));
        assert!(lifts_read_only("RESET ALL"));
        assert!(!lifts_read_only("select * from orders where note = 'read'"));
    }
}

#[cfg(test)]
mod print_sql {
    use super::*;
    /// `cargo test --offline print_dialect_sql -- --ignored --nocapture` prints every statement for a manual run
    /// against the test containers.
    #[test]
    #[ignore]
    fn print_dialect_sql() {
        for (kind, schema, table) in [(DbKind::Postgres, "public", "orders"), (DbKind::Mysql, "shop", "products")] {
            let d = dialect(kind);
            let mut all = d.objects(schema);
            all.extend([d.columns(schema, table), d.indexes(schema, table), d.foreign_keys(schema, None), d.triggers(schema, table)]);
            all.extend(d.ddl(schema, table, "table", None).unwrap().into_iter().map(|x| x.0));
            all.push(d.explain(&format!("select * from {table}")).0);
            all.push(d.page(Some(schema), table, "id > 1", "id", 2, 1));
            println!("=== {kind:?}");
            for s in all {
                println!("{s};");
            }
        }
    }
}
