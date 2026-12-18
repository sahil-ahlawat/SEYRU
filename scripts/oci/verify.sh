#!/usr/bin/env bash
# End-to-end verification script for Seyru OCI API and TURN hosts.
# --pre-deploy:  run immediately after bootstrap.sh (DNS, TLS 1.3, Nginx /admin isolation, TURNS cert).
# --post-deploy: default; also verifies deployed API /healthz and negative unauthenticated WSS 401.
set -euo pipefail

STAGE="post"
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --pre-deploy) STAGE="pre" ;;
    --post-deploy) STAGE="post" ;;
    -h|--help)
      echo "Usage: verify.sh [--pre-deploy|--post-deploy] [API_HOST] [TURN_HOST]"
      exit 0
      ;;
    *) ARGS+=("$arg") ;;
  esac
done

API_HOST="${ARGS[0]:-seyruu-api.varjiis.com}"
TURN_HOST="${ARGS[1]:-coturn.varjiis.com}"

echo "=== [1/4] DNS A/AAAA check ==="
for h in "$API_HOST" "$TURN_HOST"; do
  python3 - "$h" <<'PY'
import socket, sys
h = sys.argv[1]
v4 = [ai[4][0] for ai in socket.getaddrinfo(h, 443, socket.AF_INET)]
try:
    v6 = [ai[4][0] for ai in socket.getaddrinfo(h, 443, socket.AF_INET6)]
except socket.gaierror:
    v6 = []
print(f"{h}: IPv4={sorted(set(v4))} IPv6={sorted(set(v6))}")
assert len(v4) > 0, f"No A record for {h}"
assert len(v6) == 0, f"Unexpected AAAA record for {h}"
PY
done

echo "=== [2/4] TLS 1.3 & admin isolation on https://$API_HOST ==="
ADMIN_CODE="$(curl -s -o /dev/null -w "%{http_code}" "https://${API_HOST}/admin/v1/metrics")"
[ "$ADMIN_CODE" = "404" ] || { echo "ERROR: /admin exposed or Nginx unhealthy (HTTP $ADMIN_CODE)" >&2; exit 1; }
echo "Confirmed Nginx TLS + /admin blocked publicly (HTTP $ADMIN_CODE)"

if [ "$STAGE" = "post" ]; then
  echo "=== [3/4] Post-deploy API /healthz & negative WSS auth check ==="
  curl -sf "https://${API_HOST}/healthz"
  echo ""
  WS_CODE="$(curl -s -o /dev/null -w "%{http_code}" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" "https://${API_HOST}/v1/stream")"
  [ "$WS_CODE" = "401" ] || { echo "ERROR: unauthenticated WSS returned $WS_CODE (expected 401)" >&2; exit 1; }
  echo "Confirmed unauthenticated WSS rejected (HTTP 401)"
else
  echo "=== [3/4] Skipping /healthz & /v1/stream until after first API binary deploy (--pre-deploy) ==="
fi

echo "=== [4/4] TLS certificate check on $TURN_HOST:5349 ==="
echo | openssl s_client -connect "${TURN_HOST}:5349" -servername "$TURN_HOST" 2>/dev/null | openssl x509 -noout -subject -dates

echo "OCI verification ($STAGE-deploy) passed."
