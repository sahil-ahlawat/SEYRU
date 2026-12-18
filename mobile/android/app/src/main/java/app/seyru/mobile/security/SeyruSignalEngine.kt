package app.seyru.mobile.security

import app.seyru.mobile.storage.SeyruDatabase
import org.json.JSONObject
import org.signal.libsignal.protocol.IdentityKey
import org.signal.libsignal.protocol.IdentityKeyPair
import org.signal.libsignal.protocol.SessionBuilder
import org.signal.libsignal.protocol.SessionCipher
import org.signal.libsignal.protocol.SignalProtocolAddress
import org.signal.libsignal.protocol.ecc.Curve
import org.signal.libsignal.protocol.ecc.ECPublicKey
import org.signal.libsignal.protocol.kem.KEMKeyPair
import org.signal.libsignal.protocol.kem.KEMKeyType
import org.signal.libsignal.protocol.kem.KEMPublicKey
import org.signal.libsignal.protocol.message.CiphertextMessage
import org.signal.libsignal.protocol.message.PreKeySignalMessage
import org.signal.libsignal.protocol.message.SignalMessage
import org.signal.libsignal.protocol.state.KyberPreKeyRecord
import org.signal.libsignal.protocol.state.PreKeyBundle
import org.signal.libsignal.protocol.state.PreKeyRecord
import org.signal.libsignal.protocol.state.SessionRecord
import org.signal.libsignal.protocol.state.SignedPreKeyRecord
import org.signal.libsignal.protocol.state.impl.InMemorySignalProtocolStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

data class RouteCapConfig(
    val routeId: String,
    val readCapability: String,
    val writeCapability: String,
    val peerWriteRouteId: String,
    val peerWriteCapability: String,
    val mode: String,
    val afterSeq: Long,
)

data class EncryptedWireEnvelope(
    val routeId: String,
    val peerRouteId: String,
    val writeCapability: String,
    val envelopeBase64: String,
    val ciphertextType: Int,
)

data class DecryptedWireEnvelope(
    val kind: String,
    val bodyText: String,
    val targetDeliveryId: String?,
)

/**
 * Real audited Signal PQXDH + Double Ratchet engine (org.signal:libsignal-android:0.58.2)
 * backed by SQLite state encrypted under the biometric-released master key.
 * All in-memory key/session caches clear immediately on lock or wipe.
 */
class SeyruSignalEngine(private val database: SeyruDatabase) {
    private val lock = Any()
    private val random = SecureRandom()

    @Volatile
    private var activeStore: InMemorySignalProtocolStore? = null

    fun clearMemory() {
        synchronized(lock) {
            activeStore = null
        }
    }

    private fun ensureStoreLocked(masterKey32: ByteArray): InMemorySignalProtocolStore {
        activeStore?.let { return it }

        val localJsonBytes = database.getUnsealedSignalState(masterKey32, "local_identity")
        val store: InMemorySignalProtocolStore
        if (localJsonBytes != null) {
            val meta = JSONObject(String(localJsonBytes, Charsets.UTF_8))
            val idPair = IdentityKeyPair(Base64.getDecoder().decode(meta.getString("identityKeyPairB64")))
            val regId = meta.getInt("registrationId")
            store = InMemorySignalProtocolStore(idPair, regId)

            for (keyName in database.listSealedSignalKeysByPrefix("pk:")) {
                val raw = database.getUnsealedSignalState(masterKey32, keyName) ?: continue
                val rec = PreKeyRecord(raw)
                store.storePreKey(rec.id, rec)
            }
            for (keyName in database.listSealedSignalKeysByPrefix("spk:")) {
                val raw = database.getUnsealedSignalState(masterKey32, keyName) ?: continue
                val rec = SignedPreKeyRecord(raw)
                store.storeSignedPreKey(rec.id, rec)
            }
            for (keyName in database.listSealedSignalKeysByPrefix("kpk:")) {
                val raw = database.getUnsealedSignalState(masterKey32, keyName) ?: continue
                val rec = KyberPreKeyRecord(raw)
                store.storeKyberPreKey(rec.id, rec)
            }
            for (keyName in database.listSealedSignalKeysByPrefix("sess:")) {
                val rid = keyName.removePrefix("sess:")
                val raw = database.getUnsealedSignalState(masterKey32, keyName) ?: continue
                store.storeSession(SignalProtocolAddress(rid, 1), SessionRecord(raw))
            }
            for (keyName in database.listSealedSignalKeysByPrefix("peer_id:")) {
                val rid = keyName.removePrefix("peer_id:")
                val raw = database.getUnsealedSignalState(masterKey32, keyName) ?: continue
                store.saveIdentity(SignalProtocolAddress(rid, 1), IdentityKey(raw, 0))
            }
        } else {
            val idPair = IdentityKeyPair.generate()
            val regId = 1 + random.nextInt(16380)
            store = InMemorySignalProtocolStore(idPair, regId)
            val meta = JSONObject().apply {
                put("identityKeyPairB64", Base64.getEncoder().encodeToString(idPair.serialize()))
                put("registrationId", regId)
            }
            database.putSealedSignalState(
                masterKey32,
                "local_identity",
                meta.toString().toByteArray(Charsets.UTF_8),
            )
            generateAndPersistPreKeysLocked(masterKey32, store)
        }

        activeStore = store
        return store
    }

