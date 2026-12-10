//! HTTP client built directly on hyper so every phase can be timed for real:
//! DNS lookup, TCP connect, TLS handshake, time to first byte, download.
use crate::error::{AppError, AppResult};
use crate::net::{body, tls};
use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use url::Url;

pub const MAX_BODY: usize = 64 * 1024 * 1024;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// Text body (most requests).
    pub body: Option<String>,
    /// Binary body, base64 encoded; wins over `body`.
    pub body_base64: Option<String>,
    /// Raw body read from this file at send time; wins over `body_base64` and `body`.
    #[serde(default)]
    pub body_file: Option<String>,
    /// multipart/form-data built at send time (file parts read from disk); wins over every other body.
    #[serde(default)]
    pub multipart: Option<body::Multipart>,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    #[serde(default = "yes")]
    pub follow_redirects: bool,
    #[serde(default = "default_redirects")]
    pub max_redirects: u32,
    #[serde(default = "yes")]
    pub verify_tls: bool,
}
fn default_timeout() -> u64 {
    30_000
}
fn default_redirects() -> u32 {
    10
}
fn yes() -> bool {
    true
}

#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub dns_ms: f64,
    pub connect_ms: f64,
    pub tls_ms: f64,
    /// Request sent → first response byte (headers).
    pub ttfb_ms: f64,
    pub download_ms: f64,
    pub total_ms: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub url: String,
    pub status: u16,
    pub location: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<(String, String)>,
    /// UTF-8 body when it decodes cleanly, otherwise None and `body_base64` is set.
    pub body: Option<String>,
    pub body_base64: Option<String>,
    /// Bytes on the wire (before decompression).
    pub body_size: usize,
    pub decoded_size: usize,
    pub truncated: bool,
    pub timing: Timing,
    pub remote_addr: Option<String>,
    pub tls_version: Option<String>,
    pub redirects: Vec<Hop>,
    pub final_url: String,
}

pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
pub type BoxIo = Pin<Box<dyn Io>>;

