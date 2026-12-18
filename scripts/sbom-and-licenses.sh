#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT/release/sbom}"
mkdir -p "$OUT_DIR"

GO_BIN="${GO_BIN:-$(command -v go || echo /usr/local/go/bin/go)}"
GOTOOLCHAIN=local "$GO_BIN" -C "$ROOT/server" list -deps -f '{{if .Module}}{{.Module.Path}}	{{.Module.Version}}	{{.Module.Main}}{{end}}' ./... \
  | grep -v '^$' | sort -u \
  | python3 -c 'import json,sys; [print(json.dumps({"Path":p,"Version":v,"Main":(m=="true")})) for p,v,m in (l.rstrip("\n").split("\t") for l in sys.stdin)]' \
  > "$OUT_DIR/go-dependencies.jsonl"

node -e '
const fs = require("fs");
const lock = JSON.parse(fs.readFileSync("mobile/package-lock.json", "utf8"));
const pkgs = Object.entries(lock.packages || {}).map(([p, v]) => ({
  path: p || "seyru-mobile",
  version: v.version || "",
  license: v.license || "UNKNOWN",
  integrity: v.integrity || ""
}));
fs.writeFileSync(process.argv[1], JSON.stringify({ generatedAt: new Date().toISOString(), count: pkgs.length, packages: pkgs }, null, 2));
' "$OUT_DIR/npm-dependencies.json"

echo "SBOM & license inventory generated in $OUT_DIR"
