#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_PATH="${SEYRU_DB_PATH:-$ROOT/server/data/seyru.db}"

mkdir -p "$(dirname "$DB_PATH")"
python3 - "$DB_PATH" "$ROOT/server/migrations" <<'PY'
import pathlib, sqlite3, sys
db_path = sys.argv[1]
mig_dir = pathlib.Path(sys.argv[2])
conn = sqlite3.connect(db_path)
conn.execute("PRAGMA journal_mode=WAL;")
conn.execute("PRAGMA foreign_keys=ON;")
for sql_file in sorted(mig_dir.glob("*.up.sql")):
    conn.executescript(sql_file.read_text(encoding="utf-8"))
conn.commit()
conn.close()
print("Migrated:", db_path)
PY
