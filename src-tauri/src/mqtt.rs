//! MQTT: connect over TCP or TLS (optionally through an SSH tunnel), subscribe to topic filters, stream the
//! messages to the UI, and publish. The protocol side is rumqttc (MQTT 3.1.1, pure Rust). TLS is done here with
//! rustls instead of inside rumqttc: rumqttc always sends the dialled host as the TLS server name, and behind an
//! SSH tunnel the dialled host is 127.0.0.1. A small loopback forwarder terminates TLS with the right SNI name
//! (and the user's CA file or "verify" choice), and rumqttc speaks plain MQTT to the forwarder.
use crate::error::{AppError, AppResult};
use base64::Engine;
use rumqttc::{AsyncClient, ConnectReturnCode, Event, EventLoop, MqttOptions, Packet, QoS, SubscribeReasonCode};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// Payloads bigger than this are cut before they reach the UI (the size column still shows the real size).
const MAX_UI_PAYLOAD: usize = 256 * 1024;
/// Largest packet accepted from or sent to the broker. rumqttc's default (10 KiB) is too small for real events.
const MAX_PACKET: usize = 32 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MqttConfig {
    pub host: String,
    pub port: Option<u16>,
    /// Empty = a random `devkit-…` id. Never reuse another client's id: the broker would disconnect that client.
    pub client_id: Option<String>,
    pub username: Option<String>,
    pub password_secret: Option<String>,
    #[serde(default)]
    pub tls: bool,
    /// PEM file with the CA certificate(s) that signed the broker certificate. Empty = system trust store.
    pub ca_file: Option<String>,
    /// false = accept any broker certificate (default true).
    pub verify_cert: Option<bool>,
    /// TLS server name (SNI and certificate check). Empty = `host`.
    pub server_name: Option<String>,
    pub keep_alive_secs: Option<u64>,
    /// Refuse to publish on this connection: for shared environments where a publish fires real events.
    #[serde(default)]
    pub read_only: bool,
    pub ssh: Option<crate::ssh::SshConfig>,
}

impl MqttConfig {
    fn port(&self) -> u16 {
        self.port.unwrap_or(if self.tls { 8883 } else { 1883 })
    }
    fn client_id(&self) -> String {
        match self.client_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id.to_string(),
            None => format!("devkit-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
        }
    }
    fn server_name(&self) -> AppResult<ServerName<'static>> {
        let name = self.server_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&self.host);
        ServerName::try_from(name.to_string()).map_err(|_| AppError::msg(format!("invalid TLS server name: {name}")))
    }
}

/* ---------------- topic rules (MQTT 3.1.1 §4.7) ---------------- */

/// A subscription filter: `+` and `#` only as whole levels, `#` only last.
pub fn validate_filter(filter: &str) -> Result<(), String> {
    if filter.is_empty() {
        return Err("topic filter is empty".into());
    }
    if filter.len() > 65535 || filter.contains('\0') {
        return Err("topic filter is too long or contains NUL".into());
    }
    let levels: Vec<&str> = filter.split('/').collect();
    for (i, level) in levels.iter().enumerate() {
        if level.contains('#') && (*level != "#" || i != levels.len() - 1) {
            return Err(format!("'#' must be a whole level and the last one: {filter}"));
        }
        if level.contains('+') && *level != "+" {
            return Err(format!("'+' must be a whole level: {filter}"));
        }
    }
    Ok(())
}

/// A topic to publish to: no wildcards.
pub fn validate_topic(topic: &str) -> Result<(), String> {
    if topic.is_empty() {
        return Err("topic is empty".into());
    }
    if topic.len() > 65535 || topic.contains('\0') {
        return Err("topic is too long or contains NUL".into());
    }
    if topic.contains(['+', '#']) {
        return Err(format!("a publish topic cannot contain '+' or '#': {topic}"));
    }
    Ok(())
}

