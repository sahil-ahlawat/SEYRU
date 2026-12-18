#!/usr/bin/env python3
"""Validates that every GitHub Actions `uses:` reference across .github/workflows/*.yml
is pinned to a full 40-hex commit SHA with an upstream release tag comment (# vX.Y.Z),
and (with --online) verifies each SHA matches upstream GitHub git/ref/tags/<tag>.
"""
import argparse
import glob
import json
import os
import re
import sys
import urllib.error
import urllib.request

PIN_RE = re.compile(
    r"^\s*-?\s*uses:\s*([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:/[A-Za-z0-9_.-]+)*@([^\s#]+)(?:\s+#\s*(v[0-9][^\s]*))?\s*$"
)
USES_LINE_RE = re.compile(r"^\s*-?\s*uses:\s*(\S+)")
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")


def fetch_json(url: str) -> dict:
    headers = {"User-Agent": "seyru-verify-action-pins", "Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def resolve_upstream_tag_sha(repo: str, tag: str) -> str:
    ref = fetch_json(f"https://api.github.com/repos/{repo}/git/ref/tags/{tag}")
    obj = ref["object"]
    if obj["type"] == "tag":
        tag_obj = fetch_json(f"https://api.github.com/repos/{repo}/git/tags/{obj['sha']}")
        return tag_obj["object"]["sha"]
    return obj["sha"]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--online", action="store_true", help="Verify pinned SHAs against GitHub API")
    args = parser.parse_args()

    workflow_files = sorted(glob.glob(os.path.join(".github", "workflows", "*.yml")))
    if not workflow_files:
        print("ERR: no workflow files found", file=sys.stderr)
        return 1

    pins = {}
    errors = 0

    for wf in workflow_files:
        with open(wf, encoding="utf-8") as fh:
            for lineno, line in enumerate(fh, 1):
                if not USES_LINE_RE.match(line):
                    continue
                m = PIN_RE.match(line)
                if not m:
                    print(f"ERR: {wf}:{lineno}: unpinned or malformed uses line (expected 40-hex SHA + '# vX.Y.Z'): {line.strip()}", file=sys.stderr)
                    errors += 1
                    continue
                repo, ref, tag = m.groups()
                if not SHA40_RE.match(ref):
                    print(f"ERR: {wf}:{lineno}: {repo} must be pinned to 40-hex commit SHA, got {ref!r}", file=sys.stderr)
                    errors += 1
                    continue
                if not tag:
                    print(f"ERR: {wf}:{lineno}: {repo}@{ref} missing '# vX.Y.Z' release tag comment for auditability", file=sys.stderr)
                    errors += 1
                    continue
                pins.setdefault((repo, tag), set()).add((ref, wf, lineno))

    for (repo, tag), entries in sorted(pins.items()):
        shas = {e[0] for e in entries}
        if len(shas) > 1:
            locs = ", ".join(f"{wf}:{ln}={s}" for s, wf, ln in sorted(entries))
            print(f"ERR: {repo}@{tag} has inconsistent SHAs across workflows: {locs}", file=sys.stderr)
            errors += 1

    if errors:
        return 1

    print(f"Offline workflow pin audit OK ({len(pins)} unique action@tag pins across {len(workflow_files)} workflows).")

    if args.online:
        for (repo, tag), entries in sorted(pins.items()):
            pinned_sha = next(iter(entries))[0]
            try:
                upstream_sha = resolve_upstream_tag_sha(repo, tag)
            except (urllib.error.URLError, KeyError, TimeoutError) as exc:
                print(f"ERR: failed querying {repo}@{tag}: {exc}", file=sys.stderr)
                return 1
            if pinned_sha != upstream_sha:
                print(f"ERR: {repo}@{tag}: pinned {pinned_sha} != upstream {upstream_sha}", file=sys.stderr)
                errors += 1
            else:
                print(f"OK: {repo}@{tag} -> {pinned_sha}")

    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
