#!/usr/bin/env bash
# Starts (or removes, with "down") the local services the E2E checks run against.
# Every container is named devkit-test-* and bound to 127.0.0.1 only.
set -euo pipefail
NET=devkit-test-net
if [[ "${1:-up}" == "down" ]]; then
  docker rm -f devkit-test-pg devkit-test-mysql devkit-test-mssql devkit-test-clickhouse devkit-test-mongo devkit-test-redis devkit-test-kafka devkit-test-ssh devkit-test-mqtt >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  exit 0
fi
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
run() { local name=$1; shift; docker ps -a --format '{{.Names}}' | grep -qx "$name" || docker run -d --name "$name" --network "$NET" "$@" >/dev/null; }

run devkit-test-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=devkit -e POSTGRES_DB=shop postgres:16-alpine
run devkit-test-mysql -p 127.0.0.1:53306:3306 -e MYSQL_ROOT_PASSWORD=devkit -e MYSQL_DATABASE=shop mysql:8.4
# SQL Server Developer edition (free for development and test; ACCEPT_EULA=Y accepts its EULA).
run devkit-test-mssql -p 127.0.0.1:51433:1433 -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e 'MSSQL_SA_PASSWORD=Devkit-Passw0rd' mcr.microsoft.com/mssql/server:2022-latest
# ClickHouse HTTP interface (user default / devkit).
run devkit-test-clickhouse -p 127.0.0.1:58123:8123 -e CLICKHOUSE_DB=shop -e CLICKHOUSE_USER=default -e CLICKHOUSE_PASSWORD=devkit --ulimit nofile=262144:262144 clickhouse/clickhouse-server:26.11
# MongoDB 7 with auth (root user devkit/devkit). The server is SSPL; it is only used here for testing, the driver is Apache-2.0.
run devkit-test-mongo -p 127.0.0.1:57017:27017 -e MONGO_INITDB_ROOT_USERNAME=devkit -e MONGO_INITDB_ROOT_PASSWORD=devkit mongo:7
run devkit-test-redis -p 127.0.0.1:56379:6379 redis:7-alpine redis-server --requirepass devkit
run devkit-test-kafka -p 127.0.0.1:59092:9092 \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://localhost:59092 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 apache/kafka:3.9.0

# MQTT broker: plain 1883 and TLS 8883, password auth (devkit/devkit). The TLS certificate is issued by a throw-away
# CA for the name mqtt.devkit.test only, so connecting to 127.0.0.1 needs the server-name override to verify.
MQTT_DIR="$(cd "$(dirname "$0")" && pwd)/.mqtt"
if [[ ! -f "$MQTT_DIR/server.pem" ]]; then
  mkdir -p "$MQTT_DIR"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=DevKit test CA" -keyout "$MQTT_DIR/ca.key" -out "$MQTT_DIR/ca.pem" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=mqtt.devkit.test" -keyout "$MQTT_DIR/server.key" -out "$MQTT_DIR/server.csr" 2>/dev/null
  openssl x509 -req -in "$MQTT_DIR/server.csr" -CA "$MQTT_DIR/ca.pem" -CAkey "$MQTT_DIR/ca.key" -CAcreateserial -days 3650 \
    -extfile <(printf 'subjectAltName=DNS:mqtt.devkit.test') -out "$MQTT_DIR/server.pem" 2>/dev/null
  printf 'per_listener_settings false\nallow_anonymous false\npassword_file /mosquitto/config/passwd\nlistener 1883\nlistener 8883\ncertfile /mosquitto/config/server.pem\nkeyfile /mosquitto/config/server.key\n' >"$MQTT_DIR/mosquitto.conf"
  docker run --rm --user "$(id -u):$(id -g)" -v "$MQTT_DIR:/mosquitto/config" eclipse-mosquitto:2 sh -c 'mosquitto_passwd -c -b /mosquitto/config/passwd devkit devkit && chmod 644 /mosquitto/config/passwd'
  chmod 644 "$MQTT_DIR"/*
fi
run devkit-test-mqtt -p 127.0.0.1:51883:1883 -p 127.0.0.1:58883:8883 -v "$MQTT_DIR:/mosquitto/config:ro" eclipse-mosquitto:2

# SSH bastion that can reach devkit-test-pg (for the SSH tunnel check).
if ! docker image inspect devkit-test-sshd >/dev/null 2>&1; then
  docker build -q -t devkit-test-sshd - >/dev/null <<'DOCKERFILE'
FROM alpine:3.23
RUN apk add --no-cache openssh && ssh-keygen -A && adduser -D devkit && echo 'devkit:devkit' | chpasswd \
 && sed -i 's/^#\?AllowTcpForwarding.*/AllowTcpForwarding yes/; s/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
DOCKERFILE
fi
run devkit-test-ssh -p 127.0.0.1:52222:22 devkit-test-sshd
docker ps --filter name=devkit-test- --format '{{.Names}}\t{{.Status}}\t{{.Ports}}'