pub struct Connected {
    pub io: BoxIo,
    pub alpn_h2: bool,
    pub remote: SocketAddr,
    pub tls_version: Option<String>,
    pub dns: Duration,
    pub connect: Duration,
    pub tls: Duration,
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

/// Resolves, connects and (for https/wss) does the TLS handshake, timing each step.
pub async fn connect(url: &Url, verify_tls: bool, alpn: Alpn) -> AppResult<Connected> {
    let host = url.host_str().ok_or_else(|| AppError::msg("URL has no host"))?.to_string();
    let port = url.port_or_known_default().ok_or_else(|| AppError::msg("URL has no port"))?;
    let secure = matches!(url.scheme(), "https" | "wss");

    let t = Instant::now();
    let bare = host.trim_start_matches('[').trim_end_matches(']').to_string();
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((bare.as_str(), port))
        .await
        .map_err(|e| AppError::msg(format!("DNS lookup for {host} failed: {e}")))?
        .collect();
    let dns = t.elapsed();
    if addrs.is_empty() {
        return Err(AppError::msg(format!("DNS lookup for {host} returned no address")));
    }

    let t = Instant::now();
    let mut last_err = None;
    let mut stream = None;
    for a in &addrs {
        match TcpStream::connect(a).await {
            Ok(s) => {
                stream = Some((s, *a));
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let (tcp, remote) = stream.ok_or_else(|| AppError::msg(format!("connect to {host}:{port} failed: {}", last_err.map(|e| e.to_string()).unwrap_or_default())))?;
    tcp.set_nodelay(true).ok();
    let connect = t.elapsed();

    if !secure {
        return Ok(Connected { io: Box::pin(tcp), alpn_h2: false, remote, tls_version: None, dns, connect, tls: Duration::ZERO });
    }
    let t = Instant::now();
    let cfg = match alpn {
        Alpn::H2AndH1 => tls::http_config(!verify_tls),
        Alpn::H1 => tls::http1_config(!verify_tls),
    };
    let name = rustls::pki_types::ServerName::try_from(bare.clone()).map_err(|e| AppError::msg(format!("bad TLS server name {bare}: {e}")))?;
    let tls_stream = tokio_rustls::TlsConnector::from(cfg).connect(name, tcp).await.map_err(|e| AppError::msg(format!("TLS handshake with {host} failed: {e}")))?;
    let tls_time = t.elapsed();
    let (_, session) = tls_stream.get_ref();
    let alpn_h2 = session.alpn_protocol() == Some(b"h2");
    let tls_version = session.protocol_version().map(|v| format!("{v:?}").replace('_', "."));
    Ok(Connected { io: Box::pin(tls_stream), alpn_h2, remote, tls_version, dns, connect, tls: tls_time })
}

#[derive(Clone, Copy)]
pub enum Alpn {
    H2AndH1,
    H1,
}

pub enum Sender {
    H1(hyper::client::conn::http1::SendRequest<Full<Bytes>>),
    H2(hyper::client::conn::http2::SendRequest<Full<Bytes>>),
}

impl Sender {
    pub async fn send(&mut self, req: hyper::Request<Full<Bytes>>) -> AppResult<hyper::Response<Incoming>> {
        Ok(match self {
            Sender::H1(s) => s.send_request(req).await?,
            Sender::H2(s) => s.send_request(req).await?,
        })
    }
}

pub async fn handshake(c: BoxIo, h2: bool) -> AppResult<Sender> {
    let io = TokioIo::new(c);
    if h2 {
        let (sender, conn) = hyper::client::conn::http2::handshake(TokioExecutor::new(), io).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(Sender::H2(sender))
    } else {
        let (sender, conn) = hyper::client::conn::http1::handshake(io).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(Sender::H1(sender))
    }
}

/// Builds the hyper request. HTTP/1 wants origin-form plus a Host header; HTTP/2 wants the full URI.
pub fn build_request(method: &str, url: &Url, headers: &[(String, String)], body: Bytes, h2: bool, default_accept_encoding: bool) -> AppResult<hyper::Request<Full<Bytes>>> {
    let method = hyper::Method::from_bytes(method.trim().to_uppercase().as_bytes()).map_err(|e| AppError::msg(format!("bad method: {e}")))?;
    let target = if h2 {
        url.as_str().to_string()
    } else {
        let mut p = url.path().to_string();
        if let Some(q) = url.query() {
            p.push('?');
            p.push_str(q);
        }
        p
    };
    let mut b = hyper::Request::builder().method(method).uri(target);
    let has = |n: &str| headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(n));
    if !h2 && !has("host") {
        let host = url.host_str().unwrap_or_default();
        let hv = match url.port() {
            Some(p) => format!("{host}:{p}"),
            None => host.to_string(),
        };
        b = b.header("host", hv);
    }
    if !has("user-agent") {
        b = b.header("user-agent", concat!("DevKit/", env!("CARGO_PKG_VERSION")));
    }
    if !has("accept") {
        b = b.header("accept", "*/*");
    }
    if default_accept_encoding && !has("accept-encoding") {
        b = b.header("accept-encoding", "gzip, deflate");
    }
    if !body.is_empty() && !has("content-length") {
        b = b.header("content-length", body.len().to_string());
    }
    for (k, v) in headers {
        if k.trim().is_empty() {
            continue;
        }
        // HTTP/2 forbids connection-specific headers.
        if h2 && (k.eq_ignore_ascii_case("host") || k.eq_ignore_ascii_case("connection")) {
            continue;
        }
        b = b.header(k.trim(), v);
    }
    Ok(b.body(Full::new(body))?)
}

fn decode_body(raw: &[u8], encoding: Option<&str>) -> Vec<u8> {
    let mut out = Vec::new();
    let ok = match encoding.map(|e| e.trim().to_ascii_lowercase()) {
        Some(e) if e == "gzip" || e == "x-gzip" => flate2::read::MultiGzDecoder::new(raw).read_to_end(&mut out).is_ok(),
        Some(e) if e == "deflate" => {
            // "deflate" is zlib-wrapped by spec, raw deflate in practice: try both.
            flate2::read::ZlibDecoder::new(raw).read_to_end(&mut out).is_ok() || {
                out.clear();
                flate2::read::DeflateDecoder::new(raw).read_to_end(&mut out).is_ok()
            }
        }
        _ => return raw.to_vec(),
    };
    if ok { out } else { raw.to_vec() }
}

fn version_str(v: hyper::Version) -> &'static str {
    match v {
        hyper::Version::HTTP_09 => "HTTP/0.9",
        hyper::Version::HTTP_10 => "HTTP/1.0",
        hyper::Version::HTTP_11 => "HTTP/1.1",
        hyper::Version::HTTP_2 => "HTTP/2",
        hyper::Version::HTTP_3 => "HTTP/3",
        _ => "HTTP",
    }
}

pub async fn execute(req: HttpRequest) -> AppResult<HttpResponse> {
    let started = Instant::now();
    let mut url = Url::parse(req.url.trim())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(AppError::msg(format!("unsupported scheme '{}': use http or https", url.scheme())));
    }
    let mut method = req.method.clone();
    let mut headers = req.headers.clone();
    let mut body: Bytes = if let Some(m) = &req.multipart {
        body::multipart_body(m).await?
    } else if let Some(path) = &req.body_file {
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
            headers.push(("Content-Type".into(), body::mime_for(path).into()));
        }
        body::file_body(path).await?
    } else {
        match (&req.body_base64, &req.body) {
            (Some(b64), _) => Bytes::from(base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| AppError::msg(format!("body base64: {e}")))?),
            (None, Some(s)) => Bytes::from(s.clone()),
            _ => Bytes::new(),
        }
    };
    let mut hops = Vec::new();
    loop {
        let conn = connect(&url, req.verify_tls, Alpn::H2AndH1).await?;
        let (dns, connect_t, tls_t, remote, tls_version, h2) = (conn.dns, conn.connect, conn.tls, conn.remote, conn.tls_version.clone(), conn.alpn_h2);
        let mut sender = handshake(conn.io, h2).await?;
        let hreq = build_request(&method, &url, &headers, body.clone(), h2, true)?;
        let sent = Instant::now();
        let resp = sender.send(hreq).await?;
        let ttfb = sent.elapsed();
        let status = resp.status();

        let location = resp.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_string);
        if req.follow_redirects && status.is_redirection() && status != hyper::StatusCode::NOT_MODIFIED {
            if let Some(loc) = location.clone() {
                hops.push(Hop { url: url.to_string(), status: status.as_u16(), location: Some(loc.clone()) });
                if hops.len() as u32 > req.max_redirects {
                    return Err(AppError::msg(format!("too many redirects (>{})", req.max_redirects)));
                }
                let next = url.join(&loc)?;
                // 301/302/303 switch to GET without a body (what browsers and curl -L do); 307/308 replay as-is.
                if matches!(status.as_u16(), 301 | 302 | 303) && !method.eq_ignore_ascii_case("HEAD") {
                    method = "GET".into();
                    body = Bytes::new();
                    headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type") && !k.eq_ignore_ascii_case("content-length"));
                }
                if next.host_str() != url.host_str() {
                    headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization") && !k.eq_ignore_ascii_case("cookie"));
                }
                url = next;
                continue;
            }
        }

        let version = version_str(resp.version()).to_string();
        let resp_headers: Vec<(String, String)> = resp.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).to_string())).collect();
        let encoding = resp.headers().get("content-encoding").and_then(|v| v.to_str().ok()).map(str::to_string);

        let dl = Instant::now();
        let mut raw = Vec::new();
        let mut truncated = false;
        let mut incoming = resp.into_body();
        while let Some(frame) = incoming.frame().await {
            if let Ok(data) = frame?.into_data() {
                if raw.len() + data.len() > MAX_BODY {
                    raw.extend_from_slice(&data[..MAX_BODY - raw.len()]);
                    truncated = true;
                    break;
                }
                raw.extend_from_slice(&data);
            }
        }
        let download = dl.elapsed();
        let decoded = decode_body(&raw, encoding.as_deref());
        let (text, b64) = match String::from_utf8(decoded.clone()) {
            Ok(s) => (Some(s), None),
            Err(_) => (None, Some(base64::engine::general_purpose::STANDARD.encode(&decoded))),
        };
        return Ok(HttpResponse {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_string(),
            http_version: version,
            headers: resp_headers,
            body: text,
            body_base64: b64,
            body_size: raw.len(),
            decoded_size: decoded.len(),
            truncated,
            timing: Timing { dns_ms: ms(dns), connect_ms: ms(connect_t), tls_ms: ms(tls_t), ttfb_ms: ms(ttfb), download_ms: ms(download), total_ms: ms(started.elapsed()) },
            remote_addr: Some(remote.to_string()),
            tls_version,
            redirects: hops,
            final_url: url.to_string(),
        });
    }
}

