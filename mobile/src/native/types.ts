/**
 * Strict TypeScript definitions for the native trust boundary.
 * JS only ever holds opaque handles, metadata, and sessionGeneration counters.
 * Private keys, decrypted message bodies, and media bytes remain inside native Swift/Kotlin.
 */

export type ProtectionMode = 'standard' | 'high' | 'maximum';

export type GuardState = 'LOCKED' | 'AUTH_PENDING' | 'CHECKING' | 'VISIBLE';

export type OnboardingStep =
  | 'welcome'
  | 'privacy_tour'
  | 'consent'
  | 'permissions'
  | 'mode_select'
  | 'camera_disclosure'
  | 'complete';

export type GuardLossReason =
  | 'initial'
  | 'user_lock'
  | 'no_face'
  | 'multiple_faces'
  | 'stale_frame'
  | 'session_timeout'
  | 'background'
  | 'focus_lost'
  | 'capture_signal'
  | 'permission_lost'
  | 'camera_error'
  | 'biometric_invalidated';

export interface DeviceCapabilities {
  biometricAvailable: boolean;
  biometricEnrolled: boolean;
  biometricStrong: boolean;
  /** True when any biometric OR device screen lock (PIN/pattern/password) is enabled. */
  deviceLockEnrolled?: boolean;
  /** OS-reported authentication kind without hardcoding a specific modality. */
  biometricKind?: 'biometric' | 'face_id' | 'touch_id' | 'optic_id' | 'device_credential' | 'none';
  /** Human-readable OS lock label (e.g., 'Device biometrics', 'Face ID', 'Screen lock'). */
  biometricDisplayName?: string;
  frontCameraAvailable: boolean;
  cameraPermissionGranted: boolean;
  micPermissionGranted: boolean;
  notificationPermissionGranted: boolean;
  captureProtectionSupported: boolean;
  integrityRiskSignal: boolean;
  auditedProtocolLinked: boolean;
}

export interface GuardSnapshot {
  state: GuardState;
  mode: ProtectionMode;
  sessionGeneration: number;
  lastReason: GuardLossReason;
  lastFrameAgeMs: number;
  maximumRemainingMs: number;
  noFaceRemainingMs?: number;
}

export interface UserProfile {
  displayName: string;
  /** Empty string or sanitized JPEG/PNG data URI resized to <=256x256 locally. */
  photoDataUri: string;
  shareName: boolean;
  sharePhoto: boolean;
}

export interface OpaqueContactSummary {
  routeId: string;
  localAlias: string;
  peerDisplayName?: string;
  peerPhotoDataUri?: string;
  verified: boolean;
  identityChanged: boolean;
  blocked: boolean;
  unreadCount: number;
  unreadKind: 'none' | 'text' | 'photo' | 'video' | 'voice';
  strictestMode: ProtectionMode;
}

export type MessageDeliveryStatus =
  | 'sending'
  | 'awaiting_ack'
  | 'delivered'
  | 'queued'
  | 'delivery_uncertain'
  | 'failed'
  | 'expired';

export interface OpaqueMessageHandle {
  messageHandle: string;
  routeId: string;
  direction: 'in' | 'out';
  kind: 'text' | 'photo' | 'video' | 'voice';
  status: MessageDeliveryStatus;
  createdAtUtc: string;
  expiresAtUtc: string;
  viewOnceSeconds?: number;
  consumed?: boolean;
  /** Preview label only (never persistent plaintext in JS store). */
  ephemeralViewLabel?: string;
}

export type CallState =
  | 'idle'
  | 'incoming'
  | 'outgoing'
  | 'ringing'
  | 'connecting'
  | 'active'
  | 'reconnecting'
  | 'held_privacy'
  | 'busy'
  | 'timeout'
  | 'declined'
  | 'missed'
  | 'ended';

export interface OpaqueCallState {
  callHandle: string;
  routeId: string;
  isVideo: boolean;
  relayOnly: boolean;
  state: CallState;
  muted: boolean;
  cameraEnabled: boolean;
  speakerEnabled: boolean;
  audioRouteLabel: string;
  durationSeconds: number;
  heldCountdownSeconds: number;
}

export interface PairingVerificationInfo {
  inviteId: string;
  routeId: string;
  safetyCode: string;
  peerIdentityFingerprint: string;
  expiresAtUtc: string;
  agreedMode: ProtectionMode;
}

export interface NativeErrorPayload {
  code:
    | 'NO_NETWORK'
    | 'AIRPLANE_MODE'
    | 'PERMISSION_DENIED'
    | 'BIOMETRIC_LOCKOUT'
    | 'BIOMETRIC_INVALIDATED'
    | 'STORAGE_FULL'
    | 'CAMERA_BUSY'
    | 'STALE_SESSION'
    | 'CORRUPT_FILE'
    | 'SERVER_OUTAGE'
    | 'EXPIRED_INVITE'
    | 'CHANGED_IDENTITY'
    | 'QUOTA_EXCEEDED'
    | 'PROTOCOL_GATE_BLOCKED'
    | 'SIZE_LIMIT'
    | 'RATE_LIMITED'
    | 'UNKNOWN';
  message: string;
  recoverable: boolean;
}
