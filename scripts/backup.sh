#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_PATH="${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}"
BACKUP_DIR="${1:-$ROOT/release/backups}"
mkdir -p "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DB="$BACKUP_DIR/seyru-$STAMP.db"

python3 - "$DB_PATH" "$OUT_DB" <<'PY'
import sqlite3, sys
src_path, dst_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(src_path)
dst = sqlite3.connect(dst_path)
src.backup(dst)
dst.close()
src.close()
PY

sha256sum "$OUT_DB" > "$OUT_DB.sha256"
echo "Backup written: $OUT_DB"
