//! Long-lived connections: Server-Sent Events and WebSocket. Each one streams events to the
//! UI over a Tauri channel and is addressed by an id the UI picks.
use crate::error::{AppError, AppResult};
use crate::net::http::{build_request, connect, handshake, Alpn};
use base64::Engine;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use tauri::ipc::Channel;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RtEvent {
    Open { status: u16, headers: Vec<(String, String)>, elapsed_ms: f64 },
    Message { event: Option<String>, data: String, id: Option<String>, binary: bool, at_ms: f64 },
    Sent { data: String, binary: bool, at_ms: f64 },
    Error { message: String },
    Close { code: Option<u16>, reason: String },
}

#[derive(Default)]
pub struct RealtimeState {
    conns: Mutex<HashMap<String, (Option<mpsc::Sender<Message>>, tokio::task::AbortHandle)>>,
}

impl RealtimeState {
    fn insert(&self, id: String, tx: Option<mpsc::Sender<Message>>, h: tokio::task::AbortHandle) {
        if let Some((_, old)) = self.conns.lock().unwrap().insert(id, (tx, h)) {
            old.abort();
        }
    }
}

/* ---------------- SSE ---------------- */

/// Incremental parser for the text/event-stream format (WHATWG HTML §9.2).
#[derive(Default)]
pub struct SseParser {
    buf: String,
    event: Option<String>,
    data: Vec<String>,
    id: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

impl SseParser {
    pub fn push(&mut self, chunk: &str) -> Vec<SseEvent> {
        self.buf.push_str(chunk);
        let mut out = vec![];
        while let Some(pos) = self.buf.find('\n') {
            let mut line: String = self.buf.drain(..=pos).collect();
            line.pop();
            if line.ends_with('\r') {
                line.pop();
            }
            if line.is_empty() {
                if !self.data.is_empty() {
                    out.push(SseEvent { event: self.event.take(), data: self.data.join("\n"), id: self.id.clone() });
                }
                self.data.clear();
                self.event = None;
                continue;
            }
            if line.starts_with(':') {
                continue; // comment / keep-alive
            }
            let (field, value) = match line.find(':') {
                Some(i) => {
                    let v = &line[i + 1..];
                    (line[..i].to_string(), v.strip_prefix(' ').unwrap_or(v).to_string())
                }
                None => (line.clone(), String::new()),
            };
            match field.as_str() {
                "event" => self.event = Some(value),
                "data" => self.data.push(value),
                "id" => self.id = Some(value),
                _ => {}
            }
        }
        out
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRequest {
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default = "yes")]
    pub verify_tls: bool,
    pub method: Option<String>,
    pub body: Option<String>,
}
fn yes() -> bool {
    true
}

async fn run_sse(req: StreamRequest, ch: Channel<RtEvent>) -> AppResult<()> {
    let started = Instant::now();
    let url = Url::parse(req.url.trim())?;
    let conn = connect(&url, req.verify_tls, Alpn::H1).await?;
    let mut sender = handshake(conn.io, false).await?;
    let mut headers = req.headers;
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("accept")) {
        headers.push(("Accept".into(), "text/event-stream".into()));
    }
    headers.push(("Cache-Control".into(), "no-cache".into()));
    let body = Bytes::from(req.body.unwrap_or_default());
    let hreq = build_request(req.method.as_deref().unwrap_or("GET"), &url, &headers, body, false, false)?;
    let resp = sender.send(hreq).await?;
    let status = resp.status().as_u16();
    let hdrs = resp.headers().iter().map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).to_string())).collect();
    let _ = ch.send(RtEvent::Open { status, headers: hdrs, elapsed_ms: started.elapsed().as_secs_f64() * 1000.0 });
    let mut body = resp.into_body();
    let mut parser = SseParser::default();
    let mut pending: Vec<u8> = vec![];
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame?.into_data() {
            pending.extend_from_slice(&data);
            // Only hand complete UTF-8 to the parser; keep a split multi-byte char for the next frame.
            let valid = match std::str::from_utf8(&pending) {
                Ok(_) => pending.len(),
                Err(e) => e.valid_up_to(),
            };
            let text = String::from_utf8_lossy(&pending[..valid]).to_string();
            pending.drain(..valid);
            for ev in parser.push(&text) {
                let _ = ch.send(RtEvent::Message { event: ev.event, data: ev.data, id: ev.id, binary: false, at_ms: started.elapsed().as_secs_f64() * 1000.0 });
            }
        }
    }
    let _ = ch.send(RtEvent::Close { code: None, reason: "stream ended".into() });
    Ok(())
}

#[tauri::command]
pub async fn sse_connect(state: tauri::State<'_, RealtimeState>, id: String, req: StreamRequest, on_event: Channel<RtEvent>) -> AppResult<()> {
    let ch = on_event.clone();
    let task = tokio::spawn(async move {
        if let Err(e) = run_sse(req, ch.clone()).await {
            let _ = ch.send(RtEvent::Error { message: e.to_string() });
            let _ = ch.send(RtEvent::Close { code: None, reason: "error".into() });
        }
    });
    state.insert(id, None, task.abort_handle());
    Ok(())
}

