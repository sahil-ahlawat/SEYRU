#!/usr/bin/env bash
# One-time idempotent owner bootstrap for Seyru OCI VMs (API + TURN).
# Uses verified admin SSH aliases (seyru-api-admin / seyru-turn-admin) and PUBLIC deploy keys only.
# Safe to re-run after partial failures: converges TURN shared secrets, validates Nginx ACME webroot
# before invoking Certbot, and protects SSH access before enabling UFW.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
API_ADMIN="seyru-api-admin"
TURN_ADMIN="seyru-turn-admin"
API_DOMAIN="seyruu-api.varjiis.com"
TURN_DOMAIN="coturn.varjiis.com"
API_PUBKEY_FILE=""
TURN_PUBKEY_FILE=""
ACME_EMAIL=""
ACME_SERVER=""
DRY_RUN=0
ENABLE_PUBLIC_SSH=0
SSH_ALLOW_CIDR=""
TURN_PUBLIC_IP_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: bootstrap.sh --api-pubkey-file PATH --turn-pubkey-file PATH --acme-email EMAIL [options]

Options:
  --api-host ALIAS          Admin SSH alias for API VM (default: seyru-api-admin)
  --turn-host ALIAS         Admin SSH alias for TURN VM (default: seyru-turn-admin)
  --api-domain DOMAIN       API public hostname (default: seyruu-api.varjiis.com)
  --turn-domain DOMAIN      TURN public hostname (default: coturn.varjiis.com)
  --api-pubkey-file PATH    Public SSH key corresponding to secrets.API_SSH_KEY
  --turn-pubkey-file PATH   Public SSH key corresponding to secrets.TURN_SSH_KEY
  --acme-email EMAIL        Email for Let's Encrypt Certbot registration
  --acme-server URL         Optional ACME v2 directory URL (default: Certbot production)
  --enable-public-ssh       Allow/rate-limit SSH port in UFW for GitHub-hosted runners
  --ssh-allow-cidr CIDR     Optional additional trusted CIDR to allow on SSH port in UFW
  --dry-run                 Validate arguments and print plan without touching remote hosts
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --api-host) API_ADMIN="$2"; shift 2 ;;
    --turn-host) TURN_ADMIN="$2"; shift 2 ;;
    --api-domain) API_DOMAIN="$2"; shift 2 ;;
    --turn-domain) TURN_DOMAIN="$2"; shift 2 ;;
    --api-pubkey-file) API_PUBKEY_FILE="$2"; shift 2 ;;
    --turn-pubkey-file) TURN_PUBKEY_FILE="$2"; shift 2 ;;
    --acme-email) ACME_EMAIL="$2"; shift 2 ;;
    --acme-server) ACME_SERVER="$2"; shift 2 ;;
    --enable-public-ssh) ENABLE_PUBLIC_SSH=1; shift ;;
    --ssh-allow-cidr) SSH_ALLOW_CIDR="$2"; shift 2 ;;
    --turn-public-ip) TURN_PUBLIC_IP_OVERRIDE="$2"; shift 2 ;;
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

if [ -n "$SSH_ALLOW_CIDR" ]; then
  python3 -c 'import ipaddress,sys; ipaddress.ip_network(sys.argv[1], strict=False)' "$SSH_ALLOW_CIDR" \
    || { echo "Invalid --ssh-allow-cidr: $SSH_ALLOW_CIDR" >&2; exit 1; }
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] Validated inputs."
  echo "  API admin host:  $API_ADMIN ($API_DOMAIN)"
  echo "  TURN admin host: $TURN_ADMIN ($TURN_DOMAIN)"
  echo "  ACME email:      $ACME_EMAIL"
  echo "  Public SSH UFW:  $ENABLE_PUBLIC_SSH"
  echo "  SSH allow CIDR:  ${SSH_ALLOW_CIDR:-auto-detect current SSH client if public SSH disabled}"
  echo "  Steps planned:"
  echo "    1. Reconcile idempotent 32-byte secrets across API & TURN VMs (no drift on retry)."
  echo "    2. Configure HTTP-only ACME webroot Nginx config and verify HTTP-01 reachability BEFORE Certbot."
  echo "    3. Ensure active SSH port allow/limit rule BEFORE enabling UFW and applying 10-seyru-hardening.conf."
  echo "    4. Install hardened TLS Nginx config, coturn config, deploy hooks, and seyru-deploy-receiver."
  exit 0
