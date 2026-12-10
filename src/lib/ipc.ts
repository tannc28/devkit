import { invoke, Channel } from "@tauri-apps/api/core";

/** True when running inside the Tauri webview (false in plain-browser tests). */
export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return JSON.stringify(e);
}

/* ---------------- app / secrets / files ---------------- */
export const app = {
  info: () => invoke<{ version: string; os: string; arch: string }>("app_info"),
  reportFirstPaint: (ms: number) => invoke("report_first_paint", { msSinceNavigation: ms }),
};

export const secrets = {
  set: (name: string, value: string) => invoke<void>("secret_set", { name, value }),
  get: (name: string) => invoke<string | null>("secret_get", { name }),
  exists: (name: string) => invoke<boolean>("secret_exists", { name }),
  delete: (name: string) => invoke<void>("secret_delete", { name }),
};

export interface FileEntry {
  path: string;
  is_dir: boolean;
}
export const files = {
  defaultRoot: () => invoke<string>("ws_default_root"),
  list: (root: string) => invoke<FileEntry[]>("ws_list", { root }),
  read: (root: string, path: string) => invoke<string>("ws_read", { root, path }),
  write: (root: string, path: string, content: string) => invoke<void>("ws_write", { root, path, content }),
  remove: (root: string, path: string) => invoke<void>("ws_delete", { root, path }),
  rename: (root: string, from: string, to: string) => invoke<void>("ws_rename", { root, from, to }),
  readAny: (path: string) => invoke<string>("read_text_file", { path }),
  writeAny: (path: string, content: string) => invoke<void>("write_text_file", { path, content }),
};

export const hashText = (text: string, hmacKey?: string) => invoke<[string, string][]>("hash_text", { text, hmacKey: hmacKey || null });

/* ---------------- HTTP ---------------- */
export interface HttpRequestWire {
  method: string;
  url: string;
  headers: [string, string][];
  body?: string | null;
  bodyBase64?: string | null;
  /** Raw body read from this file by the backend at send time. */
  bodyFile?: string | null;
  /** multipart/form-data assembled by the backend; file parts are read from disk at send time. */
  multipart?: { boundary: string; parts: MultipartPart[] } | null;
  timeoutMs?: number;
  followRedirects?: boolean;
  maxRedirects?: number;
  verifyTls?: boolean;
}
export interface MultipartPart {
  name: string;
  value?: string;
  file?: string;
  filename?: string;
  contentType?: string;
}
export interface Timing {
  dnsMs: number;
  connectMs: number;
  tlsMs: number;
  ttfbMs: number;
  downloadMs: number;
  totalMs: number;
}
export interface HttpResponseWire {
  status: number;
  statusText: string;
  httpVersion: string;
  headers: [string, string][];
  body: string | null;
  bodyBase64: string | null;
  bodySize: number;
  decodedSize: number;
  truncated: boolean;
  timing: Timing;
  remoteAddr: string | null;
  tlsVersion: string | null;
  redirects: { url: string; status: number; location: string | null }[];
  finalUrl: string;
}
export const http = {
  send: (id: string, req: HttpRequestWire) => invoke<HttpResponseWire>("http_send", { id, req }),
  cancel: (id: string) => invoke<boolean>("http_cancel", { id }),
  fileMeta: (path: string) => invoke<{ name: string; size: number; contentType: string }>("file_meta", { path }),
  /** Writes a response body to disk; returns the number of bytes written. */
  saveBody: (path: string, body: { text?: string | null; base64?: string | null }) => invoke<number>("save_body", { path, text: body.text ?? null, base64: body.base64 ?? null }),
};

export type RtEvent =
  | { kind: "open"; status: number; headers: [string, string][]; elapsedMs: number }
  | { kind: "message"; event: string | null; data: string; id: string | null; binary: boolean; atMs: number }
  | { kind: "sent"; data: string; binary: boolean; atMs: number }
  | { kind: "error"; message: string }
  | { kind: "close"; code: number | null; reason: string };

export interface StreamRequestWire {
  url: string;
  headers: [string, string][];
  verifyTls?: boolean;
  method?: string;
  body?: string;
}
export const realtime = {
  sse: (id: string, req: StreamRequestWire, onEvent: (e: RtEvent) => void) => {
    const ch = new Channel<RtEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("sse_connect", { id, req, onEvent: ch });
  },
  ws: (id: string, req: StreamRequestWire, onEvent: (e: RtEvent) => void) => {
    const ch = new Channel<RtEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("ws_connect", { id, req, onEvent: ch });
  },
  wsSend: (id: string, data: string, binary = false) => invoke<void>("ws_send", { id, data, binary }),
  close: (id: string) => invoke<void>("rt_close", { id }),
};

