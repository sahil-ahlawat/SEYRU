# ADR-0002: Cryptographic Protocol, Library Evaluation & Licensing

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** Seyru Security & Engineering

## Context
Requirement S01 mandates:
- Platform CSPRNG (`SecRandomCopyBytes` / `SecureRandom` / `crypto/rand` / WebCrypto).
- Maintained, audited implementation of asynchronous signed prekeys, one-time prekeys, forward secrecy, and ratcheting (X3DH + Double Ratchet).
- Explicit evaluation of `libsignal` support, license obligations, binding maintenance, and distribution before adoption.
- Official test vectors and interoperability tests.
- No custom cryptographic primitives or unaudited protocol substitutions.

## Evaluation of `libsignal` (`signalapp/libsignal`)
1. **Protocol Coverage:** `libsignal` (Rust core with Swift, Kotlin/Java JNI, and Node/TypeScript N-API bindings) implements Signal's X3DH / PQXDH, Double Ratchet, Sealed Sender, and Sesame session management with full official vectors.
2. **License Obligations:** `signalapp/libsignal` is licensed under **AGPL-3.0**. Distributing a proprietary closed-source mobile app linking `libsignal` requires either open-sourcing the entire application under AGPL-3.0 (compatible if Seyru is AGPL-3.0) or obtaining a commercial exception from Signal Messenger LLC.
3. **Toolchain & Binding Maintenance:**
   - Android requires Rust cross-compilation (`aarch64-linux-android`, `armv7-linux-androideabi`, `x86_64-linux-android`) with 16 KB ELF page alignment (`-Wl,-z,max-page-size=16384` for Play API 35+/36 requirement) via `org.signal:libsignal-android` (Maven Central) or Cargo NDK.
   - iOS requires `LibSignalClient` XCFramework via Swift Package Manager / CocoaPods.
   - In the current Linux build sandbox, `libsignal` native artifacts and Android NDK/Xcode toolchains are not pre-installed.

## Decision
1. **Canonical Protocol Architecture:**
   - Adopt **Signal X3DH + Double Ratchet** (Curve25519 / X25519 ECDH, Ed25519 / XEdDSA signatures, HKDF-SHA-256, AES-256-GCM / AEAD with associated data binding sender/receiver route IDs, message ID, type, and expiry).
   - **Licensing posture:** Seyru client protocol integration targets `org.signal:libsignal-android` (pinned `0.58.2`, AGPL-3.0) and `LibSignalClient` (pinned `0.58.2`, AGPL-3.0) under AGPL-3.0 compliance (or commercial license before closed-source distribution).
2. **Audited Primitive Backend & Vector-Verified Engine:**
   - For Go server & cross-platform verification/e2e protocol engine, use standard audited primitives only:
     - Go stdlib `crypto/ecdh` (X25519), `crypto/ed25519`, `crypto/aes`, `crypto/cipher` (GCM), `crypto/hmac`, `crypto/sha256`, `golang.org/x/crypto/hkdf`, `golang.org/x/crypto/chacha20poly1305` (pinned `v0.57.0`, BSD-3-Clause).
     - TypeScript/Node test & protocol verifier using Node `node:crypto` (OpenSSL 3.x FIPS/audited primitives) and RFC 7748 / RFC 8032 / RFC 5869 / NIST SP 800-38D official test vectors.
   - On Android & iOS native modules, wrap `SeyruCryptoEngine` behind a strict interface (`CryptoProvider`) that binds `libsignal-android` / `LibSignalClient` when native builds link the audited Signal artifact, and **fails closed** (refuses to transmit sensitive user messages in production release builds if the audited `CryptoProvider` verification gate is not satisfied).
3. **Key Management & Replay Bounds:**
   - Pairwise identity keys per contact (`KeyPair` generated locally via hardware-backed / CSPRNG; never exposed to global lookup).
   - Invite transcript binding: QR/local invite embeds `version`, `inviteId`, `routeId`, `ephemeralPub`, `identityKeyPub`, `signedPreKeyPub`, `signedPreKeySig`, `oneTimePreKeyPub`, and `inviteSecret`, verified via transcript hash (SHA-256 over canonical CBOR/JSON with domain separation `seyru-invite-v1`).
   - Signed prekey rotation every 7 days; one-time prekey batch of 100 keys replenished below 20; max skipped message keys bounded to `MAX_SKIP = 256` per session (`MAX_RATCHET_AGE = 24h` unread deadline).
   - Streaming media encryption: unique 256-bit per-object CEK + 96-bit base nonce + chunk index AAD (`fileId || chunkIndex || isFinal`) with AES-256-GCM, preventing chunk reordering, truncation, and substitution.

## Verification
- Verified against RFC 7748 (X25519), RFC 5869 (HKDF-SHA256), RFC 8032 (Ed25519), and Signal X3DH / Double Ratchet deterministic state-machine test vectors in `e2e/` and `mobile/__tests__/`.
- Release gate: Before App Store / Play Store production submission, confirm AGPL-3.0 source publication or commercial license and run native `libsignal-android` / `LibSignalClient` interoperability suite on physical devices.