/// In-flight requests, so the UI can cancel them.
#[derive(Default)]
pub struct HttpState {
    inflight: Mutex<HashMap<String, tokio::task::AbortHandle>>,
}

#[tauri::command]
pub async fn http_send(state: tauri::State<'_, HttpState>, id: String, req: HttpRequest) -> AppResult<HttpResponse> {
    let timeout = Duration::from_millis(req.timeout_ms.max(1));
    let task = tokio::spawn(async move { tokio::time::timeout(timeout, execute(req)).await });
    state.inflight.lock().unwrap().insert(id.clone(), task.abort_handle());
    let res = task.await;
    state.inflight.lock().unwrap().remove(&id);
    match res {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err(AppError::msg(format!("request timed out after {} ms", timeout.as_millis()))),
        Err(e) if e.is_cancelled() => Err(AppError::msg("request cancelled")),
        Err(e) => Err(AppError::msg(e.to_string())),
    }
}

#[tauri::command]
pub fn http_cancel(state: tauri::State<'_, HttpState>, id: String) -> bool {
    state.inflight.lock().unwrap().remove(&id).map(|h| h.abort()).is_some()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Minimal HTTP/1.1 server: answers each connection with the response `f` builds from the request head.
    pub async fn serve(f: fn(&str) -> Vec<u8>) -> String {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let mut n = 0;
                    loop {
                        let r = s.read(&mut buf[n..]).await.unwrap();
                        n += r;
                        if r == 0 || buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    s.write_all(&f(&head)).await.unwrap();
                    s.shutdown().await.ok();
                });
            }
        });
        format!("http://{addr}")
    }

    fn req(url: String) -> HttpRequest {
        HttpRequest { method: "GET".into(), url, headers: vec![], body: None, body_base64: None, body_file: None, multipart: None, timeout_ms: 5000, follow_redirects: true, max_redirects: 5, verify_tls: true }
    }

    #[tokio::test]
    async fn get_with_timing_and_headers() {
        let base = serve(|head| {
            assert!(head.starts_with("GET /hello?x=1 HTTP/1.1"));
            assert!(head.to_lowercase().contains("x-test: 42"));
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"ok\":true}".to_vec()
        })
        .await;
        let mut r = req(format!("{base}/hello?x=1"));
        r.headers.push(("X-Test".into(), "42".into()));
        let res = execute(r).await.unwrap();
        assert_eq!(res.status, 200);
        assert_eq!(res.body.as_deref(), Some("{\"ok\":true}"));
        assert_eq!(res.http_version, "HTTP/1.1");
        assert!(res.timing.total_ms >= res.timing.ttfb_ms);
        assert!(res.timing.tls_ms == 0.0);
        assert!(res.headers.iter().any(|(k, v)| k == "content-type" && v == "application/json"));
    }

    #[tokio::test]
    async fn follows_redirect_and_switches_to_get() {
        let base = serve(|head| {
            if head.starts_with("POST /old") {
                b"HTTP/1.1 302 Found\r\nlocation: /new\r\ncontent-length: 0\r\n\r\n".to_vec()
            } else if head.starts_with("GET /new") {
                b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi".to_vec()
            } else {
                b"HTTP/1.1 500 Bad\r\ncontent-length: 0\r\n\r\n".to_vec()
            }
        })
        .await;
        let mut r = req(format!("{base}/old"));
        r.method = "POST".into();
        r.body = Some("payload".into());
        let res = execute(r).await.unwrap();
        assert_eq!(res.status, 200);
        assert_eq!(res.redirects.len(), 1);
        assert_eq!(res.redirects[0].status, 302);
        assert!(res.final_url.ends_with("/new"));
    }

    #[tokio::test]
    async fn gzip_is_decoded() {
        let base = serve(|_| {
            use flate2::write::GzEncoder;
            use std::io::Write;
            let mut e = GzEncoder::new(Vec::new(), flate2::Compression::default());
            e.write_all(b"hello gzip world").unwrap();
            let z = e.finish().unwrap();
            let mut out = format!("HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: {}\r\n\r\n", z.len()).into_bytes();
            out.extend(z);
            out
        })
        .await;
        let res = execute(req(base)).await.unwrap();
        assert_eq!(res.body.as_deref(), Some("hello gzip world"));
        assert!(res.body_size != res.decoded_size);
    }

    #[tokio::test]
    async fn binary_file_body_is_sent_with_guessed_type() {
        let base = serve(|head| {
            let ok = head.starts_with("PUT /blob") && head.to_lowercase().contains("content-type: image/png") && head.to_lowercase().contains("content-length: 6");
            if ok { b"HTTP/1.1 204 No Content\r\n\r\n".to_vec() } else { b"HTTP/1.1 400 Bad\r\ncontent-length: 0\r\n\r\n".to_vec() }
        })
        .await;
        let dir = std::env::temp_dir().join(format!("devkit-http-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.png");
        std::fs::write(&f, [0x89, b'P', b'N', b'G', 0, 7]).unwrap();
        let mut r = req(format!("{base}/blob"));
        r.method = "PUT".into();
        r.body_file = Some(f.to_string_lossy().to_string());
        assert_eq!(execute(r).await.unwrap().status, 204);
    }

    #[tokio::test]
    async fn binary_response_is_base64() {
        let base = serve(|_| {
            let mut out = b"HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 4\r\n\r\n".to_vec();
            out.extend_from_slice(&[0x89, b'P', 0xff, 0]);
            out
        })
        .await;
        let res = execute(req(base)).await.unwrap();
        assert!(res.body.is_none());
        assert_eq!(res.body_base64.as_deref(), Some("iVD/AA=="));
        assert_eq!(res.decoded_size, 4);
    }

    #[tokio::test]
    async fn connection_refused_is_a_clear_error() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        drop(l);
        let err = execute(req(format!("http://{addr}/"))).await.unwrap_err().to_string();
        assert!(err.contains("connect to"), "{err}");
    }

    #[test]
    fn rejects_bad_scheme() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let err = rt.block_on(execute(req("ftp://x/".into()))).unwrap_err().to_string();
        assert!(err.contains("unsupported scheme"));
    }
}