/* ---------------- WebSocket ---------------- */

async fn run_ws(req: StreamRequest, ch: Channel<RtEvent>, mut rx: mpsc::Receiver<Message>) -> AppResult<()> {
    let started = Instant::now();
    let at = || started.elapsed().as_secs_f64() * 1000.0;
    let mut request = req.url.trim().into_client_request()?;
    for (k, v) in &req.headers {
        if k.trim().is_empty() {
            continue;
        }
        let name = http::header::HeaderName::from_bytes(k.trim().as_bytes()).map_err(|e| AppError::msg(e.to_string()))?;
        let value = http::header::HeaderValue::from_str(v).map_err(|e| AppError::msg(e.to_string()))?;
        request.headers_mut().insert(name, value);
    }
    let connector = if req.url.trim().starts_with("wss") { Some(tokio_tungstenite::Connector::Rustls(crate::net::tls::plain_config(!req.verify_tls))) } else { None };
    let (stream, resp) = tokio_tungstenite::connect_async_tls_with_config(request, None, false, connector).await?;
    let hdrs = resp.headers().iter().map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).to_string())).collect();
    let _ = ch.send(RtEvent::Open { status: resp.status().as_u16(), headers: hdrs, elapsed_ms: at() });
    let (mut write, mut read) = stream.split();
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(msg) => {
                    let (data, binary) = match &msg {
                        Message::Text(t) => (t.to_string(), false),
                        Message::Binary(b) => (base64::engine::general_purpose::STANDARD.encode(b), true),
                        _ => (String::new(), false),
                    };
                    let closing = matches!(msg, Message::Close(_));
                    write.send(msg).await?;
                    if !closing {
                        let _ = ch.send(RtEvent::Sent { data, binary, at_ms: at() });
                    }
                }
                None => break,
            },
            incoming = read.next() => match incoming {
                Some(Ok(Message::Text(t))) => { let _ = ch.send(RtEvent::Message { event: None, data: t.to_string(), id: None, binary: false, at_ms: at() }); }
                Some(Ok(Message::Binary(b))) => { let _ = ch.send(RtEvent::Message { event: None, data: base64::engine::general_purpose::STANDARD.encode(&b), id: None, binary: true, at_ms: at() }); }
                Some(Ok(Message::Close(frame))) => {
                    let _ = ch.send(RtEvent::Close { code: frame.as_ref().map(|f| u16::from(f.code)), reason: frame.map(|f| f.reason.to_string()).unwrap_or_default() });
                    return Ok(());
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(e.into()),
                None => break,
            },
        }
    }
    let _ = ch.send(RtEvent::Close { code: None, reason: "connection closed".into() });
    Ok(())
}

#[tauri::command]
pub async fn ws_connect(state: tauri::State<'_, RealtimeState>, id: String, req: StreamRequest, on_event: Channel<RtEvent>) -> AppResult<()> {
    let (tx, rx) = mpsc::channel(64);
    let ch = on_event.clone();
    let task = tokio::spawn(async move {
        if let Err(e) = run_ws(req, ch.clone(), rx).await {
            let _ = ch.send(RtEvent::Error { message: e.to_string() });
            let _ = ch.send(RtEvent::Close { code: None, reason: "error".into() });
        }
    });
    state.insert(id, Some(tx), task.abort_handle());
    Ok(())
}

#[tauri::command]
pub async fn ws_send(state: tauri::State<'_, RealtimeState>, id: String, data: String, binary: bool) -> AppResult<()> {
    let tx = state.conns.lock().unwrap().get(&id).and_then(|(tx, _)| tx.clone()).ok_or_else(|| AppError::msg("not connected"))?;
    let msg = if binary {
        Message::Binary(base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| AppError::msg(format!("binary frames are sent as base64: {e}")))?.into())
    } else {
        Message::Text(data.into())
    };
    tx.send(msg).await.map_err(|_| AppError::msg("connection is closed"))
}

/// Closes an SSE stream or WebSocket (sends a close frame for WebSocket first).
#[tauri::command]
pub async fn rt_close(state: tauri::State<'_, RealtimeState>, id: String) -> AppResult<()> {
    let entry = state.conns.lock().unwrap().remove(&id);
    if let Some((tx, handle)) = entry {
        if let Some(tx) = tx {
            let _ = tx.send(Message::Close(None)).await;
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
        handle.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_split_chunks_multiline_and_comments() {
        let mut p = SseParser::default();
        assert!(p.push(": keep-alive\n").is_empty());
        assert!(p.push("event: tick\ndata: a").is_empty());
        let evs = p.push("bc\ndata: line2\nid: 7\n\n");
        assert_eq!(evs, vec![SseEvent { event: Some("tick".into()), data: "abc\nline2".into(), id: Some("7".into()) }]);
        let evs = p.push("data:no-space\r\n\r\n");
        assert_eq!(evs[0].data, "no-space");
        assert_eq!(evs[0].event, None);
        assert_eq!(evs[0].id.as_deref(), Some("7"), "last event id persists");
    }
}
