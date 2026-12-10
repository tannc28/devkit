//! Workspace files: API collections and environments are plain YAML files in a folder
//! the user picks, so they can live in git. All paths are relative to that root.
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// Joins `rel` under `root`, refusing absolute paths and `..` so a file name can never escape the workspace.
pub fn safe_join(root: &str, rel: &str) -> AppResult<PathBuf> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(AppError::msg(format!("absolute path not allowed: {rel}")));
    }
    for c in rel_path.components() {
        match c {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(AppError::msg(format!("path escapes workspace: {rel}"))),
        }
    }
    Ok(Path::new(root).join(rel_path))
}

#[derive(Serialize)]
pub struct FileEntry {
    pub path: String,
    pub is_dir: bool,
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<FileEntry>, depth: usize) -> std::io::Result<()> {
    if depth > 8 {
        return Ok(());
    }
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let p = e.path();
        let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
        let is_dir = e.file_type()?.is_dir();
        if is_dir {
            out.push(FileEntry { path: rel, is_dir: true });
            walk(root, &p, out, depth + 1)?;
        } else if name.ends_with(".yaml") || name.ends_with(".yml") {
            out.push(FileEntry { path: rel, is_dir: false });
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ws_default_root(app: tauri::AppHandle) -> AppResult<String> {
    use tauri::Manager;
    // DEVKIT_WORKSPACE overrides the default folder (portable setups, isolated test runs).
    if let Some(dir) = std::env::var_os("DEVKIT_WORKSPACE") {
        std::fs::create_dir_all(&dir)?;
        return Ok(PathBuf::from(dir).to_string_lossy().to_string());
    }
    let dir = app.path().document_dir().or_else(|_| app.path().home_dir())?.join("DevKit");
    std::fs::create_dir_all(&dir)?;
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub fn ws_list(root: String) -> AppResult<Vec<FileEntry>> {
    let r = PathBuf::from(&root);
    std::fs::create_dir_all(&r)?;
    let mut out = vec![];
    walk(&r, &r, &mut out, 0)?;
    Ok(out)
}

#[tauri::command]
pub fn ws_read(root: String, path: String) -> AppResult<String> {
    Ok(std::fs::read_to_string(safe_join(&root, &path)?)?)
}

#[tauri::command]
pub fn ws_write(root: String, path: String, content: String) -> AppResult<()> {
    let p = safe_join(&root, &path)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Write to a temp file then rename, so a crash never leaves a half-written collection.
    let tmp = p.with_extension("tmp~");
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, &p)?;
    Ok(())
}

#[tauri::command]
pub fn ws_delete(root: String, path: String) -> AppResult<()> {
    let p = safe_join(&root, &path)?;
    if p.is_dir() { std::fs::remove_dir_all(p)? } else { std::fs::remove_file(p)? }
    Ok(())
}

#[tauri::command]
pub fn ws_rename(root: String, from: String, to: String) -> AppResult<()> {
    let a = safe_join(&root, &from)?;
    let b = safe_join(&root, &to)?;
    if b.exists() {
        return Err(AppError::msg(format!("{to} already exists")));
    }
    if let Some(parent) = b.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::rename(a, b)?;
    Ok(())
}

/// Reads any file the user picked in a native dialog (imports).
#[tauri::command]
pub fn read_text_file(path: String) -> AppResult<String> {
    Ok(std::fs::read_to_string(expand_home(&path))?)
}

/// `~/x` → `$HOME/x`.
pub fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix("~/"), std::env::var_os("HOME")) {
        (Some(rest), Some(home)) => PathBuf::from(home).join(rest),
        _ => PathBuf::from(path),
    }
}

#[tauri::command]
pub fn write_text_file(path: String, content: String) -> AppResult<()> {
    Ok(std::fs::write(path, content)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safe_join_rules() {
        assert!(safe_join("/ws", "a/b.yaml").is_ok());
        assert!(safe_join("/ws", "./a.yaml").is_ok());
        assert!(safe_join("/ws", "../x.yaml").is_err());
        assert!(safe_join("/ws", "a/../../x").is_err());
        assert!(safe_join("/ws", "/etc/passwd").is_err());
    }

    #[test]
    fn write_list_read_roundtrip() {
        let dir = std::env::temp_dir().join(format!("devkit-ws-{}", uuid::Uuid::new_v4()));
        let root = dir.to_string_lossy().to_string();
        ws_write(root.clone(), "col/req.yaml".into(), "name: x\n".into()).unwrap();
        std::fs::write(dir.join("col/notes.txt"), "ignored").unwrap();
        let list = ws_list(root.clone()).unwrap();
        let paths: Vec<_> = list.iter().map(|e| (e.path.as_str(), e.is_dir)).collect();
        assert_eq!(paths, vec![("col", true), ("col/req.yaml", false)]);
        assert_eq!(ws_read(root.clone(), "col/req.yaml".into()).unwrap(), "name: x\n");
        ws_rename(root.clone(), "col/req.yaml".into(), "col/r2.yaml".into()).unwrap();
        ws_delete(root.clone(), "col".into()).unwrap();
        assert!(ws_list(root).unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }
}
