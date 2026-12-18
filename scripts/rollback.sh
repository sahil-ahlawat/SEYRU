#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_PATH="${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}"
if [ "${CONFIRM_DESTRUCTIVE_ROLLBACK:-}" != "YES" ]; then
  echo "Refusing destructive schema rollback without CONFIRM_DESTRUCTIVE_ROLLBACK=YES" >&2
  exit 1
fi
python3 - "$DB_PATH" "$ROOT/server/migrations/001_initial.down.sql" <<'PY'
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
with open(sys.argv[2], "r", encoding="utf-8") as f:
    conn.executescript(f.read())
conn.commit()
conn.close()
PY
echo "Rolled back schema on $DB_PATH"
