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

    private val keystore = SeyruKeystoreManager(reactContext)
    private val database = SeyruDatabase(reactContext)
    private val handler = Handler(Looper.getMainLooper())
    private val activeCalls = ConcurrentHashMap<String, WritableMap>()
    private val activeRecordings = ConcurrentHashMap<String, String>()
    private val activeMediaViews = ConcurrentHashMap<String, ByteArray>()

    @Volatile
    private var transientMasterKey: ByteArray? = null

    val fsm: SeyruViewerGuardFSM = SeyruViewerGuardFSM(
        clockMs = { SystemClock.elapsedRealtime() },
        onStateChanged = { snap -> emitGuardSnapshot(snap) },
        onPurgeSensitiveState = {
            transientMasterKey?.fill(0)
            transientMasterKey = null
            activeMediaViews.values.forEach { it.fill(0) }
            activeMediaViews.clear()
            cameraGuard.stop()
            (currentActivity as? MainActivity)?.setPrivacyCoverVisible(true)
        },
    )

    private val cameraGuard = SeyruCameraGuard(reactContext, fsm)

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
            putBoolean("notificationPermissionGranted", true)
            putBoolean("captureProtectionSupported", true)
            putBoolean("integrityRiskSignal", false)
            putBoolean("auditedProtocolLinked", SeyruCryptoProvider.isAuditedSignalLinked())
        }
        promise.resolve(map)
    }

    @ReactMethod
    fun getGuardSnapshot(promise: Promise) {
        promise.resolve(snapshotToWritableMap(fsm.snapshot()))
    }

    @ReactMethod
    fun initializeIdentity(modeStr: String, acceptedTermsVersion: String, promise: Promise) {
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
                    transientMasterKey = key
                    fsm.onBiometricSuccess(gen, nowForSettingsOnly = forSettingsOnly)
                    val snap = fsm.snapshot()
                    if (snap.state == GuardState.CHECKING && activity is LifecycleOwner) {
                        cameraGuard.start(activity, snap.sessionGeneration)
                    } else if (snap.state == GuardState.VISIBLE) {
                        (activity as? MainActivity)?.setPrivacyCoverVisible(false)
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

    @ReactMethod
    fun openConversation(routeId: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val now = System.currentTimeMillis()
        database.sweepExpired(now)
        val rows = database.listMessagesForRoute(routeId, now)
        val arr = Arguments.createArray()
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
        val exp = now + 24 * 60 * 60_000L
        val handle = UUID.randomUUID().toString()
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
