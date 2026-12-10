// Read-only connectivity check for every connection listed in $DEVKIT_E2E_TMP/connections.json
// (connections.yaml converted to JSON). Postgres also reports whether the session is read-only.
const conns = JSON.parse(await e2e.invoke("read_text_file", { path: `${E2E_TMP}/connections.json` }));
const row = async (kind, name, ok, detail) => e2e.log(`${ok ? "PASS" : "FAIL"} ${kind} | ${name} | ${detail}`);
for (const c of conns.db ?? []) {
  try {
    const info = await e2e.invoke("db_connect", { id: c.id, config: c.config });
    const q = c.config.kind === "postgres" ? "select current_user, current_database(), current_setting('default_transaction_read_only') as read_only" : "select current_user()";
    const r = await e2e.invoke("db_query", { id: c.id, sql: q, limit: 5 });
    const s = await e2e.invoke("db_schema", { id: c.id });
    const tables = s.schemas.reduce((n, x) => n + x.tables.length, 0);
    await row("db", c.name, true, `${info.serverVersion.split(" on ")[0]} · ${JSON.stringify(r.results[0].rows[0])} · ${s.schemas.length} schemas, ${tables} tables${info.viaSsh ? " · via SSH" : ""}`);
    await e2e.invoke("db_disconnect", { id: c.id });
  } catch (e) {
    await row("db", c.name, false, String(e).slice(0, 160));
  }
}
for (const c of conns.redis ?? []) {
  try {
    const i = await e2e.invoke("redis_connect", { id: c.id, config: c.config });
    const page = await e2e.invoke("redis_scan", { id: c.id, cursor: "0", pattern: "*", count: 200, typeFilter: null });
    await row("redis", c.name, true, `Redis ${i.version} · ${i.dbSize} keys · first SCAN page ${page.keys.length} keys`);
    await e2e.invoke("redis_disconnect", { id: c.id });
  } catch (e) {
    await row("redis", c.name, false, String(e).slice(0, 160));
  }
}
for (const c of conns.kafka ?? []) {
  try {
    const i = await e2e.invoke("kafka_connect", { id: c.id, config: c.config });
    const topics = await e2e.invoke("kafka_topics", { id: c.id });
    const msgs = topics.reduce((n, t) => n + t.messages, 0);
    await row("kafka", c.name, true, `${i.brokers.length} broker(s) · ${topics.length} topics · ${msgs} messages retained`);
    await e2e.invoke("kafka_disconnect", { id: c.id });
  } catch (e) {
    await row("kafka", c.name, false, String(e).slice(0, 160));
  }
}
await e2e.exit(0);
