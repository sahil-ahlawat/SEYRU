# Seyru • OCI Two-VM Quickstart (Windows WSL / Linux)

This guide covers the one-time owner initialization for your two OCI Always Free Ubuntu LTS VMs:
- **API VM:** `seyruu-api.varjiis.com` (Nginx + Certbot + `seyru-server` + SQLite WAL + encrypted blobs)
- **TURN VM:** `coturn.varjiis.com` (Coturn + Certbot, no HTTP proxy or database)

---

## Five GitHub Actions Repository Secrets (Already Created)

| Secret | Expected Value / Usage |
|---|---|
| `API_DOMAIN` | Exact bare hostname `seyruu-api.varjiis.com` |
| `API_SSH_KEY` | Dedicated restricted deploy private key for `seyru-deploy@seyruu-api.varjiis.com` |
| `TURN_DOMAIN` | Exact bare hostname `coturn.varjiis.com` |
| `TURN_SSH_KEY` | Dedicated restricted deploy private key for `seyru-deploy@coturn.varjiis.com` |
| `AUTO_DEPLOY` | Lowercase `true` enables automatic deploy on `main` pushes (`false` disables) |

> **Deploy Key Safety:** If `API_SSH_KEY` or `TURN_SSH_KEY` is currently your personal, root, or OCI admin key, generate dedicated Ed25519 deploy keys (`ssh-keygen -t ed25519 -N "" -f ~/.ssh/seyru-api-deploy`) and update those GitHub secrets before enabling `AUTO_DEPLOY=true`.

---

## Prerequisites (OCI Cloud Console & DNS)
1. DNS A records (no broken AAAA records):
   - `seyruu-api.varjiis.com` → API VM reserved public IPv4
   - `coturn.varjiis.com` → TURN VM reserved public IPv4
2. OCI Security List / NSG stateful ingress:
   - **API VM:** TCP `80` (ACME), TCP `443` (HTTPS/WSS), TCP `22` (SSH — see tradeoff below).
   - **TURN VM:** TCP `80` (ACME), TCP/UDP `3478` (STUN/TURN), TCP `5349` (TURNS), UDP `49152–49407` (relay media), TCP `22` (SSH).
   - **SSH Tradeoff:** Standard GitHub-hosted runners use dynamic IPs and require TCP `22` reachable on the VMs. `bootstrap.sh --enable-public-ssh` enforces keys-only SSH, disables root/password logins, rate-limits TCP `22` in UFW, and locks `seyru-deploy` to the restricted `/usr/local/sbin/seyru-deploy-receiver`.

---

## Exact One-Time Setup Commands (Run in Windows WSL)

```bash
# 1. Derive public halves from your dedicated deploy private keys (never commit private keys)
ssh-keygen -y -f ~/.ssh/seyru-api-deploy > /tmp/seyru-api-deploy.pub
ssh-keygen -y -f ~/.ssh/seyru-turn-deploy > /tmp/seyru-turn-deploy.pub

# 2. Run idempotent bootstrap using your existing admin SSH aliases (seyru-api-admin / seyru-turn-admin)
bash scripts/oci/bootstrap.sh \
  --api-pubkey-file /tmp/seyru-api-deploy.pub \
  --turn-pubkey-file /tmp/seyru-turn-deploy.pub \
  --acme-email you@varjiis.com \
  --enable-public-ssh

# 3. Capture verified Ed25519 host keys over your existing admin SSH sessions into infra/known_hosts
bash scripts/oci/prepare-known-hosts.sh seyru-api-admin seyru-turn-admin
cat infra/known_hosts

# 4. Verify DNS, TLS 1.3, /healthz, /admin block, WSS negative auth, and TURNS cert
bash scripts/oci/verify.sh seyruu-api.varjiis.com coturn.varjiis.com

# 5. Review, commit infra/known_hosts, and push to main
git add infra/known_hosts
git commit -m "Add verified OCI host public keys"
git push origin main
```

---

## First Deployment, Attestation & Rollback
1. **First Deployment (`AUTO_DEPLOY=false`):** In GitHub → **Actions** → **Seyru OCI Deploy** → **Run workflow** on `main`, set `confirm = true` and `target = both`.
2. **Attestation Activation:** `api.env` starts in `SEYRU_ATTESTATION_MODE=health_only` (route creation fails closed with `503` until Play Integrity / App Attest provider credentials are configured). Once Play Console / Apple App Attest verifier credentials are provisioned on the API VM in `/etc/seyru/api.env`, set `SEYRU_ATTESTATION_MODE=enforced` and `SEYRU_ATTESTATION_PROVIDER_KEY=...` and restart `seyru-api`.
3. **Routine Deploys:** Set GitHub secret `AUTO_DEPLOY=true` once verified. Pushes to `main` test the exact SHA, build immutable binaries, and skip unchanged hosts automatically.
4. **Rollback:** Run **Seyru OCI Deploy** (`workflow_dispatch`) on `main` with `confirm = true`, `target = api|turn`, and `rollback_digest = <64-hex-sha256>`.
5. **Repo Protection (Public Repo):** Enable branch protection on `main` requiring pull request reviews for `.github/workflows/`, `scripts/oci/`, `infra/oci/`, and `infra/known_hosts` plus required status checks (`Seyru CI`).
