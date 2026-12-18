# Veil • mobile design and engineering handoff

Veil is a working name. Start with one device per person and one-to-one conversations. No server login, public profile, search directory, stories, address book upload, cloud backup or conventional message history. Losing the device means pairing again. Contacts choose local nicknames.

## Try the UI
The accompanying archive contains a React Native design prototype. Use only dummy input. It simulates all sensitive actions, uses static fixtures and makes no chat connections. Javascript state clearing cannot guarantee memory erasure. It has no native privacy enforcement.

In a fresh Expo blank JavaScript project, replace App.js with App.jsx renamed to App.js and copy gate.js next to it. Install the two UI dependencies with npx expo install react-native-safe-area-context @expo/vector-icons and run npx expo start. For the isolated state tests use node gate.test.mjs in this archive with Node 24. Production requires custom native builds.

Try unlock → one face → Mira → open photo → wait five seconds. The photo stays expired for this demo session. Use + for simulated attachments, the handset or camera for call controls and the QR icon for a simulated third contact. Trigger viewer loss and try to return. Static incoming text is fixture data. Actual opened messages should expire under the rules below.

## Interaction and UI kit
Use near-black #101419, slate #20262E, mint #A6F2CE, white #F6F7FA and secondary #ABB5C1. Reserve red for ending calls. System font with dynamic type, 32 screen title, 20 contact, 15 body, 13 secondary. Use 48 point minimum controls, 22 radius bubbles, 18 side margins and a single dominant action. Mirror navigation for RTL. Support reduced motion. Use opaque covers with no fade on lock. Clear accessibility focus and sensitive labels on lock. Verify VoiceOver and TalkBack on real devices.

1. First launch explains local identity, loss and reset. Create keys locally after biometric enrollment. Request camera access only when enabling the viewer guard or scanning an invite. Offer biometric-only mode explicitly for accessibility and unsupported cameras. Never silently downgrade.
2. Locked screen shows no names, counts, previews or avatars. Authenticate before showing contacts. Inbox has QR pairing, unread dots and expiry indicators. No typing, presence or read receipts by default.
3. Thread supports text, press-to-record audio with cancel and playback before send, camera, system media picker, short clips, voice and video. Default to one viewing for attachments. Show duration and remaining time before opening. Pause audio and blank the display on lock.
4. Call controls include mute, speaker, flip camera and hang up. Keep remote video hidden until authorized. On viewer loss mute microphone, suspend outbound video, silence inbound audio and cover video. End after 15 seconds unless reauthenticated. Explain this strict behavior before calling. Bluetooth changes must not route private audio unexpectedly.
5. Settings include guard mode, relay calls, block, delete contact and erase device identity. Erase keys immediately, revoke reachable queues and push routes, and warn that offline deletion relies on expiry. Remote copies cannot be recalled reliably.

## Trust boundary
React Native owns navigation, layout and nonsensitive state. Swift and Kotlin own the opaque cover, app lifecycle, secure key access, guarded message views and input, camera pipeline and WebRTC. Use opaque handles across the JS bridge. No plaintext in Redux, JS logs, analytics, crash dumps or OS search. Native text input still exposes content to a compromised keyboard. Avoid clipboard, autofill, predictive learning where supported and automatic link previews. No remote content execution.

Use an OS biometric operation to release a device-bound wrapping key, not a boolean check alone. Use iOS Keychain with this-device-only and current biometric set controls, Android Keystore with strong biometric authorization and hardware backing where available. Invalidate on enrollment changes and test recovery by re-pairing. A device with multiple enrolled users can admit any authorized biometric. Android may use fingerprint. Require supported hardware for strict mode.

After authentication, start on-device face detection on downsampled front camera frames. Start at 5 fps, reduce resolution before raising frame rate and benchmark battery and false locks. Never store or upload guard frames or create a face database. During video calls share the camera pipeline and send only intentional call video. If switching to rear camera prevents monitoring, hide the thread and disable that switch in strict mode.

Native state starts covered. Reveal only after a fresh biometric operation and a stable single visible face. Cover immediately on a missing or extra face, camera interruption, capture signal, focus loss, background, timeout or detector failure. Use a monotonic watchdog for stale frames (initial target 400 ms) and invalidate outstanding callbacks by session generation. Reauthenticate after loss and after a short session limit, initially 60 seconds for chat. Coordinate the OS biometric prompt while covered. Never let old frames reopen a session. Presence cannot detect every person swap, spoof, bystander or hidden camera. Avoid claims of continuous identity verification.

Use Android FLAG_SECURE on every sensitive window and overlay protection where supported. On iOS monitor scene capture and cover before app switcher snapshots. Screenshot notification is retrospective. Test on physical hardware. Root and jailbreak checks are advisory. A compromised OS can read input, memory or pixels. Even perfect transport security cannot stop recipient recording.