fi

# Reconcile existing secrets across both VMs silently so retries NEVER leave mismatched TURN secrets.
EXISTING_API_CAP="$(ssh "$API_ADMIN" "sudo awk -F= '/^SEYRU_CAP_HMAC_KEY=/{print \$2; exit}' /etc/seyru/api.env 2>/dev/null || true")"
EXISTING_API_TURN="$(ssh "$API_ADMIN" "sudo awk -F= '/^SEYRU_TURN_SECRET=/{print \$2; exit}' /etc/seyru/api.env 2>/dev/null || true")"
EXISTING_TURN_VM="$(ssh "$TURN_ADMIN" "sudo awk -F= '/^static-auth-secret=/{print \$2; exit}' /etc/coturn/turn-secret.conf 2>/dev/null || true")"

CAP_HMAC_HEX="${EXISTING_API_CAP:-$(openssl rand -hex 32)}"
if [ -n "$EXISTING_API_TURN" ] && [ -n "$EXISTING_TURN_VM" ]; then
  if [ "$EXISTING_API_TURN" != "$EXISTING_TURN_VM" ]; then
    echo "NOTICE: Reconciling mismatched TURN shared secret on TURN VM to match API VM (values redacted)." >&2
  fi
  TURN_SECRET_HEX="$EXISTING_API_TURN"
elif [ -n "$EXISTING_API_TURN" ]; then
  TURN_SECRET_HEX="$EXISTING_API_TURN"
elif [ -n "$EXISTING_TURN_VM" ]; then
  TURN_SECRET_HEX="$EXISTING_TURN_VM"
else
  TURN_SECRET_HEX="$(openssl rand -hex 32)"
fi

scp_via_stdin() {
  local host="$1" src="$2" dst="$3" mode="$4"
  ssh "$host" "sudo install -m '$mode' -o root -g root /dev/stdin '$dst'" < "$src"
}

echo "=== [1/2] Bootstrapping API VM ($API_ADMIN -> $API_DOMAIN) ==="
# Transfer runtime secrets exclusively via SSH stdin into root-only tmpfs (never CLI arguments)
printf 'CAP_SECRET=%s\nTURN_SECRET=%s\n' "$CAP_HMAC_HEX" "$TURN_SECRET_HEX" | \
  ssh "$API_ADMIN" "sudo install -d -m 0700 -o root -g root /run/seyru-boot && sudo install -m 0600 -o root -g root /dev/stdin /run/seyru-boot/secrets.env"

ssh "$API_ADMIN" "SESSION_IP=\"\${SSH_CLIENT%% *}\"; sudo bash -s -- '$ACME_EMAIL' '$ENABLE_PUBLIC_SSH' '$SSH_ALLOW_CIDR' '$API_DOMAIN' '$TURN_DOMAIN' '$API_PUBKEY' '$ACME_SERVER' \"\$SESSION_IP\"" <<'EOF'
set -euo pipefail
PROBE_FILE=""
trap 'rm -rf /run/seyru-boot "${PROBE_FILE:-}"' EXIT
[ -f /run/seyru-boot/secrets.env ] || { echo "Missing staged secrets on API VM" >&2; exit 1; }
# shellcheck disable=SC1091
source /run/seyru-boot/secrets.env
EMAIL="$1"
PUB_SSH="$2"
ALLOW_CIDR="$3"
API_DOM="$4"
TURN_DOM="$5"
DEPLOY_PUBKEY="$6"
ACME_SRV="$7"
ADMIN_IP="${8:-}"

. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || { echo "Unsupported OS: ${ID:-unknown} (Ubuntu LTS required)" >&2; exit 1; }
ARCH="$(uname -m)"
echo "API VM detected: $PRETTY_NAME ($ARCH)"
free -m

apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx certbot python3 sqlite3 ufw curl unattended-upgrades

id -u seyru >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin seyru
id -u seyru-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash seyru-deploy

install -d -m 0750 -o seyru -g seyru /var/lib/seyru /var/lib/seyru/blobs
install -d -m 0750 -o root -g seyru /var/lib/seyru/backups /var/lib/seyru/deploy-state
install -d -m 0755 /opt/seyru /opt/seyru/releases /etc/seyru /etc/letsencrypt/renewal-hooks/deploy
install -d -m 0755 -o www-data -g www-data /var/www/certbot /var/www/certbot/.well-known /var/www/certbot/.well-known/acme-challenge

