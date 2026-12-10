//! Engine-specific SQL for the database explorer, DDL, explain and table paging.
//!
//! Commands never build engine SQL themselves: they ask `dialect(kind)` for the statements and run them through
//! the connection's ordinary query path. A new engine adds one `Dialect` impl; every query returns columns in the
//! positional shape documented on each method.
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
    /// (statement, format): "json" / "xml" → rows whose first column, joined by newlines, is the plan document;
    /// "rows" → SQLite's (id, parent, notused, detail).
    fn explain(&self, sql: &str) -> (String, &'static str);
    /// Statement that must run after `explain` even when it failed (SQL Server switches SHOWPLAN off again).
    fn explain_cleanup(&self) -> Option<&'static str> {
        None
    }

    /// False when the engine has no transactions (ClickHouse): manual mode and row edits are refused.
    fn transactions(&self) -> bool {
        true
    }
    /// Opens a transaction in manual mode before the first statement; `None` when the server opens it itself.
    fn begin(&self) -> Option<&'static str> {
        Some("BEGIN")
    }
    /// Session setting that switches auto-commit off (manual) or on.
    fn tx_mode(&self, _manual: bool) -> Option<&'static str> {
        None
    }
    fn end_tx(&self, commit: bool) -> &'static str {
        if commit { "COMMIT" } else { "ROLLBACK" }
    }
    /// Why a read-only session must refuse this SQL, or `None`. The server enforces read-only where it can
    /// (PostgreSQL, MySQL, SQLite, ClickHouse); this closes the doors around it.
    fn read_only_violation(&self, sql: &str) -> Option<String> {
        lifts_read_only(sql).then(|| "statements that switch the session to read-write are refused".to_string())
    }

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
        DbKind::Mssql => &Ms,
        DbKind::Clickhouse => &Ch,
    }
}

/// Strips one trailing `;` so a statement can be wrapped (EXPLAIN …).
pub fn strip_semicolon(sql: &str) -> &str {
    sql.trim().trim_end_matches(';').trim_end()
}

pub struct Pg;
pub struct My;
pub struct Lite;
pub struct Ms;
pub struct Ch;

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
    fn begin(&self) -> Option<&'static str> {
        None
    }
    fn tx_mode(&self, manual: bool) -> Option<&'static str> {
        Some(if manual { "SET autocommit = 0" } else { "SET autocommit = 1" })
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

/// `stuff((select <sep> + x … for xml path('')), 1, len(sep), '')`: string aggregation that also runs on SQL Server
/// 2016 and older (STRING_AGG needs 2017).
fn ms_agg(sep: &str, select: &str) -> String {
    format!("stuff(({select} for xml path(''), type).value('.', 'nvarchar(max)'), 1, {}, '')", sep.len())
}

/// Declared type of `c` (sys.columns) joined to `t` (sys.types), e.g. nvarchar(120), decimal(10,2), varchar(max).
const MS_TYPE: &str = "case when t.name in ('varchar', 'char', 'varbinary', 'binary') then t.name + '(' + case when c.max_length = -1 then 'max' else cast(c.max_length as varchar(10)) end + ')'
      when t.name in ('nvarchar', 'nchar') then t.name + '(' + case when c.max_length = -1 then 'max' else cast(c.max_length / 2 as varchar(10)) end + ')'
      when t.name in ('decimal', 'numeric') then t.name + '(' + cast(c.precision as varchar(10)) + ',' + cast(c.scale as varchar(10)) + ')'
      when t.name in ('datetime2', 'time', 'datetimeoffset') then t.name + '(' + cast(c.scale as varchar(10)) + ')'
      else t.name end";

impl Ms {
    /// `object_id(N'[schema].[name]')`
    fn obj(&self, schema: &str, name: &str) -> String {
        format!("object_id({})", self.lit(&self.qualified(schema, name)))
    }
    fn key_cols(&self, index: &str, desc: bool) -> String {
        ms_agg(
            ", ",
            &format!(
                "select ', ' + {}{} from sys.index_columns ic where ic.object_id = {index}.object_id and ic.index_id = {index}.index_id and ic.key_ordinal > 0 order by ic.key_ordinal",
                if desc { "quotename(col_name(ic.object_id, ic.column_id))" } else { "col_name(ic.object_id, ic.column_id)" },
                if desc { " + case when ic.is_descending_key = 1 then ' DESC' else '' end" } else { "" }
            ),
        )
    }
    fn fk_cols(&self, fk: &str, side: &str, quoted: bool) -> String {
        let col = format!("col_name(k.{side}_object_id, k.{side}_column_id)");
        ms_agg(", ", &format!("select ', ' + {} from sys.foreign_key_columns k where k.constraint_object_id = {fk}.object_id order by k.constraint_column_id", if quoted { format!("quotename({col})") } else { col }))
    }
}

