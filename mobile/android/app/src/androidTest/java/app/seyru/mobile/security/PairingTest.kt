package app.seyru.mobile.security

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.seyru.mobile.storage.SeyruDatabase
import java.security.SecureRandom
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PairingTest {
    @Test fun twoNativeSessions() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        check(context.packageName == "app.seyru.mobile.dev.pairlab")
        val other = context.createDeviceProtectedStorageContext()
        check(context.getDatabasePath("seyru_local.db") != other.getDatabasePath("seyru_local.db"))
        check(!context.getDatabasePath("seyru_local.db").exists())
        check(!other.getDatabasePath("seyru_local.db").exists())
        val alice = SeyruDatabase(context)
        val bob = SeyruDatabase(other)
        try {
            val a = SeyruSignalEngine(alice)
            val b = SeyruSignalEngine(bob)
            fun random() = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val ka = random()
            val kb = random()
            val ra = "a".repeat(32)
            val rb = "b".repeat(32)
            val wa = "A".repeat(43)
            val wb = "B".repeat(43)
            val aa = a.exportPreKeyBundleJson(ka,ra,wa)
            val bb = b.exportPreKeyBundleJson(kb,rb,wb)
            assertTrue(a.establishPeerSession(ka,ra,rb,wb,bb,"high","readA",wa).second)
            assertTrue(b.establishPeerSession(kb,rb,ra,wa,aa,"high","readB",wb).second)
            val id = "1".repeat(32)
            val text = a.encryptOutgoing(ka,ra,"text","Hello",id)
            val received = b.decryptIncoming(kb,rb,text.envelopeBase64)
            assertEquals("Hello",received.bodyText)
            assertEquals(id,received.targetDeliveryId)
            val receipt = b.encryptOutgoing(kb,rb,"receipt",id,"2".repeat(32))
            assertEquals(id,a.decryptIncoming(ka,ra,receipt.envelopeBase64).bodyText)
            a.clearMemory()
            b.clearMemory()
            val media = a.encryptOutgoing(ka,ra,"attachment","test-only fragment","3".repeat(32))
            assertEquals("test-only fragment",b.decryptIncoming(kb,rb,media.envelopeBase64).bodyText)
            assertTrue(runCatching { b.decryptIncoming(kb,rb,media.envelopeBase64) }.isFailure)
        } finally {
            alice.close()
            bob.close()
        }
    }
}