install -d -m 0700 -o seyru-deploy -g seyru-deploy /home/seyru-deploy/.ssh
printf 'command="sudo -n /usr/local/sbin/seyru-deploy-receiver",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty %s\n' "$DEPLOY_PUBKEY" > /home/seyru-deploy/.ssh/authorized_keys
chown seyru-deploy:seyru-deploy /home/seyru-deploy/.ssh/authorized_keys
chmod 0600 /home/seyru-deploy/.ssh/authorized_keys

if [ ! -f /etc/seyru/api.env ]; then
  cat > /etc/seyru/api.env <<ENVEOF
SEYRU_LISTEN_ADDR=127.0.0.1:8443
SEYRU_ADMIN_ADDR=127.0.0.1:9443
SEYRU_DB_PATH=/var/lib/seyru/seyru.db
SEYRU_BLOB_DIR=/var/lib/seyru/blobs
SEYRU_CAP_HMAC_KEY=${CAP_SECRET}
SEYRU_TURN_SECRET=${TURN_SECRET}
SEYRU_TURN_HOST=${TURN_DOM}
SEYRU_TURN_PORT=3478
SEYRU_TURN_TLS_PORT=443
SEYRU_ATTESTATION_MODE=health_only
ENVEOF
else
  echo "Preserving existing /etc/seyru/api.env (reconciling required baseline keys cleanly)."
  grep -q '^SEYRU_LISTEN_ADDR=' /etc/seyru/api.env || echo "SEYRU_LISTEN_ADDR=127.0.0.1:8443" >> /etc/seyru/api.env
  grep -q '^SEYRU_ADMIN_ADDR=' /etc/seyru/api.env || echo "SEYRU_ADMIN_ADDR=127.0.0.1:9443" >> /etc/seyru/api.env
  grep -q '^SEYRU_DB_PATH=' /etc/seyru/api.env || echo "SEYRU_DB_PATH=/var/lib/seyru/seyru.db" >> /etc/seyru/api.env
  grep -q '^SEYRU_BLOB_DIR=' /etc/seyru/api.env || echo "SEYRU_BLOB_DIR=/var/lib/seyru/blobs" >> /etc/seyru/api.env
  grep -q '^SEYRU_CAP_HMAC_KEY=' /etc/seyru/api.env || echo "SEYRU_CAP_HMAC_KEY=${CAP_SECRET}" >> /etc/seyru/api.env
  grep -q '^SEYRU_TURN_SECRET=' /etc/seyru/api.env || echo "SEYRU_TURN_SECRET=${TURN_SECRET}" >> /etc/seyru/api.env
  grep -q '^SEYRU_TURN_HOST=' /etc/seyru/api.env || echo "SEYRU_TURN_HOST=${TURN_DOM}" >> /etc/seyru/api.env
  grep -q '^SEYRU_TURN_PORT=' /etc/seyru/api.env || echo "SEYRU_TURN_PORT=3478" >> /etc/seyru/api.env
  if grep -q '^SEYRU_TURN_TLS_PORT=' /etc/seyru/api.env; then
    sed -i 's|^SEYRU_TURN_TLS_PORT=.*|SEYRU_TURN_TLS_PORT=443|' /etc/seyru/api.env
  else
    echo "SEYRU_TURN_TLS_PORT=443" >> /etc/seyru/api.env
  fi
  grep -q '^SEYRU_ATTESTATION_MODE=' /etc/seyru/api.env || echo "SEYRU_ATTESTATION_MODE=health_only" >> /etc/seyru/api.env
fi
chown root:seyru /etc/seyru/api.env
chmod 0640 /etc/seyru/api.env

# Ensure active SSH ports and admin authorized_keys exist BEFORE hardening sshd or enabling UFW
HAS_AUTH_KEY=0
for kf in /home/ubuntu/.ssh/authorized_keys /home/opc/.ssh/authorized_keys /root/.ssh/authorized_keys "/home/${SUDO_USER:-nonexistent}/.ssh/authorized_keys"; do
  if [ -s "$kf" ]; then HAS_AUTH_KEY=1; fi
done
[ "$HAS_AUTH_KEY" -eq 1 ] || { echo "Refusing SSH hardening: no admin authorized_keys file detected on host" >&2; exit 1; }

SSH_PORTS="$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -u)"
[ -n "$SSH_PORTS" ] || SSH_PORTS="22"

