//! Kafka: topics and partitions with watermarks, consume from earliest/latest/offset/tail,
//! produce, live tail, and consumer groups with lag. Built on librdkafka (statically linked).
use crate::error::{AppError, AppResult};
use base64::Engine;
use rdkafka::admin::{AdminClient, AdminOptions, NewTopic, TopicReplication};
use rdkafka::client::DefaultClientContext;
use rdkafka::consumer::{BaseConsumer, Consumer};
use rdkafka::message::{Header, Headers, Message, OwnedHeaders};
use rdkafka::producer::{FutureProducer, FutureRecord};
use rdkafka::{ClientConfig, Offset, TopicPartitionList};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

const T: Duration = Duration::from_secs(10);

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KafkaConfig {
    pub bootstrap: String,
    /// PLAINTEXT (default), SASL_PLAINTEXT
    pub security_protocol: Option<String>,
    pub sasl_mechanism: Option<String>,
    pub sasl_username: Option<String>,
    pub sasl_password_secret: Option<String>,
    /// PEM file with the CA that signed the brokers' certificates (self-signed clusters).
    pub ssl_ca_file: Option<String>,
    /// Verify the broker certificate chain (default true).
    pub verify_tls: Option<bool>,
    /// Check that the certificate name matches the broker host (default true). Clusters whose
    /// certificates name the container (CN=kafka-1) instead of the public host need this off.
    pub verify_hostname: Option<bool>,
}

impl KafkaConfig {
    fn client(&self) -> AppResult<ClientConfig> {
        let mut c = ClientConfig::new();
        c.set("bootstrap.servers", &self.bootstrap).set("client.id", "devkit").set("socket.timeout.ms", "10000").set("log_level", "3");
        if let Some(p) = self.security_protocol.as_deref().filter(|s| !s.is_empty()) {
            c.set("security.protocol", p);
        }
        if let Some(m) = self.sasl_mechanism.as_deref().filter(|s| !s.is_empty()) {
            c.set("sasl.mechanism", m);
        }
        if let Some(u) = self.sasl_username.as_deref().filter(|s| !s.is_empty()) {
            c.set("sasl.username", u);
        }
        if let Some(n) = self.sasl_password_secret.as_deref().filter(|s| !s.is_empty()) {
            c.set("sasl.password", crate::secrets::require(n)?);
        }
        if self.security_protocol.as_deref().is_some_and(|p| p.ends_with("SSL")) {
            if let Some(ca) = self.ssl_ca_file.as_deref().filter(|s| !s.is_empty()) {
                c.set("ssl.ca.location", crate::files::expand_home(ca).to_string_lossy().to_string());
            }
            if self.verify_tls == Some(false) {
                c.set("enable.ssl.certificate.verification", "false");
            }
            if self.verify_tls == Some(false) || self.verify_hostname == Some(false) {
                c.set("ssl.endpoint.identification.algorithm", "none");
            }
        }
        Ok(c)
    }

    /// A consumer that never commits and never joins a real group.
    fn reader(&self) -> AppResult<BaseConsumer> {
        let mut c = self.client()?;
        c.set("group.id", format!("devkit-reader-{}", uuid::Uuid::new_v4())).set("enable.auto.commit", "false").set("enable.auto.offset.store", "false").set("enable.partition.eof", "false");
        Ok(c.create()?)
    }
}

pub struct KafkaConn {
    cfg: KafkaConfig,
    meta: BaseConsumer,
    admin: AdminClient<DefaultClientContext>,
    producer: FutureProducer,
}

