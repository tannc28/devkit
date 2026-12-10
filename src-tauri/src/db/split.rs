/// Splits a SQL script into statements on `;`, ignoring semicolons inside quotes,
/// identifiers, comments and PostgreSQL dollar-quoted bodies. Empty statements are dropped.
pub fn split_statements(sql: &str) -> Vec<String> {
    let b = sql.as_bytes();
    let mut out = vec![];
    let mut start = 0;
    let mut i = 0;
    // BEGIN … END bodies of SQLite triggers and MySQL routines hold `;` that do not end the statement.
    let mut depth = 0i32;
    while i < b.len() {
        match b[i] {
            c if c.is_ascii_alphabetic() && (i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')) => {
                let end = (i..b.len()).find(|&j| !(b[j].is_ascii_alphanumeric() || b[j] == b'_')).unwrap_or(b.len());
                let word = sql[i..end].to_ascii_lowercase();
                if matches!(word.as_str(), "begin" | "case" | "end") && has_block_body(&sql[start..i]) {
                    if word == "end" {
                        let next = sql[end..].trim_start().split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("").to_ascii_lowercase();
                        if !matches!(next.as_str(), "if" | "loop" | "while" | "repeat") {
                            depth = (depth - 1).max(0);
                        }
                    } else {
                        depth += 1;
                    }
                }
                i = end;
                continue;
            }
            b';' if depth > 0 => {}
            b'\'' | b'"' | b'`' => {
                let q = b[i];
                i += 1;
                while i < b.len() {
                    if b[i] == q {
                        if i + 1 < b.len() && b[i + 1] == q {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    if b[i] == b'\\' && q != b'"' {
                        i += 1;
                    }
                    i += 1;
                }
            }
            // [bracketed names] of SQL Server and SQLite
            b'[' => {
                while i < b.len() && b[i] != b']' {
                    i += 1;
                }
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'#' => {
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
            b'$' => {
                // $tag$ ... $tag$
                let rest = &sql[i..];
                if let Some(end) = rest[1..].find('$') {
                    let tag = &rest[..end + 2];
                    if tag[1..tag.len() - 1].chars().all(|c| c.is_alphanumeric() || c == '_') {
                        if let Some(close) = rest[tag.len()..].find(tag) {
                            i += tag.len() + close + tag.len() - 1;
                        }
                    }
                }
            }
            b';' => {
                let s = sql[start..i].trim();
                if !is_blank(s) {
                    out.push(s.to_string());
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let s = sql[start.min(sql.len())..].trim();
    if !is_blank(s) {
        out.push(s.to_string());
    }
    out
}

/// Statement heads whose body is a BEGIN … END block (`CREATE [TEMP] TRIGGER`, MySQL `CREATE PROCEDURE/FUNCTION`).
fn has_block_body(head: &str) -> bool {
    let h = strip_leading_comments(head).to_ascii_lowercase();
    let words: Vec<&str> = h.split_whitespace().take(6).collect();
    words.first() == Some(&"create") && words.iter().any(|w| matches!(*w, "trigger" | "procedure" | "function")) && !h.contains('$')
}

/// True when the text holds only whitespace and comments.
fn is_blank(s: &str) -> bool {
    let mut rest = s.trim();
    loop {
        if rest.is_empty() {
            return true;
        }
        if rest.starts_with("--") || rest.starts_with('#') {
            rest = rest.find('\n').map(|p| rest[p..].trim()).unwrap_or("");
        } else if rest.starts_with("/*") {
            rest = rest.find("*/").map(|p| rest[p + 2..].trim()).unwrap_or("");
        } else {
            return false;
        }
    }
}

/// Does this statement return rows? Used to pick a code path, not for security.
pub fn returns_rows(stmt: &str) -> bool {
    let s = strip_leading_comments(stmt).to_ascii_lowercase();
    ["select", "with", "show", "explain", "values", "table", "describe", "desc ", "pragma", "returning"].iter().any(|k| s.starts_with(k)) || s.contains(" returning ")
}

pub fn strip_leading_comments(s: &str) -> &str {
    let mut rest = s.trim_start();
    loop {
        if rest.starts_with("--") || rest.starts_with('#') {
            rest = rest.find('\n').map(|p| rest[p..].trim_start()).unwrap_or("");
        } else if rest.starts_with("/*") {
            rest = rest.find("*/").map(|p| rest[p + 2..].trim_start()).unwrap_or("");
        } else {
            return rest;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn splits_respecting_quotes_and_comments() {
        let s = "select 'a;b' as x; -- c;d\nselect \"we;ird\" from t /* ; */;\n\n-- only a comment;\ncreate function f() returns int as $$ begin return 1; end $$ language plpgsql";
        let st = split_statements(s);
        assert_eq!(st.len(), 3, "{st:?}");
        assert_eq!(st[0], "select 'a;b' as x");
        assert!(st[1].ends_with("/* ; */"));
        assert!(st[2].contains("return 1; end $$"));
    }
    #[test]
    fn trigger_and_routine_bodies_stay_whole() {
        let st = split_statements("create trigger t after insert on a begin update b set n = n + 1; select case when 1 then 2 end; end; select 1");
        assert_eq!(st.len(), 2, "{st:?}");
        let my = split_statements("CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; END IF; SELECT 2; END; select 3");
        assert_eq!(my.len(), 2, "{my:?}");
        assert_eq!(split_statements("begin; update t set a = 1; commit").len(), 3);
    }
    #[test]
    fn escaped_quotes() {
        assert_eq!(split_statements("select 'it''s; ok'; select 2").len(), 2);
        assert_eq!(split_statements("select 'a\\'; b'; select 2").len(), 2);
        assert_eq!(split_statements("select [a;b] from t; select 2").len(), 2);
    }
    #[test]
    fn detects_row_returning() {
        assert!(returns_rows("  -- hi\n SELECT 1"));
        assert!(returns_rows("with x as (select 1) select * from x"));
        assert!(returns_rows("insert into t values (1) returning id"));
        assert!(!returns_rows("update t set a = 1"));
    }
}
