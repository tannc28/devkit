/// Splits a SQL script into statements on `;`, ignoring semicolons inside quotes,
/// identifiers, comments and PostgreSQL dollar-quoted bodies. Empty statements are dropped.
pub fn split_statements(sql: &str) -> Vec<String> {
    let b = sql.as_bytes();
    let mut out = vec![];
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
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
    fn escaped_quotes() {
        assert_eq!(split_statements("select 'it''s; ok'; select 2").len(), 2);
        assert_eq!(split_statements("select 'a\\'; b'; select 2").len(), 2);
    }
    #[test]
    fn detects_row_returning() {
        assert!(returns_rows("  -- hi\n SELECT 1"));
        assert!(returns_rows("with x as (select 1) select * from x"));
        assert!(returns_rows("insert into t values (1) returning id"));
        assert!(!returns_rows("update t set a = 1"));
    }
}
