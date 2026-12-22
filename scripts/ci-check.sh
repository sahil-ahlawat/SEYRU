#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

GO_BIN="${GO_BIN:-$(command -v go || echo /usr/local/go/bin/go)}"
export GOCACHE="${GOCACHE:-/tmp/gocache}"

echo "=== [1/8] Kit & metadata validation ==="
python3 tools/check.py

echo "=== [2/8] Secret & credential scan ==="
bash scripts/secret-scan.sh

echo "=== [3/8] Reference gate tests ==="
node --test reference/gate.test.mjs e2e/companion.test.mjs

echo "=== [4/8] Go vet, unit, crypto vector & API integration tests ==="
GOTOOLCHAIN=local "$GO_BIN" -C server vet ./...
GOTOOLCHAIN=local "$GO_BIN" -C server test ./...
mkdir -p server/bin
GOTOOLCHAIN=local "$GO_BIN" -C server build -o bin/seyru-server ./cmd/seyru-server

echo "=== [5/8] Mobile TypeScript strict check, ESLint & Jest ==="
npm --prefix mobile run typecheck
npm --prefix mobile run lint
npm --prefix mobile test

echo "=== [6/8] React Native production JS bundling (Android & iOS) ==="
BUNDLE_TMP="$(mktemp -d /tmp/seyru-bundle-XXXXXX)"
trap 'rm -rf "$BUNDLE_TMP"' EXIT
(
  cd mobile
  mkdir -p "$BUNDLE_TMP/android-res" "$BUNDLE_TMP/ios-assets"
  npx --no-install react-native bundle \
    --platform android --dev false --entry-file index.js \
    --bundle-output "$BUNDLE_TMP/index.android.bundle" \
    --assets-dest "$BUNDLE_TMP/android-res" \
    --max-workers 2 --reset-cache
  npx --no-install react-native bundle \
    --platform ios --dev false --entry-file index.js \
    --bundle-output "$BUNDLE_TMP/main.jsbundle" \
    --assets-dest "$BUNDLE_TMP/ios-assets" \
    --max-workers 2
)
python3 - "$BUNDLE_TMP/index.android.bundle" "$BUNDLE_TMP/main.jsbundle" <<'PY'
import pathlib, sys
forbidden = ("Seyru (Synthetic", "SEYRU_CANARY_", "design/concepts", "seyru/reference")
for p in sys.argv[1:]:
    txt = pathlib.Path(p).read_text(encoding="utf-8", errors="ignore")
    assert len(txt) > 10000, f"Bundle unexpectedly small: {p}"
    for bad in forbidden:
        assert bad not in txt, f"Forbidden production bundle artifact {bad!r} found in {p}"
    print(f"Verified production bundle OK: {p} ({len(txt)} bytes)")
PY

echo "=== [7/8] Two-client E2E, OCI gates & standalone isolated load benchmark ==="
node --test e2e/two_client_e2e_test.mjs e2e/deploy_gate_test.mjs
bash -n scripts/oci/*.sh infra/oci/seyru-deploy-receiver.sh
echo "--- Running isolated load & latency benchmark ---"
node --test e2e/load_soak_test.mjs

echo "=== [8/8] Backup/restore, native bridge parity & Docker Compose checks ==="
bash scripts/sbom-and-licenses.sh "$ROOT/release/sbom"
python3 - <<'PY'
import re, xml.etree.ElementTree as ET
from pathlib import Path

for f in Path("mobile/ios").rglob("*"):
    if f.suffix in (".plist", ".xcprivacy", ".entitlements", ".storyboard", ".xcscheme"):
        ET.parse(f)

pbx_txt = Path("mobile/ios/Seyru.xcodeproj/project.pbxproj").read_text(encoding="utf-8")
valid_isas = {
    "PBXBuildFile", "PBXContainerItemProxy", "PBXFileReference",
    "PBXFrameworksBuildPhase", "PBXGroup", "PBXNativeTarget",
    "PBXProject", "PBXResourcesBuildPhase", "PBXShellScriptBuildPhase",
    "PBXSourcesBuildPhase", "PBXTargetDependency", "XCBuildConfiguration",
    "XCConfigurationList",
}
cur_sec = None
pbx_defs = {}
for lineno, line in enumerate(pbx_txt.splitlines(), 1):
    mb = re.match(r"/\* Begin (\w+) section \*/", line.strip())
    if mb:
        cur_sec = mb.group(1)
        assert cur_sec in valid_isas, f"Invalid pbxproj section {cur_sec} at line {lineno}"
    elif re.match(r"/\* End \w+ section \*/", line.strip()):
        cur_sec = None
    mo = re.match(r"^\t\t([0-9A-F]{24})(?:\s+/\*.*?\*/)?\s*=\s*\{", line)
    if mo:
        uid = mo.group(1)
        assert uid not in pbx_defs, f"Duplicate UUID {uid}"
        pbx_defs[uid] = cur_sec
    mi = re.search(r"\bisa\s*=\s*(\w+);", line)
    if mi:
        isa = mi.group(1)
        assert isa in valid_isas, f"Invalid ISA {isa} at line {lineno}"
        if cur_sec:
            assert isa == cur_sec, f"ISA mismatch {isa} != {cur_sec} at line {lineno}"
