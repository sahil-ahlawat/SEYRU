# Seyru • Operations, Backup/Restore, Capacity & Incident Runbook

## 1. Deployment Baseline (B01–B03)
- Single public Linux VM (2 vCPU, 4 GB RAM, LUKS/encrypted disk, quota-limited `/var/lib/seyru`).
- Services in `infra/docker-compose.yml`:
  1. `seyru-server`: Go modular monolith (`8443` behind Caddy TLS 1.3; `9443` admin bound to `127.0.0.1` only).
  2. `caddy`: TLS 1.3 termination with IP/Authorization/Route-Id log redaction and `/admin/* -> 404` block.
  3. `coturn`: Relay-only TURN/TURNS (`3478`, `5349`, `49152-49407/udp`) with `denied-peer-ip` rules blocking loopback, RFC1918, and cloud metadata (`169.254.0.0/16`).
- Bandwidth budget: `~0.9 GB` outbound per relayed call-hour at `1 Mb/s` per peer (`10` simultaneous calls ≈ `20 Mb/s`).

## 2. Backup & Restore (B02 / T10)
- **Exclude transient secrets & queues where policy dictates:** Never copy `infra/.env`, TLS private keys, or unencrypted debug logs into shared storage.
- **Backup (`scripts/backup.sh`):** Uses SQLite online backup (`sqlite3` or Go/Python backup API) to snapshot `seyru.db` safely without corrupting WAL, recording SHA-256 checksum.
- **Restore (`scripts/restore.sh`):** Stops `seyru-server`, verifies checksum, restores `seyru.db`, restarts `seyru-server`, and immediately runs expiry sweep so expired envelopes/tombstones cannot resurrect deleted routes or expired messages.
- **Single-VM Loss Impact:** Losing this VM without a backup requires active devices to re-establish routes or re-pair; unread envelopes held only on the lost VM are lost.

## 3. Zero-Data Logging Verification
1. Inspect `Caddyfile` log filters (`Authorization`, `X-Seyru-Challenge-Sig`, `remote_ip`, `client_ip` deleted; `X-Seyru-Route-Id` redacted).
2. Inspect `seyru-server` JSON logs: verify zero message payloads, zero capability tokens, and zero user IP addresses.
3. Run `e2e/two_client_e2e_test.mjs` canary check to confirm zero synthetic plaintext strings appear in `seyru.db`, blob directories, or server stdout/stderr.

## 4. Incident Playbooks
- **Capability HMAC or TURN Secret Compromise:**
  1. Generate fresh 256-bit `SEYRU_CAP_HMAC_KEY` and `SEYRU_TURN_SECRET` outside Git.
  2. Rotate `infra/.env` and restart `seyru-server` + `coturn` (`docker compose up -d --force-recreate`).
  3. Existing capabilities become invalid; active clients re-bootstrap or re-pair safely.
- **TLS Certificate Rotation:** Caddy renews ACME TLS certificates automatically; reload or verify with `openssl s_client -connect <domain>:443 -tls1_3`.
- **Emergency Shutdown:** Run `bash scripts/stop.sh` (or `docker compose -f infra/docker-compose.yml down`) and verify port `443` and `3478/5349` are closed.
- **Scaling Thresholds:**
  1. Split `coturn` onto a dedicated VM when relay egress exceeds `50%` NIC capacity or CPU > `70%`.
  2. Migrate `server/internal/store` from SQLite WAL to PostgreSQL before deploying multiple `seyru-server` replicas behind a load balancer.