/* ---------------- Database ---------------- */
export type DbKind = "postgres" | "mysql" | "sqlite" | "mssql" | "clickhouse";
export interface SshConfigWire {
  host: string;
  port?: number;
  user: string;
  auth: "password" | "key";
  passwordSecret?: string;
  keyPath?: string;
  passphraseSecret?: string;
}
export interface DbConfigWire {
  kind: DbKind;
  host?: string;
  port?: number;
  user?: string;
  passwordSecret?: string;
  database?: string;
  path?: string;
  ssl?: "disable" | "require" | "verify-full";
  /** SQL Server: accept the server certificate without validating it. */
  trustServerCert?: boolean;
  ssh?: SshConfigWire | null;
  /** Read-only session: for shared environments. */
  readOnly?: boolean;
}
export type DbValue = string | number | boolean | null;
export interface ResultSet {
  columns: { name: string; type: string }[];
  rows: DbValue[][];
  rowsAffected: number | null;
  rowCount: number;
  truncated: boolean;
  statement: string;
}
export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  pk: boolean;
}
export interface TableInfo {
  name: string;
  kind: "table" | "view";
  columns: ColumnInfo[];
}
export interface DbSchema {
  schemas: { name: string; tables: TableInfo[] }[];
  defaultSchema: string | null;
}
export interface RowEdit {
  op: "update" | "delete" | "insert";
  schema?: string | null;
  table: string;
  key: [string, DbValue][];
  values: [string, DbValue][];
}
export type DbObjectKind = "table" | "view" | "matview" | "function" | "procedure" | "sequence";
export interface DbObject {
  name: string;
  kind: DbObjectKind;
  detail: string;
  /** What `ddl` needs to find the object again (PostgreSQL routine oid). */
  ident: string;
}
export interface ForeignKey {
  name: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}
export interface TableDetails {
  columns: { name: string; dataType: string; nullable: boolean; default: string | null; pk: boolean }[];
  indexes: { name: string; columns: string; unique: boolean; primary: boolean; definition: string }[];
  foreignKeys: ForeignKey[];
  triggers: { name: string; timing: string; event: string; definition: string }[];
}
export interface ExplainOutput {
  /** json: PostgreSQL, MySQL, ClickHouse · xml: SQL Server showplan · rows: SQLite */
  format: "json" | "xml" | "rows";
  statement: string;
  raw: string;
  rows: DbValue[][];
}
export interface TxState {
  manual: boolean;
  inTx: boolean;
}
export const db = {
  databases: (id: string) => invoke<string[]>("db_databases", { id }),
  objects: (id: string, schema: string) => invoke<DbObject[]>("db_objects", { id, schema }),
  tableDetails: (id: string, schema: string, table: string) => invoke<TableDetails>("db_table_details", { id, schema, table }),
  foreignKeys: (id: string, schema: string) => invoke<ForeignKey[]>("db_foreign_keys", { id, schema }),
  ddl: (id: string, schema: string, name: string, kind: DbObjectKind, ident?: string) => invoke<string>("db_ddl", { id, schema, name, kind, ident: ident || null }),
  explain: (id: string, sql: string) => invoke<ExplainOutput>("db_explain", { id, sql }),
  tablePage: (id: string, p: { schema: string | null; table: string; filter: string; order: string; limit: number; offset: number }) => invoke<{ result: ResultSet; total: number; sql: string }>("db_table_page", { id, ...p }),
  setTxMode: (id: string, manual: boolean) => invoke<TxState>("db_set_tx_mode", { id, manual }),
  endTx: (id: string, commit: boolean) => invoke<TxState>("db_end_tx", { id, commit }),
  connect: (id: string, config: DbConfigWire) => invoke<{ serverVersion: string; viaSsh: string | null }>("db_connect", { id, config }),
  disconnect: (id: string) => invoke<void>("db_disconnect", { id }),
  schema: (id: string) => invoke<DbSchema>("db_schema", { id }),
  query: (id: string, sql: string, limit?: number) => invoke<{ results: ResultSet[]; elapsedMs: number; inTx: boolean }>("db_query", { id, sql, limit }),
  cancel: (id: string) => invoke<void>("db_cancel", { id }),
  applyEdits: (id: string, edits: RowEdit[], dryRun: boolean) => invoke<{ statements: string[]; applied: boolean }>("db_apply_edits", { id, edits, dryRun }),
};

/* ---------------- Redis ---------------- */
export interface RedisConfigWire {
  host: string;
  port?: number;
  username?: string;
  passwordSecret?: string;
  db?: number;
  tls?: boolean;
  ssh?: SshConfigWire | null;
}
export interface RedisKey {
  key: string;
  type: string;
  ttl: number;
}
export interface RedisValue {
  key: string;
  type: string;
  ttl: number;
  length: number;
  value: unknown;
  truncated: boolean;
  encoding: string | null;
  memory: number | null;
}
export const redis = {
  connect: (id: string, config: RedisConfigWire) => invoke<{ version: string; mode: string; dbSize: number; keyspace: [string, string][] }>("redis_connect", { id, config }),
  disconnect: (id: string) => invoke<void>("redis_disconnect", { id }),
  scan: (id: string, cursor: string, pattern: string, count: number, typeFilter?: string) => invoke<{ cursor: string; keys: RedisKey[] }>("redis_scan", { id, cursor, pattern, count, typeFilter: typeFilter || null }),
  get: (id: string, key: string) => invoke<RedisValue>("redis_get", { id, key }),
  setTtl: (id: string, key: string, seconds: number) => invoke<boolean>("redis_set_ttl", { id, key, seconds }),
  exec: (id: string, line: string) => invoke<{ ok: boolean; value: unknown; elapsed_ms: number }>("redis_exec", { id, line }),
};

