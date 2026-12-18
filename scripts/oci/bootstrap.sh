#!/usr/bin/env bash
# One-time idempotent owner bootstrap for Seyru OCI VMs (API + TURN).
# Uses verified admin SSH aliases (seyru-api-admin / seyru-turn-admin) and PUBLIC deploy keys only.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
API_ADMIN="seyru-api-admin"
TURN_ADMIN="seyru-turn-admin"
API_PUBKEY_FILE=""
TURN_PUBKEY_FILE=""
ACME_EMAIL=""
DRY_RUN=0
ENABLE_PUBLIC_SSH=0

usage() {
  cat <<'EOF'
Usage: bootstrap.sh --api-pubkey-file PATH --turn-pubkey-file PATH --acme-email EMAIL [options]

Options:
  --api-host ALIAS          Admin SSH alias for API VM (default: seyru-api-admin)
  --turn-host ALIAS         Admin SSH alias for TURN VM (default: seyru-turn-admin)
  --api-pubkey-file PATH    Public SSH key corresponding to secrets.API_SSH_KEY
  --turn-pubkey-file PATH   Public SSH key corresponding to secrets.TURN_SSH_KEY
  --acme-email EMAIL        Email for Let's Encrypt Certbot registration
  --enable-public-ssh       Allow TCP/22 in UFW for GitHub-hosted runners (hardened keys-only + rate limit)
  --dry-run                 Validate arguments and print plan without touching remote hosts
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --api-host) API_ADMIN="$2"; shift 2 ;;
    --turn-host) TURN_ADMIN="$2"; shift 2 ;;
    --api-pubkey-file) API_PUBKEY_FILE="$2"; shift 2 ;;
    --turn-pubkey-file) TURN_PUBKEY_FILE="$2"; shift 2 ;;
    --acme-email) ACME_EMAIL="$2"; shift 2 ;;
    --enable-public-ssh) ENABLE_PUBLIC_SSH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 1 ;;
  esac
done

[ -f "$API_PUBKEY_FILE" ] || { echo "Missing --api-pubkey-file" >&2; exit 1; }
[ -f "$TURN_PUBKEY_FILE" ] || { echo "Missing --turn-pubkey-file" >&2; exit 1; }
[ -n "$ACME_EMAIL" ] || { echo "Missing --acme-email" >&2; exit 1; }

API_PUBKEY="$(cat "$API_PUBKEY_FILE")"
TURN_PUBKEY="$(cat "$TURN_PUBKEY_FILE")"

[[ "$API_PUBKEY" =~ ^ssh-(ed25519|rsa|ecdsa-sha2-nistp256)\  ]] || { echo "Invalid API public key format" >&2; exit 1; }
[[ "$TURN_PUBKEY" =~ ^ssh-(ed25519|rsa|ecdsa-sha2-nistp256)\  ]] || { echo "Invalid TURN public key format" >&2; exit 1; }

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] Validated inputs."
  echo "  API admin host:  $API_ADMIN (seyruu-api.varjiis.com)"
  echo "  TURN admin host: $TURN_ADMIN (coturn.varjiis.com)"
  echo "  ACME email:      $ACME_EMAIL"
  echo "  Public SSH UFW:  $ENABLE_PUBLIC_SSH"
  echo "  Would check Ubuntu LTS + CPU arch, install nginx/coturn/certbot, seyru-deploy receiver, 32-byte secrets, and TLS certs."
  exit 0
fi

# Generate 32-byte CSPRNG runtime secrets locally in memory (never logged, never in Git)
CAP_HMAC_HEX="$(openssl rand -hex 32)"
TURN_SECRET_HEX="$(openssl rand -hex 32)"

echo "=== [1/2] Bootstrapping API VM ($API_ADMIN -> seyruu-api.varjiis.com) ==="
ssh "$API_ADMIN" "sudo bash -s -- '$ACME_EMAIL' '$ENABLE_PUBLIC_SSH'" <<EOF
set -euo pipefail
EMAIL="\$1"
PUB_SSH="\$2"

. /etc/os-release
[ "\${ID:-}" = "ubuntu" ] || { echo "Unsupported OS: \${ID:-unknown} (Ubuntu LTS required)" >&2; exit 1; }
ARCH="\$(uname -m)"
echo "API VM detected: \$PRETTY_NAME (\$ARCH)"
free -m

apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx certbot python3 sqlite3 ufw curl unattended-upgrades

