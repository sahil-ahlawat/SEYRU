# Seyru — Private One-to-One Messenger

**Tagline:** *Just between us.*

Seyru is a privacy-first, invitation-only mobile messenger for Android and iOS built on a bare React Native shell with native Kotlin/Swift trust boundaries, a Go relay monolith with SQLite WAL, and coturn relay-only calling.

> **Security & Verification Status:** See [`STATUS.md`](STATUS.md) and [`docs/release-readiness-report.md`](docs/release-readiness-report.md) for the exact separation between **implemented**, **tested locally**, **verified on two devices**, **externally reviewed**, and **ready to submit**.

---

## Repository Structure

- `mobile/` — Bare React Native (TypeScript strict) UI + committed Android (`mobile/android/`, Kotlin) and iOS (`mobile/ios/`, Swift) native security modules.
- `server/` — Go 1.24 modular relay monolith, SQLite WAL migrations, OpenAPI/WSS contracts, and RFC vector/API tests.
- `infra/` — Production Docker Compose (`seyru-server`, Caddy TLS 1.3 with log redaction, hardened `coturn`), firewall baseline, and `.env.example`.
- `e2e/` — Two-client Android/iOS E2E lifecycle, canary plaintext scan, and load/soak tests against the compiled Go server.
- `docs/` — Product, security, backend, acceptance, ADRs (`docs/adr/`), threat model (`docs/threat-model.md`), and operational/safety/signing runbooks (`docs/runbooks/`).
- `scripts/` — Cross-platform bootstrap, migrations, local server lifecycle, backup/restore, SBOM/license inventory, secret scan, and full CI verification.
- `design/`, `store/`, `tools/`, `reference/` — Brand tokens, artwork, store metadata/disclosures, asset verification tools, and the non-shipping UI reference sketch (excluded from production bundles).

---

## Quick Start

### macOS / Linux
```bash
bash scripts/bootstrap.sh
bash scripts/ci-check.sh
```

### Windows (PowerShell)
```powershell
.\scripts\bootstrap.ps1
```

---

## Local Two-Client Demo & Verification

Run the automated two-client end-to-end verification against the compiled Go relay:
```bash
GOTOOLCHAIN=local /usr/local/go/bin/go -C server build -o bin/seyru-server ./cmd/seyru-server
node --test e2e/two_client_e2e_test.mjs e2e/load_soak_test.mjs
```

To run the local server daemon directly:
```bash
bash scripts/migrate.sh
bash scripts/start.sh
bash scripts/smoke.sh
bash scripts/stop.sh
```

---

## Backup, Restore & Incident Procedures

- **Backup:** `bash scripts/backup.sh` (uses SQLite online backup API + SHA-256 verification).
- **Restore:** `bash scripts/restore.sh /path/to/backup.db` (verifies checksum, restores DB, and immediately purges expired envelopes/leases/invites).
- **Operations & Incident Runbook:** [`docs/runbooks/operations.md`](docs/runbooks/operations.md)
- **Optimization & Scale Benchmarks:** [`docs/benchmarks.md`](docs/benchmarks.md) (`node e2e/scale_benchmark.mjs`)
- **OCI Two-VM Quickstart (WSL/Linux):** [`docs/oci-quickstart.md`](docs/oci-quickstart.md)
- **Dependency & Version Matrix:** [`docs/dependency-matrix.md`](docs/dependency-matrix.md)
- **Child Safety & Moderation Runbook:** [`docs/runbooks/child-safety-and-moderation.md`](docs/runbooks/child-safety-and-moderation.md)
- **Signing & Release Runbook:** [`docs/runbooks/signing-and-release.md`](docs/runbooks/signing-and-release.md)
