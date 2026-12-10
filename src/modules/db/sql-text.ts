import { formatDialect, postgresql, mysql, sqlite, transactsql, clickhouse } from "sql-formatter";
import type { SqlKind } from "../../lib/ipc";

export interface StatementRange {
  /** Offset of the first non-blank character. */
  from: number;
  /** Offset just past the statement text (before its `;`). */
  to: number;
  text: string;
}

const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9_]/.test(c);

/** Statement heads whose body is a BEGIN … END block (SQLite triggers, MySQL routines). */
function hasBlockBody(head: string): boolean {
  const words = head.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").trim().toLowerCase().split(/\s+/).slice(0, 6);
  return words[0] === "create" && words.some((w) => w === "trigger" || w === "procedure" || w === "function") && !head.includes("$");
}

/**
 * Splits a script into statements with their offsets, the same way the backend does: `;` inside quotes,
 * comments, PostgreSQL dollar-quoted bodies and BEGIN … END routine bodies does not end a statement.
 */
export function statementRanges(sql: string): StatementRange[] {
  const out: StatementRange[] = [];
  let start = 0;
  let depth = 0;
  const push = (end: number) => {
    const raw = sql.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text && !/^(\s|--[^\n]*(\n|$)|#[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*$/.test(text)) out.push({ from: start + lead, to: start + lead + text.length, text });
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/[A-Za-z]/.test(c) && !isWord(sql[i - 1])) {
      let j = i;
      while (j < sql.length && isWord(sql[j])) j++;
      const word = sql.slice(i, j).toLowerCase();
      if ((word === "begin" || word === "case" || word === "end") && hasBlockBody(sql.slice(start, i))) {
        if (word === "end") {
          const next = /^\s*([A-Za-z]*)/.exec(sql.slice(j))![1].toLowerCase();
          if (!["if", "loop", "while", "repeat"].includes(next)) depth = Math.max(0, depth - 1);
        } else depth++;
      }
      i = j;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < sql.length) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          break;
        }
        if (sql[i] === "\\" && c !== '"') i++;
        i++;
      }
    } else if ((c === "-" && sql[i + 1] === "-") || c === "#") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 1;
    } else if (c === "$") {
      const m = /^\$([A-Za-z0-9_]*)\$/.exec(sql.slice(i));
      if (m) {
        const close = sql.indexOf(m[0], i + m[0].length);
        if (close >= 0) i = close + m[0].length - 1;
      }
    } else if (c === ";" && depth === 0) {
      push(i);
      start = i + 1;
    }
    i++;
  }
  push(sql.length);
  return out;
}

/** The statement under the cursor; between statements, the one that ends before it (as DataGrip does). */
export function statementAt(sql: string, pos: number): StatementRange | null {
  const list = statementRanges(sql);
  let prev: StatementRange | null = null;
  for (const r of list) {
    if (pos >= r.from && pos <= r.to + 1) return r;
    if (r.to < pos) prev = r;
  }
  return prev ?? list[0] ?? null;
}

/** Reformats SQL with sql-formatter in the connection's dialect; keywords upper-case. */
export function formatSql(sql: string, kind: SqlKind): string {
  const dialect = { postgres: postgresql, mysql, sqlite, mssql: transactsql, clickhouse }[kind];
  return formatDialect(sql, { dialect, keywordCase: "upper", tabWidth: 2 });
}

/** Built-in functions offered by autocomplete next to the schema's own routines. */
export const BUILTIN_FUNCTIONS: Record<SqlKind, string[]> = {
  postgres: ["count", "sum", "avg", "min", "max", "coalesce", "nullif", "greatest", "least", "now", "current_date", "date_trunc", "extract", "to_char", "to_date", "age", "lower", "upper", "length", "substring", "trim", "replace", "concat", "concat_ws", "string_agg", "array_agg", "json_agg", "jsonb_build_object", "row_number", "rank", "dense_rank", "lag", "lead", "round", "abs", "random", "generate_series", "unnest"],
  mysql: ["count", "sum", "avg", "min", "max", "coalesce", "ifnull", "nullif", "if", "now", "curdate", "date_format", "datediff", "date_add", "lower", "upper", "length", "char_length", "substring", "trim", "replace", "concat", "concat_ws", "group_concat", "json_object", "json_extract", "row_number", "rank", "lag", "lead", "round", "abs", "rand"],
  mssql: ["count", "count_big", "sum", "avg", "min", "max", "coalesce", "isnull", "nullif", "iif", "choose", "getdate", "sysdatetime", "sysutcdatetime", "dateadd", "datediff", "datepart", "datename", "eomonth", "format", "convert", "cast", "try_convert", "try_cast", "lower", "upper", "len", "datalength", "substring", "trim", "ltrim", "rtrim", "replace", "concat", "concat_ws", "string_agg", "string_split", "charindex", "patindex", "json_value", "json_query", "openjson", "row_number", "rank", "dense_rank", "ntile", "lag", "lead", "round", "abs", "newid", "object_id", "object_name", "schema_name", "db_name"],
  clickhouse: ["count", "sum", "avg", "min", "max", "uniq", "uniqExact", "any", "anyLast", "argMin", "argMax", "groupArray", "groupUniqArray", "quantile", "quantiles", "median", "topK", "countIf", "sumIf", "avgIf", "if", "multiIf", "coalesce", "ifNull", "nullIf", "now", "today", "yesterday", "toDate", "toDateTime", "toStartOfDay", "toStartOfHour", "toStartOfMonth", "toYYYYMM", "formatDateTime", "dateDiff", "lower", "upper", "length", "substring", "trim", "replaceAll", "concat", "splitByChar", "arrayJoin", "arrayMap", "arrayFilter", "has", "JSONExtractString", "JSONExtractInt", "toString", "toUInt64", "toInt64", "toFloat64", "round", "abs", "rand", "row_number", "rank", "lagInFrame", "leadInFrame"],
  sqlite: ["count", "sum", "avg", "min", "max", "total", "coalesce", "ifnull", "nullif", "iif", "date", "time", "datetime", "julianday", "strftime", "lower", "upper", "length", "substr", "trim", "replace", "instr", "group_concat", "json_extract", "json_object", "row_number", "rank", "lag", "lead", "round", "abs", "random", "typeof"],
};
