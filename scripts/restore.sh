#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 1 ]; then
  echo "Usage: $0 /path/to/backup.db [target_db_path]" >&2
  exit 1
fi
BACKUP_DB="$1"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DB="${2:-${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}}"

if [ -f "$BACKUP_DB.sha256" ]; then
  sha256sum -c "$BACKUP_DB.sha256"
fi

mkdir -p "$(dirname "$TARGET_DB")"
cp "$BACKUP_DB" "$TARGET_DB"
rm -f "${TARGET_DB}-wal" "${TARGET_DB}-shm"

# Sweep any expired envelopes/tombstones immediately after restore (B02)
python3 - "$TARGET_DB" <<'PY'
import sqlite3, sys, datetime
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
conn = sqlite3.connect(sys.argv[1])
conn.execute("PRAGMA foreign_keys=ON;")
conn.execute("DELETE FROM envelopes WHERE expires_at_utc <= ?", (now,))
conn.execute("DELETE FROM blob_leases WHERE expires_at_utc <= ?", (now,))
conn.execute("DELETE FROM invitations WHERE expires_at_utc <= ?", (now,))
conn.commit()
conn.close()
PY
echo "Restored and swept expired items: $TARGET_DB"
