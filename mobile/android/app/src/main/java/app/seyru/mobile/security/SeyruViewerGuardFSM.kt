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
)

/**
 * Authoritative native finite state machine for Viewer Guard (S02).
 * Uses monotonic time exclusively and rejects any callback whose sessionGeneration mismatches.
 */
class SeyruViewerGuardFSM(
    private val clockMs: () -> Long,
    private val onStateChanged: (GuardSnapshot) -> Unit = {},
    private val onPurgeSensitiveState: () -> Unit = {},
) {
    companion object {
        const val STALE_FRAME_CUTOFF_MS = 400L
        const val MAXIMUM_WINDOW_MS = 60_000L
        const val REQUIRED_STABLE_SINGLE_FACE_FRAMES = 2
    }

    private var state: GuardState = GuardState.LOCKED
    private var mode: ProtectionMode = ProtectionMode.HIGH
    private var generation: Long = 1L
    private var lastReason: GuardLossReason = GuardLossReason.INITIAL
    private var lastFrameMonoMs: Long = 0L
    private var visibleStartedMonoMs: Long = 0L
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
        return GuardSnapshot(
            state = state,
            mode = mode,
            sessionGeneration = generation,
            lastReason = lastReason,
            lastFrameAgeMs = frameAge,
            maximumRemainingMs = maxRemaining,
        )
    }

    @Synchronized
    fun setMode(newMode: ProtectionMode) {
        mode = newMode
        lock(GuardLossReason.USER_LOCK)
    }

    @Synchronized
    fun beginBiometricAuth(): Long {
        generation += 1L
        state = GuardState.AUTH_PENDING
        consecutiveSingleFaceFrames = 0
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
        if (mode == ProtectionMode.STANDARD) {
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
        if (mode == ProtectionMode.STANDARD) {
            return snapshot()
        }
        val now = clockMs()
        if (faceCount == 1) {
            lastFrameMonoMs = now
            if (state == GuardState.CHECKING) {
                consecutiveSingleFaceFrames += 1
                if (consecutiveSingleFaceFrames >= REQUIRED_STABLE_SINGLE_FACE_FRAMES) {
                    state = GuardState.VISIBLE
                    visibleStartedMonoMs = now
                    emit()
                }
            }
            return snapshot()
        }
        val reason = if (faceCount == 0) GuardLossReason.NO_FACE else GuardLossReason.MULTIPLE_FACES
        lock(reason)
        return snapshot()
    }

    @Synchronized
    fun tickWatchdog(): GuardSnapshot {
        val now = clockMs()
        if ((state == GuardState.CHECKING || state == GuardState.VISIBLE) && mode != ProtectionMode.STANDARD) {
            // A cold camera can take seconds to start. No content is visible in CHECKING.
            val cutoff = if (state == GuardState.CHECKING && consecutiveSingleFaceFrames == 0) 6000L else STALE_FRAME_CUTOFF_MS
            if (now - lastFrameMonoMs > cutoff) {
                lock(GuardLossReason.STALE_FRAME)
                return snapshot()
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
