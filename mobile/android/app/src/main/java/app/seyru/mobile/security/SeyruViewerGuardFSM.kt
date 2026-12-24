package app.seyru.mobile.security

enum class GuardState {
    LOCKED,
    AUTH_PENDING,
    CHECKING,
    VISIBLE,
}

enum class ProtectionMode {
    STANDARD,
    HIGH,
    MAXIMUM,
}

enum class GuardLossReason {
    INITIAL,
    USER_LOCK,
    NO_FACE,
    MULTIPLE_FACES,
    STALE_FRAME,
    SESSION_TIMEOUT,
    BACKGROUND,
    FOCUS_LOST,
    CAPTURE_SIGNAL,
    PERMISSION_LOST,
    CAMERA_ERROR,
    BIOMETRIC_INVALIDATED,
}

data class GuardSnapshot(
    val state: GuardState,
    val mode: ProtectionMode,
    val sessionGeneration: Long,
    val lastReason: GuardLossReason,
    val lastFrameAgeMs: Long,
    val maximumRemainingMs: Long,
    val noFaceRemainingMs: Long = SeyruViewerGuardFSM.NO_FACE_GRACE_MS,
)

/**
 * Authoritative native finite state machine for Viewer Guard (S02).
 * Uses monotonic time exclusively and rejects any callback whose sessionGeneration mismatches.
 * Includes a 30-second face-missing grace window with live countdown before locking.
 */
