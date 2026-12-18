# Seyru • M6 Release Readiness Report

**Baseline Date:** 2026-12-18  
**Host Build Environment:** Ubuntu 22.04 Linux x86_64 (`go1.24.0`, Node `v20.20.2`, Python `3.10.12`, OpenJDK `11`)

---

## 1. Readiness Matrix (Strict Separation)

| Area | Implemented | Tested Locally | Verified on Two Devices | Externally Reviewed | Ready to Submit |
|---|---|---|---|---|---|
| Mobile UI & Trust Boundary (`mobile/src/`) | Yes | Yes (`tsc`, `eslint`, `jest`) | Blocked (no physical devices/AVD/iOS Sim) | No | Blocked |
| Android Native Security (`mobile/android/`, Kotlin) | Yes | Partial (FSM & manifest written; Gradle build blocked by missing Android SDK/NDK) | Blocked | No | Blocked |
| iOS Native Security (`mobile/ios/`, Swift) | Yes | Blocked (requires macOS + Xcode 26+) | Blocked | No | Blocked |
| Go Relay Gateway & SQLite WAL (`server/`) | Yes | Yes (`go test -race`, `go build`, `e2e/`, `scale_benchmark.mjs` up to 1,000 devices) | N/A (server verified via synthetic localhost E2E & `/v1/mux` scale suite) | No | Pending live VM bootstrap, FCM/APNs creds & Nginx TLS verification |
| Protocol & Media Crypto (`server/internal/crypto/`, ADR-0002) | Yes | Yes (RFC 7748/5869/8032 vectors + Double Ratchet + chunk AEAD) | Blocked (native `libsignal` device interop) | No | Blocked (AGPL-3.0 / commercial review) |
| Calling (`mobile/src/calls/`, `infra/coturn/`, CallKit/Telecom) | Yes | Partial (adaptive 360p/Opus-DTX, relay-only SDP/ICE, TURN issuance & gated Standard P2P tested) | Blocked (real Wi-Fi/cellular/TURN media) | No | Blocked |
| Safety, Moderation & Ops (`docs/runbooks/`, `scripts/`) | Yes | Yes (admin isolation, report lifecycle, backup/restore) | N/A | No | Blocked (staffed safety desk & legal operator) |
| Store Assets, Web Pages & Screenshots (`store/`, `tools/`) | Yes | Yes (`tools/check.py` baseline passes; `tools/pages.py` tested) | Blocked (real screenshots require AVD/Sim) | No | Blocked (`--release` gate) |

---

## 2. Explicit Environment & Owner Blockers

1. **Android Native Build & Artifacts (`R04`, `T02`, `T03`, `T07`, `T09`):**
   - *Blocker:* Android SDK (API 36), NDK `27.1.12297006`, Gradle cache, physical Android hardware, and upload keystore are absent on this Linux sandbox.
   - *Blocked commands:* `./gradlew assembleDebug`, `./gradlew bundleRelease`, `bundletool validate`, `adb` screenshot capture (`tools/capture.py android ...`).
2. **iOS Native Build & Artifacts (`R05`, `T02`, `T03`, `T07`, `T09`):**
   - *Blocker:* macOS, Xcode 26+, iOS 26 SDK, CocoaPods, Apple Developer Team certificates/provisioning profiles, and iOS Simulator / physical iPhone are unavailable on Linux.
   - *Blocked commands:* `pod install`, `xcodebuild ... build/archive/exportArchive`, `xcrun simctl` screenshot capture (`tools/capture.py iphone ...`).
3. **Owner Legal, Domain, Contacts & Moderation Staffing (`R01`, `R06`, `S05`):**
   - *Blocker:* Real operator legal entity, `seyru.app` domain verification, public privacy/support/safety email addresses, staffed moderation team, and signed `store/disclosures.csv` (`VERIFIED ...`) require human owner action.
   - *Blocked commands:* `python3 tools/pages.py /path/to/private-operator.json`, `python3 tools/check.py --release`.
4. **Independent Security & Legal Review (`S01`, `T08`):**
   - *Blocker:* Independent cryptography/native security audit and legal review of AGPL-3.0 `libsignal` obligations and E2EE export compliance (`ITSAppUsesNonExemptEncryption`).

---

## 3. Residual Security Risks (Never Suppressed)

- Compromised OS, unlocked bootloader, or malicious third-party OS keyboard can capture plaintext input or rendered pixels.
- Physical camera / instant shoulder-surfing swap can bypass on-device Viewer Guard face counting.
- On iOS, `UIApplication.userDidTakeScreenshotNotification` fires after screenshot capture; screenshots cannot be blocked preemptively by public iOS APIs.
- Relay servers and `coturn` observe source IP addresses, packet sizes, and connection timing; recipients may retain copies outside Seyru.
