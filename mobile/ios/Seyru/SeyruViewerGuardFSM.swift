import Foundation

public enum GuardState: String {
    case locked = "LOCKED"
    case authPending = "AUTH_PENDING"
    case checking = "CHECKING"
    case visible = "VISIBLE"
}

public enum ProtectionMode: String {
    case standard
    case high
    case maximum
}

public enum GuardLossReason: String {
    case initial
    case userLock = "user_lock"
    case noFace = "no_face"
    case multipleFaces = "multiple_faces"
    case staleFrame = "stale_frame"
    case sessionTimeout = "session_timeout"
    case background
    case focusLost = "focus_lost"
    case captureSignal = "capture_signal"
    case permissionLost = "permission_lost"
    case cameraError = "camera_error"
    case biometricInvalidated = "biometric_invalidated"
}

public struct GuardSnapshot {
    public let state: GuardState
    public let mode: ProtectionMode
    public let sessionGeneration: UInt64
    public let lastReason: GuardLossReason
    public let lastFrameAgeMs: Double
    public let maximumRemainingMs: Double

    public func toDictionary() -> [String: Any] {
        return [
            "state": state.rawValue,
            "mode": mode.rawValue,
            "sessionGeneration": Double(sessionGeneration),
            "lastReason": lastReason.rawValue,
            "lastFrameAgeMs": lastFrameAgeMs,
            "maximumRemainingMs": maximumRemainingMs,
        ]
    }
}

/// Authoritative iOS native finite state machine for Viewer Guard (S02).
public final class SeyruViewerGuardFSM {
    public static let staleFrameCutoffSeconds: TimeInterval = 0.400
    public static let maximumWindowSeconds: TimeInterval = 60.0
    public static let requiredStableSingleFaceFrames: Int = 2

    private let lockQueue = DispatchQueue(label: "app.seyru.mobile.fsm")
    private let clockSeconds: () -> TimeInterval
    private let onStateChanged: (GuardSnapshot) -> Void
    private let onPurgeSensitiveState: () -> Void

    private var state: GuardState = .locked
    private var mode: ProtectionMode = .high
    private var generation: UInt64 = 1
    private var lastReason: GuardLossReason = .initial
    private var lastFrameMono: TimeInterval = 0
    private var visibleStartedMono: TimeInterval = 0
    private var consecutiveSingleFaceFrames: Int = 0
    private var settingsAuthorizedGeneration: UInt64?

    public init(
        clockSeconds: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        onStateChanged: @escaping (GuardSnapshot) -> Void = { _ in },
        onPurgeSensitiveState: @escaping () -> Void = {}
    ) {
        self.clockSeconds = clockSeconds
        self.onStateChanged = onStateChanged
        self.onPurgeSensitiveState = onPurgeSensitiveState
    }

    public func snapshot() -> GuardSnapshot {
        return lockQueue.sync { currentSnapshotLocked() }
    }

    public func setMode(_ newMode: ProtectionMode) {
        lockQueue.sync {
            mode = newMode
            lockInternal(reason: .userLock)
        }
    }

    public func beginBiometricAuth() -> UInt64 {
        return lockQueue.sync {
            generation += 1
            state = .authPending
            consecutiveSingleFaceFrames = 0
            settingsAuthorizedGeneration = nil
            onStateChanged(currentSnapshotLocked())
            return generation
        }
    }

    @discardableResult
    public func onBiometricSuccess(callbackGeneration: UInt64, settingsOnly: Bool = false) -> Bool {
        return lockQueue.sync {
            guard callbackGeneration == generation, state == .authPending else {
                return false
            }
            if settingsOnly {
                settingsAuthorizedGeneration = callbackGeneration
                state = .locked
                onStateChanged(currentSnapshotLocked())
                return true
            }
            let now = clockSeconds()
            if mode == .standard {
                state = .visible
                visibleStartedMono = now
                lastFrameMono = now
            } else {
                state = .checking
                lastFrameMono = now
                consecutiveSingleFaceFrames = 0
            }
            onStateChanged(currentSnapshotLocked())
            return true
        }
    }

    public func onBiometricFailure(callbackGeneration: UInt64, reason: GuardLossReason = .userLock) {
        lockQueue.sync {
            guard callbackGeneration == generation else { return }
            lockInternal(reason: reason)
        }
    }

    @discardableResult
    public func onFaceCountSample(callbackGeneration: UInt64, faceCount: Int) -> GuardSnapshot {
        return lockQueue.sync {
            guard callbackGeneration == generation,
                  (state == .checking || state == .visible),
                  mode != .standard else {
                return currentSnapshotLocked()
            }
            let now = clockSeconds()
            if faceCount == 1 {
                lastFrameMono = now
                if state == .checking {
                    consecutiveSingleFaceFrames += 1
                    if consecutiveSingleFaceFrames >= Self.requiredStableSingleFaceFrames {
                        state = .visible
                        visibleStartedMono = now
                        onStateChanged(currentSnapshotLocked())
                    }
                }
                return currentSnapshotLocked()
            }
            lockInternal(reason: faceCount == 0 ? .noFace : .multipleFaces)
            return currentSnapshotLocked()
        }
    }

    @discardableResult
    public func tickWatchdog() -> GuardSnapshot {
        return lockQueue.sync {
            let now = clockSeconds()
            if (state == .checking || state == .visible) && mode != .standard {
                // Cold camera startup is allowed only before the first frame and before reveal.
                let cutoff = state == .checking && consecutiveSingleFaceFrames == 0 ? 6.0 : Self.staleFrameCutoffSeconds
                if now - lastFrameMono > cutoff {
                    lockInternal(reason: .staleFrame)
                    return currentSnapshotLocked()
                }
            }
            if state == .visible && mode == .maximum {
                if now - visibleStartedMono >= Self.maximumWindowSeconds {
                    lockInternal(reason: .sessionTimeout)
                    return currentSnapshotLocked()
                }
            }
            return currentSnapshotLocked()
        }
    }

    @discardableResult
    public func lock(reason: GuardLossReason) -> GuardSnapshot {
        return lockQueue.sync {
            lockInternal(reason: reason)
            return currentSnapshotLocked()
        }
    }

    public func isVisible(expectedGeneration: UInt64) -> Bool {
        return lockQueue.sync {
            state == .visible && expectedGeneration == generation
        }
    }

    private func lockInternal(reason: GuardLossReason) {
        generation += 1
        state = .locked
        lastReason = reason
        consecutiveSingleFaceFrames = 0
        settingsAuthorizedGeneration = nil
        onPurgeSensitiveState()
        onStateChanged(currentSnapshotLocked())
    }

    private func currentSnapshotLocked() -> GuardSnapshot {
        let now = clockSeconds()
        let ageMs = lastFrameMono == 0 ? 0.0 : max(0.0, (now - lastFrameMono) * 1000.0)
        let remMs: Double
        if mode == .maximum && state == .visible {
            remMs = max(0.0, (Self.maximumWindowSeconds - (now - visibleStartedMono)) * 1000.0)
        } else {
            remMs = Self.maximumWindowSeconds * 1000.0
        }
        return GuardSnapshot(
            state: state,
            mode: mode,
            sessionGeneration: generation,
            lastReason: lastReason,
            lastFrameAgeMs: ageMs,
            maximumRemainingMs: remMs
        )
    }
}