class SeyruViewerGuardFSM(
    private val clockMs: () -> Long,
    private val onStateChanged: (GuardSnapshot) -> Unit = {},
    private val onPurgeSensitiveState: () -> Unit = {},
) {
    companion object {
        const val STALE_FRAME_CUTOFF_MS = 2_500L
        const val NO_FACE_GRACE_MS = 30_000L
        const val MAXIMUM_WINDOW_MS = 60_000L
        const val REQUIRED_STABLE_SINGLE_FACE_FRAMES = 2
    }

    private var state: GuardState = GuardState.LOCKED
    private var mode: ProtectionMode = ProtectionMode.STANDARD
    private var viewerCheckEnabled: Boolean = false
    private var generation: Long = 1L
    private var lastReason: GuardLossReason = GuardLossReason.INITIAL
    private var lastFrameMonoMs: Long = 0L
    private var visibleStartedMonoMs: Long = 0L
    private var noFaceSinceMonoMs: Long = 0L
    private var lastNoFaceEmittedSec: Int = -1
    private var consecutiveSingleFaceFrames: Int = 0
    private var settingsAuthorizedGeneration: Long = -1L

    @Synchronized
    fun snapshot(): GuardSnapshot {
        val now = clockMs()
        val frameAge = if (lastFrameMonoMs == 0L) 0L else (now - lastFrameMonoMs).coerceAtLeast(0L)
        val maxRemaining = if (mode == ProtectionMode.MAXIMUM && state == GuardState.VISIBLE) {
            (MAXIMUM_WINDOW_MS - (now - visibleStartedMonoMs)).coerceAtLeast(0L)
        } else {
            MAXIMUM_WINDOW_MS
        }
        val noFaceRemaining = if (viewerCheckEnabled && mode != ProtectionMode.STANDARD && state == GuardState.VISIBLE && noFaceSinceMonoMs > 0L) {
            (NO_FACE_GRACE_MS - (now - noFaceSinceMonoMs)).coerceAtLeast(0L)
        } else {
            NO_FACE_GRACE_MS
        }
        return GuardSnapshot(
            state = state,
            mode = mode,
            sessionGeneration = generation,
            lastReason = lastReason,
            lastFrameAgeMs = frameAge,
            maximumRemainingMs = maxRemaining,
            noFaceRemainingMs = noFaceRemaining,
        )
    }

    @Synchronized
    fun setMode(newMode: ProtectionMode) {
        mode = newMode
        lock(GuardLossReason.USER_LOCK)
    }

    @Synchronized
    fun setViewerCheckEnabled(enabled: Boolean) {
        viewerCheckEnabled = enabled
        noFaceSinceMonoMs = 0L
        lastNoFaceEmittedSec = -1
        consecutiveSingleFaceFrames = 0
    }

    @Synchronized
    fun beginBiometricAuth(): Long {
        generation += 1L
        state = GuardState.AUTH_PENDING
        consecutiveSingleFaceFrames = 0
        noFaceSinceMonoMs = 0L
        lastNoFaceEmittedSec = -1
        settingsAuthorizedGeneration = -1L
        emit()
        return generation
    }

    @Synchronized
    fun onBiometricSuccess(callbackGeneration: Long, nowForSettingsOnly: Boolean = false): Boolean {
        if (callbackGeneration != generation || state != GuardState.AUTH_PENDING) {
            return false
        }
        if (nowForSettingsOnly) {
            settingsAuthorizedGeneration = callbackGeneration
            state = GuardState.LOCKED
            emit()
            return true
        }
        val now = clockMs()
        noFaceSinceMonoMs = 0L
        lastNoFaceEmittedSec = -1
        if (!viewerCheckEnabled || mode == ProtectionMode.STANDARD) {
            state = GuardState.VISIBLE
            visibleStartedMonoMs = now
            lastFrameMonoMs = now
        } else {
            state = GuardState.CHECKING
            lastFrameMonoMs = now
            consecutiveSingleFaceFrames = 0
        }
        emit()
        return true
    }

    @Synchronized
    fun onBiometricFailure(callbackGeneration: Long, reason: GuardLossReason = GuardLossReason.USER_LOCK) {
        if (callbackGeneration != generation) {
            return
        }
        lock(reason)
    }

    @Synchronized
    fun onFaceCountSample(callbackGeneration: Long, faceCount: Int): GuardSnapshot {
        if (callbackGeneration != generation) {
            return snapshot()
        }
        if (state != GuardState.CHECKING && state != GuardState.VISIBLE) {
            return snapshot()
        }
        if (!viewerCheckEnabled || mode == ProtectionMode.STANDARD) {
            return snapshot()
        }
        val now = clockMs()
        if (faceCount == 1) {
            lastFrameMonoMs = now
            val hadWarning = noFaceSinceMonoMs > 0L
            noFaceSinceMonoMs = 0L
            lastNoFaceEmittedSec = -1
            if (state == GuardState.CHECKING) {
                consecutiveSingleFaceFrames += 1
                if (consecutiveSingleFaceFrames >= REQUIRED_STABLE_SINGLE_FACE_FRAMES) {
                    state = GuardState.VISIBLE
                    visibleStartedMonoMs = now
                    emit()
                }
            } else if (hadWarning) {
                emit()
            }
            return snapshot()
        }
        if (faceCount == 0) {
            lastFrameMonoMs = now
            if (state == GuardState.CHECKING) {
                consecutiveSingleFaceFrames = 0
                return snapshot()
            }
            // Start or continue 30-second grace window while VISIBLE instead of instant lock.
            if (noFaceSinceMonoMs == 0L) {
                noFaceSinceMonoMs = now
                val remSec = ((NO_FACE_GRACE_MS + 999L) / 1000L).toInt()
                lastNoFaceEmittedSec = remSec
                emit()
                return snapshot()
            }
            if (now - noFaceSinceMonoMs >= NO_FACE_GRACE_MS) {
                lock(GuardLossReason.NO_FACE)
                return snapshot()
            }
            val remSec = (((NO_FACE_GRACE_MS - (now - noFaceSinceMonoMs)).coerceAtLeast(0L) + 999L) / 1000L).toInt()
            if (remSec != lastNoFaceEmittedSec) {
                lastNoFaceEmittedSec = remSec
                emit()
            }
            return snapshot()
        }
        // Multiple faces still lock immediately to protect against shoulder-surfing.
        lock(GuardLossReason.MULTIPLE_FACES)
        return snapshot()
    }

    @Synchronized
    fun tickWatchdog(): GuardSnapshot {
        val now = clockMs()
        if (viewerCheckEnabled && (state == GuardState.CHECKING || state == GuardState.VISIBLE) && mode != ProtectionMode.STANDARD) {
            // A cold camera can take seconds to start. No content is visible in CHECKING.
            val cutoff = if (state == GuardState.CHECKING && consecutiveSingleFaceFrames == 0) 6000L else STALE_FRAME_CUTOFF_MS
            if (now - lastFrameMonoMs > cutoff) {
                lock(GuardLossReason.STALE_FRAME)
                return snapshot()
            }
        }
        if (viewerCheckEnabled && state == GuardState.VISIBLE && mode != ProtectionMode.STANDARD && noFaceSinceMonoMs > 0L) {
            val elapsed = now - noFaceSinceMonoMs
            if (elapsed >= NO_FACE_GRACE_MS) {
                lock(GuardLossReason.NO_FACE)
                return snapshot()
            }
            val remSec = (((NO_FACE_GRACE_MS - elapsed).coerceAtLeast(0L) + 999L) / 1000L).toInt()
            if (remSec != lastNoFaceEmittedSec) {
                lastNoFaceEmittedSec = remSec
                emit()
            }
        }
        if (state == GuardState.VISIBLE && mode == ProtectionMode.MAXIMUM) {
            if (now - visibleStartedMonoMs >= MAXIMUM_WINDOW_MS) {
                lock(GuardLossReason.SESSION_TIMEOUT)
                return snapshot()
            }
        }
        return snapshot()
    }

    @Synchronized
    fun lock(reason: GuardLossReason): GuardSnapshot {
        generation += 1L
        state = GuardState.LOCKED
        lastReason = reason
        consecutiveSingleFaceFrames = 0
        noFaceSinceMonoMs = 0L
        lastNoFaceEmittedSec = -1
        settingsAuthorizedGeneration = -1L
        onPurgeSensitiveState()
        val snap = snapshot()
        onStateChanged(snap)
        return snap
    }

    @Synchronized
    fun isVisible(expectedGeneration: Long): Boolean {
        return state == GuardState.VISIBLE && expectedGeneration == generation
    }

    @Synchronized
    fun isSettingsAuthorized(expectedGeneration: Long): Boolean {
        return settingsAuthorizedGeneration == expectedGeneration || isVisible(expectedGeneration)
    }

    private fun emit() {
        onStateChanged(snapshot())
    }
}