rm -f /etc/ssh/sshd_config.d/60-seyru-hardening.conf
cat > /etc/ssh/sshd_config.d/10-seyru-hardening.conf <<SSHEOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowAgentForwarding no
X11Forwarding no
SSHEOF
sshd -t
systemctl reload ssh || systemctl reload sshd

SSH_RULE_ADDED=0
for sp in $SSH_PORTS; do
  if [ "$PUB_SSH" = "1" ]; then
    ufw limit "${sp}/tcp" comment 'Seyru SSH rate-limited'
    SSH_RULE_ADDED=1
  fi
  if [ -n "$ALLOW_CIDR" ]; then
    ufw allow from "$ALLOW_CIDR" to any port "$sp" proto tcp comment 'Seyru admin SSH CIDR'
    SSH_RULE_ADDED=1
  fi
  if [ "$PUB_SSH" != "1" ] && [ -n "$ADMIN_IP" ]; then
    ufw allow from "$ADMIN_IP" to any port "$sp" proto tcp comment 'Seyru bootstrap session SSH'
    SSH_RULE_ADDED=1
  fi
done
[ "$SSH_RULE_ADDED" -eq 1 ] || { echo "Refusing UFW enable: pass --enable-public-ssh or --ssh-allow-cidr to keep SSH reachable" >&2; exit 1; }
ufw allow 80/tcp comment 'ACME HTTP-01'
ufw allow 443/tcp comment 'Seyru API HTTPS/WSS'
ufw --force enable

