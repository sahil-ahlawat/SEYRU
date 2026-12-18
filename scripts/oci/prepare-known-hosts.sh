#!/usr/bin/env bash
# Captures verified Ed25519 host public keys over the owner's ALREADY-VERIFIED admin SSH sessions
# (never uses unauthenticated ssh-keyscan over the public internet).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
API_ADMIN="${1:-seyru-api-admin}"
TURN_ADMIN="${2:-seyru-turn-admin}"
OUT_FILE="$ROOT/infra/known_hosts"

echo "Reading Ed25519 host public key from $API_ADMIN..."
API_KEY="$(ssh -o BatchMode=yes "$API_ADMIN" "cat /etc/ssh/ssh_host_ed25519_key.pub" | awk '{print $1 " " $2}')"
[ -n "$API_KEY" ] || { echo "Failed to read API Ed25519 key" >&2; exit 1; }

echo "Reading Ed25519 host public key from $TURN_ADMIN..."
TURN_KEY="$(ssh -o BatchMode=yes "$TURN_ADMIN" "cat /etc/ssh/ssh_host_ed25519_key.pub" | awk '{print $1 " " $2}')"
[ -n "$TURN_KEY" ] || { echo "Failed to read TURN Ed25519 key" >&2; exit 1; }

cat > "$OUT_FILE" <<EOF
# Verified Seyru OCI Ed25519 host keys (generated via admin SSH sessions)
seyruu-api.varjiis.com ${API_KEY}
coturn.varjiis.com ${TURN_KEY}
EOF

echo "Updated $OUT_FILE. Verify fingerprints below before committing:"
ssh-keygen -lf "$OUT_FILE"
