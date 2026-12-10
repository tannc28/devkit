//! SSH local port forwarding for database connections (like `ssh -L`).
use crate::error::{AppError, AppResult};
use russh::client;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    /// "password" or "key"
    pub auth: String,
    pub password_secret: Option<String>,
    pub key_path: Option<String>,
    pub passphrase_secret: Option<String>,
}

pub struct Tunnel {
    pub local_port: u16,
    pub fingerprint: String,
    /// The host key was found in ~/.ssh/known_hosts.
    pub known: bool,
    task: tokio::task::AbortHandle,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Handler {
    host: String,
    port: u16,
    seen: Arc<Mutex<Option<(String, bool)>>>,
}

impl client::Handler for Handler {
    type Error = russh::Error;

    /// Known key → accept. Unknown key → accept but report its fingerprint to the user (trust on first use;
    /// DevKit does not write ~/.ssh/known_hosts). Changed key → refuse: that is what a MITM looks like.
    async fn check_server_key(&mut self, key: &russh::keys::PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pk = match key {
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            russh::keys::PublicKeyOrCertificate::Certificate(c) => c.public_key().clone().into(),
        };
        let fp = pk.fingerprint(HashAlg::Sha256).to_string();
        match russh::keys::check_known_hosts(&self.host, self.port, &pk) {
            Ok(known) => {
                *self.seen.lock().unwrap() = Some((fp, known));
                Ok(true)
            }
            Err(russh::keys::Error::KeyChanged { line }) => {
                *self.seen.lock().unwrap() = Some((format!("{fp} (CHANGED, known_hosts line {line})"), false));
                Ok(false)
            }
            Err(_) => {
                *self.seen.lock().unwrap() = Some((fp, false));
                Ok(true)
            }
        }
    }
}

pub async fn open(cfg: &SshConfig, target_host: String, target_port: u16) -> AppResult<Tunnel> {
    let port = cfg.port.unwrap_or(22);
    let config = Arc::new(client::Config { inactivity_timeout: None, keepalive_interval: Some(Duration::from_secs(30)), ..Default::default() });
    let seen = Arc::new(Mutex::new(None));
    let handler = Handler { host: cfg.host.clone(), port, seen: seen.clone() };
    let mut session = tokio::time::timeout(Duration::from_secs(15), client::connect(config, (cfg.host.as_str(), port), handler))
        .await
        .map_err(|_| AppError::msg(format!("SSH connect to {}:{port} timed out", cfg.host)))?
        .map_err(|e| {
            let fp = seen.lock().unwrap().clone();
            match fp {
                Some((f, _)) if f.contains("CHANGED") => AppError::msg(format!("SSH host key for {} changed: {f}. Refusing to connect.", cfg.host)),
                _ => AppError::from(e),
            }
        })?;

    let ok = match cfg.auth.as_str() {
        "key" => {
            let path = cfg.key_path.clone().filter(|p| !p.is_empty()).ok_or_else(|| AppError::msg("SSH key path is empty"))?;
            let path = if let Some(rest) = path.strip_prefix("~/") { std::env::var("HOME").map(|h| format!("{h}/{rest}")).unwrap_or(path) } else { path };
            let pass = match cfg.passphrase_secret.as_deref().filter(|s| !s.is_empty()) {
                Some(n) => Some(crate::secrets::require(n)?),
                None => None,
            };
            let key = russh::keys::load_secret_key(&path, pass.as_deref()).map_err(|e| AppError::msg(format!("cannot load SSH key {path}: {e}")))?;
            let hash = session.best_supported_rsa_hash().await?.flatten();
            session.authenticate_publickey(cfg.user.clone(), PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await?.success()
        }
        _ => {
            let name = cfg.password_secret.as_deref().filter(|s| !s.is_empty()).ok_or_else(|| AppError::msg("SSH password secret is not set"))?;
            let pw = crate::secrets::require(name)?;
            session.authenticate_password(cfg.user.clone(), pw).await?.success()
        }
    };
    if !ok {
        return Err(AppError::msg(format!("SSH authentication failed for {}@{}", cfg.user, cfg.host)));
    }

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let local_port = listener.local_addr()?.port();
    let session = Arc::new(session);
    let task = tokio::spawn(async move {
        while let Ok((mut sock, peer)) = listener.accept().await {
            let s = session.clone();
            let host = target_host.clone();
            tokio::spawn(async move {
                if let Ok(ch) = s.channel_open_direct_tcpip(host, target_port as u32, "127.0.0.1", peer.port() as u32).await {
                    let mut stream = ch.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
                }
            });
        }
    });
    let (fingerprint, known) = seen.lock().unwrap().clone().unwrap_or_default();
    Ok(Tunnel { local_port, fingerprint, known, task: task.abort_handle() })
}
