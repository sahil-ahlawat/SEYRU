package app.seyru.mobile.bridge

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.fragment.app.FragmentActivity
import app.seyru.mobile.MainActivity
import app.seyru.mobile.security.*
import app.seyru.mobile.storage.SeyruDatabase
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.UUID

class SeyruSecurityModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "SeyruSecurityModule"

    private val keystore = SeyruKeystoreManager(reactContext)
    private val database = SeyruDatabase(reactContext)
    private var transientMasterKey: ByteArray? = null
    private val handler = Handler(Looper.getMainLooper())

    val fsm = SeyruViewerGuardFSM(
        clockMs = { SystemClock.elapsedRealtime() },
        onStateChanged = { snap -> emitGuardSnapshot(snap) },
        onPurgeSensitiveState = {
            transientMasterKey?.fill(0)
            transientMasterKey = null
            (currentActivity as? MainActivity)?.setPrivacyCoverVisible(true)
        },
    )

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

    @ReactMethod
    fun getCapabilities(promise: Promise) {
        val bio = keystore.checkCapabilities()
        val hasFrontCam = reactContext.packageManager
            .hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_FRONT)
        val map = Arguments.createMap().apply {
            putBoolean("biometricAvailable", bio.available)
            putBoolean("biometricEnrolled", bio.enrolled)
            putBoolean("biometricStrong", bio.strong)
            putBoolean("frontCameraAvailable", hasFrontCam)
            putBoolean("cameraPermissionGranted", false)
            putBoolean("micPermissionGranted", false)
            putBoolean("notificationPermissionGranted", false)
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
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("authorized", ok)
                        putDouble("generation", fsm.snapshot().sessionGeneration.toDouble())
                    })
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
                    if (snap.state == GuardState.VISIBLE) {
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
        promise.resolve(Arguments.createArray())
    }

    @ReactMethod
    fun openConversation(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.sweepExpired(System.currentTimeMillis())
        promise.resolve(Arguments.createArray())
    }

    @ReactMethod
    fun closeConversation(routeId: String, promise: Promise) {
        database.clearReadIncomingForRoute(routeId)
        promise.resolve(null)
    }

    @ReactMethod
    fun startCall(routeId: String, video: Boolean, relayOnly: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val enforceRelay = fsm.snapshot().mode == ProtectionMode.MAXIMUM || relayOnly
        val callMap = Arguments.createMap().apply {
            putString("callHandle", UUID.randomUUID().toString())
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
        promise.resolve(callMap)
    }

    @ReactMethod
    fun eraseIdentity(timeoutMs: Double, promise: Promise) {
        fsm.lock(GuardLossReason.USER_LOCK)
        database.wipeAll()
        keystore.wipeKeys()
        promise.resolve(Arguments.createMap().apply {
            putBoolean("erased", true)
            putInt("pendingRevocations", 0)
        })
    }
}