#[derive(Default)]
pub struct KafkaState {
    conns: Mutex<HashMap<String, Arc<KafkaConn>>>,
    tails: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl KafkaState {
    fn get(&self, id: &str) -> AppResult<Arc<KafkaConn>> {
        self.conns.lock().unwrap().get(id).cloned().ok_or_else(|| AppError::msg("not connected"))
    }
}

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> AppResult<R> + Send + 'static) -> AppResult<R> {
    tokio::task::spawn_blocking(f).await.map_err(|e| AppError::msg(e.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterInfo {
    pub brokers: Vec<(i32, String)>,
    pub topic_count: usize,
}

#[tauri::command]
pub async fn kafka_connect(state: tauri::State<'_, KafkaState>, id: String, config: KafkaConfig) -> AppResult<ClusterInfo> {
    let cfg = config.clone();
    let conn = blocking(move || {
        let meta = cfg.reader()?;
        let admin: AdminClient<DefaultClientContext> = cfg.client()?.create()?;
        let producer: FutureProducer = cfg.client()?.set("message.timeout.ms", "10000").create()?;
        Ok(KafkaConn { cfg, meta, admin, producer })
    })
    .await?;
    let conn = Arc::new(conn);
    let c = conn.clone();
    let info = blocking(move || {
        let md = c.meta.fetch_metadata(None, T)?;
        Ok(ClusterInfo { brokers: md.brokers().iter().map(|b| (b.id(), format!("{}:{}", b.host(), b.port()))).collect(), topic_count: md.topics().len() })
    })
    .await?;
    state.conns.lock().unwrap().insert(id, conn);
    Ok(info)
}

#[tauri::command]
pub fn kafka_disconnect(state: tauri::State<'_, KafkaState>, id: String) {
    state.conns.lock().unwrap().remove(&id);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionInfo {
    pub id: i32,
    pub leader: i32,
    pub replicas: Vec<i32>,
    pub isr: Vec<i32>,
    pub low: i64,
    pub high: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicInfo {
    pub name: String,
    pub internal: bool,
    pub partitions: Vec<PartitionInfo>,
    pub messages: i64,
}

#[tauri::command]
pub async fn kafka_topics(state: tauri::State<'_, KafkaState>, id: String) -> AppResult<Vec<TopicInfo>> {
    let c = state.get(&id)?;
    blocking(move || {
        let md = c.meta.fetch_metadata(None, T)?;
        let mut out = vec![];
        for t in md.topics() {
            let mut parts = vec![];
            for p in t.partitions() {
                let (low, high) = c.meta.fetch_watermarks(t.name(), p.id(), T).unwrap_or((-1, -1));
                parts.push(PartitionInfo { id: p.id(), leader: p.leader(), replicas: p.replicas().to_vec(), isr: p.isr().to_vec(), low, high });
            }
            parts.sort_by_key(|p| p.id);
            let messages = parts.iter().map(|p| (p.high - p.low).max(0)).sum();
            out.push(TopicInfo { name: t.name().to_string(), internal: t.name().starts_with("__"), partitions: parts, messages });
        }
        out.sort_by(|a, b| a.internal.cmp(&b.internal).then(a.name.cmp(&b.name)));
        Ok(out)
    })
    .await
}

#[tauri::command]
pub async fn kafka_create_topic(state: tauri::State<'_, KafkaState>, id: String, name: String, partitions: i32, replication: i32) -> AppResult<()> {
    let c = state.get(&id)?;
    let topic = NewTopic::new(&name, partitions, TopicReplication::Fixed(replication));
    let res = c.admin.create_topics([&topic], &AdminOptions::new().operation_timeout(Some(T))).await?;
    for r in res {
        r.map_err(|(t, code)| AppError::msg(format!("create topic {t}: {code}")))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn kafka_delete_topic(state: tauri::State<'_, KafkaState>, id: String, name: String) -> AppResult<()> {
    let c = state.get(&id)?;
    let res = c.admin.delete_topics(&[&name], &AdminOptions::new().operation_timeout(Some(T))).await?;
    for r in res {
        r.map_err(|(t, code)| AppError::msg(format!("delete topic {t}: {code}")))?;
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KMessage {
    pub partition: i32,
    pub offset: i64,
    pub timestamp: Option<i64>,
    pub key: Option<String>,
    pub value: Option<String>,
    /// True when key/value were not UTF-8 and are base64 instead.
    pub binary: bool,
    pub headers: Vec<(String, String)>,
    pub size: usize,
}

fn text_or_b64(b: Option<&[u8]>, binary: &mut bool) -> Option<String> {
    b.map(|bytes| match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            *binary = true;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        }
    })
}

fn to_kmessage<M: Message>(m: &M) -> KMessage {
    let mut binary = false;
    let key = text_or_b64(m.key(), &mut binary);
    let value = text_or_b64(m.payload(), &mut binary);
    let headers = m
        .headers()
        .map(|h| h.iter().map(|x| (x.key.to_string(), x.value.map(|v| String::from_utf8_lossy(v).to_string()).unwrap_or_default())).collect())
        .unwrap_or_default();
    KMessage { partition: m.partition(), offset: m.offset(), timestamp: m.timestamp().to_millis(), size: m.payload().map(|p| p.len()).unwrap_or(0), key, value, binary, headers }
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConsumeRequest {
    pub topic: String,
    /// None = all partitions
    pub partitions: Option<Vec<i32>>,
    /// "earliest" | "latest" | "offset" | "tail"
    pub start: String,
    /// Absolute offset for "offset", number of messages per partition for "tail".
    pub value: Option<i64>,
    pub max_messages: Option<usize>,
    pub timeout_ms: Option<u64>,
}

fn assignment(c: &BaseConsumer, req: &ConsumeRequest) -> AppResult<(TopicPartitionList, usize)> {
    let md = c.fetch_metadata(Some(&req.topic), T)?;
    let topic = md.topics().iter().find(|t| t.name() == req.topic).ok_or_else(|| AppError::msg(format!("topic {} not found", req.topic)))?;
    if let Some(err) = topic.error() {
        return Err(AppError::msg(format!("topic {}: {:?}", req.topic, err)));
    }
    let mut tpl = TopicPartitionList::new();
    let mut expected = 0usize;
    for p in topic.partitions() {
        if req.partitions.as_ref().is_some_and(|ps| !ps.contains(&p.id())) {
            continue;
        }
        let (low, high) = c.fetch_watermarks(&req.topic, p.id(), T)?;
        let off = match req.start.as_str() {
            "earliest" => {
                expected += (high - low).max(0) as usize;
                Offset::Beginning
            }
            "latest" => Offset::End,
            "offset" => {
                let o = req.value.unwrap_or(0).clamp(low, high);
                expected += (high - o).max(0) as usize;
                Offset::Offset(o)
            }
            "tail" => {
                let n = req.value.unwrap_or(20).max(1);
                let o = (high - n).max(low);
                expected += (high - o).max(0) as usize;
                Offset::Offset(o)
            }
            other => return Err(AppError::msg(format!("unknown start {other}"))),
        };
        tpl.add_partition_offset(&req.topic, p.id(), off)?;
    }
    Ok((tpl, expected))
}

/// One-shot read: stops at `max_messages`, when all existing messages were read, or after `timeout_ms`.
#[tauri::command]
pub async fn kafka_consume(state: tauri::State<'_, KafkaState>, id: String, req: ConsumeRequest) -> AppResult<Vec<KMessage>> {
    let conn = state.get(&id)?;
    blocking(move || {
        let c = conn.cfg.reader()?;
        let (tpl, expected) = assignment(&c, &req)?;
        c.assign(&tpl)?;
        let max = req.max_messages.unwrap_or(200).clamp(1, 50_000);
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms.unwrap_or(4000));
        let mut out = vec![];
        // "latest" means: wait for new messages until the deadline.
        let goal = if req.start == "latest" { max } else { expected.min(max) };
        while out.len() < goal && Instant::now() < deadline {
            match c.poll(Duration::from_millis(200)) {
                Some(Ok(m)) => out.push(to_kmessage(&m)),
                Some(Err(e)) => return Err(e.into()),
                None => {}
            }
        }
        out.sort_by_key(|m| (m.timestamp.unwrap_or(0), m.partition, m.offset));
        Ok(out)
    })
    .await
}

/// Live tail: streams new messages to the UI until `kafka_stop_tail`.
#[tauri::command]
pub async fn kafka_tail(state: tauri::State<'_, KafkaState>, id: String, tail_id: String, topic: String, on_message: Channel<KMessage>) -> AppResult<()> {
    let conn = state.get(&id)?;
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(old) = state.tails.lock().unwrap().insert(tail_id, stop.clone()) {
        old.store(true, Ordering::Relaxed);
    }
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let c = conn.cfg.reader()?;
        let req = ConsumeRequest { topic, partitions: None, start: "latest".into(), value: None, max_messages: None, timeout_ms: None };
        let (tpl, _) = assignment(&c, &req)?;
        c.assign(&tpl)?;
        while !stop.load(Ordering::Relaxed) {
            if let Some(Ok(m)) = c.poll(Duration::from_millis(250)) {
                if on_message.send(to_kmessage(&m)).is_err() {
                    break;
                }
            }
        }
        Ok(())
    });
    Ok(())
}

#[tauri::command]
pub fn kafka_stop_tail(state: tauri::State<'_, KafkaState>, tail_id: String) {
    if let Some(s) = state.tails.lock().unwrap().remove(&tail_id) {
        s.store(true, Ordering::Relaxed);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProduceRequest {
    pub topic: String,
    pub partition: Option<i32>,
    pub key: Option<String>,
    pub value: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

#[derive(Serialize)]
pub struct Produced {
    pub partition: i32,
    pub offset: i64,
}

#[tauri::command]
pub async fn kafka_produce(state: tauri::State<'_, KafkaState>, id: String, req: ProduceRequest) -> AppResult<Produced> {
    let c = state.get(&id)?;
    let mut headers = OwnedHeaders::new();
    for (k, v) in &req.headers {
        if !k.is_empty() {
            headers = headers.insert(Header { key: k, value: Some(v.as_bytes()) });
        }
    }
    let mut rec = FutureRecord::to(&req.topic).payload(req.value.as_bytes()).headers(headers);
    if let Some(k) = req.key.as_deref().filter(|k| !k.is_empty()) {
        rec = rec.key(k.as_bytes());
    }
    if let Some(p) = req.partition {
        rec = rec.partition(p);
    }
    let d = c.producer.send(rec, T).await.map_err(|(e, _)| AppError::from(e))?;
    Ok(Produced { partition: d.partition, offset: d.offset })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupLag {
    pub topic: String,
    pub partition: i32,
    pub committed: i64,
    pub high: i64,
    pub lag: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupInfo {
    pub name: String,
    pub state: String,
    pub protocol: String,
    pub members: Vec<(String, String, String)>,
    pub offsets: Vec<GroupLag>,
    pub total_lag: i64,
}

/// Lists consumer groups; lag = high watermark − committed offset, per partition the group has committed.
#[tauri::command]
pub async fn kafka_groups(state: tauri::State<'_, KafkaState>, id: String) -> AppResult<Vec<GroupInfo>> {
    let c = state.get(&id)?;
    blocking(move || {
        let groups = c.meta.fetch_group_list(None, T)?;
        let md = c.meta.fetch_metadata(None, T)?;
        let mut all = TopicPartitionList::new();
        for t in md.topics().iter().filter(|t| !t.name().starts_with("__")) {
            for p in t.partitions() {
                all.add_partition(t.name(), p.id());
            }
        }
        let mut out = vec![];
        for g in groups.groups() {
            if g.protocol_type() != "consumer" && !g.protocol_type().is_empty() {
                continue;
            }
            let mut gc = c.cfg.client()?;
            gc.set("group.id", g.name()).set("enable.auto.commit", "false");
            let gconsumer: BaseConsumer = gc.create()?;
            let committed = gconsumer.committed_offsets(all.clone(), T)?;
            let mut offsets = vec![];
            for e in committed.elements() {
                if let Offset::Offset(o) = e.offset() {
                    let (_, high) = c.meta.fetch_watermarks(e.topic(), e.partition(), T).unwrap_or((0, o));
                    offsets.push(GroupLag { topic: e.topic().to_string(), partition: e.partition(), committed: o, high, lag: (high - o).max(0) });
                }
            }
            let total_lag = offsets.iter().map(|o| o.lag).sum();
            out.push(GroupInfo {
                name: g.name().to_string(),
                state: g.state().to_string(),
                protocol: g.protocol().to_string(),
                members: g.members().iter().map(|m| (m.id().to_string(), m.client_id().to_string(), m.client_host().to_string())).collect(),
                offsets,
                total_lag,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    })
    .await
}
