# ADR-0004: Authoritative Native Viewer Guard Finite State Machine

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** Seyru Mobile & Security Engineering

## Context
Requirement S02 mandates an authoritative native FSM that prevents protected conversation UI from rendering unless a fresh OS biometric key operation succeeds and (in High/Maximum modes) an on-device single-viewer check is satisfied. It must be immune to async race conditions, late camera callbacks, JS state manipulation, app-switcher snapshots, and camera contention.

## Decision
1. **State Machine (`LOCKED → AUTH_PENDING → CHECKING → VISIBLE`):**
   - App always boots in `LOCKED` with an opaque native `#071719` cover view obscuring all React Native content before any navigation or thread renders.
   - Transition `LOCKED → AUTH_PENDING`: initiated by user unlock; invokes OS biometric (`BiometricPrompt` with `CryptoObject` on Android; `LAContext` + Keychain `SecAccessControl` on iOS). Camera MUST NOT start during `AUTH_PENDING` to prevent Face ID / camera pipeline contention.
   - Transition `AUTH_PENDING → CHECKING` (High/Maximum) or `AUTH_PENDING → VISIBLE` (Standard): only on cryptographic key unwrap success. Increments monotonic `sessionGeneration`.
   - Transition `CHECKING → VISIBLE`: only after `>= 1` (configurable stability window, default 2 consecutive valid frames) single-face detection result (`faceCount == 1`) with frame timestamp within `400 ms` monotonic watchdog cutoff.
   - Transition `* → LOCKED` (immediate, `cover` motion `0 ms`):
     - `faceCount == 0` or `faceCount > 1`
     - Monotonic watchdog fires (`nowMonoMs - lastValidFrameMonoMs > 400`)
     - Maximum mode chat session timer expires (`60,000 ms`)
     - App backgrounded, focus lost, window blurred, system dialog/overlay detected, screen recording/mirroring detected, screenshot event (iOS retrospective cover), camera error/interruption, or permission revoked.
     - Explicit user lock (`lockNow`).
2. **Stale Callback & Bridge Defense:**
   - Every async callback (biometric completion, camera frame, timer tick, JS render command) carries `sessionGeneration`. Any callback whose `generation != currentGeneration` is discarded unconditionally.
   - On any transition to `LOCKED`, native code immediately:
     1. Presents the opaque native cover (`0 ms`).
     2. Clears accessibility focus and hides protected view hierarchy from accessibility tree (`importantForAccessibility = NO_HIDE_DESCENDANTS` / `accessibilityElementsHidden = true`).
     3. Purges transient decrypted message buffers, drafts, thumbnails, and active media playback keys.
     4. Cancels in-flight camera/media tasks and revokes unlocked key handles.
3. **Camera Contention & Settings Access:**
   - QR scanning, photo/video capture, and system media picker run in an isolated covered modal state where no conversation pixels are visible; returning to conversations requires fresh authentication.
   - During active video calls in High/Maximum mode, a single front-camera pipeline feeds both WebRTC outbound video (when enabled) and the local face-count detector; rear-camera flip is disabled in Maximum mode and hides thread text if toggled in High mode.
   - A separate authenticated Settings route (`AUTH_SETTINGS`) allows users whose camera is unavailable/failing to reach Privacy Settings via biometrics alone without exposing any chat threads.

## Consequences
- JS cannot bypass lock state; even if JS attempts to render thread content, the native host refuses to release ciphertext or remove the native cover.
- All transitions are deterministic and unit-tested across TypeScript state mirrors, Android Kotlin (`SeyruViewerGuardFSMTest`), and iOS Swift (`SeyruViewerGuardFSMTests`).
