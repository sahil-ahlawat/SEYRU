package app.seyru.mobile.bridge

import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.LifecycleOwner
import app.seyru.mobile.MainActivity
import app.seyru.mobile.security.*
import app.seyru.mobile.storage.MessageRow
import app.seyru.mobile.storage.SeyruDatabase
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class SeyruSecurityModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "SeyruSecurityModule"

    private val profile = reactContext.getSharedPreferences("seyru_profile_v1", android.content.Context.MODE_PRIVATE)
    private val keystore = SeyruKeystoreManager(reactContext)
    private val database = SeyruDatabase(reactContext)
    private val signalEngine = SeyruSignalEngine(database)
    private val handler = Handler(Looper.getMainLooper())
    private val activeCalls = ConcurrentHashMap<String, WritableMap>()
    private val activeRecordings = ConcurrentHashMap<String, String>()
    private val activeMediaViews = ConcurrentHashMap<String, ByteArray>()
    private val volatileMaxMessages = ConcurrentHashMap<String, MutableList<Pair<MessageRow, String>>>()
    private val volatileReplayIds = ConcurrentHashMap.newKeySet<String>()
    private val deliveryToHandleMap = ConcurrentHashMap<String, Pair<String, Boolean>>()
    private val activeLiveRoutes = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var transientMasterKey: ByteArray? = null

    val fsm: SeyruViewerGuardFSM = SeyruViewerGuardFSM(
        clockMs = { SystemClock.elapsedRealtime() },
        onStateChanged = { snap -> emitGuardSnapshot(snap) },
        onPurgeSensitiveState = {
            transientMasterKey?.fill(0)
            transientMasterKey = null
            linkKeys?.fill(0)
            linkKeys = null
            signalEngine.clearMemory()
            volatileMaxMessages.clear()
            volatileReplayIds.clear()
            deliveryToHandleMap.clear()
            activeLiveRoutes.clear()
            activeMediaViews.values.forEach { it.fill(0) }
            activeMediaViews.clear()
            if (camera.isInitialized()) handler.post { cameraGuard.stop() }
            (currentActivity as? MainActivity)?.setPrivacyCoverVisible(true)
        },
    )

    private val camera: Lazy<SeyruCameraGuard> = lazy { SeyruCameraGuard(reactContext, fsm) }
    private val cameraGuard: SeyruCameraGuard get() = camera.value

    private var linkKeys: ByteArray? = null
    private var linkGeneration = -1.0

    @ReactMethod
    fun webCompanion(op: String, payload: String, generation: Double, promise: Promise) {
        if (op == "clear") {
            linkKeys?.fill(0)
            linkKeys = null
            promise.resolve("")
            return
        }
        if (requireUnlockedMasterKey(generation, promise) == null) return
        try {
            require(fsm.snapshot().mode == ProtectionMode.STANDARD && payload.length <= 16384)
            val enc = Base64.getEncoder()
            if (op == "begin") {
                val room = payload.substringBefore('.')
                require(room.matches(Regex("[0-9a-f]{32}")))
                val raw = Base64.getUrlDecoder().decode(payload.substringAfter('.'))
                require(raw.size == 65 && raw[0].toInt() == 4)
                val gen = java.security.KeyPairGenerator.getInstance("EC")
                gen.initialize(java.security.spec.ECGenParameterSpec("secp256r1"))
                val pair = gen.generateKeyPair()
                val pub = pair.public as java.security.interfaces.ECPublicKey
                val point = java.security.spec.ECPoint(java.math.BigInteger(1, raw.copyOfRange(1,33)),java.math.BigInteger(1,raw.copyOfRange(33,65)))
                val peer = java.security.KeyFactory.getInstance("EC").generatePublic(java.security.spec.ECPublicKeySpec(point,pub.params))
                val kex = javax.crypto.KeyAgreement.getInstance("ECDH")
                kex.init(pair.private)
                kex.doPhase(peer,true)
                val mac = javax.crypto.Mac.getInstance("HmacSHA256")
                mac.init(javax.crypto.spec.SecretKeySpec(room.toByteArray(),"HmacSHA256"))
                val prk = mac.doFinal(kex.generateSecret())
                mac.init(javax.crypto.spec.SecretKeySpec(prk,"HmacSHA256"))
                var previous = byteArrayOf()
                val result = ByteArray(96)
                for (i in 1..3) {
                    previous = mac.doFinal(previous + "seyru-companion-v1".toByteArray() + i.toByte())
                    previous.copyInto(result,(i-1)*32)
                }
                linkKeys?.fill(0)
                linkKeys = result
                linkGeneration = generation
                val code = result.copyOfRange(64,68).joinToString("") { "%02X".format(it.toInt() and 255) }
                val der = pub.encoded
                promise.resolve(enc.encodeToString(der.copyOfRange(der.size-65,der.size)) + "." + code)
                return
            }
            val keys = requireNotNull(linkKeys)
            require(generation == linkGeneration)
            val aes = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
            if (op == "seal") {
                aes.init(javax.crypto.Cipher.ENCRYPT_MODE,javax.crypto.spec.SecretKeySpec(keys,0,32,"AES"))
                require(aes.iv.size == 12)
                promise.resolve(enc.encodeToString(aes.iv + aes.doFinal(payload.toByteArray())))
            } else {
                require(op == "open")
                val packet = Base64.getDecoder().decode(payload)
                require(packet.size >= 28)
                aes.init(javax.crypto.Cipher.DECRYPT_MODE,javax.crypto.spec.SecretKeySpec(keys,32,32,"AES"),javax.crypto.spec.GCMParameterSpec(128,packet,0,12))
                promise.resolve(String(aes.doFinal(packet,12,packet.size-12), Charsets.UTF_8))
            }
        } catch (_: Exception) {
            promise.reject("LINK_FAILED","Browser link unavailable")
        }
    }

    @ReactMethod
    fun confirmGuardFrame(generation: Double, state: String, promise: Promise) {
        handler.post {
            val activity = currentActivity as? MainActivity
            val current = fsm.snapshot()
            val ready = activity?.hasWindowFocus() == true && current.sessionGeneration.toDouble() == generation && current.state.name == state
            if (ready) activity?.setPrivacyCoverVisible(false)
            promise.resolve(ready)
        }
    }

    @ReactMethod
    fun requestMediaPermission(kind: String, promise: Promise) {
        val permission = when (kind) {
            "camera" -> android.Manifest.permission.CAMERA
            "microphone" -> android.Manifest.permission.RECORD_AUDIO
            "notifications" -> if (android.os.Build.VERSION.SDK_INT >= 33) android.Manifest.permission.POST_NOTIFICATIONS else return promise.resolve(true)
            else -> return promise.reject("INVALID_PERMISSION", "Unsupported permission")
        }
        handler.post {
            val activity = currentActivity as? MainActivity
            if (activity == null || activity.isFinishing || activity.isDestroyed) {
                promise.reject("NO_ACTIVITY", "Reopen Seyru to request access")
            } else if (activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
                promise.resolve(true)
            } else {
                try {
                    val code = when (kind) { "camera" -> 8121; "microphone" -> 8122; else -> 8123 }
                    activity.requestPermissions(arrayOf(permission), code, object : com.facebook.react.modules.core.PermissionListener {
                        override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray): Boolean {
                            if (requestCode != code) return false
                            promise.resolve(activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED)
                            return true
                        }
                    })
                } catch (e: Exception) {
                    promise.reject("PERMISSION_FAILED", "Unable to show permission prompt", e)
                }
            }
        }
    }

    private val watchdogRunnable = object : Runnable {
        override fun run() {
            fsm.tickWatchdog()
            handler.postDelayed(this, 100L)
        }
    }

    init {
        handler.postDelayed(watchdogRunnable, 100L)
    }

    private fun emitGuardSnapshot(snap: GuardSnapshot) {
        if (snap.state == GuardState.VISIBLE) profile.edit().putString("mode", snap.mode.name).apply()
        if (!reactContext.hasActiveReactInstance()) return
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("SeyruGuardStateChanged", snapshotToWritableMap(snap))
    }

    private fun snapshotToWritableMap(snap: GuardSnapshot): WritableMap {
        return Arguments.createMap().apply {
            putString("state", snap.state.name)
            putString("mode", snap.mode.name.lowercase())
            putDouble("sessionGeneration", snap.sessionGeneration.toDouble())
            putString("lastReason", snap.lastReason.name.lowercase())
            putDouble("lastFrameAgeMs", snap.lastFrameAgeMs.toDouble())
            putDouble("maximumRemainingMs", snap.maximumRemainingMs.toDouble())
        }
    }

    private fun requireUnlockedMasterKey(generation: Double, promise: Promise): ByteArray? {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session is locked or stale")
            return null
        }
        val key = transientMasterKey
        if (key == null) {
            promise.reject("KEY_UNAVAILABLE", "Master wrapping key is not unwrapped")
            return null
        }
        return key
    }

    @ReactMethod
    fun getCapabilities(promise: Promise) {
        val bio = keystore.checkCapabilities()
        val hasFrontCam = reactContext.packageManager
            .hasSystemFeature(PackageManager.FEATURE_CAMERA_FRONT)
        val hasCamPerm = reactContext.checkSelfPermission(android.Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        val hasMicPerm = reactContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        val map = Arguments.createMap().apply {
            putBoolean("biometricAvailable", bio.available)
            putBoolean("biometricEnrolled", bio.enrolled)
            putBoolean("biometricStrong", bio.strong)
            putBoolean("frontCameraAvailable", hasFrontCam)
            putBoolean("cameraPermissionGranted", hasCamPerm)
            putBoolean("micPermissionGranted", hasMicPerm)
            putBoolean("notificationPermissionGranted", android.os.Build.VERSION.SDK_INT < 33 || reactContext.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
            putBoolean("captureProtectionSupported", true)
            putBoolean("integrityRiskSignal", false)
            putBoolean("auditedProtocolLinked", try { SeyruCryptoProvider.isAuditedSignalLinked() } catch (_: LinkageError) { false })
        }
        promise.resolve(map)
    }

    @ReactMethod
    fun getGuardSnapshot(promise: Promise) {
        val saved = profile.getString("mode", null)
        if (saved != null && fsm.snapshot().lastReason == GuardLossReason.INITIAL && fsm.snapshot().state == GuardState.LOCKED) {
            fsm.setMode(ProtectionMode.values().firstOrNull { it.name == saved } ?: ProtectionMode.HIGH)
        }
        promise.resolve(snapshotToWritableMap(fsm.snapshot()).apply { putBoolean("profileReady", saved != null) })
    }

    @ReactMethod
    fun initializeIdentity(modeStr: String, acceptedTermsVersion: String, promise: Promise) {
        if (profile.contains("mode")) {
            promise.reject("ALREADY_SET_UP", "Unlock your existing profile")
            return
        }
        val mode = when (modeStr) {
            "standard" -> ProtectionMode.STANDARD
            "maximum" -> ProtectionMode.MAXIMUM
            else -> ProtectionMode.HIGH
        }
        fsm.setMode(mode)
        requestUnlockInternal(forSettingsOnly = false, promise = promise)
    }

    @ReactMethod
    fun requestUnlock(generation: Double, promise: Promise) {
        requestUnlockInternal(forSettingsOnly = false, promise = promise)
    }

    @ReactMethod
    fun requestSettingsUnlock(generation: Double, promise: Promise) {
        val activity = currentActivity as? FragmentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Foreground activity unavailable")
            return
        }
        val gen = fsm.beginBiometricAuth()
        activity.runOnUiThread {
            keystore.authenticateAndUnwrapMasterKey(
                activity = activity,
                title = "Unlock Privacy Settings",
                subtitle = "Authenticate to inspect privacy settings",
                onSuccess = { key ->
                    key.fill(0)
                    val ok = fsm.onBiometricSuccess(gen, nowForSettingsOnly = true)
                    promise.resolve(
                        Arguments.createMap().apply {
                            putBoolean("authorized", ok)
                            putDouble("generation", fsm.snapshot().sessionGeneration.toDouble())
                        },
                    )
                },
                onError = { msg, lockout ->
                    fsm.onBiometricFailure(gen)
                    promise.reject(if (lockout) "BIOMETRIC_LOCKOUT" else "AUTH_FAILED", msg)
                },
            )
        }
    }

    private fun requestUnlockInternal(forSettingsOnly: Boolean, promise: Promise) {
        val activity = currentActivity as? FragmentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Foreground activity unavailable")
            return
        }
        val gen = fsm.beginBiometricAuth()
        activity.runOnUiThread {
            keystore.authenticateAndUnwrapMasterKey(
                activity = activity,
                title = "Unlock Seyru",
                subtitle = "Confirm biometric to access conversations",
                onSuccess = { key ->
                    if (!fsm.onBiometricSuccess(gen, nowForSettingsOnly = forSettingsOnly)) {
                        key.fill(0)
                        promise.reject("STALE_SESSION", "Please unlock again")
                        return@authenticateAndUnwrapMasterKey
                    }
                    transientMasterKey = key
                    val snap = fsm.snapshot()
                    if (snap.state == GuardState.CHECKING && activity is LifecycleOwner) {
                        try {
                            cameraGuard.start(activity, snap.sessionGeneration)
                        } catch (_: Exception) {
                            fsm.onBiometricFailure(gen, GuardLossReason.CAMERA_ERROR)
                            promise.reject("CAMERA_ERROR", "Camera unavailable. Check permissions and retry.")
                            return@authenticateAndUnwrapMasterKey
                        }
                    }
                    promise.resolve(snapshotToWritableMap(snap))
                },
                onError = { msg, lockout ->
                    fsm.onBiometricFailure(gen)
                    promise.reject(if (lockout) "BIOMETRIC_LOCKOUT" else "AUTH_FAILED", msg)
                },
            )
        }
    }

    @ReactMethod
    fun lockNow(reason: String, promise: Promise) {
        val snap = fsm.lock(GuardLossReason.USER_LOCK)
        promise.resolve(snapshotToWritableMap(snap))
    }

    @ReactMethod
    fun setProtectionMode(modeStr: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Must be unlocked to change protection mode")
            return
        }
        val mode = when (modeStr) {
            "standard" -> ProtectionMode.STANDARD
            "maximum" -> ProtectionMode.MAXIMUM
            else -> ProtectionMode.HIGH
        }
        profile.edit().putString("mode", mode.name).apply()
        fsm.setMode(mode)
        promise.resolve(snapshotToWritableMap(fsm.snapshot()))
    }

    @ReactMethod
    fun listContacts(generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.sweepExpired(System.currentTimeMillis())
        val arr = Arguments.createArray()
        for (c in database.listContacts()) {
            arr.pushMap(
                Arguments.createMap().apply {
                    putString("routeId", c.routeId)
                    putString("localAlias", c.localAlias)
                    putBoolean("verified", c.verified)
                    putBoolean("identityChanged", c.identityChanged)
                    putBoolean("blocked", c.blocked)
                    putInt("unreadCount", c.unreadCount)
                    putString("unreadKind", c.unreadKind)
                    putString("strictestMode", c.strictestMode)
                },
            )
        }
        promise.resolve(arr)
    }

    @ReactMethod
    fun createInvite(generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val inviteId = UUID.randomUUID().toString()
        val routeId = UUID.randomUUID().toString().replace("-", "")
        val secretBytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val secretB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(secretBytes)
        val fp = MessageDigest.getInstance("SHA-256").digest(secretBytes)
            .take(8).joinToString("") { "%02X".format(it) }
        val safetyCode = fp.chunked(4).joinToString(" ")
        val expiresAtMs = System.currentTimeMillis() + 5 * 60_000L
        val expiresUtc = DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(expiresAtMs))
        val mode = fsm.snapshot().mode.name.lowercase()

        database.saveInvite(inviteId, routeId, secretB64, fp, safetyCode, mode, expiresAtMs)
        val payload = JSONObject().apply {
            put("v", 1)
            put("inviteId", inviteId)
            put("routeId", routeId)
            put("secret", secretB64)
            put("fp", fp)
            put("mode", mode)
            put("expMs", expiresAtMs)
        }.toString()

        promise.resolve(
            Arguments.createMap().apply {
                putString("inviteId", inviteId)
                putString("qrPayload", payload)
                putString("expiresAtUtc", expiresUtc)
            },
        )
    }

    @ReactMethod
    fun cancelInvite(inviteId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.deleteInvite(inviteId)
        promise.resolve(null)
    }

    @ReactMethod
    fun inspectInvite(qrPayload: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        try {
            val obj = JSONObject(qrPayload)
            val inviteId = obj.getString("inviteId")
            val routeId = obj.getString("routeId")
            val fp = obj.getString("fp")
            val expMs = obj.getLong("expMs")
            if (System.currentTimeMillis() >= expMs) {
                promise.reject("EXPIRED_INVITE", "Invitation expired")
                return
            }
            val mode = obj.optString("mode", "high")
            val safetyCode = fp.chunked(4).joinToString(" ")
            database.saveInvite(inviteId, routeId, obj.getString("secret"), fp, safetyCode, mode, expMs)
            promise.resolve(
                Arguments.createMap().apply {
                    putString("inviteId", inviteId)
                    putString("routeId", routeId)
                    putString("safetyCode", safetyCode)
                    putString("peerIdentityFingerprint", fp)
                    putString("expiresAtUtc", DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(expMs)))
                    putString("agreedMode", mode)
                },
            )
        } catch (ex: Exception) {
            promise.reject("EXPIRED_INVITE", ex.message ?: "Invalid invitation payload")
        }
    }

    @ReactMethod
    fun confirmPairing(inviteId: String, localAlias: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val inv = database.getInvite(inviteId)
        if (inv == null) {
            promise.reject("EXPIRED_INVITE", "Invitation not found or expired")
            return
        }
        val routeId = inv["routeId"] as String
        val fp = inv["peerFp"] as String
        val mode = inv["agreedMode"] as String
        database.upsertContact(routeId, localAlias.trim(), fp, mode, System.currentTimeMillis())
        database.deleteInvite(inviteId)
        promise.resolve(
            Arguments.createMap().apply {
                putString("routeId", routeId)
                putString("localAlias", localAlias.trim())
                putBoolean("verified", true)
                putBoolean("identityChanged", false)
                putBoolean("blocked", false)
                putInt("unreadCount", 0)
                putString("unreadKind", "none")
                putString("strictestMode", mode)
            },
        )
    }

    @ReactMethod
    fun renameContact(routeId: String, localAlias: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.renameContact(routeId, localAlias.trim())
        promise.resolve(null)
    }

    @ReactMethod
    fun blockContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.setBlocked(routeId, true)
        promise.resolve(null)
    }

    @ReactMethod
    fun unblockContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.setBlocked(routeId, false)
        promise.resolve(null)
    }

    @ReactMethod
    fun removeContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.removeContact(routeId)
        promise.resolve(null)
    }

    @ReactMethod
    fun clearConversation(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.clearAllForRoute(routeId)
        promise.resolve(null)
    }

    private fun isMaximumRoute(routeId: String): Boolean {
        if (fsm.snapshot().mode == ProtectionMode.MAXIMUM) return true
        return database.listContacts().any { it.routeId == routeId && it.strictestMode == "maximum" }
    }

    @ReactMethod
    fun openConversation(routeId: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        activeLiveRoutes.add(routeId)
        val arr = Arguments.createArray()
        if (isMaximumRoute(routeId)) {
            val list = volatileMaxMessages[routeId].orEmpty()
            for ((row, label) in list) {
                arr.pushMap(messageRowToMap(row, label))
            }
            promise.resolve(arr)
            return
        }
        val now = System.currentTimeMillis()
        database.sweepExpired(now)
        val rows = database.listMessagesForRoute(routeId, now)
        for (row in rows) {
            val label = if (row.kind == "text") {
                String(database.unsealBytes(key, row.sealedPayload, row.payloadIv), Charsets.UTF_8)
            } else {
                null
            }
            arr.pushMap(messageRowToMap(row, label))
        }
        promise.resolve(arr)
    }

    @ReactMethod
    fun closeConversation(routeId: String, promise: Promise) {
        activeLiveRoutes.remove(routeId)
        volatileMaxMessages.remove(routeId)
        database.clearReadIncomingForRoute(routeId)
        promise.resolve(null)
    }

    @ReactMethod
    fun sendEncryptedText(routeId: String, draftText: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val now = System.currentTimeMillis()
        val exp = now + if (isMaximumRoute(routeId)) 60_000L else 24 * 60 * 60_000L
        val handle = UUID.randomUUID().toString()
        if (isMaximumRoute(routeId)) {
            val row = MessageRow(
                messageHandle = handle,
                routeId = routeId,
                direction = "out",
                kind = "text",
                status = "queued",
                sealedPayload = ByteArray(0),
                payloadIv = ByteArray(0),
                viewOnceSeconds = 0,
                consumed = false,
                createdAtMs = now,
                expiresAtMs = exp,
            )
            volatileMaxMessages.getOrPut(routeId) { mutableListOf() }.add(row to draftText)
            promise.resolve(messageRowToMap(row, draftText))
            return
        }
        val (sealed, iv) = database.sealBytes(key, draftText.toByteArray(Charsets.UTF_8))
        val row = MessageRow(
            messageHandle = handle,
            routeId = routeId,
            direction = "out",
            kind = "text",
            status = "queued",
            sealedPayload = sealed,
            payloadIv = iv,
            viewOnceSeconds = 0,
            consumed = false,
            createdAtMs = now,
            expiresAtMs = exp,
        )
        database.insertMessage(row)
        promise.resolve(messageRowToMap(row, draftText))
    }

    @ReactMethod
    fun buildLocalPreKeyBundle(routeId: String, writeCapability: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        try {
            promise.resolve(signalEngine.exportPreKeyBundleJson(key, routeId, writeCapability))
        } catch (e: Exception) {
            promise.reject("SIGNAL_BUNDLE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun establishPeerSignalSession(
        routeId: String,
        readCapability: String,
        writeCapability: String,
        peerWriteRouteId: String,
        peerWriteCapability: String,
        bundleJson: String,
        mode: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        try {
            val (safetyCode, verified) = signalEngine.establishPeerSession(
                masterKey32 = key,
                localRouteId = routeId,
                peerWriteRouteId = peerWriteRouteId,
                peerWriteCapability = peerWriteCapability,
                bundleJson = bundleJson,
                mode = mode,
                readCapability = readCapability,
                localWriteCapability = writeCapability,
            )
            promise.resolve(
                Arguments.createMap().apply {
                    putString("safetyCode", safetyCode)
                    putBoolean("verified", verified)
                },
            )
        } catch (e: Exception) {
            promise.reject("SIGNAL_SESSION_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun prepareOutgoingSignalEnvelope(
        routeId: String,
        kind: String,
        bodyText: String,
        deliveryId: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val liveOnly = isMaximumRoute(routeId)
        if (liveOnly && kind != "text" && kind != "receipt") {
            promise.reject("UNSUPPORTED_LIVE_MEDIA", "Maximum mode allows ephemeral text only")
            return
        }
        try {
            val wire = signalEngine.encryptOutgoing(key, routeId, kind, bodyText, deliveryId)
            val handle = UUID.randomUUID().toString()
            val now = System.currentTimeMillis()
            if (kind == "text") {
                val exp = now + if (liveOnly) 60_000L else 24 * 60 * 60_000L
                if (liveOnly) {
                    val row = MessageRow(
                        messageHandle = handle,
                        routeId = routeId,
                        direction = "out",
                        kind = "text",
                        status = "queued",
                        sealedPayload = ByteArray(0),
                        payloadIv = ByteArray(0),
                        viewOnceSeconds = 0,
                        consumed = false,
                        createdAtMs = now,
                        expiresAtMs = exp,
                    )
                    volatileMaxMessages.getOrPut(routeId) { mutableListOf() }.add(row to bodyText)
                    deliveryToHandleMap[deliveryId] = handle to true
                } else {
                    val (sealed, iv) = database.sealBytes(key, bodyText.toByteArray(Charsets.UTF_8))
                    val row = MessageRow(
                        messageHandle = handle,
                        routeId = routeId,
                        direction = "out",
                        kind = "text",
                        status = "queued",
                        sealedPayload = sealed,
                        payloadIv = iv,
                        viewOnceSeconds = 0,
                        consumed = false,
                        createdAtMs = now,
                        expiresAtMs = exp,
                    )
                    database.insertMessage(row)
                    deliveryToHandleMap[deliveryId] = handle to false
                }
            }
            promise.resolve(
                Arguments.createMap().apply {
                    putString("routeId", wire.routeId)
                    putString("peerRouteId", wire.peerRouteId)
                    putString("writeCapability", wire.writeCapability)
                    putString("envelopeBase64", wire.envelopeBase64)
                    putInt("ciphertextType", wire.ciphertextType)
                    putBoolean("liveOnly", liveOnly)
                    putString("messageHandle", handle)
                },
            )
        } catch (e: Exception) {
            promise.reject("SIGNAL_ENCRYPT_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun markMessageSent(messageHandle: String, seq: Double, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        for ((_, list) in volatileMaxMessages) {
            for (i in list.indices) {
                if (list[i].first.messageHandle == messageHandle) {
                    val updated = list[i].first.copy(status = "awaiting_ack")
                    list[i] = updated to list[i].second
                    promise.resolve(messageRowToMap(updated, list[i].second))
                    return
                }
            }
        }
        val row = database.getMessage(messageHandle)
        if (row == null) {
            promise.reject("UNKNOWN", "Message handle not found")
            return
        }
        database.updateMessageStatus(messageHandle, "awaiting_ack")
        val updated = row.copy(status = "awaiting_ack")
        val label = if (updated.kind == "text") {
            String(database.unsealBytes(key, updated.sealedPayload, updated.payloadIv), Charsets.UTF_8)
        } else {
            null
        }
        promise.resolve(messageRowToMap(updated, label))
    }

    @ReactMethod
    fun receiveIncomingSignalEnvelope(
        routeId: String,
        seq: Double,
        deliveryId: String,
        payloadBase64: String,
        liveOnly: Boolean,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val isMax = liveOnly || isMaximumRoute(routeId)
        val now = System.currentTimeMillis()
        val replayKey = "$routeId:$deliveryId"
        val isDuplicate = if (isMax) {
            !volatileReplayIds.add(replayKey)
        } else {
            if (database.hasReplayMarker(replayKey, now)) {
                true
            } else {
                database.recordReplayMarker(replayKey, now + 48 * 60 * 60_000L)
                false
            }
        }
        if (isDuplicate) {
            promise.resolve(Arguments.createMap().apply { putBoolean("handled", false) })
            return
        }
        try {
            val dec = signalEngine.decryptIncoming(key, routeId, payloadBase64)
            val res = Arguments.createMap().apply { putBoolean("handled", true) }
            if (dec.kind == "receipt") {
                val targetId = dec.targetDeliveryId ?: dec.bodyText
                val entry = deliveryToHandleMap[targetId]
                if (entry != null) {
                    val (handle, isVol) = entry
                    if (isVol) {
                        volatileMaxMessages[routeId]?.let { list ->
                            for (i in list.indices) {
                                if (list[i].first.messageHandle == handle) {
                                    list[i] = list[i].first.copy(status = "delivered") to list[i].second
                                }
                            }
                        }
                    } else {
                        database.updateMessageStatus(handle, "delivered")
                    }
                }
                promise.resolve(res)
                return
            }

            val handle = UUID.randomUUID().toString()
            val exp = now + if (isMax) 60_000L else 24 * 60 * 60_000L
            val row: MessageRow
            if (isMax) {
                row = MessageRow(
                    messageHandle = handle,
                    routeId = routeId,
                    direction = "in",
                    kind = "text",
                    status = "delivered",
                    sealedPayload = ByteArray(0),
                    payloadIv = ByteArray(0),
                    viewOnceSeconds = 0,
                    consumed = false,
                    createdAtMs = now,
                    expiresAtMs = exp,
                )
                volatileMaxMessages.getOrPut(routeId) { mutableListOf() }.add(row to dec.bodyText)
            } else {
                val (sealed, iv) = database.sealBytes(key, dec.bodyText.toByteArray(Charsets.UTF_8))
                row = MessageRow(
                    messageHandle = handle,
                    routeId = routeId,
                    direction = "in",
                    kind = "text",
                    status = "delivered",
                    sealedPayload = sealed,
                    payloadIv = iv,
                    viewOnceSeconds = 0,
                    consumed = false,
                    createdAtMs = now,
                    expiresAtMs = exp,
                )
                database.insertMessage(row)
            }
            val caps = signalEngine.loadRouteCaps(key, routeId)
            res.putMap("message", messageRowToMap(row, dec.bodyText))
            res.putString("receiptForDeliveryId", deliveryId)
            if (caps != null) {
                if (caps.peerWriteRouteId.isNotBlank()) res.putString("peerWriteRouteId", caps.peerWriteRouteId)
                if (caps.peerWriteCapability.isNotBlank()) res.putString("peerWriteCapability", caps.peerWriteCapability)
            }
            promise.resolve(res)
        } catch (e: Exception) {
            promise.reject("SIGNAL_DECRYPT_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getMuxSubscriptions(generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val capsList = signalEngine.listAllRouteCaps(key)
        val arr = Arguments.createArray()
        for (c in capsList) {
            if (c.readCapability.isBlank()) continue
            val isMax = c.mode == "maximum" || fsm.snapshot().mode == ProtectionMode.MAXIMUM
            val liveActive = !isMax || activeLiveRoutes.contains(c.routeId)
            if (isMax && !liveActive) continue
            arr.pushMap(
                Arguments.createMap().apply {
                    putString("routeId", c.routeId)
                    putString("readCapability", c.readCapability)
                    putDouble("afterSeq", c.afterSeq.toDouble())
                    putBoolean("liveActive", liveActive)
                },
            )
        }
        promise.resolve(arr)
    }

    @ReactMethod
    fun updateRouteCursor(routeId: String, afterSeq: Double, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val caps = signalEngine.loadRouteCaps(key, routeId)
        if (caps != null && afterSeq.toLong() > caps.afterSeq) {
            signalEngine.saveRouteCaps(key, caps.copy(afterSeq = afterSeq.toLong()))
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun retryEncryptedMessage(messageHandle: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val row = database.getMessage(messageHandle)
        if (row == null) {
            promise.reject("UNKNOWN", "Message expired or removed")
            return
        }
        val label = if (row.kind == "text") {
            String(database.unsealBytes(key, row.sealedPayload, row.payloadIv), Charsets.UTF_8)
        } else {
            null
        }
        promise.resolve(messageRowToMap(row.copy(status = "queued"), label))
    }

    @ReactMethod
    fun captureAndSendMedia(
        routeId: String,
        kind: String,
        ttlSeconds: Int,
        caption: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val normalizedKind = if (kind == "picker") "photo" else kind
        val now = System.currentTimeMillis()
        val exp = now + 24 * 60 * 60_000L
        val handle = UUID.randomUUID().toString()
        val (sealed, iv) = database.sealBytes(key, caption.toByteArray(Charsets.UTF_8))
        val row = MessageRow(
            messageHandle = handle,
            routeId = routeId,
            direction = "out",
            kind = normalizedKind,
            status = "queued",
            sealedPayload = sealed,
            payloadIv = iv,
            viewOnceSeconds = ttlSeconds.coerceIn(5, 60),
            consumed = false,
            createdAtMs = now,
            expiresAtMs = exp,
        )
        database.insertMessage(row)
        promise.resolve(messageRowToMap(row, caption))
    }

    @ReactMethod
    fun startVoiceRecording(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val recHandle = UUID.randomUUID().toString()
        activeRecordings[recHandle] = routeId
        promise.resolve(Arguments.createMap().apply { putString("recordingHandle", recHandle) })
    }

    @ReactMethod
    fun stopAndSendVoiceRecording(
        recordingHandle: String,
        caption: String,
        generation: Double,
        promise: Promise,
    ) {
        val routeId = activeRecordings.remove(recordingHandle)
        if (routeId == null) {
            promise.reject("UNKNOWN", "No active recording")
            return
        }
        captureAndSendMedia(routeId, "voice", 60, caption, generation, promise)
    }

    @ReactMethod
    fun cancelMediaUpload(uploadHandle: String, promise: Promise) {
        promise.resolve(null)
    }

    @ReactMethod
    fun openViewOnceMedia(messageHandle: String, generation: Double, promise: Promise) {
        if (requireUnlockedMasterKey(generation, promise) == null) return
        val row = database.getMessage(messageHandle)
        if (row == null || !database.markViewOnceConsumedBeforeRender(messageHandle)) {
            promise.reject("UNKNOWN", "Media already opened or expired")
            return
        }
        val mediaHandle = UUID.randomUUID().toString()
        val transientCek = ByteArray(32).also { SecureRandom().nextBytes(it) }
        activeMediaViews[mediaHandle] = transientCek
        promise.resolve(
            Arguments.createMap().apply {
                putString("mediaHandle", mediaHandle)
                putInt("ttlSeconds", if (row.viewOnceSeconds > 0) row.viewOnceSeconds else 5)
            },
        )
    }

    @ReactMethod
    fun closeViewOnceMedia(mediaHandle: String, promise: Promise) {
        activeMediaViews.remove(mediaHandle)?.fill(0)
        promise.resolve(null)
    }

    @ReactMethod
    fun submitSafetyReport(
        routeId: String,
        reason: String,
        selectedMessageHandle: String?,
        generation: Double,
        promise: Promise,
    ) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val reportId = UUID.randomUUID().toString()
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$reportId:$routeId:$reason".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        promise.resolve(
            Arguments.createMap().apply {
                putString("reportId", reportId)
                putString("statusCapabilityDigest", digest)
            },
        )
    }

    @ReactMethod
    fun startCall(routeId: String, video: Boolean, relayOnly: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val enforceRelay = fsm.snapshot().mode == ProtectionMode.MAXIMUM || relayOnly
        val callHandle = UUID.randomUUID().toString()
        val map = Arguments.createMap().apply {
            putString("callHandle", callHandle)
            putString("routeId", routeId)
            putBoolean("isVideo", video)
            putBoolean("relayOnly", enforceRelay)
            putString("state", "outgoing")
            putBoolean("muted", false)
            putBoolean("cameraEnabled", video)
            putBoolean("speakerEnabled", false)
            putString("audioRouteLabel", "Earpiece")
            putInt("durationSeconds", 0)
            putInt("heldCountdownSeconds", 15)
        }
        activeCalls[callHandle] = map
        promise.resolve(Arguments.createMap().apply { merge(map) })
    }

    @ReactMethod
    fun acceptCall(callHandle: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putString("state", "active")
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun declineCall(callHandle: String, promise: Promise) {
        activeCalls.remove(callHandle)
        promise.resolve(null)
    }

    @ReactMethod
    fun setCallMuted(callHandle: String, muted: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("muted", muted)
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun setCallVideoEnabled(callHandle: String, enabled: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("cameraEnabled", enabled)
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun flipCallCamera(callHandle: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        if (fsm.snapshot().mode == ProtectionMode.MAXIMUM) {
            promise.reject("CAMERA_CONTENTION", "Rear camera flip disabled in Maximum mode")
            return
        }
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun toggleSpeaker(callHandle: String, speaker: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("speakerEnabled", speaker)
        call.putString("audioRouteLabel", if (speaker) "Speaker" else "Earpiece")
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun endCall(callHandle: String, promise: Promise) {
        activeCalls.remove(callHandle)
        promise.resolve(null)
    }

    @ReactMethod
    fun eraseIdentity(timeoutMs: Double, promise: Promise) {
        fsm.lock(GuardLossReason.USER_LOCK)
        database.wipeAll()
        keystore.wipeKeys()
        profile.edit().clear().apply()
        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("erased", true)
                putInt("pendingRevocations", 0)
            },
        )
    }

    private fun messageRowToMap(row: MessageRow, ephemeralLabel: String?): WritableMap {
        return Arguments.createMap().apply {
            putString("messageHandle", row.messageHandle)
            putString("routeId", row.routeId)
            putString("direction", row.direction)
            putString("kind", row.kind)
            putString("status", row.status)
            putString("createdAtUtc", DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(row.createdAtMs)))
            putString("expiresAtUtc", DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(row.expiresAtMs)))
            if (row.viewOnceSeconds > 0) {
                putInt("viewOnceSeconds", row.viewOnceSeconds)
            }
            putBoolean("consumed", row.consumed)
            if (ephemeralLabel != null) {
                putString("ephemeralViewLabel", ephemeralLabel)
            }
        }
    }
}
