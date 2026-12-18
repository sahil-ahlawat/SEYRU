# Seyru • Operations, Backup/Restore, Capacity & Incident Runbook

## 1. Deployment Baseline (Two-VM OCI Native systemd)
- **API VM (`seyruu-api.varjiis.com`):** Nginx TLS 1.2/1.3 termination (`infra/oci/nginx/seyruu-api.conf`) + Certbot webroot HTTP-01 + native `seyru-api.service` (`127.0.0.1:8443` public upstream, `127.0.0.1:9443` private admin). Caddy is removed from active deployment.
- **TURN VM (`coturn.varjiis.com`):** Dedicated `coturn` (`infra/oci/coturn/turnserver.conf`) + Certbot standalone HTTP-01 (`scripts/oci/deploy-hook-coturn.sh`).
- **Local Dev Compose:** `infra/docker-compose.yml` mirrors Nginx + `seyru-server` + `coturn` for localhost testing only.
- Bandwidth budget: `~0.9 GB` outbound per relayed call-hour at `1 Mb/s` per peer (`10` simultaneous calls ≈ `20 Mb/s`).
- **Single-Host & OCI Pilot Risks:** Single VM per role implies brief downtime during replacement or OCI idle reclamation checks; monitor CPU, RAM (`1 GB` pilot), disk, open FDs, and TURN egress via private `127.0.0.1:9443/admin/v1/metrics`.

## 2. Backup & Restore (B02 / T10)
- **Exclude transient secrets & queues where policy dictates:** Never copy `infra/.env`, TLS private keys, or unencrypted debug logs into shared storage.
- **Backup (`scripts/backup.sh`):** Uses SQLite online backup (`sqlite3` or Go/Python backup API) to snapshot `seyru.db` safely without corrupting WAL, recording SHA-256 checksum.
- **Restore (`scripts/restore.sh`):** Stops `seyru-server`, verifies checksum, restores `seyru.db`, restarts `seyru-server`, and immediately runs expiry sweep so expired envelopes/tombstones cannot resurrect deleted routes or expired messages.
- **Single-VM Loss Impact:** Losing this VM without a backup requires active devices to re-establish routes or re-pair; unread envelopes held only on the lost VM are lost.

## 3. Zero-Data Logging Verification
1. Inspect `infra/oci/nginx/seyruu-api.conf` (`access_log off;`, `X-Forwarded-*` cleared, `/admin -> 404`).
2. Inspect `seyru-server` JSON logs: verify zero message payloads, zero capability tokens, and zero user IP addresses.
3. Run `e2e/two_client_e2e_test.mjs` canary check to confirm zero synthetic plaintext strings appear in `seyru.db`, blob directories, or server stdout/stderr.

## 4. Incident Playbooks & Secret Rotation
- **Capability HMAC or TURN Secret Compromise:**
  1. Generate fresh 32-byte `SEYRU_CAP_HMAC_KEY` (API VM `/etc/seyru/api.env`) and matching 32-byte `SEYRU_TURN_SECRET` (API VM `/etc/seyru/api.env` + TURN VM `/etc/coturn/turn-secret.conf`).
  2. Restart `seyru-api` and `coturn` cleanly (`systemctl restart seyru-api`, `systemctl restart coturn`).
  3. Existing capabilities and active TURN allocations expire/invalidate immediately; active clients re-bootstrap.
- **TLS Certificate Rotation:** `certbot.timer` runs automatic renewal (`webroot` + `nginx` reload on API; `standalone` + `deploy-hook-coturn.sh` on TURN; active calls during `coturn` reload/restart may briefly drop and trigger ICE restart).
- **Emergency Shutdown:** Stop services via admin SSH (`systemctl stop seyru-api` / `systemctl stop coturn`).
- **Scaling Thresholds:**
  1. Split `coturn` onto a dedicated VM when relay egress exceeds `50%` NIC capacity or CPU > `70%`.
  2. Migrate `server/internal/store` from SQLite WAL to PostgreSQL before deploying multiple `seyru-server` replicas behind a load balancer.
