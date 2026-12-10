//! Request bodies that come from files (multipart file fields, a raw binary file) and saving a
//! response body to disk. Files are read here at send time, so a collection YAML stores only the path
//! and file bytes never cross the IPC bridge on the way out.
use crate::error::{AppError, AppResult};
use base64::Engine;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Upper bound for one request body built from files (all parts together).
pub const MAX_UPLOAD: u64 = 256 * 1024 * 1024;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Multipart {
    /// Chosen by the UI so the Content-Type header it shows is the one sent.
    pub boundary: String,
    pub parts: Vec<Part>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub name: String,
    /// Text field value; ignored when `file` is set.
    #[serde(default)]
    pub value: String,
    /// Path of a file whose bytes become the part body.
    pub file: Option<String>,
    pub filename: Option<String>,
    pub content_type: Option<String>,
}

/// Expands a leading `~/` to the home directory.
pub fn expand(path: &str) -> PathBuf {
    let p = path.trim();
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return Path::new(&home).join(rest);
        }
    }
    PathBuf::from(p)
}

/// Content type from the file extension, for the common upload types; octet-stream otherwise.
pub fn mime_for(path: &str) -> &'static str {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "xml" => "application/xml",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

async fn read_file(path: &str, budget: &mut u64) -> AppResult<Vec<u8>> {
    let p = expand(path);
    let meta = tokio::fs::metadata(&p).await.map_err(|e| AppError::msg(format!("cannot read {}: {e}", p.display())))?;
    if !meta.is_file() {
        return Err(AppError::msg(format!("{} is not a file", p.display())));
    }
    if meta.len() > *budget {
        return Err(AppError::msg(format!("{} is too large: request bodies from files are limited to {} MiB", p.display(), MAX_UPLOAD / 1024 / 1024)));
    }
    *budget -= meta.len();
    tokio::fs::read(&p).await.map_err(|e| AppError::msg(format!("cannot read {}: {e}", p.display())))
}

/// Reads a whole file as the request body.
pub async fn file_body(path: &str) -> AppResult<Bytes> {
    let mut budget = MAX_UPLOAD;
    Ok(Bytes::from(read_file(path, &mut budget).await?))
}

fn quote(s: &str) -> String {
    // RFC 7578 §4.2: names are quoted strings; percent-encode the characters that would break the quoting.
    s.replace('"', "%22").replace('\r', "%0D").replace('\n', "%0A")
}

/// Builds a multipart/form-data body (RFC 7578), reading file parts from disk.
pub async fn multipart_body(m: &Multipart) -> AppResult<Bytes> {
    if m.boundary.is_empty() || m.boundary.len() > 70 {
        return Err(AppError::msg("multipart boundary must be 1-70 characters"));
    }
    let mut budget = MAX_UPLOAD;
    let mut out = Vec::new();
    for p in &m.parts {
        out.extend_from_slice(format!("--{}\r\nContent-Disposition: form-data; name=\"{}\"", m.boundary, quote(&p.name)).as_bytes());
        match &p.file {
            Some(path) => {
                let data = read_file(path, &mut budget).await?;
                let filename = p.filename.clone().unwrap_or_else(|| expand(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "file".into()));
                let ct = p.content_type.clone().unwrap_or_else(|| mime_for(path).to_string());
                out.extend_from_slice(format!("; filename=\"{}\"\r\nContent-Type: {ct}\r\n\r\n", quote(&filename)).as_bytes());
                out.extend_from_slice(&data);
            }
            None => {
                if let Some(ct) = &p.content_type {
                    out.extend_from_slice(format!("\r\nContent-Type: {ct}").as_bytes());
                }
                out.extend_from_slice(b"\r\n\r\n");
                out.extend_from_slice(p.value.as_bytes());
            }
        }
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("--{}--\r\n", m.boundary).as_bytes());
    Ok(Bytes::from(out))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub name: String,
    pub size: u64,
    pub content_type: &'static str,
}

/// Size and guessed type of a file picked for upload, so the editor can show them before sending.
#[tauri::command]
pub async fn file_meta(path: String) -> AppResult<FileMeta> {
    let p = expand(&path);
    let meta = tokio::fs::metadata(&p).await.map_err(|e| AppError::msg(format!("cannot read {}: {e}", p.display())))?;
    Ok(FileMeta { name: p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), size: meta.len(), content_type: mime_for(&path) })
}

/// Writes a response body to `path`: `base64` for binary bodies, `text` for UTF-8 ones.
#[tauri::command]
pub async fn save_body(path: String, text: Option<String>, base64: Option<String>) -> AppResult<u64> {
    let bytes = match (base64, text) {
        (Some(b), _) => base64::engine::general_purpose::STANDARD.decode(b).map_err(|e| AppError::msg(format!("body base64: {e}")))?,
        (None, Some(t)) => t.into_bytes(),
        (None, None) => Vec::new(),
    };
    tokio::fs::write(expand(&path), &bytes).await?;
    Ok(bytes.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str, data: &[u8]) -> String {
        let dir = std::env::temp_dir().join(format!("devkit-body-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, data).unwrap();
        p.to_string_lossy().to_string()
    }

    #[tokio::test]
    async fn multipart_mixes_text_and_file_parts() {
        let png = tmp("pixel.png", &[0x89, b'P', b'N', b'G', 0, 1, 2, 255]);
        let m = Multipart {
            boundary: "XyZ".into(),
            parts: vec![
                Part { name: "title".into(), value: "hello".into(), file: None, filename: None, content_type: None },
                Part { name: "avatar".into(), value: String::new(), file: Some(png), filename: None, content_type: None },
            ],
        };
        let body = multipart_body(&m).await.unwrap();
        let mut want = b"--XyZ\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nhello\r\n--XyZ\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"pixel.png\"\r\nContent-Type: image/png\r\n\r\n".to_vec();
        want.extend_from_slice(&[0x89, b'P', b'N', b'G', 0, 1, 2, 255]);
        want.extend_from_slice(b"\r\n--XyZ--\r\n");
        assert_eq!(body.as_ref(), want.as_slice());
    }

    #[tokio::test]
    async fn missing_file_is_a_clear_error() {
        let err = file_body("/definitely/not/here.bin").await.unwrap_err().to_string();
        assert!(err.contains("cannot read /definitely/not/here.bin"), "{err}");
    }

    #[tokio::test]
    async fn save_body_writes_binary_and_text() {
        let p = tmp("out.bin", b"");
        let n = save_body(p.clone(), None, Some(base64::engine::general_purpose::STANDARD.encode([0u8, 159, 146, 150]))).await.unwrap();
        assert_eq!(n, 4);
        assert_eq!(std::fs::read(&p).unwrap(), vec![0u8, 159, 146, 150]);
        save_body(p.clone(), Some("hi".into()), None).await.unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"hi");
    }

    #[test]
    fn mime_guess_by_extension() {
        assert_eq!(mime_for("a/b/Photo.JPG"), "image/jpeg");
        assert_eq!(mime_for("x.unknown"), "application/octet-stream");
    }
}
