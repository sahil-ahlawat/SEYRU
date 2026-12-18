# Seyru • Implementation & Acceptance Status

Baseline commit: `419011d`  
Target architecture: Bare React Native (TypeScript strict) + Kotlin (Android) + Swift (iOS) + Go modular monolith + SQLite WAL + coturn.  
States: `not_started` → `implemented` → `tested_locally` → `verified_two_devices` → `externally_reviewed` → `ready_to_submit`.

---

## Milestones

| Milestone | Scope | State | Notes |
|---|---|---|---|
| M0 | Foundation, ADRs, threat model, CI, design system, safe navigation, guarded native surface | `tested_locally` | Verified via `tools/check.py`, `secret-scan.sh`, `tsc --noEmit`, `eslint`, `jest` |
| M1 | Device identity, key wrapping, biometric auth, viewer guard FSM, capture defenses, protocol ADR | `tested_locally` | TS/Go tests pass; Android/iOS native compilation blocked on host (no Android SDK / macOS) |
| M2 | Go gateway, route auth, QR handshake, block/revoke, E2EE text, outbox/offline queue | `tested_locally` | Go unit/API tests + real-binary two-client E2E tests pass |
| M3 | Encrypted photo/video/voice media, capture/picker, expiry, view-once, generic push | `tested_locally` | Chunk AEAD, media validation, blob endpoints, generic push tested locally |
| M4 | Authenticated WebRTC 1:1 voice/video, CallKit/Telecom, relay-only default, handover, viewer loss | `tested_locally` | Relay-only SDP/ICE, TURN HMAC issuance, CallKit/Telecom implemented & unit tested |
| M5 | Anti-abuse, local filtering, reports, moderation tooling, ops runbooks, backup/restore | `tested_locally` | Admin isolation, report workflow, backup/restore, load test, runbooks verified |
| M6 | Accessibility, reliability, perf, privacy, negative tests, builds, screenshots, store packages | `implemented` | `docs/release-readiness-report.md` lists exact Android/iOS/owner blockers |

---

## Toolchain & Environment Inventory (Observed on Host)

- OS: Linux x86_64 (`6.8.0-149-generic`, Ubuntu 22.04 sandbox)
- Go: `go1.24.0 linux/amd64` (`/usr/local/go/bin/go`)
- Node.js / npm: `v20.20.2` / `10.8.2`
- Python: `3.10.12` (Pillow `9.0.1`, sqlite3 `3.37.2`)
- Java: OpenJDK `11.0.33.1`
- Docker / Compose: `29.1.3` / `v5.0.0` (daemon unavailable inside sandbox)
- Blockers on host:
  - No macOS / Xcode / iOS Simulator (`xcodebuild`, `xcrun simctl` unavailable on Linux)
  - No Android SDK / NDK / Gradle cache / physical devices / AVD (`ANDROID_HOME` unset, `adb` absent)
  - No signing keys, APNs/FCM service credentials, operator legal details, or moderation staff

---

## Product & UX Requirements (`P01`–`P10`)

