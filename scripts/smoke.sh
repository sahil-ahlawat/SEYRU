#!/usr/bin/env bash
set -euo pipefail
BASE_URL="${1:-http://127.0.0.1:8443}"
ADMIN_URL="${2:-http://127.0.0.1:9443}"

curl -sf "$BASE_URL/healthz" >/dev/null
curl -sf "$BASE_URL/readyz" >/dev/null
curl -sf "$ADMIN_URL/admin/v1/metrics" >/dev/null
echo "Smoke check passed against $BASE_URL and $ADMIN_URL"
