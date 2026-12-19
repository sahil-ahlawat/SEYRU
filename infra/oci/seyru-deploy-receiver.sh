#!/usr/bin/env bash
# Root-owned SSH forced-command receiver for seyru-deploy (/usr/local/sbin/seyru-deploy-receiver).
# Accepts ONLY fixed grammar commands over $SSH_ORIGINAL_COMMAND; zero interactive shell or eval.
set -euo pipefail

CMD="${SSH_ORIGINAL_COMMAND:-}"
STATE_DIR="/var/lib/seyru/deploy-state"
RELEASES_DIR="/opt/seyru/releases"
CURRENT_LINK="/opt/seyru/current"
PREV_LINK="/opt/seyru/previous"
BACKUP_DIR="/var/lib/seyru/backups"
MAX_ARCHIVE_BYTES=$((48 * 1024 * 1024))

fail() {
  echo "ERR: $*" >&2
  exit 1
}

read -r -a PARTS <<< "$CMD"
ACTION="${PARTS[0]:-}"
ROLE="${PARTS[1]:-}"

case "$ROLE" in
  api|turn|nginx) ;;
  *) fail "Invalid role" ;;
esac

mkdir -p "$STATE_DIR" "$RELEASES_DIR" "$BACKUP_DIR"

verify_elf_arch() {
  local bin_path="$1"
  local host_arch
  host_arch="$(uname -m)"
  python3 - "$bin_path" "$host_arch" <<'PY'
import struct, sys
p, arch = sys.argv[1], sys.argv[2]
with open(p, "rb") as f:
    hdr = f.read(20)
assert len(hdr) >= 20 and hdr[:4] == b"\x7fELF", "Not an ELF binary"
e_machine = struct.unpack("<H", hdr[18:20])[0]
expected = {"x86_64": 0x3E, "aarch64": 0xB7}.get(arch)
assert expected is not None and e_machine == expected, f"ELF arch mismatch: e_machine={hex(e_machine)} host={arch}"
PY
}

activate_nginx_config() {
  local conf_src="$1"
  local site_dst="/etc/nginx/sites-available/seyruu-api.conf"
  local site_bak="${site_dst}.bak"
  if [ -f "$site_dst" ]; then
    cp -f "$site_dst" "$site_bak"
  fi
  install -m 0644 -o root -g root "$conf_src" "${site_dst}.next"
  mv -f "${site_dst}.next" "$site_dst"
  ln -sfn "$site_dst" /etc/nginx/sites-enabled/seyruu-api.conf
  if ! nginx -t; then
    if [ -f "$site_bak" ]; then
      mv -f "$site_bak" "$site_dst"
      nginx -t >/dev/null 2>&1 || true
    fi
    fail "nginx -t failed; restored previous config"
  fi
  systemctl reload nginx
}

activate_turn_config() {
  local conf_src="$1"
  [ -f /etc/coturn/host.env ] || fail "Missing /etc/coturn/host.env"
  # shellcheck disable=SC1091
  source /etc/coturn/host.env
  [ -n "${PRIVATE_IPV4:-}" ] && [ -n "${PUBLIC_IPV4:-}" ] || fail "Missing PRIVATE_IPV4 or PUBLIC_IPV4 in host.env"
  sed -e "s|__PRIVATE_IPV4__|${PRIVATE_IPV4}|g" -e "s|__PUBLIC_IPV4__|${PUBLIC_IPV4}|g" "$conf_src" > /etc/coturn/turnserver.conf.next
  chown root:turnserver /etc/coturn/turnserver.conf.next
  chmod 0640 /etc/coturn/turnserver.conf.next
  mv -f /etc/coturn/turnserver.conf.next /etc/coturn/turnserver.conf
}

if [ "$ACTION" = "status" ] && [ "${#PARTS[@]}" -eq 2 ]; then
  MANIFEST="$STATE_DIR/${ROLE}.manifest"
  HOST_ARCH="$(uname -m)"
  if [ -f "$MANIFEST" ]; then
    printf '%s arch=%s\n' "$(cat "$MANIFEST")" "$HOST_ARCH"
  else
    printf 'none arch=%s\n' "$HOST_ARCH"
  fi
  exit 0