| ID | Owner | State | Test Command | Evidence Path | Last Tested Rev | Device | Outstanding Blocker |
|---|---|---|---|---|---|---|---|
| P01 | Mobile/Design | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/OnboardingScreen.tsx` | HEAD | Linux Jest/TS | Physical Android/iOS screen verification |
| P02 | Mobile/Native | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/LockScreen.tsx` | HEAD | Linux Jest/TS | Physical biometric & camera verification |
| P03 | Mobile | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/InboxScreen.tsx` | HEAD | Linux Jest/TS | Two-device UI walkthrough |
| P04 | Mobile/Server | `tested_locally` | `node --test e2e/two_client_e2e_test.mjs` | `mobile/src/screens/PairingScreen.tsx` | HEAD | Linux Node+Go | Physical camera QR scan test |
| P05 | Mobile/Native | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/ChatScreen.tsx` | HEAD | Linux Jest/TS | Physical device back-gesture & process death check |
| P06 | Mobile/Native | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/MediaShareScreen.tsx` | HEAD | Linux Jest/TS | Hardware media capture & re-encode verification |
| P07 | Mobile/Native | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/CallScreen.tsx` | HEAD | Linux Jest/TS | Two-device WebRTC audio/video test |
| P08 | Mobile/Server | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/ContactDetailsScreen.tsx` | HEAD | Linux Jest/TS | Physical two-device block/report verification |
| P09 | Mobile/Native | `tested_locally` | `npm --prefix mobile test` | `mobile/src/screens/PrivacySettingsScreen.tsx` | HEAD | Linux Jest/TS | Physical sensor & auth-before-downgrade test |
| P10 | Mobile/Server | `tested_locally` | `npm --prefix mobile test` | `mobile/src/components/Banner.tsx` | HEAD | Linux Jest/TS | Hardware airplane/lockout/storage-full QA |

---

## Security & Privacy Gates (`S01`–`S05`)

| ID | Owner | State | Test Command | Evidence Path | Last Tested Rev | Device | Outstanding Blocker |
|---|---|---|---|---|---|---|---|
| S01 | Crypto/Native | `tested_locally` | `GOTOOLCHAIN=local /usr/local/go/bin/go -C server test ./...` | `docs/adr/ADR-0002-cryptographic-protocol.md` | HEAD | Linux Go 1.24 | Independent audit + AGPL/commercial license review + physical libsignal interop |
| S02 | Native | `tested_locally` | `npm --prefix mobile test` | `mobile/android/app/src/main/java/app/seyru/mobile/security/SeyruViewerGuardFSM.kt` | HEAD | Linux Jest | Android Gradle & Xcode XCTest require Android SDK & macOS |
| S03 | Native/Mobile | `tested_locally` | `npm --prefix mobile test` | `docs/threat-model.md` | HEAD | Linux Jest | Physical OEM FLAG_SECURE & iOS scene snapshot testing |
| S04 | Native/Media | `tested_locally` | `npm --prefix mobile test` | `mobile/src/calls/relayPolicy.ts` | HEAD | Linux Jest | Two-device WebRTC TURN/TLS & media hardware verification |
| S05 | Backend/Safety | `tested_locally` | `GOTOOLCHAIN=local /usr/local/go/bin/go -C server test ./...` | `docs/runbooks/child-safety-and-moderation.md` | HEAD | Linux Go 1.24 | Staffed safety contact, legal operator, moderation review process |

---

## Backend & Infrastructure (`B01`–`B03`)

| ID | Owner | State | Test Command | Evidence Path | Last Tested Rev | Device | Outstanding Blocker |
|---|---|---|---|---|---|---|---|
| B01 | Backend | `tested_locally` | `GOTOOLCHAIN=local /usr/local/go/bin/go -C server test -race ./...` | `server/openapi.yaml`, `docs/benchmarks.md` | HEAD | Linux Go 1.24 | Live VM Nginx TLS + domain provisioning |
| B02 | Backend/Mobile | `tested_locally` | `node e2e/scale_benchmark.mjs --v2-profile` | `server/internal/api/live_relay.go`, `server/internal/store/cache.go` | HEAD | Linux Go 1.24 | Live VM 30-minute soak validation |
| B03 | Backend/Infra | `tested_locally` | `GOTOOLCHAIN=local /usr/local/go/bin/go -C server test -race ./internal/push/...` | `server/internal/push/`, `infra/oci/` | HEAD | Linux + OCI specs | Owner bootstrap (`bootstrap.sh`), verified `infra/known_hosts`, and APNs/FCM credentials |

---

## Testing & Acceptance Matrix (`T01`–`T12`)

| ID | Owner | State | Test Command | Evidence Path | Last Tested Rev | Device | Outstanding Blocker |
|---|---|---|---|---|---|---|---|
| T01 | Release/CI | `tested_locally` | `bash scripts/ci-check.sh` | `.github/workflows/ci.yml` | HEAD | Linux x86_64 | None locally |
| T02 | Native | `tested_locally` | `npm --prefix mobile test` | `mobile/__tests__/securityBridgeAndReducer.test.ts` | HEAD | Linux Jest | Android Gradle & Xcode XCTest require Android SDK & macOS |
| T03 | QA/E2E | `tested_locally` | `node --test e2e/two_client_e2e_test.mjs` | `e2e/two_client_e2e_test.mjs` | HEAD | Linux Node+Go | Physical Android + iOS hardware pair required for final sign-off |
| T04 | Security/QA | `tested_locally` | `/usr/local/go/bin/go -C server test -race ./internal/api -run TestV2` | `server/internal/api/optimization_v2_test.go` | HEAD | Linux Go 1.24 | External security review |
| T05 | Media/QA | `tested_locally` | `npm --prefix mobile test` | `mobile/__tests__/mediaAndCalling.test.ts` | HEAD | Linux Jest+Go | Physical hardware playback & interruption testing |
| T06 | Calling/QA | `tested_locally` | `npm --prefix mobile test` | `mobile/__tests__/muxAndCallingOptimization.test.ts` | HEAD | Linux Jest+Go | Physical two-device cellular/Wi-Fi/Bluetooth/TURN testing |
| T07 | Security/QA | `implemented` | — | `docs/threat-model.md` | HEAD | — | Physical Android OEMs & iPhones required |
| T08 | Security/Legal | `tested_locally` | `bash scripts/sbom-and-licenses.sh` | `store/disclosures.csv` | HEAD | Linux | External security & legal audit required |
| T09 | Perf/QA | `tested_locally` | `node e2e/scale_benchmark.mjs --skip-pool-compare --stages=100,500,1000` | `docs/benchmarks.md`, `e2e/scale_benchmark.mjs` | HEAD | Linux | Physical device battery/TURN measurement + live 30-min OCI VM soak |
| T10 | Ops/QA | `tested_locally` | `bash scripts/ci-check.sh` | `docs/runbooks/operations.md` | HEAD | Linux | Live VM soak & rollback drill |
| T11 | Design/QA | `tested_locally` | `npm --prefix mobile test` | `mobile/__tests__/visualAccessibility.test.ts` | HEAD | Linux Jest | Screen reader & 200% font physical check required |
| T12 | Release | `tested_locally` | `python3 tools/check.py` | `docs/release-readiness-report.md` | HEAD | Linux | Real device/simulator screenshots, owner metadata, signing keys |

---

## Release & Store Preparation (`R01`–`R06`)

| ID | Owner | State | Test Command | Evidence Path | Last Tested Rev | Device | Outstanding Blocker |
|---|---|---|---|---|---|---|---|
| R01 | Owner | `implemented` | `python3 tools/check.py` | `store/operator.example.json` | HEAD | — | Legal operator, domain `seyru.app`, contacts, team accounts |
| R02 | Design/Release | `tested_locally` | `python3 tools/check.py` | `design/`, `store/` | HEAD | Linux | Xcode icon validation & Android adaptive icon device check |
| R03 | Release/QA | `implemented` | `python3 tools/capture.py` | `tools/capture.py` | HEAD | — | AVD & iOS Simulator unavailable in Linux sandbox |
| R04 | Android/Release | `implemented` | — | `mobile/android/` | HEAD | — | Android SDK/NDK, upload keystore, Play Console account |
| R05 | iOS/Release | `implemented` | — | `mobile/ios/` | HEAD | — | macOS, Xcode 26+, Apple Developer account, provisioning |
| R06 | Owner/Safety | `implemented` | `python3 tools/pages.py` | `store/disclosures.csv` | HEAD | Linux | Owner sign-off, hosted HTTPS policy pages, staffed safety desk |