impl Dialect for Ms {
    fn kind(&self) -> DbKind {
        DbKind::Mssql
    }
    fn databases(&self) -> Option<&'static str> {
        Some("select name from sys.databases where has_dbaccess(name) = 1 and name not in ('tempdb', 'model', 'msdb') order by name")
    }
    fn objects(&self, schema: &str) -> Vec<String> {
        vec![format!(
            "select o.name,
                    case o.type when 'U' then 'table' when 'V' then 'view' when 'SO' then 'sequence' when 'P' then 'procedure' else 'function' end,
                    case o.type when 'FN' then 'scalar' when 'IF' then 'inline table' when 'TF' then 'table' else '' end,
                    cast(o.object_id as varchar(20))
             from sys.objects o where o.schema_id = schema_id({}) and o.type in ('U', 'V', 'P', 'FN', 'IF', 'TF', 'SO') and o.is_ms_shipped = 0
             order by o.name",
            self.lit(schema)
        )]
    }
    fn columns(&self, schema: &str, table: &str) -> String {
        format!(
            "select c.name, {MS_TYPE} + case when c.is_identity = 1 then ' identity' else '' end, c.is_nullable, object_definition(c.default_object_id),
                    cast(case when exists(select 1 from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
                                          where i.object_id = c.object_id and i.is_primary_key = 1 and ic.column_id = c.column_id) then 1 else 0 end as bit)
             from sys.columns c join sys.types t on t.user_type_id = c.user_type_id
             where c.object_id = {} order by c.column_id",
            self.obj(schema, table)
        )
    }
    fn indexes(&self, schema: &str, table: &str) -> String {
        format!(
            "select i.name, {}, i.is_unique, i.is_primary_key, lower(i.type_desc)
             from sys.indexes i where i.object_id = {} and i.type > 0
             order by i.is_primary_key desc, i.name",
            self.key_cols("i", false),
            self.obj(schema, table)
        )
    }
    fn foreign_keys(&self, schema: &str, table: Option<&str>) -> String {
        format!(
            "select fk.name, object_name(fk.parent_object_id), {}, object_schema_name(fk.referenced_object_id), object_name(fk.referenced_object_id), {}
             from sys.foreign_keys fk where fk.schema_id = schema_id({}){}
             order by object_name(fk.parent_object_id), fk.name",
            self.fk_cols("fk", "parent", false),
            self.fk_cols("fk", "referenced", false),
            self.lit(schema),
            table.map(|t| format!(" and fk.parent_object_id = {}", self.obj(schema, t))).unwrap_or_default()
        )
    }
    fn triggers(&self, schema: &str, table: &str) -> String {
        format!(
            "select t.name, case when t.is_instead_of_trigger = 1 then 'INSTEAD OF' else 'AFTER' end, {}, object_definition(t.object_id)
             from sys.triggers t where t.parent_id = {} order by t.name",
            ms_agg(" OR ", "select ' OR ' + e.type_desc from sys.trigger_events e where e.object_id = t.object_id order by e.type"),
            self.obj(schema, table)
        )
    }
    fn ddl(&self, schema: &str, name: &str, kind: &str, ident: Option<&str>) -> AppResult<DdlPlan> {
        let obj = self.obj(schema, name);
        let qual = self.lit(&self.qualified(schema, name));
        Ok(match kind {
            "table" => {
                let lines = format!(
                    "select ',' + char(10) + x.line from (
                        select 0 as k, c.column_id as o, '    ' + quotename(c.name) + ' ' +
                               case when cc.definition is not null then 'AS ' + cc.definition
                                    else {MS_TYPE}
                                         + isnull(' IDENTITY(' + cast(idc.seed_value as varchar(40)) + ',' + cast(idc.increment_value as varchar(40)) + ')', '')
                                         + case when c.is_nullable = 1 then ' NULL' else ' NOT NULL' end
                                         + isnull(' CONSTRAINT ' + quotename(dc.name) + ' DEFAULT ' + dc.definition, '') end collate database_default as line
                        from sys.columns c join sys.types t on t.user_type_id = c.user_type_id
                        left join sys.computed_columns cc on cc.object_id = c.object_id and cc.column_id = c.column_id
                        left join sys.identity_columns idc on idc.object_id = c.object_id and idc.column_id = c.column_id
                        left join sys.default_constraints dc on dc.object_id = c.default_object_id
                        where c.object_id = {obj}
                        union all
                        select 1, 0, ('    CONSTRAINT ' + quotename(kc.name) + case kc.type when 'PK' then ' PRIMARY KEY ' else ' UNIQUE ' end + i.type_desc collate database_default + ' (' + {} + ')') collate database_default
                        from sys.key_constraints kc join sys.indexes i on i.object_id = kc.parent_object_id and i.index_id = kc.unique_index_id
                        where kc.parent_object_id = {obj}
                        union all
                        select 2, 0, ('    CONSTRAINT ' + quotename(fk.name) + ' FOREIGN KEY (' + {} + ') REFERENCES '
                                     + quotename(object_schema_name(fk.referenced_object_id)) + '.' + quotename(object_name(fk.referenced_object_id)) + ' (' + {} + ')'
                                     + case when fk.delete_referential_action > 0 then ' ON DELETE ' + replace(fk.delete_referential_action_desc, '_', ' ') else '' end
                                     + case when fk.update_referential_action > 0 then ' ON UPDATE ' + replace(fk.update_referential_action_desc, '_', ' ') else '' end) collate database_default
                        from sys.foreign_keys fk where fk.parent_object_id = {obj}
                        union all
                        select 3, 0, ('    CONSTRAINT ' + quotename(ck.name) + ' CHECK ' + ck.definition) collate database_default from sys.check_constraints ck where ck.parent_object_id = {obj}
                     ) x order by x.k, x.o, x.line",
                    self.key_cols("i", true),
                    self.fk_cols("fk", "parent", true),
                    self.fk_cols("fk", "referenced", true),
                );
                vec![
                    (
                        format!("select 'CREATE TABLE ' + quotename(schema_name(o.schema_id)) + '.' + quotename(o.name) + ' (' + char(10) + {} + char(10) + ');' from sys.objects o where o.object_id = {obj}", ms_agg(",\n", &lines)),
                        0,
                    ),
                    (
                        format!(
                            "select 'CREATE ' + case when i.is_unique = 1 then 'UNIQUE ' else '' end + i.type_desc collate database_default + ' INDEX ' + quotename(i.name) + ' ON ' + {qual} + ' (' + {} + ')'
                                    + isnull(' INCLUDE (' + {} + ')', '') + isnull(' WHERE ' + i.filter_definition, '') + ';'
                             from sys.indexes i where i.object_id = {obj} and i.type in (1, 2) and i.is_primary_key = 0 and i.is_unique_constraint = 0 order by i.name",
                            self.key_cols("i", true),
                            ms_agg(", ", "select ', ' + quotename(col_name(ic.object_id, ic.column_id)) from sys.index_columns ic where ic.object_id = i.object_id and ic.index_id = i.index_id and ic.is_included_column = 1 order by ic.index_column_id"),
                        ),
                        0,
                    ),
                    (format!("select object_definition(t.object_id) from sys.triggers t where t.parent_id = {obj} order by t.name"), 0),
                ]
            }
            "view" | "function" | "procedure" => {
                let id = match ident.filter(|i| !i.is_empty()) {
                    Some(i) if i.chars().all(|c| c.is_ascii_digit()) => i.to_string(),
                    Some(_) => return Err(AppError::msg("object id must be a number")),
                    None => obj,
                };
                vec![(format!("select object_definition({id})"), 0)]
            }
            "sequence" => vec![(
                format!(
                    "select 'CREATE SEQUENCE ' + {qual} + ' AS ' + type_name(s.user_type_id) + ' START WITH ' + cast(s.start_value as varchar(40))
                            + ' INCREMENT BY ' + cast(s.increment as varchar(40)) + ' MINVALUE ' + cast(s.minimum_value as varchar(40))
                            + ' MAXVALUE ' + cast(s.maximum_value as varchar(40)) + case when s.is_cycling = 1 then ' CYCLE' else ' NO CYCLE' end + ';'
                     from sys.sequences s where s.object_id = {obj}"
                ),
                0,
            )],
            other => return Err(AppError::msg(format!("no DDL for {other}"))),
        })
    }
    /// SHOWPLAN_XML must be alone in its batch: the driver runs each `GO`-separated part as its own batch.
    fn explain(&self, sql: &str) -> (String, &'static str) {
        (format!("SET SHOWPLAN_XML ON\nGO\n{}\nGO\nSET SHOWPLAN_XML OFF", strip_semicolon(sql)), "xml")
    }
    fn explain_cleanup(&self) -> Option<&'static str> {
        Some("SET SHOWPLAN_XML OFF")
    }
    /// SQL Server needs ORDER BY for OFFSET … FETCH; `(SELECT NULL)` keeps the server's order when none is given.
    fn page(&self, schema: Option<&str>, table: &str, filter: &str, order: &str, limit: u64, offset: u64) -> String {
        let order = if order.trim().is_empty() { " ORDER BY (SELECT NULL)\n".to_string() } else { order_clause(order) };
        format!("SELECT * FROM {}{}{order} OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY", self.from(schema, table), where_clause(filter))
    }
    fn count(&self, schema: Option<&str>, table: &str, filter: &str) -> String {
        format!("SELECT count_big(*) FROM {}{}", self.from(schema, table), where_clause(filter))
    }
    fn begin(&self) -> Option<&'static str> {
        None
    }
    fn tx_mode(&self, manual: bool) -> Option<&'static str> {
        Some(if manual { "SET IMPLICIT_TRANSACTIONS ON" } else { "SET IMPLICIT_TRANSACTIONS OFF" })
    }
    /// With implicit transactions a statement that touches no table (SELECT 1) opens none, so COMMIT is guarded.
    fn end_tx(&self, commit: bool) -> &'static str {
        if commit { "IF @@TRANCOUNT > 0 COMMIT TRANSACTION" } else { "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION" }
    }
    /// SQL Server has no read-only session switch (ApplicationIntent=ReadOnly only routes to a readable
    /// secondary of an availability group), so a read-only connection refuses anything that can write.
    fn read_only_violation(&self, sql: &str) -> Option<String> {
        if let Some(w) = mssql_write_word(sql) {
            return Some(format!("SQL Server has no read-only session, so statements containing {} are refused", w.to_uppercase()));
        }
        Dialect::read_only_violation(&Pg, sql)
    }
}

