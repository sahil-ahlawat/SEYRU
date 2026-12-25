# Seyru • OCI Two-VM Quickstart (Windows WSL / Linux)

One-time setup for your two Ubuntu LTS VMs:
- **API VM:** `seyruu-api.varjiis.com` (Nginx + Certbot + `seyru-server` + SQLite WAL + blobs)
- **TURN VM:** `coturn.varjiis.com` (Coturn + Certbot)

Uses only your five existing GitHub Actions secrets (`API_DOMAIN`, `API_SSH_KEY`, `TURN_DOMAIN`, `TURN_SSH_KEY`, `AUTO_DEPLOY`).

---

## Prerequisites (Once in OCI Console & DNS)
1. DNS `A` records (no broken `AAAA`):
   - `seyruu-api.varjiis.com` -> API VM public IPv4
   - `coturn.varjiis.com` -> TURN VM public IPv4
2. OCI Security List / NSG ingress:
   - **API VM:** TCP `80`, TCP `443`, TCP `22`
   - **TURN VM:** TCP `80`, TCP/UDP `3478`, TCP `443` (TURNS TLS), UDP `49152-49407`, TCP `22`
3. In Windows WSL (`~/.ssh/config`), confirm working admin aliases `seyru-api-admin` and `seyru-turn-admin`, plus the public halves of your `API_SSH_KEY` / `TURN_SSH_KEY` deploy keys.

---

## Minimal Owner Commands (Run in Windows WSL)

```bash
# 1. Derive public halves from your deploy private keys (never commit private keys)
ssh-keygen -y -f ~/.ssh/seyru-api-deploy > /tmp/seyru-api-deploy.pub
ssh-keygen -y -f ~/.ssh/seyru-turn-deploy > /tmp/seyru-turn-deploy.pub

# 2. Idempotent VM bootstrap (Nginx ACME webroot -> Certbot -> SSH/UFW -> Coturn -> deploy receiver)
bash scripts/oci/bootstrap.sh \
  --api-pubkey-file /tmp/seyru-api-deploy.pub \
  --turn-pubkey-file /tmp/seyru-turn-deploy.pub \
  --acme-email seyru@varjiis.com \
  --enable-public-ssh

# 3. Verify pre-deploy TLS/DNS/Nginx/Coturn and push main
bash scripts/oci/verify.sh --pre-deploy seyruu-api.varjiis.com coturn.varjiis.com
git push origin main
```

---

## First Deployment & Activation

1. **First Deploy (`AUTO_DEPLOY=false`):** In GitHub -> **Actions** -> **Seyru OCI Deploy** -> **Run workflow** (`main`, `confirm = true`, `target = both`). This runs `scripts/oci/verify.sh` / `/healthz` checks automatically **after** the API binary is deployed.
2. **Post-Deploy Check (WSL):**
   ```bash
   bash scripts/oci/verify.sh --post-deploy seyruu-api.varjiis.com coturn.varjiis.com
   ```
3. **Attestation Mode:** API defaults to `SEYRU_ATTESTATION_MODE=dev_isolated` for tester builds (`POST /v1/routes` returns `201`). When ready for Google Play production enforcement, place JSON credentials in `/etc/seyru/attestation.json` (`0640 root:seyru`) with `googleServiceAccountJson` (RSA key + `client_email` for Play Integrity `decodeIntegrityToken`) and `appleTeamId` (10-char Team ID for Apple App Attest), set `SEYRU_ATTESTATION_MODE=enforced` and `SEYRU_ATTESTATION_PROVIDER_KEY=/etc/seyru/attestation.json` in `/etc/seyru/api.env`, and run `sudo systemctl restart seyru-api`.
4. **Enable Auto-Deploy:** Set GitHub repository secret `AUTO_DEPLOY` to exact lowercase `true` (no quotes, uppercase, or whitespace; see `scripts/oci/deploy-gate.sh`). Subsequent pushes to `main` test, build, and deploy changed services automatically.
5. **Rollback:** Run **Seyru OCI Deploy** (`workflow_dispatch`) on `main` with `confirm = true`, `target = api|turn`, and `rollback_digest = <64-hex-sha256>`.

---

## Live Production Reference (Non-Secret)

- **Dedicated SEYRU API + Standalone PWA VM:** `146.56.55.123` (`seyruu-api.varjiis.com`, `seyru.varjiis.com`)
- **Dedicated SEYRU TURN VM:** `155.248.240.113` (`coturn.varjiis.com`)
- **Google Play App:** `SEYRUU` (`app.seyru.mobile`)
- **GitHub Actions Secrets (5 total):** `API_DOMAIN`, `API_SSH_KEY`, `AUTO_DEPLOY` (must be exact lowercase `true`), `TURN_DOMAIN`, `TURN_SSH_KEY`
- **Restricted Deploy Receiver:** `/usr/local/sbin/seyru-deploy-receiver` only allows `status|deploy|rollback` for `api|nginx|turn`; it intentionally cannot modify `/etc/seyru/api.env`.
- **Switch attestation mode on API VM (1-time admin SSH):**
  ```bash
  sudo bash scripts/oci/enable-pairing.sh dev_isolated   # tester phase
  sudo bash scripts/oci/enable-pairing.sh enforced /etc/seyru/attestation.json   # Play production
  ```
- **Tester APK Artifact:** GitHub Actions → **Android Build** → artifact **`seyru-tester-apk`** (`seyru-tester.apk` + `SHA256SUMS.txt`).
- **Live Verification Commands:**
  ```bash
  curl -sf https://seyruu-api.varjiis.com/healthz
  curl -sf https://seyru.varjiis.com/healthz
  ```
