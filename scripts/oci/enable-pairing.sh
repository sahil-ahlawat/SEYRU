#!/usr/bin/env bash
# Switches SEYRU_ATTESTATION_MODE on the OCI API VM (seyruu-api.varjiis.com)
# from health_only to dev_isolated (for testing) or enforced (for Google Play production).
#
# Run this ON the API VM as root/sudo:
#   sudo bash scripts/oci/enable-pairing.sh dev_isolated
#   sudo bash scripts/oci/enable-pairing.sh enforced /etc/seyru/attestation.json
set -euo pipefail

MODE="${1:-}"
PROVIDER_FILE="${2:-}"
ENV_FILE="/etc/seyru/api.env"

if [[ "$MODE" != "dev_isolated" && "$MODE" != "enforced" && "$MODE" != "health_only" ]]; then
  echo "Usage: sudo bash $0 <dev_isolated|enforced|health_only> [/etc/seyru/attestation.json]" >&2
  exit 1
fi

if [[ "$MODE" == "enforced" ]]; then
  if [[ -z "$PROVIDER_FILE" || ! -f "$PROVIDER_FILE" ]]; then
    echo "ERROR: enforced mode requires a valid JSON config file path (e.g., /etc/seyru/attestation.json)." >&2
    exit 1
  fi
fi

[[ -f "$ENV_FILE" ]] || { echo "ERROR: Missing $ENV_FILE" >&2; exit 1; }

if grep -q '^SEYRU_ATTESTATION_MODE=' "$ENV_FILE"; then
  sed -i "s|^SEYRU_ATTESTATION_MODE=.*|SEYRU_ATTESTATION_MODE=${MODE}|" "$ENV_FILE"
else
  echo "SEYRU_ATTESTATION_MODE=${MODE}" >> "$ENV_FILE"
fi

if [[ "$MODE" == "enforced" ]]; then
  if grep -q '^SEYRU_ATTESTATION_PROVIDER_KEY=' "$ENV_FILE"; then
    sed -i "s|^SEYRU_ATTESTATION_PROVIDER_KEY=.*|SEYRU_ATTESTATION_PROVIDER_KEY=${PROVIDER_FILE}|" "$ENV_FILE"
  else
    echo "SEYRU_ATTESTATION_PROVIDER_KEY=${PROVIDER_FILE}" >> "$ENV_FILE"
  fi
  chown root:seyru "$PROVIDER_FILE"
  chmod 0640 "$PROVIDER_FILE"
fi

chown root:seyru "$ENV_FILE"
chmod 0640 "$ENV_FILE"

systemctl restart seyru-api
sleep 2
systemctl is-active --quiet seyru-api
curl -sf http://127.0.0.1:8443/healthz && echo ""
echo "SEYRU_ATTESTATION_MODE updated to ${MODE} and seyru-api restarted cleanly."