/* ---------------- Kafka ---------------- */
export interface KafkaConfigWire {
  bootstrap: string;
  securityProtocol?: string;
  saslMechanism?: string;
  saslUsername?: string;
  saslPasswordSecret?: string;
  sslCaFile?: string;
  verifyTls?: boolean;
  verifyHostname?: boolean;
}
export interface KPartition {
  id: number;
  leader: number;
  replicas: number[];
  isr: number[];
  low: number;
  high: number;
}
export interface KTopic {
  name: string;
  internal: boolean;
  partitions: KPartition[];
  messages: number;
}
export interface KMessage {
  partition: number;
  offset: number;
  timestamp: number | null;
  key: string | null;
  value: string | null;
  binary: boolean;
  headers: [string, string][];
  size: number;
}
export interface KGroup {
  name: string;
  state: string;
  protocol: string;
  members: [string, string, string][];
  offsets: { topic: string; partition: number; committed: number; high: number; lag: number }[];
  totalLag: number;
}
export interface ConsumeReq {
  topic: string;
  partitions?: number[] | null;
  start: "earliest" | "latest" | "offset" | "tail";
  value?: number | null;
  maxMessages?: number;
  timeoutMs?: number;
}
export const kafka = {
  connect: (id: string, config: KafkaConfigWire) => invoke<{ brokers: [number, string][]; topicCount: number }>("kafka_connect", { id, config }),
  disconnect: (id: string) => invoke<void>("kafka_disconnect", { id }),
  topics: (id: string) => invoke<KTopic[]>("kafka_topics", { id }),
  createTopic: (id: string, name: string, partitions: number, replication: number) => invoke<void>("kafka_create_topic", { id, name, partitions, replication }),
  deleteTopic: (id: string, name: string) => invoke<void>("kafka_delete_topic", { id, name }),
  consume: (id: string, req: ConsumeReq) => invoke<KMessage[]>("kafka_consume", { id, req }),
  tail: (id: string, tailId: string, topic: string, onMessage: (m: KMessage) => void) => {
    const ch = new Channel<KMessage>();
    ch.onmessage = onMessage;
    return invoke<void>("kafka_tail", { id, tailId, topic, onMessage: ch });
  },
  stopTail: (tailId: string) => invoke<void>("kafka_stop_tail", { tailId }),
  produce: (id: string, req: { topic: string; partition?: number | null; key?: string; value: string; headers: [string, string][] }) => invoke<{ partition: number; offset: number }>("kafka_produce", { id, req }),
  groups: (id: string) => invoke<KGroup[]>("kafka_groups", { id }),
};

/* ---------------- MQTT ---------------- */
export interface MqttConfigWire {
  host: string;
  port?: number;
  /** Empty = a random devkit-… id per connect. */
  clientId?: string;
  username?: string;
  passwordSecret?: string;
  tls?: boolean;
  /** PEM CA file; empty = system trust store. */
  caFile?: string;
  verifyCert?: boolean;
  /** TLS server name (SNI); empty = host. */
  serverName?: string;
  keepAliveSecs?: number;
  /** Publishing is refused by the backend. */
  readOnly?: boolean;
  ssh?: SshConfigWire | null;
}
export interface MqttMessage {
  topic: string;
  payload: string;
  binary: boolean;
  truncated: boolean;
  qos: number;
  retain: boolean;
  dup: boolean;
  size: number;
  atMs: number;
}
export type MqttEvent = { kind: "messages"; items: MqttMessage[] } | { kind: "connected"; sessionPresent: boolean } | { kind: "error"; message: string };
export const mqtt = {
  connect: (id: string, config: MqttConfigWire, onEvent: (e: MqttEvent) => void) => {
    const ch = new Channel<MqttEvent>();
    ch.onmessage = onEvent;
    return invoke<{ clientId: string; route: string; readOnly: boolean }>("mqtt_connect", { id, config, onEvent: ch });
  },
  disconnect: (id: string) => invoke<void>("mqtt_disconnect", { id }),
  /** Resolves with the QoS the broker granted. */
  subscribe: (id: string, filter: string, qos: number) => invoke<number>("mqtt_subscribe", { id, filter, qosLevel: qos }),
  unsubscribe: (id: string, filter: string) => invoke<void>("mqtt_unsubscribe", { id, filter }),
  publish: (id: string, p: { topic: string; payload: string; qos: number; retain: boolean }) => invoke<void>("mqtt_publish", { id, topic: p.topic, payload: p.payload, qosLevel: p.qos, retain: p.retain }),
};

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