fi

if [ "$ACTION" = "rollback" ] && [ "${#PARTS[@]}" -eq 3 ]; then
  TARGET_SHA="${PARTS[2]}"
  [[ "$TARGET_SHA" =~ ^[0-9a-f]{64}$ ]] || fail "Invalid sha256"
  TARGET_DIR="$(find "$RELEASES_DIR" -maxdepth 1 -type d -name "${ROLE}-*-${TARGET_SHA:0:12}" | head -n1 || true)"
  [ -n "$TARGET_DIR" ] || fail "Approved release digest not found locally"
  [ -f "$TARGET_DIR/release.sha256" ] || fail "Missing release digest metadata"
  grep -qx "$TARGET_SHA" "$TARGET_DIR/release.sha256" || fail "Digest verification failed"

  ln -sfn "$TARGET_DIR" "${CURRENT_LINK}.next"
  mv -Tf "${CURRENT_LINK}.next" "$CURRENT_LINK"
  if [ "$ROLE" = "api" ]; then
    systemctl restart seyru-api
    sleep 1
    curl -sf http://127.0.0.1:8443/readyz >/dev/null || fail "API health check failed after rollback"
  elif [ "$ROLE" = "nginx" ]; then
    activate_nginx_config "$TARGET_DIR/seyruu-api.conf"
  else
    activate_turn_config "$TARGET_DIR/turnserver.conf"
    systemctl restart coturn
    systemctl is-active --quiet coturn || fail "coturn failed after rollback"
  fi
  printf '%s %s rollback\n' "$TARGET_SHA" "$(basename "$TARGET_DIR")" > "$STATE_DIR/${ROLE}.manifest"
  echo "ROLLED_BACK $ROLE $TARGET_SHA"
  exit 0
fi

