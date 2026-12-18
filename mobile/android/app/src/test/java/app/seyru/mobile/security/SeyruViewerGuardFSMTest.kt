package app.seyru.mobile.security

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SeyruViewerGuardFSMTest {
    @Test
    fun rejectsStaleCallbacksAndLocksOnMultiFaceAndWatchdog() {
        var nowMs = 1_000L
        var purges = 0
        val fsm = SeyruViewerGuardFSM(
            clockMs = { nowMs },
            onPurgeSensitiveState = { purges += 1 },
        )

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

        // Watchdog triggers stale frame cutoff (>400ms)
        val gen2 = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen2))
        fsm.onFaceCountSample(gen2, 1)
        fsm.onFaceCountSample(gen2, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)
        nowMs += 450L
        fsm.tickWatchdog()
        assertEquals(GuardState.LOCKED, fsm.snapshot().state)
        assertEquals(GuardLossReason.STALE_FRAME, fsm.snapshot().lastReason)
    }

    @Test
    fun enforcesMaximum60SecondWindow() {
        var nowMs = 10_000L
        val fsm = SeyruViewerGuardFSM(clockMs = { nowMs })
        fsm.setMode(ProtectionMode.MAXIMUM)
        val gen = fsm.beginBiometricAuth()
        assertTrue(fsm.onBiometricSuccess(gen))
        fsm.onFaceCountSample(gen, 1)
        fsm.onFaceCountSample(gen, 1)
        assertEquals(GuardState.VISIBLE, fsm.snapshot().state)

        // Advance 60s in 250ms increments while feeding fresh single-face frames (<400ms watchdog)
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
