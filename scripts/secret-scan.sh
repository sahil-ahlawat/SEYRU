#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "Running secret & forbidden artifact scan..."
FORBIDDEN_FILES="$(git ls-files '*.pem' '*.key' '*.p8' '*.p12' '*.keystore' '*.jks' '*.mobileprovision' 'google-services.json' 'GoogleService-Info.plist' '.env' || true)"
if [ -n "$FORBIDDEN_FILES" ]; then
  echo "ERROR: Forbidden secret/credential files tracked in Git:"
  echo "$FORBIDDEN_FILES"
  exit 1
fi

if grep -rnE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=bin --exclude-dir=release --exclude='*.png' --exclude='*.svg' \
  '(BEGIN (RSA|EC|OPENSSH|PRIVATE) KEY|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16})' .; then
  echo "ERROR: Potential credential pattern found!"
  exit 1
fi
echo "Secret scan passed."
