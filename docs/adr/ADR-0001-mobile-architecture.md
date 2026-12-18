# ADR-0001: Mobile Architecture & Native Trust Boundary

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** Seyru Lead Engineering

## Context
Seyru requires strict separation between user-interface shell/navigation and security-critical state (biometric key unwrapping, on-device viewer guard camera analysis, secure message storage, WebRTC media, and screen capture defenses). Expo Go cannot serve as a security test environment because it lacks custom native modules (`FLAG_SECURE`, `BIOMETRIC_STRONG` `CryptoObject`, iOS `SecAccessControl` `biometryCurrentSet`, native camera frame guard FSM, CallKit/Telecom, and WebRTC DTLS-SRTP).

## Decision
1. **Bare React Native + TypeScript Strict (`mobile/`):**
   - Committed native Android (`mobile/android/`, Kotlin, targetSdk 36, minSdk 26) and iOS (`mobile/ios/`, Swift, iOS 16+ deployment target, Xcode 26 SDK baseline).
   - TypeScript `strict: true` across all JS/TS modules.
   - Zero `seyru/reference` or `design/concepts` assets bundled in production Metro config (`metro.config.js`).
2. **Strict Native Trust Boundary (S03):**
   - **Native (Kotlin / Swift) owns:**
     - Authoritative Viewer Guard Finite State Machine (`LOCKED → AUTH_PENDING → CHECKING → VISIBLE`).
     - Hardware-backed key generation & wrapping (Android Keystore `BIOMETRIC_STRONG` + `CryptoObject`; iOS Keychain `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` + `biometryCurrentSet`).
     - Encrypted SQLite WAL storage (`SeyruDatabase`), atomic read-clear transitions, and ephemeral per-item playback keys.
     - Native cover window / `FLAG_SECURE` / `SceneDelegate` snapshot masking.
     - Front-camera face-count detector (ML Kit Face Detection on Android / Vision `VNDetectFaceRectanglesRequest` on iOS) with immediate frame discard and no embeddings/storage.
     - Native WebRTC DTLS-SRTP peer connections, CallKit / Android `ConnectionService` + `CallStyle` notifications.
   - **JS/TS owns:**
     - Non-sensitive navigation, layout, tokens from `design/tokens.json`, accessibility announcements, and opaque session handles (`routeId`, `sessionHandle`, `objectHandle`) — never raw key bytes or persisted plaintext.
     - Guarded native surface wrappers that validate `sessionGeneration` on every native invocation and fail closed on stale IDs.

## Consequences
- Positive: Prevents JS bridge inspection, Redux/AsyncStorage leaks, and snapshot leaks; enforces fail-closed security in compiled Kotlin/Swift.
- Trade-off: Requires native builds (`Gradle` on Linux/macOS, `Xcode` on macOS) rather than Expo Go; CI must run Android and iOS build/test jobs separately.
