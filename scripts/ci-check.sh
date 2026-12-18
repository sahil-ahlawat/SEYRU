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

echo "=== [7/7] Backup/restore, native bridge parity & Docker Compose checks ==="
bash scripts/sbom-and-licenses.sh "$ROOT/release/sbom"
python3 - <<'PY'
import re, xml.etree.ElementTree as ET
from pathlib import Path

for f in Path("mobile/ios").rglob("*"):
    if f.suffix in (".plist", ".xcprivacy", ".entitlements", ".storyboard", ".xcscheme"):
        ET.parse(f)

ts = Path("mobile/src/native/SeyruSecurityBridge.ts").read_text()
spec_block = re.search(r"export interface SeyruNativeModuleSpec \{(.*?)\n\}", ts, re.S).group(1)
ts_methods = set(re.findall(r"^\s*([a-zA-Z0-9_]+)\(", spec_block, re.M))
kt = Path("mobile/android/app/src/main/java/app/seyru/mobile/bridge/SeyruSecurityModule.kt").read_text()
kt_methods = set(re.findall(r"@ReactMethod\s+fun\s+([a-zA-Z0-9_]+)\(", kt))
sw = Path("mobile/ios/Seyru/SeyruSecurityModule.swift").read_text()
sw_methods = set(re.findall(r"@objc\s+public func\s+([a-zA-Z0-9_]+)\(", sw))
objc = Path("mobile/ios/Seyru/SeyruSecurityModuleBridge.m").read_text()
objc_methods = set(re.findall(r"RCT_EXTERN_METHOD\(([a-zA-Z0-9_]+):", objc))
assert ts_methods == kt_methods == sw_methods == objc_methods, (ts_methods - kt_methods, ts_methods - sw_methods, ts_methods - objc_methods)
print(f"Native bridge parity OK ({len(ts_methods)} methods across TS/Kotlin/Swift/ObjC)")
PY
if command -v docker >/dev/null 2>&1; then
  SEYRU_CAP_HMAC_KEY=dummy SEYRU_TURN_SECRET=dummy SEYRU_TURN_HOST=localhost SEYRU_PUBLIC_IP=127.0.0.1 \
    docker compose -f "$ROOT/infra/docker-compose.yml" config -q
  echo "Docker Compose config OK"
fi
TMP_DB="$(mktemp -u /tmp/seyru-mig-XXXXXX.db)"
SEYRU_DB_PATH="$TMP_DB" bash scripts/migrate.sh
SEYRU_DB_PATH="$TMP_DB" bash scripts/backup.sh /tmp/seyru-bak
LATEST_BAK="$(ls -t /tmp/seyru-bak/seyru-*.db | head -n1)"
bash scripts/restore.sh "$LATEST_BAK" "$TMP_DB.restored"
rm -rf /tmp/seyru-bak "$TMP_DB" "${TMP_DB}-wal" "${TMP_DB}-shm" "$TMP_DB.restored"

echo "ALL LOCAL CI CHECKS PASSED."
