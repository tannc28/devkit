//! Secrets live in the OS keychain (Secret Service on Linux, Keychain on macOS,
//! Credential Manager on Windows). Files on disk only ever store the secret's *name*.
use crate::error::{AppError, AppResult};

pub const SERVICE: &str = "dev.devkit.app";

/// Secret names are user-visible identifiers such as `prod-api-token`.
pub fn validate_name(name: &str) -> AppResult<()> {
    let ok = !name.is_empty()
        && name.len() <= 128
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/'));
    if ok { Ok(()) } else { Err(AppError::msg(format!("invalid secret name '{name}': use letters, digits, - _ . : /"))) }
}

fn entry(name: &str) -> AppResult<keyring::Entry> {
    validate_name(name)?;
    Ok(keyring::Entry::new(SERVICE, name)?)
}

pub fn get(name: &str) -> AppResult<Option<String>> {
    match entry(name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Like `get` but an absent secret is an error that names it.
pub fn require(name: &str) -> AppResult<String> {
    get(name)?.ok_or_else(|| AppError::msg(format!("secret '{name}' is not in the keychain")))
}

#[tauri::command]
pub async fn secret_set(name: String, value: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || Ok(entry(&name)?.set_password(&value)?))
        .await
        .map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn secret_exists(name: String) -> AppResult<bool> {
    tauri::async_runtime::spawn_blocking(move || Ok(get(&name)?.is_some()))
        .await
        .map_err(|e| AppError::msg(e.to_string()))?
}

/// Returned to the UI only when the user explicitly clicks "reveal".
#[tauri::command]
pub async fn secret_get(name: String) -> AppResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || get(&name))
        .await
        .map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn secret_delete(name: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || match entry(&name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    })
    .await
    .map_err(|e| AppError::msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names() {
        assert!(validate_name("prod-api_token.v2").is_ok());
        assert!(validate_name("db/pg:local").is_ok());
        assert!(validate_name("").is_err());
        assert!(validate_name("has space").is_err());
        assert!(validate_name("../etc").is_err() == false); // dots and slashes are allowed in names; names never touch the filesystem
        assert!(validate_name(&"x".repeat(129)).is_err());
    }
}