## Minimal deployment
One public VM for a pilot runs a Go HTTPS/WebSocket service, SQLite WAL on local encrypted storage and coturn under separate credentials. Use bounded queues and per-route quotas. Keep temporary encrypted objects on a separate quota-limited volume or object storage with deletion jobs. No Redis, Kafka, SFU or separate account service initially. One VM is a single failure domain. Split TURN first as traffic grows, then move queue state to PostgreSQL before adding gateway replicas. Keep media and transient queues out of backups.

No human sign-up. The service still authenticates device capabilities. Create random independent inbox routes per contact and direction. Owner proves possession of a route management key using a fresh single-use server challenge bound to the operation and route. Senders receive a separate high-entropy write capability, stored hashed at the service. Send credentials inside TLS protected headers, never URLs. Use a short-lived one-time QR invitation with identity fingerprint, invite secret and temporary reply route. Exchange signed prekey bundles through the invite. Confirm both peers by scanning in person or comparing safety codes over an independent channel. Reject changed identity keys until reverified. Rotate routes when blocking. Rate-limit creation, invite attempts, bytes and call setup. No searchable phone numbers.

| Operation | Contract |
| --- | --- |
| POST /routes | Register random route, owner public key and write token hash with quota |
| POST /invites/redeem | Atomically consume a single invite within 5 minutes |
| POST /envelopes | Accept bounded ciphertext with route, unique delivery ID and capped expiry. Deduplicate retries |
| GET /stream | Owner-authenticated WSS delivery with reconnect cursor and bounded backoff |
| POST /ack | Delete matching ciphertext after durable encrypted receipt. Idempotent |
| POST /blobs | Reserve capped upload and issue expiring, scoped write/read/delete capabilities |
| POST /turn | Issue temporary credentials for accepted calls with bandwidth limits |
| DELETE /routes | Revoke capabilities, pending deliveries and push mapping |

Use a maintained reviewed implementation of asynchronous prekey agreement and Double Ratchet. Evaluate libsignal licensing, external support and bindings before adoption. Never implement a custom cipher or handshake. Persist ratchet updates and outgoing ciphertext atomically. Authenticate message type, IDs and expiry in the encrypted payload. Reject replay, cap skipped keys and fail closed on verification errors.

## Message lifetime
Proposed defaults. Keep unread encrypted envelopes and blobs up to 24 hours. Acknowledge after committing encrypted local storage, then delete the server envelope. Retain encrypted attachment blobs only until download acknowledgement or expiry. Use unique per-file keys and authenticated streaming encryption from a reviewed library. Strip metadata and transcode locally before encrypting. Send decryption material only inside the encrypted message. Validate file type, dimensions and size before decoding. Start with 25 MB per attachment. Avoid plaintext thumbnails, gallery writes and caches.

Remove read text when leaving the chat or locking. Mark view-once content consumed transactionally before rendering, keep only a transient playback key and discard on close, interruption or expiry. A crash can lose the view. Maintain small replay markers without content. Reject expired content on read even if cleanup is delayed. No claim of forensic erasure on flash. A live-only option can refuse offline messages entirely.

## Calls and notifications
Send WebRTC offer, answer, ICE and fingerprints through the authenticated encrypted channel. Verify peer binding before enabling media. Use DTLS-SRTP, Opus and adaptive video starting at 360p. Default to relay-only ICE with no direct fallback to protect peer IPs. Offer direct calls by mutual opt-in to save bandwidth. TURN sees IPs and timing. At 1 Mb/s sent by each peer, one relayed call uses about 0.9 GB outbound per hour plus overhead and similar inbound traffic. Ten simultaneous calls at that rate require roughly 20 Mb/s outbound plus headroom.

Use generic APNs and FCM wake hints without names or message content. Push providers and the service can observe metadata. Use PushKit and CallKit for actual iOS incoming calls, with a generic caller label until authorized. Android uses the system calling and notification APIs. Keep background routing credentials separate from locked content keys. Reconcile missed events at reconnect. Push delivery is best effort.

## Release checks
- Test airplane mode, duplicates, expired invites, key changes, tampered attachments, app termination during first view, clock changes and failed cleanup.
- Test camera loss, second faces, rapid app switching, screen capture, screenshots, biometric changes, screen readers, incoming calls while locked and notification history on both platforms.
- Measure p95 warm chat opening after unlock under 200 ms, visible cover within one frame after detection, actual exposure from viewer departure, battery over 30 minutes, and call setup under 3 seconds on stable networks. These are targets.
- Verify server logs, backups, push payloads, crash reports and app caches contain no message bodies or usable secrets. Test relay-only traffic for peer IP leaks. Obtain independent mobile and protocol review before handling sensitive conversations.

## Engineering references
[Apple authentication](https://developer.apple.com/documentation/localauthentication/lacontext) · [Apple screenshot timing](https://developer.apple.com/documentation/uikit/uiapplication/userdidtakescreenshotnotification) · [Apple call handling](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit) · [Android secure windows](https://developer.android.com/security/fraud-prevention/activities) · [Face detection](https://developers.google.com/ml-kit/vision/face-detection/) · [Signal specifications](https://signal.org/docs/) · [TURN](https://webrtc.org/getting-started/turn-server) · [OWASP mobile testing](https://mas.owasp.org/MASTG/)
