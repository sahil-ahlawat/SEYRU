#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

GO_BIN="${GO_BIN:-$(command -v go || echo /usr/local/go/bin/go)}"
export GOCACHE="${GOCACHE:-/tmp/gocache}"

echo "=== [1/7] Kit & metadata validation ==="
python3 tools/check.py

echo "=== [2/7] Secret & credential scan ==="
bash scripts/secret-scan.sh

echo "=== [3/7] Reference gate tests ==="
node --test reference/gate.test.mjs

echo "=== [4/7] Go vet, unit, crypto vector & API integration tests ==="
GOTOOLCHAIN=local "$GO_BIN" -C server vet ./...
GOTOOLCHAIN=local "$GO_BIN" -C server test ./...
mkdir -p server/bin
GOTOOLCHAIN=local "$GO_BIN" -C server build -o bin/seyru-server ./cmd/seyru-server

echo "=== [5/7] Mobile TypeScript strict check, ESLint & Jest ==="
npm --prefix mobile run typecheck
npm --prefix mobile run lint
npm --prefix mobile test

echo "=== [6/7] Two-client E2E & load tests against compiled Go binary ==="
node --test e2e/two_client_e2e_test.mjs e2e/load_soak_test.mjs

echo "=== [7/7] Backup/restore & SBOM verification ==="
bash scripts/sbom-and-licenses.sh "$ROOT/release/sbom"
TMP_DB="$(mktemp -u /tmp/seyru-mig-XXXXXX.db)"
SEYRU_DB_PATH="$TMP_DB" bash scripts/migrate.sh
SEYRU_DB_PATH="$TMP_DB" bash scripts/backup.sh /tmp/seyru-bak
LATEST_BAK="$(ls -t /tmp/seyru-bak/seyru-*.db | head -n1)"
bash scripts/restore.sh "$LATEST_BAK" "$TMP_DB.restored"
rm -rf /tmp/seyru-bak "$TMP_DB" "${TMP_DB}-wal" "${TMP_DB}-shm" "$TMP_DB.restored"

echo "ALL LOCAL CI CHECKS PASSED."
