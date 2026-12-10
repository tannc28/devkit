#!/usr/bin/env bash
# Starts (or removes, with "down") the local services the E2E checks run against.
# Every container is named devkit-test-* and bound to 127.0.0.1 only.
set -euo pipefail
NET=devkit-test-net
if [[ "${1:-up}" == "down" ]]; then
  docker rm -f devkit-test-pg devkit-test-mysql devkit-test-redis devkit-test-kafka devkit-test-ssh >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  exit 0
fi
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
run() { local name=$1; shift; docker ps -a --format '{{.Names}}' | grep -qx "$name" || docker run -d --name "$name" --network "$NET" "$@" >/dev/null; }

run devkit-test-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=devkit -e POSTGRES_DB=shop postgres:16-alpine
run devkit-test-mysql -p 127.0.0.1:53306:3306 -e MYSQL_ROOT_PASSWORD=devkit -e MYSQL_DATABASE=shop mysql:8.4
run devkit-test-redis -p 127.0.0.1:56379:6379 redis:7-alpine redis-server --requirepass devkit
run devkit-test-kafka -p 127.0.0.1:59092:9092 \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://localhost:59092 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 apache/kafka:3.9.0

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
