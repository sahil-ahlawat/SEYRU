package app.seyru.mobile.security

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SeyruViewerGuardFSMTest {
    @Test
    fun biometricUnlockWorksDirectlyWithoutCameraAcrossAllModes() {
        var nowMs = 1_000L
        val fsm = SeyruViewerGuardFSM(clockMs = { nowMs })
        // Default mode is STANDARD; biometric success goes straight to VISIBLE
        assertEquals(ProtectionMode.STANDARD, fsm.snapshot().mode)
        val gen1 = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen1))
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)

        // HIGH also goes straight to VISIBLE (no fragile continuous face camera gate)
        fsm.setMode(ProtectionMode.HIGH)
        val gen2 = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen2))
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        // Missing face or stale frame must not lock when viewer check is disabled
        nowMs += 10_000L
        fsm.onFaceCountSample(gen2, 0)
        fsm.tickWatchdog()
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)

        // MAXIMUM still enforces 60s window even without camera
        fsm.setMode(ProtectionMode.MAXIMUM)
        val gen3 = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen3))
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        nowMs += 60_000L
        fsm.tickWatchdog()
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.SESSION_TIMEOUT, fsm.snapshot().lastReason)
    }

    @Test
    fun rejectsStaleCallbacksAndLocksOnMultiFaceAndWatchdog() {
        var nowMs = 1_000L
        var purges = 0
        val fsm = SeyruViewerGuardFSM(
            clockMs = { nowMs },
            onPurgeSensitiveState = { purges += 1 },
        )
        fsm.setMode(ProtectionMode.HIGH)
        fsm.setViewerCheckEnabled(true)

        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        val gen1 = fsm.beginBiometricAuth()
        assertEquals(GuardState.AUTH_PENDING, fsm.snapshot().state)

        // Stale callback from prior generation must be ignored
        assertFalse(fsm.onBiometricSuccess(gen1 - 1))
        assertTrue(fsm.onBiometricSuccess(gen1))
        assertEquals(GuardState.CHECKING, fsm.snapshot().state)

        // Requires 2 stable single-face samples
        fsm.onFaceCountSample(gen1, 1)
        assertEquals(GuardState.CHECKING, fsm.snapshot().state)
        fsm.onFaceCountSample(gen1, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        assertTrue(fsm.isVisible(gen1))

        // Second face immediately locks and purges
        fsm.onFaceCountSample(gen1, 2)
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.MULTIPLE_FACES, fsm.snapshot().lastReason)
        assertTrue(purges > 0)
        assertFalse(fsm.isVisible(gen1))

        // Watchdog triggers stale frame cutoff (>2500ms)
        val gen2 = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen2))
        fsm.onFaceCountSample(gen2, 1)
        fsm.onFaceCountSample(gen2, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        nowMs += 2_600L
        fsm.tickWatchdog()
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.STALE_FRAME, fsm.snapshot().lastReason)
    }

    @Test
    fun noFaceUses30SecondGraceWindowAndResetsWhenFaceReturns() {
        var nowMs = 5_000L
        val fsm = SeyruViewerGuardFSM(clockMs = { nowMs })
        fsm.setMode(ProtectionMode.HIGH)
        fsm.setViewerCheckEnabled(true)
        val gen = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen))
        fsm.onFaceCountSample(gen, 1)
        fsm.onFaceCountSample(gen, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)

        // First missing-face frame starts 30s countdown without locking.
        fsm.onFaceCountSample(gen, 0)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        assertEquals(30_000L, fsm.snapshot().noFaceRemainingMs)

        // At 15s missing, still visible with 15s left.
        for (i in 1..15) {
            nowMs += 1_000L
            fsm.onFaceCountSample(gen, 0)
            fsm.tickWatchdog()
            assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        }
        assertEquals(15_000L, fsm.snapshot().noFaceRemainingMs)

        // Face returns -> warning resets cleanly back to 30s.
        nowMs += 500L
        fsm.onFaceCountSample(gen, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        assertEquals(30_000L, fsm.snapshot().noFaceRemainingMs)

        // Face leaves again for full 30s -> locks with NO_FACE.
        fsm.onFaceCountSample(gen, 0)
        for (i in 1..29) {
            nowMs += 1_000L
            fsm.onFaceCountSample(gen, 0)
            fsm.tickWatchdog()
            assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        }
        nowMs += 1_000L
        fsm.onFaceCountSample(gen, 0)
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.NO_FACE, fsm.snapshot().lastReason)
    }

    @Test
    fun enforcesMaximum60SecondWindow() {
        var nowMs = 10_000L
        val fsm = SeyruViewerGuardFSM(clockMs = { nowMs })
        fsm.setMode(ProtectionMode.MAXIMUM)
        fsm.setViewerCheckEnabled(true)
        val gen = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen))
        fsm.onFaceCountSample(gen, 1)
        fsm.onFaceCountSample(gen, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)

        // Advance 60s in 250ms increments while feeding fresh single-face frames
        for (step in 1 until 240) {
            nowMs += 250L
            fsm.onFaceCountSample(gen, 1)
            fsm.tickWatchdog()
            assertEquals("Expected visible at step $step", GuardState.VISIBLE, fsm.snapshot().state)
        }

        nowMs += 250L
        fsm.onFaceCountSample(gen, 1)
        fsm.tickWatchdog()
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.SESSION_TIMEOUT, fsm.snapshot().lastReason)
    }
}