fn qos(level: u8) -> AppResult<QoS> {
    match level {
        0 => Ok(QoS::AtMostOnce),
        1 => Ok(QoS::AtLeastOnce),
        2 => Ok(QoS::ExactlyOnce),
        _ => Err(AppError::msg(format!("QoS must be 0, 1 or 2, not {level}"))),
    }
}

/* ---------------- messages to the UI ---------------- */

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MqttMessage {
    pub topic: String,
    /// UTF-8 text, or base64 when `binary`.
    pub payload: String,
    pub binary: bool,
    pub truncated: bool,
    pub qos: u8,
    pub retain: bool,
    pub dup: bool,
    /// Payload size in bytes, before any truncation.
    pub size: usize,
    /// Arrival time, Unix ms.
    pub at_ms: i64,
}

/// Text when the bytes are UTF-8, base64 otherwise; cut at `max` bytes (on a character boundary for text).
pub fn payload_for_ui(bytes: &[u8], max: usize) -> (String, bool, bool) {
    let truncated = bytes.len() > max;
    let cut = &bytes[..bytes.len().min(max)];
    match std::str::from_utf8(cut) {
        Ok(s) => (s.to_string(), false, truncated),
        // A cut inside a multi-byte character: keep the valid prefix if the rest of the original is UTF-8 too.
        Err(e) if truncated && e.error_len().is_none() && std::str::from_utf8(bytes).is_ok() => (std::str::from_utf8(&cut[..e.valid_up_to()]).unwrap().to_string(), false, true),
        Err(_) => (base64::engine::general_purpose::STANDARD.encode(cut), true, truncated),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn to_message(p: &rumqttc::Publish) -> MqttMessage {
    let (payload, binary, truncated) = payload_for_ui(&p.payload, MAX_UI_PAYLOAD);
    MqttMessage { topic: p.topic.clone(), payload, binary, truncated, qos: p.qos as u8, retain: p.retain, dup: p.dup, size: p.payload.len(), at_ms: now_ms() }
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MqttEvent {
    /// Messages arrive in small batches (every ~80 ms) so a busy broker does not flood the IPC bridge.
    Messages { items: Vec<MqttMessage> },
    /// (Re)connected; subscriptions have been sent again.
    Connected { session_present: bool },
    Error { message: String },
}

fn connack_error(code: ConnectReturnCode) -> String {
    match code {
        ConnectReturnCode::Success => "accepted".into(),
        ConnectReturnCode::RefusedProtocolVersion => "broker refused the protocol version (MQTT 3.1.1)".into(),
        ConnectReturnCode::BadClientId => "broker refused the client id".into(),
        ConnectReturnCode::ServiceUnavailable => "broker unavailable".into(),
        ConnectReturnCode::BadUserNamePassword => "bad username or password".into(),
        ConnectReturnCode::NotAuthorized => "not authorized".into(),
    }
}

/* ---------------- TLS forwarder ---------------- */

#[allow(deprecated)] // ring provider: see lib.rs
fn tls_client_config(cfg: &MqttConfig) -> AppResult<Arc<rustls::ClientConfig>> {
    if !cfg.verify_cert.unwrap_or(true) {
        return Ok(crate::net::tls::plain_config(true));
    }
    let Some(path) = cfg.ca_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(crate::net::tls::plain_config(false));
    };
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    let file = crate::files::expand_home(path);
    let mut roots = rustls::RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(&file).map_err(|e| AppError::msg(format!("cannot read CA file {path}: {e}")))? {
        roots.add(cert.map_err(|e| AppError::msg(format!("bad certificate in {path}: {e}")))?)?;
    }
    if roots.is_empty() {
        return Err(AppError::msg(format!("no certificate found in {path}")));
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let c = rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions()?.with_root_certificates(roots).with_no_client_auth();
    Ok(Arc::new(c))
}

/// Listens on a loopback port; each accepted connection is joined to a new TLS connection to the broker.
struct TlsForwarder {
    local_port: u16,
    task: tokio::task::AbortHandle,
    last_error: Arc<Mutex<Option<String>>>,
}

impl Drop for TlsForwarder {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn tls_forwarder(dial: (String, u16), name: ServerName<'static>, tls: Arc<rustls::ClientConfig>) -> AppResult<TlsForwarder> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let local_port = listener.local_addr()?.port();
    let last_error = Arc::new(Mutex::new(None));
    let errors = last_error.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut inbound, _)) = listener.accept().await {
            let (dial, name, tls, errors) = (dial.clone(), name.clone(), tls.clone(), errors.clone());
            tokio::spawn(async move {
                let up = async {
                    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((dial.0.as_str(), dial.1))).await.map_err(|_| format!("TCP connect to {}:{} timed out", dial.0, dial.1))?.map_err(|e| format!("TCP connect to {}:{}: {e}", dial.0, dial.1))?;
                    tokio_rustls::TlsConnector::from(tls).connect(name, tcp).await.map_err(|e| format!("TLS handshake: {e}"))
                };
                match up.await {
                    Ok(mut upstream) => {
                        let _ = tokio::io::copy_bidirectional(&mut inbound, &mut upstream).await;
                    }
                    Err(e) => *errors.lock().unwrap() = Some(e),
                }
            });
        }
    });
    Ok(TlsForwarder { local_port, task: task.abort_handle(), last_error })
}