    private fun generateAndPersistPreKeysLocked(
        masterKey32: ByteArray,
        store: InMemorySignalProtocolStore,
    ) {
        val nowMs = System.currentTimeMillis()
        val idPair = store.identityKeyPair
        val ecPreKey = Curve.generateKeyPair()
        val pkId = 1 + random.nextInt(100000)
        val pkRec = PreKeyRecord(pkId, ecPreKey)
        store.storePreKey(pkId, pkRec)
        database.putSealedSignalState(masterKey32, "pk:$pkId", pkRec.serialize())

        val ecSigned = Curve.generateKeyPair()
        val spkId = 1 + random.nextInt(100000)
        val spkSig = idPair.privateKey.calculateSignature(ecSigned.publicKey.serialize())
        val spkRec = SignedPreKeyRecord(spkId, nowMs, ecSigned, spkSig)
        store.storeSignedPreKey(spkId, spkRec)
        database.putSealedSignalState(masterKey32, "spk:$spkId", spkRec.serialize())

        val kemPair = KEMKeyPair.generate(KEMKeyType.KYBER_1024)
        val kpkId = 1 + random.nextInt(100000)
        val kpkSig = idPair.privateKey.calculateSignature(kemPair.publicKey.serialize())
        val kpkRec = KyberPreKeyRecord(kpkId, nowMs, kemPair, kpkSig)
        store.storeKyberPreKey(kpkId, kpkRec)
        database.putSealedSignalState(masterKey32, "kpk:$kpkId", kpkRec.serialize())

        val latest = JSONObject().apply {
            put("preKeyId", pkId)
            put("signedPreKeyId", spkId)
            put("kyberPreKeyId", kpkId)
        }
        database.putSealedSignalState(
            masterKey32,
            "active_prekeys",
            latest.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun exportPreKeyBundleJson(masterKey32: ByteArray, routeId: String, writeCapability: String): String {
        synchronized(lock) {
            val store = ensureStoreLocked(masterKey32)
            val activeRaw = database.getUnsealedSignalState(masterKey32, "active_prekeys")
            if (activeRaw == null) {
                generateAndPersistPreKeysLocked(masterKey32, store)
            }
            val ids = JSONObject(String(database.getUnsealedSignalState(masterKey32, "active_prekeys")!!, Charsets.UTF_8))
            val pkRec = store.loadPreKey(ids.getInt("preKeyId"))
            val spkRec = store.loadSignedPreKey(ids.getInt("signedPreKeyId"))
            val kpkRec = store.loadKyberPreKey(ids.getInt("kyberPreKeyId"))
            val enc = Base64.getEncoder()

            return JSONObject().apply {
                put("v", 1)
                put("routeId", routeId)
                put("writeCapability", writeCapability)
                put("registrationId", store.localRegistrationId)
                put("deviceId", 1)
                put("identityKeyB64", enc.encodeToString(store.identityKeyPair.publicKey.serialize()))
                put("preKeyId", pkRec.id)
                put("preKeyB64", enc.encodeToString(pkRec.keyPair.publicKey.serialize()))
                put("signedPreKeyId", spkRec.id)
                put("signedPreKeyB64", enc.encodeToString(spkRec.keyPair.publicKey.serialize()))
                put("signedPreKeySigB64", enc.encodeToString(spkRec.signature))
                put("kyberPreKeyId", kpkRec.id)
                put("kyberPreKeyB64", enc.encodeToString(kpkRec.keyPair.publicKey.serialize()))
                put("kyberPreKeySigB64", enc.encodeToString(kpkRec.signature))
            }.toString()
        }
    }

    fun establishPeerSession(
        masterKey32: ByteArray,
        localRouteId: String,
        peerWriteRouteId: String,
        peerWriteCapability: String,
        bundleJson: String,
        mode: String,
        readCapability: String = "",
        localWriteCapability: String = "",
    ): Pair<String, Boolean> {
        synchronized(lock) {
            val store = ensureStoreLocked(masterKey32)
            val b = JSONObject(bundleJson)
            val dec = Base64.getDecoder()

            val peerIdKeyBytes = dec.decode(b.getString("identityKeyB64"))
            val peerIdentityKey = IdentityKey(peerIdKeyBytes, 0)
            val peerPreKeyPub: ECPublicKey = Curve.decodePoint(dec.decode(b.getString("preKeyB64")), 0)
            val peerSignedPreKeyPub: ECPublicKey = Curve.decodePoint(dec.decode(b.getString("signedPreKeyB64")), 0)
            val peerSignedSig = dec.decode(b.getString("signedPreKeySigB64"))
            val peerKyberPub = KEMPublicKey(dec.decode(b.getString("kyberPreKeyB64")))
            val peerKyberSig = dec.decode(b.getString("kyberPreKeySigB64"))

            val bundle = PreKeyBundle(
                b.getInt("registrationId"),
                b.optInt("deviceId", 1),
                b.getInt("preKeyId"),
                peerPreKeyPub,
                b.getInt("signedPreKeyId"),
                peerSignedPreKeyPub,
                peerSignedSig,
                peerIdentityKey,
                b.getInt("kyberPreKeyId"),
                peerKyberPub,
                peerKyberSig,
            )

            val remoteAddr = SignalProtocolAddress(localRouteId, 1)
            val existingPeerKey = store.getIdentity(remoteAddr)
            val identityChanged = existingPeerKey != null && existingPeerKey != peerIdentityKey

            SessionBuilder(store, remoteAddr).process(bundle)
            database.putSealedSignalState(masterKey32, "peer_id:$localRouteId", peerIdentityKey.serialize())
            database.putSealedSignalState(masterKey32, "sess:$localRouteId", store.loadSession(remoteAddr).serialize())

            saveRouteCapsLocked(
                masterKey32,
                RouteCapConfig(
                    routeId = localRouteId,
                    readCapability = readCapability,
                    writeCapability = localWriteCapability,
                    peerWriteRouteId = peerWriteRouteId,
                    peerWriteCapability = peerWriteCapability,
                    mode = mode,
                    afterSeq = 0L,
                ),
            )

            val digest = MessageDigest.getInstance("SHA-256").apply {
                update(store.identityKeyPair.publicKey.serialize())
                update(peerIdKeyBytes)
            }.digest()
            val safetyCode = digest.take(15).chunked(2).joinToString(" ") { bytes ->
                bytes.joinToString("") { "%02x".format(it) }
            }.uppercase()
            return safetyCode to !identityChanged
        }
    }

    fun saveRouteCaps(masterKey32: ByteArray, caps: RouteCapConfig) {
        synchronized(lock) {
            saveRouteCapsLocked(masterKey32, caps)
        }
    }

    private fun saveRouteCapsLocked(masterKey32: ByteArray, caps: RouteCapConfig) {
        val json = JSONObject().apply {
            put("routeId", caps.routeId)
            put("readCapability", caps.readCapability)
            put("writeCapability", caps.writeCapability)
            put("peerWriteRouteId", caps.peerWriteRouteId)
            put("peerWriteCapability", caps.peerWriteCapability)
            put("mode", caps.mode)
            put("afterSeq", caps.afterSeq)
        }
        database.putSealedSignalState(
            masterKey32,
            "rcaps:${caps.routeId}",
            json.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun loadRouteCaps(masterKey32: ByteArray, routeId: String): RouteCapConfig? {
        synchronized(lock) {
            val raw = database.getUnsealedSignalState(masterKey32, "rcaps:$routeId") ?: return null
            val o = JSONObject(String(raw, Charsets.UTF_8))
            return RouteCapConfig(
                routeId = o.getString("routeId"),
                readCapability = o.optString("readCapability", ""),
                writeCapability = o.optString("writeCapability", ""),
                peerWriteRouteId = o.optString("peerWriteRouteId", ""),
                peerWriteCapability = o.optString("peerWriteCapability", ""),
                mode = o.optString("mode", "high"),
                afterSeq = o.optLong("afterSeq", 0L),
            )
        }
    }

    fun listAllRouteCaps(masterKey32: ByteArray): List<RouteCapConfig> {
        synchronized(lock) {
            val out = mutableListOf<RouteCapConfig>()
            for (k in database.listSealedSignalKeysByPrefix("rcaps:")) {
                val rid = k.removePrefix("rcaps:")
                loadRouteCaps(masterKey32, rid)?.let { out.add(it) }
            }
            return out
        }
    }

    fun encryptOutgoing(
        masterKey32: ByteArray,
        routeId: String,
        kind: String,
        bodyText: String,
        deliveryId: String,
    ): EncryptedWireEnvelope {
        synchronized(lock) {
            val store = ensureStoreLocked(masterKey32)
            val caps = loadRouteCaps(masterKey32, routeId)
                ?: throw IllegalStateException("Missing paired peer capabilities for route $routeId")
            val remoteAddr = SignalProtocolAddress(routeId, 1)
            if (!store.containsSession(remoteAddr)) {
                throw IllegalStateException("No Signal session established for route $routeId")
            }

            val innerJson = JSONObject().apply {
                put("v", 1)
                put("kind", kind)
                put("deliveryId", deliveryId)
                put("body", bodyText)
            }.toString().toByteArray(Charsets.UTF_8)

            val cipher = SessionCipher(store, remoteAddr)
            val ct: CiphertextMessage = cipher.encrypt(innerJson)
            database.putSealedSignalState(masterKey32, "sess:$routeId", store.loadSession(remoteAddr).serialize())

            val wireJson = JSONObject().apply {
                put("v", 1)
                put("type", ct.type)
                put("ctB64", Base64.getEncoder().encodeToString(ct.serialize()))
            }.toString().toByteArray(Charsets.UTF_8)

            return EncryptedWireEnvelope(
                routeId = routeId,
                peerRouteId = caps.peerWriteRouteId.ifBlank { routeId },
                writeCapability = caps.peerWriteCapability.ifBlank { caps.writeCapability },
                envelopeBase64 = Base64.getEncoder().encodeToString(wireJson),
                ciphertextType = ct.type,
            )
        }
    }

    fun decryptIncoming(
        masterKey32: ByteArray,
        routeId: String,
        envelopeBase64: String,
    ): DecryptedWireEnvelope {
        synchronized(lock) {
            val store = ensureStoreLocked(masterKey32)
            val remoteAddr = SignalProtocolAddress(routeId, 1)
            val wireObj = JSONObject(String(Base64.getDecoder().decode(envelopeBase64), Charsets.UTF_8))
            val msgType = wireObj.getInt("type")
            val ctBytes = Base64.getDecoder().decode(wireObj.getString("ctB64"))

            val cipher = SessionCipher(store, remoteAddr)
            val plaintextBytes: ByteArray = if (msgType == CiphertextMessage.PREKEY_TYPE) {
                cipher.decrypt(PreKeySignalMessage(ctBytes))
            } else {
                cipher.decrypt(SignalMessage(ctBytes))
            }
            database.putSealedSignalState(masterKey32, "sess:$routeId", store.loadSession(remoteAddr).serialize())

            val inner = JSONObject(String(plaintextBytes, Charsets.UTF_8))
            return DecryptedWireEnvelope(
                kind = inner.optString("kind", "text"),
                bodyText = inner.optString("body", ""),
                targetDeliveryId = inner.optString("deliveryId", null),
            )
        }
    }
}