# Non-destructive backup & disable of obsolete WordPress / unrelated Nginx vhosts (preserves all data & databases)
LEGACY_FOUND=0
for se in /etc/nginx/sites-enabled/*; do
  [ -e "$se" ] || [ -L "$se" ] || continue
  base="$(basename "$se")"
  case "$base" in
    seyruu-api.conf|seyru-acme-bootstrap.conf) ;;
    *) LEGACY_FOUND=1 ;;
  esac
done
for cf in /etc/nginx/conf.d/*.conf; do
  [ -f "$cf" ] || continue
  if grep -qiE 'freelancingdiary|wordpress|wp-admin|default_server' "$cf"; then
    LEGACY_FOUND=1
  fi
done
if [ "$LEGACY_FOUND" -eq 1 ]; then
  MIG_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  BAK_DIR="/var/backups/seyru-pre-migration-${MIG_STAMP}"
  install -d -m 0700 -o root -g root "$BAK_DIR" "$BAK_DIR/sites-enabled-disabled" "$BAK_DIR/conf.d-disabled"
  cp -a /etc/nginx "$BAK_DIR/nginx"
  if [ -d /var/www ]; then
    find /var/www -maxdepth 3 -ls > "$BAK_DIR/var-www-listing.txt" 2>/dev/null || true
    for wp_cfg in /var/www/*/wp-config.php /var/www/*/*/wp-config.php; do
      if [ -f "$wp_cfg" ]; then
        cp -a --parents "$wp_cfg" "$BAK_DIR/" 2>/dev/null || true
      fi
    done
  fi
  if command -v mysqldump >/dev/null 2>&1; then
    mysqldump --all-databases --single-transaction --quick 2>/dev/null | gzip -c > "$BAK_DIR/databases.sql.gz" || true
    [ -s "$BAK_DIR/databases.sql.gz" ] || rm -f "$BAK_DIR/databases.sql.gz"
    [ -f "$BAK_DIR/databases.sql.gz" ] && chmod 0600 "$BAK_DIR/databases.sql.gz" || true
  fi
  for se in /etc/nginx/sites-enabled/*; do
    [ -e "$se" ] || [ -L "$se" ] || continue
    base="$(basename "$se")"
    case "$base" in
      seyruu-api.conf|seyru-acme-bootstrap.conf) ;;
      *)
        mv "$se" "$BAK_DIR/sites-enabled-disabled/$base"
        echo "Disabled legacy Nginx site (backup preserved): $base -> $BAK_DIR/sites-enabled-disabled/$base"
        ;;
    esac
  done
  for cf in /etc/nginx/conf.d/*.conf; do
    [ -f "$cf" ] || continue
    if grep -qiE 'freelancingdiary|wordpress|wp-admin|default_server' "$cf"; then
      base="$(basename "$cf")"
      mv "$cf" "$BAK_DIR/conf.d-disabled/$base"
      echo "Disabled legacy Nginx conf.d (backup preserved): $base -> $BAK_DIR/conf.d-disabled/$base"
    fi
  done
  echo "Pre-migration backup preserved at: $BAK_DIR (existing WordPress files & databases were NOT deleted)."
fi

if [ ! -f "/etc/letsencrypt/live/${API_DOM}/fullchain.pem" ]; then
  # Phase 1: HTTP-only ACME webroot config so Nginx serves /.well-known/acme-challenge/ BEFORE Certbot runs
  rm -f /etc/nginx/sites-enabled/default /etc/nginx/sites-enabled/seyruu-api.conf
  cat > /etc/nginx/sites-available/seyru-acme-bootstrap.conf <<NGXEOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name ${API_DOM} _;

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
        default_type "text/plain";
        try_files \$uri =404;
    }

    location / {
        return 444;
    }
}
NGXEOF
  ln -sf /etc/nginx/sites-available/seyru-acme-bootstrap.conf /etc/nginx/sites-enabled/seyru-acme-bootstrap.conf
  nginx -t
  systemctl enable --now nginx
  systemctl reload nginx

  PROBE_TOKEN="$(cat /proc/sys/kernel/random/uuid)"
  PROBE_FILE="/var/www/certbot/.well-known/acme-challenge/seyru-probe-${PROBE_TOKEN}"
  printf '%s' "$PROBE_TOKEN" > "$PROBE_FILE"
  chmod 0644 "$PROBE_FILE"
  LOCAL_GOT="$(curl -sf --resolve "${API_DOM}:80:127.0.0.1" "http://${API_DOM}/.well-known/acme-challenge/seyru-probe-${PROBE_TOKEN}")"
  [ "$LOCAL_GOT" = "$PROBE_TOKEN" ] || { echo "ERROR: Nginx ACME webroot local check failed" >&2; exit 1; }
  rm -f "$PROBE_FILE"

  CERTBOT_SRV_ARGS=()
  if [ -n "$ACME_SRV" ]; then CERTBOT_SRV_ARGS=(--server "$ACME_SRV"); fi
  certbot certonly --webroot -w /var/www/certbot -d "$API_DOM" --non-interactive --agree-tos -m "$EMAIL" "${CERTBOT_SRV_ARGS[@]}"
fi

cat > /etc/letsencrypt/renewal-hooks/deploy/seyru-nginx.sh <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail
nginx -t && systemctl reload nginx
HOOK
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/seyru-nginx.sh
systemctl enable --now certbot.timer
EOF

scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/seyru-deploy-receiver.sh" "/usr/local/sbin/seyru-deploy-receiver" "0755"
scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/sudoers-seyru-deploy" "/etc/sudoers.d/seyru-deploy" "0440"
ssh "$API_ADMIN" "sudo visudo -cf /etc/sudoers.d/seyru-deploy"
scp_via_stdin "$API_ADMIN" "$ROOT/infra/oci/systemd/seyru-api.service" "/etc/systemd/system/seyru-api.service" "0644"
sed "s|seyruu-api\.varjiis\.com|${API_DOMAIN}|g" "$ROOT/infra/oci/nginx/seyruu-api.conf" | ssh "$API_ADMIN" "sudo install -m 0644 -o root -g root /dev/stdin /etc/nginx/sites-available/seyruu-api.conf"
ssh "$API_ADMIN" "sudo bash -c 'rm -f /etc/nginx/sites-enabled/default /etc/nginx/sites-enabled/seyru-acme-bootstrap.conf && ln -sf /etc/nginx/sites-available/seyruu-api.conf /etc/nginx/sites-enabled/seyruu-api.conf && nginx -t && systemctl daemon-reload && systemctl enable seyru-api && systemctl reload nginx && if [ -x /opt/seyru/current/seyru-server ]; then systemctl restart seyru-api; fi'"

echo "=== [2/2] Bootstrapping TURN VM ($TURN_ADMIN -> $TURN_DOMAIN) ==="
# Transfer TURN shared secret exclusively via SSH stdin into root-only tmpfs (never CLI arguments)
printf 'TURN_SECRET=%s\n' "$TURN_SECRET_HEX" | \
  ssh "$TURN_ADMIN" "sudo install -d -m 0700 -o root -g root /run/seyru-boot && sudo install -m 0600 -o root -g root /dev/stdin /run/seyru-boot/secrets.env"

ssh "$TURN_ADMIN" "SESSION_IP=\"\${SSH_CLIENT%% *}\"; sudo bash -s -- '$ACME_EMAIL' '$ENABLE_PUBLIC_SSH' '$SSH_ALLOW_CIDR' '$TURN_DOMAIN' '$TURN_PUBKEY' '$ACME_SERVER' '$TURN_PUBLIC_IP_OVERRIDE' \"\$SESSION_IP\"" <<'EOF'
set -euo pipefail
trap 'rm -rf /run/seyru-boot' EXIT
[ -f /run/seyru-boot/secrets.env ] || { echo "Missing staged secrets on TURN VM" >&2; exit 1; }
# shellcheck disable=SC1091
source /run/seyru-boot/secrets.env
EMAIL="$1"
PUB_SSH="$2"
ALLOW_CIDR="$3"
TURN_DOM="$4"
DEPLOY_PUBKEY="$5"
ACME_SRV="$6"
PUB_IP_OVERRIDE="$7"
ADMIN_IP="${8:-}"

. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || { echo "Unsupported OS: ${ID:-unknown} (Ubuntu LTS required)" >&2; exit 1; }
ARCH="$(uname -m)"
echo "TURN VM detected: $PRETTY_NAME ($ARCH)"
free -m

apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y coturn certbot ufw curl unattended-upgrades

id -u seyru-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash seyru-deploy
install -d -m 0755 /opt/seyru /opt/seyru/releases /var/lib/seyru/deploy-state /etc/systemd/system/coturn.service.d /etc/letsencrypt/renewal-hooks/deploy
install -d -m 0750 -o root -g turnserver /etc/coturn /etc/coturn/certs

install -d -m 0700 -o seyru-deploy -g seyru-deploy /home/seyru-deploy/.ssh
printf 'command="sudo -n /usr/local/sbin/seyru-deploy-receiver",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty %s\n' "$DEPLOY_PUBKEY" > /home/seyru-deploy/.ssh/authorized_keys
chown seyru-deploy:seyru-deploy /home/seyru-deploy/.ssh/authorized_keys
chmod 0600 /home/seyru-deploy/.ssh/authorized_keys

PRIV_IP="$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -n1)"
[ -n "$PRIV_IP" ] || PRIV_IP="$(hostname -I | awk '{print $1}')"
if [ -n "$PUB_IP_OVERRIDE" ]; then
  PUB_IP="$PUB_IP_OVERRIDE"
else
  PUB_IP="$(curl -sf --max-time 8 https://checkip.amazonaws.com || curl -sf --max-time 8 https://ifconfig.me)"
fi
cat > /etc/coturn/host.env <<HEOF
PRIVATE_IPV4=${PRIV_IP}
PUBLIC_IPV4=${PUB_IP}
HEOF
chmod 0640 /etc/coturn/host.env

# Always converge turn-secret.conf cleanly to canonical TURN_SECRET from Step 0
printf 'static-auth-secret=%s\n' "${TURN_SECRET}" > /etc/coturn/turn-secret.conf.next
chown root:turnserver /etc/coturn/turn-secret.conf.next
chmod 0640 /etc/coturn/turn-secret.conf.next
mv -f /etc/coturn/turn-secret.conf.next /etc/coturn/turn-secret.conf

HAS_AUTH_KEY=0
for kf in /home/ubuntu/.ssh/authorized_keys /home/opc/.ssh/authorized_keys /root/.ssh/authorized_keys "/home/${SUDO_USER:-nonexistent}/.ssh/authorized_keys"; do
  if [ -s "$kf" ]; then HAS_AUTH_KEY=1; fi
done
[ "$HAS_AUTH_KEY" -eq 1 ] || { echo "Refusing SSH hardening: no admin authorized_keys file detected on host" >&2; exit 1; }

SSH_PORTS="$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -u)"
[ -n "$SSH_PORTS" ] || SSH_PORTS="22"

rm -f /etc/ssh/sshd_config.d/60-seyru-hardening.conf
cat > /etc/ssh/sshd_config.d/10-seyru-hardening.conf <<SSHEOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowAgentForwarding no
X11Forwarding no
SSHEOF
sshd -t
systemctl reload ssh || systemctl reload sshd

SSH_RULE_ADDED=0
for sp in $SSH_PORTS; do
  if [ "$PUB_SSH" = "1" ]; then
    ufw limit "${sp}/tcp" comment 'Seyru SSH rate-limited'
    SSH_RULE_ADDED=1
  fi
  if [ -n "$ALLOW_CIDR" ]; then
    ufw allow from "$ALLOW_CIDR" to any port "$sp" proto tcp comment 'Seyru admin SSH CIDR'
    SSH_RULE_ADDED=1
  fi
  if [ "$PUB_SSH" != "1" ] && [ -n "$ADMIN_IP" ]; then
    ufw allow from "$ADMIN_IP" to any port "$sp" proto tcp comment 'Seyru bootstrap session SSH'
    SSH_RULE_ADDED=1
  fi
done
[ "$SSH_RULE_ADDED" -eq 1 ] || { echo "Refusing UFW enable: pass --enable-public-ssh or --ssh-allow-cidr to keep SSH reachable" >&2; exit 1; }
ufw allow 80/tcp comment 'Certbot ACME standalone'
ufw allow 3478/tcp comment 'coturn STUN/TURN TCP'
ufw allow 3478/udp comment 'coturn STUN/TURN UDP'
ufw allow 443/tcp comment 'coturn TURNS TLS'
ufw delete allow 5349/tcp >/dev/null 2>&1 || true
ufw allow 49152:49407/udp comment 'coturn media relay'
ufw --force enable

if [ ! -f "/etc/letsencrypt/live/${TURN_DOM}/fullchain.pem" ]; then
  CERTBOT_SRV_ARGS=()
  if [ -n "$ACME_SRV" ]; then CERTBOT_SRV_ARGS=(--server "$ACME_SRV"); fi
  certbot certonly --standalone -d "$TURN_DOM" --non-interactive --agree-tos -m "$EMAIL" "${CERTBOT_SRV_ARGS[@]}"
fi
systemctl enable --now certbot.timer
EOF

scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/seyru-deploy-receiver.sh" "/usr/local/sbin/seyru-deploy-receiver" "0755"
scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/sudoers-seyru-deploy" "/etc/sudoers.d/seyru-deploy" "0440"
ssh "$TURN_ADMIN" "sudo visudo -cf /etc/sudoers.d/seyru-deploy"
scp_via_stdin "$TURN_ADMIN" "$ROOT/scripts/oci/deploy-hook-coturn.sh" "/etc/letsencrypt/renewal-hooks/deploy/seyru-coturn.sh" "0755"
ssh "$TURN_ADMIN" "sudo /etc/letsencrypt/renewal-hooks/deploy/seyru-coturn.sh '$TURN_DOMAIN'"
scp_via_stdin "$TURN_ADMIN" "$ROOT/infra/oci/systemd/coturn-override.conf" "/etc/systemd/system/coturn.service.d/override.conf" "0644"
sed "s|coturn\.varjiis\.com|${TURN_DOMAIN}|g" "$ROOT/infra/oci/coturn/turnserver.conf" | ssh "$TURN_ADMIN" "sudo install -m 0640 -o root -g root /dev/stdin /etc/coturn/turnserver.conf.tmpl"
ssh "$TURN_ADMIN" "sudo bash -c 'source /etc/coturn/host.env && sed -e \"s|__PRIVATE_IPV4__|\${PRIVATE_IPV4}|g\" -e \"s|__PUBLIC_IPV4__|\${PUBLIC_IPV4}|g\" /etc/coturn/turnserver.conf.tmpl > /etc/coturn/turnserver.conf && chown root:turnserver /etc/coturn/turnserver.conf && chmod 0640 /etc/coturn/turnserver.conf && if grep -q \"#TURNSERVER_ENABLED=1\" /etc/default/coturn; then sed -i \"s/#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/\" /etc/default/coturn; elif ! grep -q \"^TURNSERVER_ENABLED=1\" /etc/default/coturn; then echo \"TURNSERVER_ENABLED=1\" >> /etc/default/coturn; fi && systemctl daemon-reload && systemctl enable --now coturn && systemctl restart coturn'"

echo "Bootstrap complete. Next:"
echo "  1. bash scripts/oci/verify.sh --pre-deploy $API_DOMAIN $TURN_DOMAIN"
echo "  2. Trigger GitHub Actions 'Seyru OCI Deploy' on main (confirm=true, target=both)"
echo "  3. Run: bash scripts/oci/verify.sh --post-deploy $API_DOMAIN $TURN_DOMAIN"
