#!/usr/bin/env bash
set -euo pipefail

export TDB_AUTH_DIR="${TDB_AUTH_DIR:-/data/.tdb}"
export TDB_HOSTED="${TDB_HOSTED:-true}"
export TDB_HOST="${TDB_HOST:-127.0.0.1}"
export TDB_PORT="${TDB_PORT:-9090}"
export PORT="${PORT:-8080}"
export HOSTNAME="0.0.0.0"

mkdir -p /data "${TDB_AUTH_DIR}"

# Seed sample database if not already present in TDB_AUTH_DIR
if [[ ! -f "${TDB_AUTH_DIR}/sample.db" && -f /opt/tdb/seed/sample.db ]]; then
  cp /opt/tdb/seed/sample.db "${TDB_AUTH_DIR}/sample.db"
  if [[ -f /opt/tdb/seed/sample.db.wal ]]; then
    cp /opt/tdb/seed/sample.db.wal "${TDB_AUTH_DIR}/sample.db.wal"
  fi
fi

java --enable-native-access=ALL-UNNAMED \
  -jar /opt/tdb/tdb-server.jar \
  --db "${TDB_AUTH_DIR}/sample.db" \
  --lib /opt/tdb/lib/libtdb.so \
  --host 127.0.0.1 \
  --port "${TDB_PORT}" &
TDB_PID=$!

# Wait until TDB TCP server is accepting connections on 127.0.0.1:9090
node -e '
const net = require("node:net");
const port = Number(process.env.TDB_PORT || 9090);
const deadline = Date.now() + 20000;
function probe() {
  const s = net.createConnection({ host: "127.0.0.1", port });
  s.once("connect", () => { s.destroy(); process.exit(0); });
  s.once("error", () => {
    s.destroy();
    if (Date.now() > deadline) {
      console.error("Timed out waiting for TdbServer on 127.0.0.1:" + port);
      process.exit(1);
    }
    setTimeout(probe, 200);
  });
}
probe();
'

node /app/server.js &
NEXT_PID=$!

cleanup() {
  kill -TERM "${NEXT_PID}" "${TDB_PID}" 2>/dev/null || true
  wait "${NEXT_PID}" 2>/dev/null || true
  wait "${TDB_PID}" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

wait -n "${TDB_PID}" "${NEXT_PID}"
EXIT_CODE=$?
cleanup
exit "${EXIT_CODE}"
