#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

mkdir -p server/data/blobs server/bin
if [ ! -x server/bin/seyru-server ]; then
  GO_BIN="${GO_BIN:-$(command -v go || echo /usr/local/go/bin/go)}"
  GOTOOLCHAIN=local "$GO_BIN" -C server build -o bin/seyru-server ./cmd/seyru-server
fi

export SEYRU_LISTEN_ADDR="${SEYRU_LISTEN_ADDR:-127.0.0.1:8443}"
export SEYRU_ADMIN_ADDR="${SEYRU_ADMIN_ADDR:-127.0.0.1:9443}"
export SEYRU_DB_PATH="${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}"
export SEYRU_BLOB_DIR="${SEYRU_BLOB_DIR:-$ROOT/server/data/blobs}"

nohup "$ROOT/server/bin/seyru-server" > "$ROOT/server/data/server.log" 2>&1 &
echo $! > "$ROOT/server/data/server.pid"
echo "Started seyru-server PID $(cat "$ROOT/server/data/server.pid") on $SEYRU_LISTEN_ADDR"
