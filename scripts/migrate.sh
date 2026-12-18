#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_PATH="${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}"

mkdir -p "$(dirname "$DB_PATH")"
python3 - "$DB_PATH" "$ROOT/server/migrations/001_initial.up.sql" <<'PY'
import sqlite3, sys
db_path, sql_path = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db_path)
conn.execute("PRAGMA journal_mode=WAL;")
conn.execute("PRAGMA foreign_keys=ON;")
with open(sql_path, "r", encoding="utf-8") as f:
    conn.executescript(f.read())
conn.commit()
conn.close()
print("Migrated:", db_path)
PY
