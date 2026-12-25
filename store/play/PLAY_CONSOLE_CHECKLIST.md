# Google Play Console Step-by-Step Guide — Seyru (`app.seyru.mobile`)

## Assets Ready in Repo
- **App Icon (512×512 PNG, RGB):** `store/play/icon.png`
- **Feature Graphic (1024×500 PNG, RGB):** `store/play/feature.png`
- **Phone Screenshots (1080×1920 PNG, RGB, 6 slides):** `store/play/screenshots/phone/01-chat.png` … `06-lock.png`
- **7-inch Tablet Screenshots (1200×1920 PNG, RGB, 2 slides):** `store/play/screenshots/tablet-7in/`
- **10-inch Tablet Screenshots (1600×2560 PNG, RGB, 2 slides):** `store/play/screenshots/tablet-10in/`
- **Listing Copy (title, short, full, release notes):** `store/metadata.json`

> Tip: `store/play/screenshots/` contains crisp Play Store listing mockups matching Seyru's exact UI and tokens. For maximum authenticity (and per `store/RELEASE.md` R03), you can also capture real device screenshots into `release/android/` before public launch.

---

## Step-by-Step Play Console Setup (What We Need From You)

### Step 1 — Confirm App Identity & Package Name
- Confirm the **Package Name / Application ID** created in Play Console matches `app.seyru.mobile` (if you created it with a different package name, tell us immediately so we update Android `applicationId`, Go `ExpectedAppID`, and Play Integrity config to match!).
- Confirm **App Name:** `Seyru – Private Messenger` (`store/metadata.json`), **Category:** Communication, **Pricing:** Free, **Ads:** No.

### Step 2 — Upload Keystore & Play App Signing
- Enroll in **Play App Signing** inside Play Console → *Setup → App signing*.
- Generate (or share via CI secrets — **never commit to git!**) your **upload keystore** (`seyru-upload.jks`) and store these 4 GitHub Actions secrets:
  1. `ANDROID_KEYSTORE_BASE64`
  2. `ANDROID_KEYSTORE_PASSWORD`
  3. `ANDROID_KEY_ALIAS`
  4. `ANDROID_KEY_PASSWORD`
- After enrolling, copy the **App signing key SHA-256 certificate fingerprint** from Play Console (we need this for Play Integrity verification on `seyruu-api.varjiis.com`!).

### Step 3 — Google Play Integrity API (Fixes `health_only` / Enables Production Pairing)
1. Play Console → *Setup → App integrity → Play Integrity API* → link a Google Cloud project.
2. In that Google Cloud project:
   - Enable **Google Play Integrity API**.
   - Create a **Service Account** with no broad roles needed (just link it in Play Console → *Users & permissions* with *View app information* / Play Integrity access).
   - Generate a JSON key for that service account (**keep it secret; place at `/etc/seyru/attestation.json` on the API VM with `chmod 0640 root:seyru`**).
3. On `seyruu-api.varjiis.com`, put:
   ```json
   {
     "googleServiceAccountJson": { ... },
     "androidPackageName": "app.seyru.mobile",
     "androidAppCertSha256Digests": ["<SHA256_FROM_STEP_2_NO_COLONS>"]
   }
   ```
4. Run on the API VM:
   - For **immediate closed testing** (before Play Integrity client is enabled):
     `sudo bash scripts/oci/enable-pairing.sh dev_isolated`
   - For **production** (once Play Integrity client + service account are wired):
     `sudo bash scripts/oci/enable-pairing.sh enforced /etc/seyru/attestation.json`

### Step 4 — Required Public HTTPS URLs (Replace Draft Placeholders!)
Host reviewed HTML pages (templates in `store/web/`) at public HTTPS URLs with no login required:
- **Privacy Policy URL** (e.g. `https://seyru.varjiis.com/privacy.html` or `https://varjiis.com/seyru-privacy/`)
- **Support / Contact Email** (currently `seyru@varjiis.com` in `PolicyReaderScreen.tsx` — confirm it receives mail!)
- **Account / Identity Deletion URL** (e.g. `https://seyru.varjiis.com/delete.html` — required by Play Store!)
- **Child Safety Standards URL** (required for messaging apps under Play's CSAE policy — template at `store/web/safety.html`)

### Step 5 — Complete Play Console App Content Declarations
- **Privacy Policy:** paste URL from Step 4.
- **Ads:** No, my app does not contain ads.
- **App access:** "All or some functionality is restricted" — explain invite-only QR pairing (no phone/email login!) and provide reviewer instructions (2 devices or test peer contact).
- **Content rating (IARC):** Complete questionnaire (user-to-user messaging, no ads, no IAP).
- **Target audience:** 18+ (or 16+/13+ depending on your chosen minimum age in Terms).
- **Data safety:** Complete from `store/disclosures.csv`:
  - Encrypted in transit: Yes (TLS + E2EE).
  - Deletion request mechanism: Yes (in-app *Settings → Privacy → Erase this identity* + public deletion URL).
  - Device/other IDs & app activity: pseudonymous route keys / optional push tokens (ephemeral, not sold, not used for ads).
- **Foreground service / Permissions declaration:** Declare `microphone` / `camera` for user-initiated encrypted calls & QR scanning only (`MANAGE_OWN_CALLS` if telecom integration is shipped).
- **Financial / Health / Government / News:** No.

### Step 6 — Store Listing & Graphic Upload
- Play Console → *Grow → Store presence → Main store listing*:
  - Title / Short description / Full description: copy from `store/metadata.json`.
  - App icon: `store/play/icon.png` (512×512).
  - Feature graphic: `store/play/feature.png` (1024×500).
  - Phone screenshots: upload all 6 PNGs from `store/play/screenshots/phone/`.
  - Tablet screenshots (optional): upload `tablet-7in/` and `tablet-10in/`.

### Step 7 — Closed Testing (New Personal Developer Accounts)
- If your Play developer account is a personal account created after Nov 2023, recruit **12+ testers** continuously opted in for **14 consecutive days** on Closed Testing before applying for Production access.
- Upload the signed `.aab` to **Internal testing** first, verify two-phone QR pairing + messaging + media + lock screen, then promote to Closed Testing → Production.
