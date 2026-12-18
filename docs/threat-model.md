# Seyru • Threat Model, Data Flow & OWASP MASVS Alignment

## 1. Data-Flow Diagram

```mermaid
flowchart LR
    subgraph DeviceA["Device A (Native Trust Boundary)"]
        KSA["Keystore / Keychain\n(Hardware-Wrapped Keys)"]
        FSM["Viewer Guard FSM\n+ On-Device Face Detector"]
        DBA["Encrypted SQLite WAL\n(Unread Ciphertext + Ratchet)"]
        WRA["WebRTC DTLS-SRTP\n(Relay-Only Default)"]
        KSA --> DBA
        FSM --> DBA
    end

    subgraph Relay["Seyru Gateway (Go Monolith + SQLite WAL)"]
        API["HTTPS / WSS API\n(Capability Digests, No Global IDs)"]
        BLB["Encrypted Blob Store\n(Outside Webroot, 24h TTL)"]
        PSH["Generic Push Trigger\n('New activity' / VoIP Wake)"]
    end

    subgraph TURN["coturn Relay"]
        TRN["Short-Lived HMAC TURN\n(Denied RFC1918/Metadata IPs)"]
    end

    subgraph DeviceB["Device B (Native Trust Boundary)"]
        DBB["Encrypted SQLite WAL"]
        WRB["WebRTC DTLS-SRTP"]
    end

    DeviceA -- "TLS 1.3 + E2EE Envelope (<=64KiB)" --> API
    API -- "WSS /v1/mux Delivery (1 Socket/Device)" --> DeviceB
    DeviceA -- "Encrypted Chunks (<=25MiB)" --> BLB
    BLB -- "Scoped Download" --> DeviceB
    API -- "Generic FCM/APNs Wake (No PII)" --> PSH
    WRA <-- "Relayed SRTP (360p / Opus-DTX)" --> TRN <-- "Relayed SRTP" --> WRB
```

> **Correlation Note (`/v1/mux` & Maximum Mode):** Co-subscribing routes on `/v1/mux` keeps route handles RAM-only for the open TLS socket and never writes a persistent social graph to SQLite. Maximum routes subscribe only while an active live conversation is open (`liveActive=true`), and Maximum/`liveOnly` envelopes bypass SQLite, WAL, blob storage, and push completely.

## 2. Threat Register & Mitigations

| ID | Threat | Attack Vector | Mitigation | Verification / Evidence | Residual Risk |
|---|---|---|---|---|---|
| TH-01 | Passive network eavesdropping | ISP, Wi-Fi, or compromised relay reads traffic | TLS 1.3 transport + X3DH/Double Ratchet E2EE; unique per-object AES-256-GCM media keys; DTLS-SRTP calls | Protocol vector tests, TLS config, negative envelope inspection | Traffic timing, packet size, and peer-to-relay metadata remain observable |
| TH-02 | Untrusted / compromised relay server | Server operator or attacker dumps DB/disk/logs | Only ciphertext envelopes and opaque 128-bit route IDs stored; capability tokens stored as HMAC digests; zero-plaintext log policy | `T04` canary plaintext scan of SQLite DB, logs, and backups | Server can observe route activity timing, queue depth, and source IPs |
| TH-03 | Stolen locked phone | Attacker extracts storage or bypasses lock screen | `LOCKED` cover before render; keys bound to `BIOMETRIC_STRONG`/`biometryCurrentSet` `CryptoObject`/Keychain; read messages cleared on exit | `T02` FSM tests; Android/iOS keystore/keychain configs | Compromised OS / unlocked bootloader / physical chip-off if OS hardware protection bypassed |
| TH-04 | Shoulder surfing / second viewer | Bystander looks at screen while user reads chat | Viewer guard FSM (5 fps local face detector, 400 ms stale cutoff, immediate 0 ms cover on `face != 1`); `FLAG_SECURE` / iOS snapshot masking | `T02`, `T07` hardware test plan | Instant person swap, hidden physical camera, or iOS pre-notification screenshot capture |
| TH-05 | Replay, tampering, misdelivery | Attacker replays/modifies envelopes, signaling, or media chunks | Client `deliveryId` dedupe; Double Ratchet message keys & skipped-key bounds; AAD binding route/ID/type/expiry; chunk index AAD | `T04` replay/tampering/truncation negative suite | Denial of service if network drops packets |
| TH-06 | Malicious media / polyglot attachment | Crafted image/video exploits decoder or leaks EXIF/GPS | Local re-encoding stripping EXIF/GPS/filenames; magic-byte & dimension/pixel/duration caps before decoding; 25 MiB cap | `T05` media validation & sanitization tests | Zero-day bugs in OS media codecs |
| TH-07 | IP address leakage during calls | P2P ICE reveals user IP to peer | Relay-only ICE default (`iceTransportPolicy: 'relay'`), host/srflx suppressed; `coturn` blocks private/metadata IPs; direct mode disabled in Maximum | `T06` SDP/ICE candidate filter tests | TURN server sees both peer IPs and call timing; direct mode exposes IP if mutually enabled |
| TH-08 | JS bridge / OS cache plaintext leakage | React state, Redux, logs, clipboard, backups, or notifications leak text | Native owns decrypted text/inputs/DB; JS holds opaque handles; `allowBackup=false`; `NSURLIsExcludedFromBackupKey`; generic `"New activity"` push | `T08` static & data-flow audit; `S03` bridge boundary | Compromised third-party OS keyboard can capture typed input |
| TH-09 | Key exhaustion / MITM on pairing | Attacker swaps prekeys or reuses old QR invite | 5-min single-use invite atomic consumption; transcript hash binds keys/roles/versions; mutual safety code comparison; changed-key hard block | `T03`, `T04` pairing & changed-identity tests | Out-of-band verification skipped by users |
| TH-10 | Abusive / illegal content | Unwanted harassment or CSAM via invite-only routes | Invite-only (no public directory); instant block & route rotation; explicit user-selected report evidence; child safety policy & escalation runbook | `S05`, `T08` safety & moderation checks | E2EE prevents proactive scanning of un-reported content |

## 3. OWASP MASVS / MASTG Mapping
- **MASVS-STORAGE:** Encrypted SQLite WAL, `ThisDeviceOnly` Keychain / Android Keystore, `allowBackup="false"`, no plaintext temp files/thumbnails, read-on-exit deletion.
- **MASVS-CRYPTO:** Audited X25519 / Ed25519 / HKDF-SHA256 / AES-256-GCM / Double Ratchet; platform CSPRNG; no hardcoded secrets.
- **MASVS-AUTH:** Hardware-bound biometric `CryptoObject` / `SecAccessControl` (no boolean-only biometric check); capability-based challenge-response auth.
- **MASVS-NETWORK:** TLS 1.3 with hostname verification; relay-only WebRTC DTLS-SRTP; no cleartext HTTP in production.
- **MASVS-PLATFORM:** `FLAG_SECURE`, overlay protection, iOS scene snapshot cover, minimal permissions (system picker, no contacts/location/SMS), disabled autofill/clipboard caching.
- **MASVS-CODE / RESILIENCE:** Strict TypeScript, ProGuard/R8 rules, root/jailbreak advisory signal only, no debug menus or remote code loading.
