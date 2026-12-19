# ADR-0005: Two-VM OCI Native Deployment Architecture

- **Status:** Accepted (supersedes single-VM Caddy Compose production path in ADR-0003)
- **Date:** 2026-12-18
- **Decision Makers:** Seyru Infrastructure & Security Engineering

## Context
The production pilot targets two Oracle Cloud Infrastructure (OCI) Always Free Ubuntu LTS VMs (`VM.Standard.E2.1.Micro` or Ampere A1, 1 GB RAM pilot baseline):
- **API VM (`seyruu-api.varjiis.com`):** Go relay API + WSS + SQLite WAL + encrypted blob store.
- **TURN VM (`coturn.varjiis.com`):** Dedicated `coturn` STUN/TURN/TURNS relay.

Running Docker/Caddy on 1 GB RAM pilot VMs adds container overhead, registry management, and competing reverse proxy paths.

## Decision
1. **Production Native `systemd` Services (No Caddy, No Prod Docker):**
   - Build immutable `seyru-server` binaries in GitHub Actions (matching each VM's CPU architecture `amd64` or `arm64`) — never compile on the VMs.
   - API VM terminates TLS 1.2/1.3 at **Nginx** (`infra/oci/nginx/seyruu-api.conf`) with **Certbot** webroot HTTP-01 renewal, proxying strictly to `127.0.0.1:8443` and blocking `/admin/*`, unknown SNI/Host, untrusted `X-Forwarded-*`, and sensitive access logs.
   - TURN VM runs **coturn** (`infra/oci/coturn/turnserver.conf`) with **Certbot** standalone HTTP-01 renewal on TCP 80 and restrictive cert copies into `/etc/coturn/certs/`, with no HTTP reverse proxy or database.
   - Local development keeps `infra/docker-compose.yml` using Nginx + `seyru-server` + `coturn` (no competing Caddy path).
2. **Five-Secret Direct SSH Deployment:**
   - Uses exclusively `API_DOMAIN`, `API_SSH_KEY`, `TURN_DOMAIN`, `TURN_SSH_KEY`, and `AUTO_DEPLOY` via `secrets.*`.
   - `seyru-deploy` user per VM locked via `authorized_keys` `command="sudo -n /usr/local/sbin/seyru-deploy-receiver"` using runner-local `UserKnownHostsFile=$RUNNER_TEMP/seyru_known_hosts`, `StrictHostKeyChecking=accept-new`, `IdentitiesOnly=yes`, and `BatchMode=yes` (no committed `infra/known_hosts` file required).