for rk in ("fileRef", "target", "targetProxy", "productReference", "productRefGroup", "mainGroup", "buildConfigurationList", "rootObject", "containerPortal"):
    for m in re.finditer(rf"\b{rk}\s*=\s*([0-9A-F]{{24}})\b", pbx_txt):
        assert m.group(1) in pbx_defs, f"Dangling {rk} ref {m.group(1)}"
for ak in ("children", "files", "buildPhases", "dependencies", "buildConfigurations", "targets"):
    for m in re.finditer(rf"\b{ak}\s*=\s*\((.*?)\);", pbx_txt, re.S):
        for uid in re.findall(r"\b([0-9A-F]{24})\b", m.group(1)):
            assert uid in pbx_defs, f"Dangling {ak} ref {uid}"
print(f"Xcode project.pbxproj structural check OK ({len(pbx_defs)} objects)")

ts = Path("mobile/src/native/SeyruSecurityBridge.ts").read_text()
spec_block = re.search(r"export interface SeyruNativeModuleSpec \{(.*?)\n\}", ts, re.S).group(1)
ts_methods = set(re.findall(r"^\s*([a-zA-Z0-9_]+)\(", spec_block, re.M))
kt = Path("mobile/android/app/src/main/java/app/seyru/mobile/bridge/SeyruSecurityModule.kt").read_text()
kt_methods = set(re.findall(r"@ReactMethod\s+fun\s+([a-zA-Z0-9_]+)\(", kt))
sw = Path("mobile/ios/Seyru/SeyruSecurityModule.swift").read_text()
sw_methods = set(re.findall(r"@objc\s+public func\s+([a-zA-Z0-9_]+)\(", sw))
objc = Path("mobile/ios/Seyru/SeyruSecurityModuleBridge.m").read_text()
objc_methods = set(re.findall(r"RCT_EXTERN_METHOD\(([a-zA-Z0-9_]+):", objc))
assert ts_methods == kt_methods == sw_methods == objc_methods, (ts_methods - kt_methods, ts_methods - sw_methods, ts_methods - objc_methods)
print(f"Native bridge parity OK ({len(ts_methods)} methods across TS/Kotlin/Swift/ObjC)")
PY
if command -v docker >/dev/null 2>&1; then
  SEYRU_CAP_HMAC_KEY=dummy SEYRU_TURN_SECRET=dummy SEYRU_TURN_HOST=localhost SEYRU_PUBLIC_IP=127.0.0.1 \
    docker compose -f "$ROOT/infra/docker-compose.yml" config -q
  echo "Docker Compose config OK"
fi
TMP_DB="$(mktemp -u /tmp/seyru-mig-XXXXXX.db)"
SEYRU_DB_PATH="$TMP_DB" bash scripts/migrate.sh
SEYRU_DB_PATH="$TMP_DB" bash scripts/backup.sh /tmp/seyru-bak
LATEST_BAK="$(ls -t /tmp/seyru-bak/seyru-*.db | head -n1)"
bash scripts/restore.sh "$LATEST_BAK" "$TMP_DB.restored"
rm -rf /tmp/seyru-bak "$TMP_DB" "${TMP_DB}-wal" "${TMP_DB}-shm" "$TMP_DB.restored"

echo "ALL LOCAL CI CHECKS PASSED."