id -u seyru >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin seyru
id -u seyru-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash seyru-deploy

install -d -m 0750 -o root -g seyru /var/lib/seyru /var/lib/seyru/blobs /var/lib/seyru/backups /var/lib/seyru/deploy-state
install -d -m 0755 /opt/seyru /opt/seyru/releases /var/www/certbot /etc/seyru

install -d -m 0700 -o seyru-deploy -g seyru-deploy /home/seyru-deploy/.ssh
printf 'command="sudo -n /usr/local/sbin/seyru-deploy-receiver",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty %s\n' "$API_PUBKEY" > /home/seyru-deploy/.ssh/authorized_keys
chown seyru-deploy:seyru-deploy /home/seyru-deploy/.ssh/authorized_keys
chmod 0600 /home/seyru-deploy/.ssh/authorized_keys

if [ ! -f /etc/seyru/api.env ]; then
  cat > /etc/seyru/api.env <<ENVEOF
SEYRU_LISTEN_ADDR=127.0.0.1:8443
SEYRU_ADMIN_ADDR=127.0.0.1:9443
SEYRU_DB_PATH=/var/lib/seyru/seyru.db
SEYRU_BLOB_DIR=/var/lib/seyru/blobs
SEYRU_CAP_HMAC_KEY=${CAP_HMAC_HEX}
SEYRU_TURN_SECRET=${TURN_SECRET_HEX}
SEYRU_TURN_HOST=coturn.varjiis.com
SEYRU_TURN_PORT=3478
SEYRU_TURN_TLS_PORT=5349
SEYRU_ATTESTATION_MODE=health_only
ENVEOF
  chown root:seyru /etc/seyru/api.env
  chmod 0640 /etc/seyru/api.env
else
  echo "Preserving existing /etc/seyru/api.env"
fi

cat > /etc/ssh/sshd_config.d/60-seyru-hardening.conf <<SSHEOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowAgentForwarding no
X11Forwarding no
SSHEOF
sshd -t && systemctl reload ssh

if [ "\$PUB_SSH" = "1" ]; then
  ufw limit 22/tcp comment 'SSH rate-limited'
fi
ufw allow 80/tcp comment 'ACME HTTP-01'
ufw allow 443/tcp comment 'Seyru API HTTPS/WSS'
ufw --force enable

if [ ! -f /etc/letsencrypt/live/seyruu-api.varjiis.com/fullchain.pem ]; then
  certbot certonly --webroot -w /var/www/certbot -d seyruu-api.varjiis.com --non-interactive --agree-tos -m "\$EMAIL" --dry-run || true
  certbot certonly --webroot -w /var/www/certbot -d seyruu-api.varjiis.com --non-interactive --agree-tos -m "\$EMAIL"
fi
systemctl enable --now certbot.timer
EOF

scp_via_stdin() {
  local host="$1" src="$2" dst="$3" mode="$4"
  ssh "$host" "sudo install -m '$mode' -o root -g root /dev/stdin '$dst'" < "$src"
}

scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/seyru-deploy-receiver.sh" "/usr/local/sbin/seyru-deploy-receiver" "0755"
scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/sudoers-seyru-deploy" "/etc/sudoers.d/seyru-deploy" "0440"
ssh "$API_ADMIN" "sudo visudo -cf /etc/sudoers.d/seyru-deploy"
scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/systemd/seyru-api.service" "/etc/systemd/system/seyru-api.service" "0644"
scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/nginx/seyruu-api.conf" "/etc/nginx/sites-available/seyruu-api.conf" "0644"
ssh "$API_ADMIN" "sudo ln -sf /etc/nginx/sites-available/seyruu-api.conf /etc/nginx/sites-enabled/seyruu-api.conf && sudo rm -f /etc/nginx/sites-enabled/default && sudo nginx -t && sudo systemctl enable seyru-api && sudo systemctl reload nginx"

echo "=== [2/2] Bootstrapping TURN VM ($TURN_ADMIN -> coturn.varjiis.com) ==="
ssh "$TURN_ADMIN" "sudo bash -s -- '$ACME_EMAIL' '$ENABLE_PUBLIC_SSH'" <<EOF
set -euo pipefail
EMAIL="\$1"
PUB_SSH="\$2"

. /etc/os-release
[ "\${ID:-}" = "ubuntu" ] || { echo "Unsupported OS: \${ID:-unknown} (Ubuntu LTS required)" >&2; exit 1; }
ARCH="\$(uname -m)"
echo "TURN VM detected: \$PRETTY_NAME (\$ARCH)"
free -m

apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y coturn certbot ufw curl unattended-upgrades

id -u seyru-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash seyru-deploy
install -d -m 0755 /opt/seyru /opt/seyru/releases /var/lib/seyru/deploy-state
install -d -m 0750 -o root -g turnserver /etc/coturn /etc/coturn/certs

install -d -m 0700 -o seyru-deploy -g seyru-deploy /home/seyru-deploy/.ssh
printf 'command="sudo -n /usr/local/sbin/seyru-deploy-receiver",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty %s\n' "$TURN_PUBKEY" > /home/seyru-deploy/.ssh/authorized_keys
chown seyru-deploy:seyru-deploy /home/seyru-deploy/.ssh/authorized_keys
chmod 0600 /home/seyru-deploy/.ssh/authorized_keys

PRIV_IP="\$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if(\$i=="src") print \$(i+1)}' | head -n1)"
PUB_IP="\$(curl -sf https://checkip.amazonaws.com || curl -sf https://ifconfig.me)"
cat > /etc/coturn/host.env <<HEOF
PRIVATE_IPV4=\${PRIV_IP}
PUBLIC_IPV4=\${PUB_IP}
HEOF
chmod 0640 /etc/coturn/host.env

if [ ! -f /etc/coturn/turn-secret.conf ]; then
  printf 'static-auth-secret=%s\n' "${TURN_SECRET_HEX}" > /etc/coturn/turn-secret.conf
  chown root:turnserver /etc/coturn/turn-secret.conf
  chmod 0640 /etc/coturn/turn-secret.conf
else
  echo "Preserving existing /etc/coturn/turn-secret.conf"
fi

cat > /etc/ssh/sshd_config.d/60-seyru-hardening.conf <<SSHEOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowAgentForwarding no
X11Forwarding no
SSHEOF
sshd -t && systemctl reload ssh

if [ "\$PUB_SSH" = "1" ]; then
  ufw limit 22/tcp comment 'SSH rate-limited'
fi
ufw allow 80/tcp comment 'Certbot ACME standalone'
ufw allow 3478/tcp comment 'coturn STUN/TURN TCP'
ufw allow 3478/udp comment 'coturn STUN/TURN UDP'
ufw allow 5349/tcp comment 'coturn TURNS TLS'
ufw allow 49152:49407/udp comment 'coturn media relay'
ufw --force enable

if [ ! -f /etc/letsencrypt/live/coturn.varjiis.com/fullchain.pem ]; then
  certbot certonly --standalone -d coturn.varjiis.com --non-interactive --agree-tos -m "\$EMAIL"
fi
systemctl enable --now certbot.timer
EOF

scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/seyru-deploy-receiver.sh" "/usr/local/sbin/seyru-deploy-receiver" "0755"
scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/sudoers-seyru-deploy" "/etc/sudoers.d/seyru-deploy" "0440"
ssh "$TURN_ADMIN" "sudo visudo -cf /etc/sudoers.d/seyru-deploy"
scp_via_stdin "$TURN_ADMIN" "$ROOT/scripts/oci/deploy-hook-coturn.sh" "/etc/letsencrypt/renewal-hooks/deploy/seyru-coturn.sh" "0755"
ssh "$TURN_ADMIN" "sudo /etc/letsencrypt/renewal-hooks/deploy/seyru-coturn.sh"
scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/systemd/coturn-override.conf" "/etc/systemd/system/coturn.service.d/override.conf" "0644"
scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/coturn/turnserver.conf" "/etc/coturn/turnserver.conf.tmpl" "0640"
ssh "$TURN_ADMIN" "sudo bash -c 'source /etc/coturn/host.env && sed -e \"s|__PRIVATE_IPV4__|\${PRIVATE_IPV4}|g\" -e \"s|__PUBLIC_IPV4__|\${PUBLIC_IPV4}|g\" /etc/coturn/turnserver.conf.tmpl > /etc/coturn/turnserver.conf && chown root:turnserver /etc/coturn/turnserver.conf && chmod 0640 /etc/coturn/turnserver.conf && sed -i \"s/#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/\" /etc/default/coturn && systemctl daemon-reload && systemctl enable --now coturn'"

echo "Bootstrap complete. Next: run bash scripts/oci/prepare-known-hosts.sh and bash scripts/oci/verify.sh"