/* ---------------- connections ---------------- */

type PendingSubs = Arc<Mutex<VecDeque<oneshot::Sender<Result<u8, String>>>>>;

struct MqttConn {
    client: AsyncClient,
    read_only: bool,
    /// Kept so a reconnect (clean session) can subscribe again.
    subs: Arc<Mutex<Vec<(String, QoS)>>>,
    /// Waiting `mqtt_subscribe` calls, answered in order by SUBACKs.
    pending: PendingSubs,
    pump: tokio::task::AbortHandle,
    _tunnel: Option<crate::ssh::Tunnel>,
    _tls: Option<TlsForwarder>,
}

impl Drop for MqttConn {
    fn drop(&mut self) {
        let _ = self.client.try_disconnect();
        self.pump.abort();
    }
}

#[derive(Default)]
pub struct MqttState {
    conns: Mutex<HashMap<String, Arc<MqttConn>>>,
}

impl MqttState {
    fn get(&self, id: &str) -> AppResult<Arc<MqttConn>> {
        self.conns.lock().unwrap().get(id).cloned().ok_or_else(|| AppError::msg("not connected"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttInfo {
    pub client_id: String,
    /// Where the connection goes, for display: `host:port`, plus TLS and SSH details.
    pub route: String,
    pub read_only: bool,
}

/// Polls until CONNACK, so a wrong password or an unreachable broker fails the connect call itself.
async fn wait_connack(el: &mut EventLoop, tls_error: Option<&Arc<Mutex<Option<String>>>>) -> AppResult<bool> {
    let fail = |msg: String| {
        let detail = tls_error.and_then(|e| e.lock().unwrap().clone());
        AppError::msg(match detail {
            Some(d) => format!("{msg} ({d})"),
            None => msg,
        })
    };
    let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
    loop {
        let ev = tokio::time::timeout_at(deadline, el.poll()).await.map_err(|_| fail(format!("no CONNACK from the broker within {} s", CONNECT_TIMEOUT.as_secs())))?;
        match ev {
            Ok(Event::Incoming(Packet::ConnAck(ack))) if ack.code == ConnectReturnCode::Success => return Ok(ack.session_present),
            Ok(Event::Incoming(Packet::ConnAck(ack))) => return Err(AppError::msg(format!("MQTT connect refused: {}", connack_error(ack.code)))),
            Ok(_) => {}
            Err(e) => return Err(fail(format!("MQTT: {e}"))),
        }
    }
}

#[tauri::command]
pub async fn mqtt_connect(state: tauri::State<'_, MqttState>, id: String, config: MqttConfig, on_event: Channel<MqttEvent>) -> AppResult<MqttInfo> {
    // Replacing a connection with the same id closes the old one first.
    state.conns.lock().unwrap().remove(&id);
    let port = config.port();
    let mut route = format!("{}:{port}", config.host);
    let mut tunnel = None;
    let (mut host, mut dial_port) = (config.host.clone(), port);
    if let Some(ssh) = config.ssh.clone() {
        let t = crate::ssh::open(&ssh, config.host.clone(), port).await?;
        route.push_str(&format!(" via SSH {}@{}", ssh.user, ssh.host));
        (host, dial_port) = ("127.0.0.1".into(), t.local_port);
        tunnel = Some(t);
    }
    let mut tls = None;
    if config.tls {
        let name = config.server_name()?;
        let fwd = tls_forwarder((host, dial_port), name.clone(), tls_client_config(&config)?).await?;
        route.push_str(&format!(" · TLS {}{}", name.to_str(), if config.verify_cert.unwrap_or(true) { "" } else { " (not verified)" }));
        (host, dial_port) = ("127.0.0.1".into(), fwd.local_port);
        tls = Some(fwd);
    }

    let client_id = config.client_id();
    let mut opts = MqttOptions::new(client_id.clone(), host, dial_port);
    opts.set_keep_alive(Duration::from_secs(config.keep_alive_secs.unwrap_or(30).max(5)));
    opts.set_clean_session(true);
    opts.set_max_packet_size(MAX_PACKET, MAX_PACKET);
    if let Some(user) = config.username.as_deref().filter(|s| !s.is_empty()) {
        let password = match config.password_secret.as_deref().filter(|s| !s.is_empty()) {
            Some(name) => crate::secrets::require(name)?,
            None => String::new(),
        };
        opts.set_credentials(user, password);
    }
    let (client, mut el) = AsyncClient::new(opts, 256);
    let mut net = el.network_options();
    net.set_connection_timeout(CONNECT_TIMEOUT.as_secs());
    el.set_network_options(net);
    let session_present = wait_connack(&mut el, tls.as_ref().map(|t| &t.last_error)).await?;
    let _ = on_event.send(MqttEvent::Connected { session_present });

    let subs: Arc<Mutex<Vec<(String, QoS)>>> = Arc::default();
    let pending: PendingSubs = Arc::default();
    let pump = tokio::spawn(pump(el, client.clone(), subs.clone(), pending.clone(), on_event, tls.as_ref().map(|t| t.last_error.clone())));
    let conn = MqttConn { client, read_only: config.read_only, subs, pending, pump: pump.abort_handle(), _tunnel: tunnel, _tls: tls };
    state.conns.lock().unwrap().insert(id, Arc::new(conn));
    Ok(MqttInfo { client_id, route, read_only: config.read_only })
}

/// Drives the event loop for the life of the connection: batches messages to the UI, answers pending
/// subscriptions, and subscribes again after rumqttc reconnects.
async fn pump(mut el: EventLoop, client: AsyncClient, subs: Arc<Mutex<Vec<(String, QoS)>>>, pending: PendingSubs, ch: Channel<MqttEvent>, tls_error: Option<Arc<Mutex<Option<String>>>>) {
    let mut batch: Vec<MqttMessage> = Vec::new();
    let mut tick = tokio::time::interval(Duration::from_millis(80));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let flush = |batch: &mut Vec<MqttMessage>| -> bool { batch.is_empty() || ch.send(MqttEvent::Messages { items: std::mem::take(batch) }).is_ok() };
    loop {
        tokio::select! {
            ev = el.poll() => match ev {
                Ok(Event::Incoming(Packet::Publish(p))) => {
                    batch.push(to_message(&p));
                    if batch.len() >= 500 && !flush(&mut batch) {
                        return;
                    }
                }
                Ok(Event::Incoming(Packet::SubAck(ack))) => {
                    if let Some(tx) = pending.lock().unwrap().pop_front() {
                        let _ = tx.send(match ack.return_codes.first() {
                            Some(SubscribeReasonCode::Success(q)) => Ok(*q as u8),
                            _ => Err("the broker refused the subscription (not authorized, or an invalid filter)".into()),
                        });
                    }
                }
                Ok(Event::Incoming(Packet::ConnAck(ack))) => {
                    for (f, q) in subs.lock().unwrap().iter() {
                        let _ = client.try_subscribe(f.clone(), *q);
                    }
                    if ch.send(MqttEvent::Connected { session_present: ack.session_present }).is_err() {
                        return;
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    if !flush(&mut batch) {
                        return;
                    }
                    let detail = tls_error.as_ref().and_then(|x| x.lock().unwrap().take());
                    let message = match detail {
                        Some(d) => format!("{e} ({d}); reconnecting"),
                        None => format!("{e}; reconnecting"),
                    };
                    // Anyone waiting for a SUBACK will not get one from this connection.
                    for tx in pending.lock().unwrap().drain(..) {
                        let _ = tx.send(Err("connection lost before SUBACK".into()));
                    }
                    if ch.send(MqttEvent::Error { message }).is_err() {
                        return;
                    }
                    // The next poll reconnects; wait first so a dead broker is not hammered.
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            },
            _ = tick.tick() => {
                if !flush(&mut batch) {
                    return;
                }
            }
        }
    }
}

#[tauri::command]
pub fn mqtt_disconnect(state: tauri::State<'_, MqttState>, id: String) {
    state.conns.lock().unwrap().remove(&id);
}

/// Subscribes and waits for the broker's SUBACK; returns the granted QoS.
#[tauri::command]
pub async fn mqtt_subscribe(state: tauri::State<'_, MqttState>, id: String, filter: String, qos_level: u8) -> AppResult<u8> {
    validate_filter(&filter).map_err(AppError::msg)?;
    let q = qos(qos_level)?;
    let conn = state.get(&id)?;
    let (tx, rx) = oneshot::channel();
    {
        // Queue the waiter before sending, under one lock, so SUBACKs pair with requests in order.
        let mut p = conn.pending.lock().unwrap();
        conn.client.try_subscribe(filter.clone(), q).map_err(|e| AppError::msg(format!("subscribe: {e}")))?;
        p.push_back(tx);
    }
    let granted = tokio::time::timeout(Duration::from_secs(10), rx).await.map_err(|_| AppError::msg("no SUBACK from the broker within 10 s"))?.map_err(|_| AppError::msg("connection closed"))?.map_err(AppError::msg)?;
    let mut subs = conn.subs.lock().unwrap();
    subs.retain(|(f, _)| f != &filter);
    subs.push((filter, q));
    Ok(granted)
}

#[tauri::command]
pub async fn mqtt_unsubscribe(state: tauri::State<'_, MqttState>, id: String, filter: String) -> AppResult<()> {
    let conn = state.get(&id)?;
    conn.subs.lock().unwrap().retain(|(f, _)| f != &filter);
    conn.client.unsubscribe(filter).await.map_err(|e| AppError::msg(format!("unsubscribe: {e}")))
}

#[tauri::command]
pub async fn mqtt_publish(state: tauri::State<'_, MqttState>, id: String, topic: String, payload: String, qos_level: u8, retain: bool) -> AppResult<()> {
    let conn = state.get(&id)?;
    if conn.read_only {
        return Err(AppError::msg("this connection is read-only: publishing is disabled"));
    }
    validate_topic(&topic).map_err(AppError::msg)?;
    conn.client.publish(topic, qos(qos_level)?, retain, payload.into_bytes()).await.map_err(|e| AppError::msg(format!("publish: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters() {
        for ok in ["#", "+", "a/b", "a/+/c", "a/#", "+/+/#", "/a", "a//b", "$SYS/#", "fleet/+/devices/+/events/v1"] {
            assert!(validate_filter(ok).is_ok(), "{ok}");
        }
        for bad in ["", "a/#/b", "a#", "a/b#", "a+/b", "+a", "a/\0"] {
            assert!(validate_filter(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn topics() {
        assert!(validate_topic("sensors/1/temp").is_ok());
        for bad in ["", "a/+", "a/#", "#"] {
            assert!(validate_topic(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn payloads() {
        assert_eq!(payload_for_ui(b"{\"a\":1}", 100), ("{\"a\":1}".into(), false, false));
        assert_eq!(payload_for_ui(&[0xff, 0x00, 0x01], 100), ("/wAB".into(), true, false));
        assert_eq!(payload_for_ui(b"abcdef", 3), ("abc".into(), false, true));
        // "é" is two bytes: a cut after the first byte keeps text and drops the partial character.
        assert_eq!(payload_for_ui("aé".as_bytes(), 2), ("a".into(), false, true));
    }

    #[test]
    fn config_defaults() {
        let c: MqttConfig = serde_json::from_value(serde_json::json!({ "host": "broker.local" })).unwrap();
        assert_eq!(c.port(), 1883);
        assert!(!c.read_only);
        let id = c.client_id();
        assert!(id.starts_with("devkit-") && id.len() == 19, "{id}");
        assert_ne!(id, c.client_id(), "each connect gets its own id");
        let t: MqttConfig = serde_json::from_value(serde_json::json!({ "host": "127.0.0.1", "tls": true, "serverName": "mqtt.example.com", "clientId": " me " })).unwrap();
        assert_eq!(t.port(), 8883);
        assert_eq!(t.client_id(), "me");
        assert_eq!(t.server_name().unwrap().to_str(), "mqtt.example.com");
        let ip: MqttConfig = serde_json::from_value(serde_json::json!({ "host": "10.0.0.5", "tls": true })).unwrap();
        assert!(matches!(ip.server_name().unwrap(), ServerName::IpAddress(_)));
    }

    /// Needs `e2e/services.sh` (devkit-test-mqtt): `cargo test -- --ignored mqtt`.
    /// TLS to 127.0.0.1 with the server name and CA file of the test broker, then a publish/subscribe round trip.
    #[tokio::test]
    #[ignore]
    async fn tls_round_trip_against_test_broker() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let ca = concat!(env!("CARGO_MANIFEST_DIR"), "/../e2e/.mqtt/ca.pem");
        let cfg: MqttConfig = serde_json::from_value(serde_json::json!({ "host": "127.0.0.1", "port": 58883, "tls": true, "caFile": ca, "serverName": "mqtt.devkit.test" })).unwrap();
        let fwd = tls_forwarder(("127.0.0.1".into(), 58883), cfg.server_name().unwrap(), tls_client_config(&cfg).unwrap()).await.unwrap();
        let mut opts = MqttOptions::new(cfg.client_id(), "127.0.0.1", fwd.local_port);
        opts.set_credentials("devkit", "devkit");
        let (client, mut el) = AsyncClient::new(opts, 10);
        wait_connack(&mut el, Some(&fwd.last_error)).await.unwrap();
        client.subscribe("devkit/test/#", QoS::AtLeastOnce).await.unwrap();
        client.publish("devkit/test/a", QoS::AtLeastOnce, false, b"{\"n\":1}".to_vec()).await.unwrap();
        let got = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(Event::Incoming(Packet::Publish(p))) = el.poll().await {
                    return to_message(&p);
                }
            }
        })
        .await
        .unwrap();
        assert_eq!((got.topic.as_str(), got.payload.as_str(), got.qos), ("devkit/test/a", "{\"n\":1}", 1));

        // Without the server-name override the certificate (issued for mqtt.devkit.test) must be rejected.
        let bad: MqttConfig = serde_json::from_value(serde_json::json!({ "host": "127.0.0.1", "port": 58883, "tls": true, "caFile": ca })).unwrap();
        let fwd = tls_forwarder(("127.0.0.1".into(), 58883), bad.server_name().unwrap(), tls_client_config(&bad).unwrap()).await.unwrap();
        let (_c, mut el) = AsyncClient::new(MqttOptions::new(bad.client_id(), "127.0.0.1", fwd.local_port), 10);
        let err = wait_connack(&mut el, Some(&fwd.last_error)).await.unwrap_err().to_string();
        assert!(err.contains("TLS handshake"), "{err}");
    }
}