/// The first word in T-SQL (outside strings, quoted names and comments) that can change data, schema, or
/// permissions, or run code that could. Deliberately broad: a false positive only means a refused statement.
pub fn mssql_write_word(sql: &str) -> Option<String> {
    const WRITES: &[&str] = &[
        "insert", "update", "delete", "merge", "truncate", "create", "alter", "drop", "grant", "revoke", "deny", "exec", "execute", "into", "bulk", "dbcc", "backup", "restore", "kill",
        "shutdown", "reconfigure", "openrowset", "openquery", "opendatasource", "writetext", "updatetext", "sp_executesql",
    ];
    let b = sql.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\'' | b'"' | b'[' => {
                let close = if b[i] == b'[' { b']' } else { b[i] };
                i += 1;
                while i < b.len() {
                    if b[i] == close {
                        if b.get(i + 1) == Some(&close) {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i += 1;
            }
            c if c.is_ascii_alphabetic() || c == b'_' || c == b'@' || c == b'#' => {
                let end = (i..b.len()).find(|&j| !(b[j].is_ascii_alphanumeric() || matches!(b[j], b'_' | b'@' | b'#' | b'$'))).unwrap_or(b.len());
                let w = sql[i..end].to_ascii_lowercase();
                if WRITES.contains(&w.as_str()) {
                    return Some(w);
                }
                i = end;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    None
}

impl Dialect for Ch {
    fn kind(&self) -> DbKind {
        DbKind::Clickhouse
    }
    fn databases(&self) -> Option<&'static str> {
        Some("select name from system.databases where name not in ('system', 'INFORMATION_SCHEMA', 'information_schema') order by name")
    }
    fn objects(&self, schema: &str) -> Vec<String> {
        vec![format!(
            "select name, multiIf(engine = 'View', 'view', engine = 'MaterializedView', 'matview', 'table'), engine, ''
             from system.tables where database = {} and not is_temporary order by name",
            self.lit(schema)
        )]
    }
    fn columns(&self, schema: &str, table: &str) -> String {
        format!(
            "select name, type, startsWith(type, 'Nullable('), nullIf(default_expression, ''), is_in_primary_key
             from system.columns where database = {} and table = {} order by position",
            self.lit(schema),
            self.lit(table)
        )
    }
    /// The primary key (sparse, not unique) and the data-skipping indexes.
    fn indexes(&self, schema: &str, table: &str) -> String {
        let (s, t) = (self.lit(schema), self.lit(table));
        format!(
            "select 'PRIMARY KEY', primary_key, 0, 1, concat('ORDER BY ', sorting_key) from system.tables where database = {s} and name = {t} and primary_key != ''
             union all
             select name, expr, 0, 0, concat(type_full, ' GRANULARITY ', toString(granularity)) from system.data_skipping_indices where database = {s} and table = {t}"
        )
    }
    /// ClickHouse has no foreign keys.
    fn foreign_keys(&self, _schema: &str, _table: Option<&str>) -> String {
        "select '', '', '', '', '', '' where 0".into()
    }
    /// ClickHouse has no triggers (materialized views play that part and are listed as objects).
    fn triggers(&self, _schema: &str, _table: &str) -> String {
        "select '', '', '', '' where 0".into()
    }
    fn ddl(&self, schema: &str, name: &str, kind: &str, _ident: Option<&str>) -> AppResult<DdlPlan> {
        match kind {
            "table" | "view" | "matview" => Ok(vec![(format!("SHOW CREATE TABLE {}", self.qualified(schema, name)), 0)]),
            other => Err(AppError::msg(format!("no DDL for {other}"))),
        }
    }
    fn explain(&self, sql: &str) -> (String, &'static str) {
        (format!("EXPLAIN json = 1, indexes = 1, description = 1 {}", strip_semicolon(sql)), "json")
    }
    fn transactions(&self) -> bool {
        false
    }
    fn begin(&self) -> Option<&'static str> {
        None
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
    fn mssql_and_clickhouse_builders() {
        let ms = dialect(DbKind::Mssql);
        assert_eq!(ms.page(Some("dbo"), "orders", "", "", 50, 100), "SELECT * FROM [dbo].[orders] ORDER BY (SELECT NULL)\n OFFSET 100 ROWS FETCH NEXT 50 ROWS ONLY");
        assert_eq!(ms.page(Some("dbo"), "a]b", "x = 1", "id desc", 10, 0), "SELECT * FROM [dbo].[a]]b] WHERE (x = 1\n) ORDER BY id desc\n OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY");
        assert_eq!(ms.count(None, "t", ""), "SELECT count_big(*) FROM [t]");
        assert!(ms.columns("dbo", "o'k").contains("object_id(N'[dbo].[o''k]')"));
        let (plan, fmt) = ms.explain("select 1;");
        assert_eq!((plan.as_str(), fmt), ("SET SHOWPLAN_XML ON\nGO\nselect 1\nGO\nSET SHOWPLAN_XML OFF", "xml"));
        assert_eq!(ms.explain_cleanup(), Some("SET SHOWPLAN_XML OFF"));
        assert_eq!((ms.begin(), ms.tx_mode(true), ms.end_tx(true)), (None, Some("SET IMPLICIT_TRANSACTIONS ON"), "IF @@TRANCOUNT > 0 COMMIT TRANSACTION"));
        assert!(ms.ddl("dbo", "p", "procedure", Some("12; drop")).is_err());
        assert_eq!(ms.ddl("dbo", "p", "procedure", Some("1234")).unwrap()[0].0, "select object_definition(1234)");

        let ch = dialect(DbKind::Clickhouse);
        assert_eq!(ch.page(Some("shop"), "ev`ents", "kind = 'x'", "", 5, 10), "SELECT * FROM `shop`.`ev\\`ents` WHERE (kind = 'x'\n) LIMIT 5 OFFSET 10");
        assert!(ch.columns("sh'op", "t").contains("database = 'sh\\'op'"));
        assert_eq!(ch.ddl("shop", "events", "table", None).unwrap()[0], ("SHOW CREATE TABLE `shop`.`events`".to_string(), 0));
        assert!(ch.ddl("shop", "f", "function", None).is_err());
        assert_eq!(ch.explain("select 1").0, "EXPLAIN json = 1, indexes = 1, description = 1 select 1");
        assert!(!ch.transactions() && ms.transactions());
    }

    #[test]
    fn mssql_read_only_refuses_writes() {
        let ms = dialect(DbKind::Mssql);
        for ok in ["SELECT * FROM [update] WHERE note = 'insert into x' -- delete\n", "with x as (select 1 a) select * from x", "SET SHOWPLAN_XML ON", "select updated_at from t /* drop */"] {
            assert_eq!(ms.read_only_violation(ok), None, "{ok}");
        }
        for (bad, word) in [("with x as (select 1 a) delete from t", "delete"), ("select * into #t from t", "into"), ("EXEC sp_who", "exec"), ("TRUNCATE TABLE t", "truncate")] {
            assert_eq!(mssql_write_word(bad).as_deref(), Some(word), "{bad}");
            assert!(ms.read_only_violation(bad).unwrap().contains(&word.to_uppercase()));
        }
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
        for (kind, schema, table) in [(DbKind::Postgres, "public", "orders"), (DbKind::Mysql, "shop", "products"), (DbKind::Mssql, "dbo", "orders"), (DbKind::Clickhouse, "shop", "events")] {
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
