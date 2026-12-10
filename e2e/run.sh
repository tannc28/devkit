#!/usr/bin/env bash
# Runs the in-app E2E scenario against the local services and saves screenshots to e2e/screenshots.
# Needs: ./services.sh up, a binary built with `npm run tauri build -- --debug --no-bundle --features e2e`.
set -euo pipefail
cd "$(dirname "$0")"
BIN=${BIN:-../src-tauri/target/debug/devkit}
TMP=$(mktemp -d /tmp/devkit-e2e.XXXXXX)
mkdir -p screenshots

PIDS=()
trap '[[ ${#PIDS[@]} -gt 0 ]] && kill "${PIDS[@]}" 2>/dev/null; true' EXIT

# Echo server (HTTP / WebSocket / SSE)
if ! curl -s -o /dev/null 127.0.0.1:58080/status; then
  node echo-server.mjs 58080 >"$TMP/echo.log" 2>&1 &
  PIDS+=($!)
  sleep 0.5
fi

# SQL Server and ClickHouse take a few seconds after the container starts before they accept queries.
for _ in $(seq 1 60); do
  docker exec devkit-test-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P Devkit-Passw0rd -Q "SELECT 1" >/dev/null 2>&1 &&
    [[ $(curl -s 127.0.0.1:58123/ping) == "Ok." ]] && break
  sleep 1
done

# MQTT: one retained message, and a heartbeat every second for the length of the run.
MPUB=(docker exec devkit-test-mqtt mosquitto_pub -u devkit -P devkit)
"${MPUB[@]}" -r -q 1 -t devkit/e2e/config -m '{"mode":"auto","interval":1}'
(i=0; while true; do i=$((i + 1)); "${MPUB[@]}" -t devkit/e2e/heartbeat -m "{\"n\":$i,\"source\":\"run.sh\"}" >/dev/null 2>&1; sleep 1; done) &
PIDS+=($!)

# Kafka: a topic with messages and a consumer group that has committed part of them (so lag > 0).
KCLI=(docker run --rm -i --network host --name devkit-test-kafka-cli apache/kafka:3.9.0)
"${KCLI[@]}" /opt/kafka/bin/kafka-topics.sh </dev/null --bootstrap-server localhost:59092 --create --if-not-exists --topic orders --partitions 3 --replication-factor 1 >/dev/null
if [[ $("${KCLI[@]}" /opt/kafka/bin/kafka-get-offsets.sh </dev/null --bootstrap-server localhost:59092 --topic orders | awk -F: '{s+=$3} END {print s+0}') -lt 30 ]]; then
  for i in $(seq 1 30); do echo "order-$i|{\"id\":$i,\"sku\":\"SKU-$((i % 7))\",\"qty\":$((i % 4 + 1)),\"status\":\"created\"}"; done |
    "${KCLI[@]}" /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server localhost:59092 --topic orders --property parse.key=true --property key.separator='|' >/dev/null
  "${KCLI[@]}" /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server localhost:59092 --topic orders --group billing-service --from-beginning --max-messages 12 --timeout-ms 15000 </dev/null >/dev/null 2>&1 || true
fi

export DEVKIT_E2E_SCRIPT="$PWD/scenario.js"
export DEVKIT_E2E_OUT="$PWD/screenshots"
export DEVKIT_E2E_TMP="$TMP"
export DEVKIT_WORKSPACE="$TMP/workspace"
export XDG_DATA_HOME="$TMP/data" XDG_CACHE_HOME="$TMP/cache"
echo "e2e tmp: $TMP"
set +e
timeout 300 "$BIN" >"$TMP/app.log" 2>&1; grep -E "^\[e2e\]" "$TMP/app.log" | tee "$TMP/e2e.log"
set -e
# An exception that aborts the scenario logs "FAILED: …" and must fail the run too.
FAILS=$(grep -cE ' FAIL |FAILED:' "$TMP/e2e.log" || true)
PASSES=$(grep -c ' PASS ' "$TMP/e2e.log" || true)
echo "e2e: $PASSES passed, $FAILS failed"
[[ "$FAILS" == "0" && "$PASSES" -gt 0 ]]
