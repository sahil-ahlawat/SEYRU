#!/usr/bin/env bash
# Certbot --deploy-hook for coturn VM (copies renewed certs with restrictive ownership and reloads coturn).
set -euo pipefail
DOMAIN="${1:-coturn.varjiis.com}"
SRC="${RENEWED_LINEAGE:-/etc/letsencrypt/live/${DOMAIN}}"
DST="/etc/coturn/certs"

install -d -m 0750 -o root -g turnserver "$DST"
install -m 0640 -o root -g turnserver "${SRC}/fullchain.pem" "${DST}/fullchain.pem"
install -m 0640 -o root -g turnserver "${SRC}/privkey.pem" "${DST}/privkey.pem"
systemctl restart coturn
