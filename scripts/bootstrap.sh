#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "=== Seyru Bootstrap (macOS / Linux) ==="
command -v node >/dev/null || { echo "Node.js >= 20 required"; exit 1; }
command -v python3 >/dev/null || { echo "Python 3.10+ required"; exit 1; }

GO_BIN="${GO_BIN:-$(command -v go || echo /usr/local/go/bin/go)}"
[ -x "$GO_BIN" ] || { echo "Go 1.24+ required"; exit 1; }

echo "[1/3] Installing mobile dependencies..."
npm --prefix mobile ci --no-audit --no-fund || npm --prefix mobile install --no-audit --no-fund

echo "[2/3] Building Go server binary..."
mkdir -p server/bin server/data/blobs
GOTOOLCHAIN=local "$GO_BIN" -C server build -o bin/seyru-server ./cmd/seyru-server

echo "[3/3] Creating local dev environment if missing..."
if [ ! -f infra/.env ]; then
  cp infra/.env.example infra/.env
  echo "Created infra/.env from example (replace dummy keys before any public deployment)."
fi

echo "Bootstrap complete. Run: bash scripts/ci-check.sh"