if [ "$ACTION" = "deploy" ] && [ "${#PARTS[@]}" -eq 4 ]; then
  EXPECTED_SHA="${PARTS[2]}"
  REV="${PARTS[3]}"
  [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]] || fail "Invalid sha256"
  [[ "$REV" =~ ^[0-9a-zA-Z._-]{1,40}$ ]] || fail "Invalid revision"

  MANIFEST="$STATE_DIR/${ROLE}.manifest"
  if [ -f "$MANIFEST" ] && grep -q "^${EXPECTED_SHA} " "$MANIFEST"; then
    cat >/dev/null
    echo "UNCHANGED $ROLE $EXPECTED_SHA"
    exit 0
  fi

  TMP_TGZ="$(mktemp /tmp/seyru-deploy-XXXXXX.tar.gz)"
  trap 'rm -f "$TMP_TGZ"' EXIT
  head -c "$((MAX_ARCHIVE_BYTES + 1))" > "$TMP_TGZ"
  ACTUAL_SIZE="$(wc -c < "$TMP_TGZ")"
  [ "$ACTUAL_SIZE" -le "$MAX_ARCHIVE_BYTES" ] || fail "Archive exceeds 48 MiB limit"

  ACTUAL_SHA="$(sha256sum "$TMP_TGZ" | awk '{print $1}')"
  [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail "Archive SHA-256 mismatch"

  while IFS= read -r entry; do
    [[ "$entry" != /* && "$entry" != *..* ]] || fail "Unsafe archive entry: $entry"
    case "$ROLE:$entry" in
      api:seyru-server|api:./seyru-server|api:MANIFEST.txt|api:./MANIFEST.txt) ;;
      nginx:seyruu-api.conf|nginx:./seyruu-api.conf|nginx:MANIFEST.txt|nginx:./MANIFEST.txt) ;;
      turn:turnserver.conf|turn:./turnserver.conf|turn:MANIFEST.txt|turn:./MANIFEST.txt) ;;
      *) fail "Disallowed file in $ROLE archive: $entry" ;;
    esac
  done < <(tar -tzf "$TMP_TGZ")

  if tar -tvzf "$TMP_TGZ" | grep -qE '^[lh]'; then
    fail "Symlinks or hardlinks are forbidden in release archive"
  fi

  REL_DIR="$RELEASES_DIR/${ROLE}-${REV}-${EXPECTED_SHA:0:12}"
  rm -rf "$REL_DIR"
  mkdir -p "$REL_DIR"
  tar -xzf "$TMP_TGZ" -C "$REL_DIR" --no-same-owner --no-same-permissions
  printf '%s\n' "$EXPECTED_SHA" > "$REL_DIR/release.sha256"

  if [ "$ROLE" = "api" ]; then
    [ -f "$REL_DIR/seyru-server" ] || fail "Missing seyru-server binary"
    verify_elf_arch "$REL_DIR/seyru-server"
    chmod 0755 "$REL_DIR/seyru-server"
    chown -R root:seyru "$REL_DIR"

    if [ -f /var/lib/seyru/seyru.db ]; then
      STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
      python3 -c 'import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()' \
        /var/lib/seyru/seyru.db "$BACKUP_DIR/seyru-${STAMP}.db"
      chmod 0640 "$BACKUP_DIR/seyru-${STAMP}.db"
      ls -1t "$BACKUP_DIR"/seyru-*.db 2>/dev/null | tail -n +8 | xargs -r rm -f
    fi
  elif [ "$ROLE" = "nginx" ]; then
    [ -f "$REL_DIR/seyruu-api.conf" ] || fail "Missing seyruu-api.conf"
    chown -R root:root "$REL_DIR"
    chmod 0644 "$REL_DIR/seyruu-api.conf"
    activate_nginx_config "$REL_DIR/seyruu-api.conf"
    printf '%s %s %s\n' "$EXPECTED_SHA" "$(basename "$REL_DIR")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$MANIFEST"
    ls -1dt "$RELEASES_DIR/${ROLE}-"* 2>/dev/null | tail -n +4 | xargs -r rm -rf
    echo "DEPLOYED $ROLE $EXPECTED_SHA"
    exit 0
  else
    [ -f "$REL_DIR/turnserver.conf" ] || fail "Missing turnserver.conf"
    chown -R root:turnserver "$REL_DIR"
    chmod 0640 "$REL_DIR/turnserver.conf"
    activate_turn_config "$REL_DIR/turnserver.conf"
  fi

  if [ -L "$CURRENT_LINK" ]; then
    ln -sfn "$(readlink -f "$CURRENT_LINK")" "$PREV_LINK"
  fi

  ln -sfn "$REL_DIR" "${CURRENT_LINK}.next"
  mv -Tf "${CURRENT_LINK}.next" "$CURRENT_LINK"

  if [ "$ROLE" = "api" ]; then
    systemctl restart seyru-api
    ok=0
    for _ in 1 2 3 4 5; do
      if curl -sf http://127.0.0.1:8443/readyz >/dev/null; then
        ok=1
        break
      fi
      sleep 1
    done
    if [ "$ok" -ne 1 ]; then
      if [ -L "$PREV_LINK" ]; then
        ln -sfn "$(readlink -f "$PREV_LINK")" "${CURRENT_LINK}.rb"
        mv -Tf "${CURRENT_LINK}.rb" "$CURRENT_LINK"
        systemctl restart seyru-api || true
      fi
      fail "seyru-api failed /readyz; rolled back"
    fi
  else
    systemctl restart coturn
    sleep 1
    if ! systemctl is-active --quiet coturn; then
      if [ -L "$PREV_LINK" ]; then
        ln -sfn "$(readlink -f "$PREV_LINK")" "${CURRENT_LINK}.rb"
        mv -Tf "${CURRENT_LINK}.rb" "$CURRENT_LINK"
        activate_turn_config "$CURRENT_LINK/turnserver.conf" || true
        systemctl restart coturn || true
      fi
      fail "coturn failed health check; rolled back"
    fi
  fi

  printf '%s %s %s\n' "$EXPECTED_SHA" "$(basename "$REL_DIR")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$MANIFEST"
  ls -1dt "$RELEASES_DIR/${ROLE}-"* 2>/dev/null | tail -n +4 | xargs -r rm -rf
  echo "DEPLOYED $ROLE $EXPECTED_SHA"
  exit 0
fi

fail "Unsupported command grammar"
