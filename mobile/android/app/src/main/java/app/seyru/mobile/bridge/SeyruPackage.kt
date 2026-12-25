package app.seyru.mobile.bridge

import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.biometric.BiometricManager
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SeyruPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(SeyruSecurityModule(reactContext), SeyruDeviceSettings(reactContext))
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}

/** OS enrollment is separate from runtime permissions. Never infer success from launching Settings. */
class SeyruDeviceSettings(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "SeyruDeviceSettings"

    @ReactMethod
    @Suppress("DEPRECATION")
    fun openEnrollment(securityOnly: Boolean, promise: Promise) {
        reactApplicationContext.runOnUiQueueThread {
            val host = currentActivity
            if (host == null || host.isFinishing || host.isDestroyed) {
                promise.reject("NO_ACTIVITY", "Return to Seyru and try again.")
                return@runOnUiQueueThread
            }
            val choices = mutableListOf<Intent>()
            if (!securityOnly && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                choices.add(Intent(Settings.ACTION_BIOMETRIC_ENROLL).putExtra(
                    Settings.EXTRA_BIOMETRIC_AUTHENTICATORS_ALLOWED,
                    BiometricManager.Authenticators.BIOMETRIC_STRONG or
                        BiometricManager.Authenticators.BIOMETRIC_WEAK or
                        BiometricManager.Authenticators.DEVICE_CREDENTIAL
                ))
            }
            choices.add(Intent(Settings.ACTION_SECURITY_SETTINGS))
            choices.add(Intent(Settings.ACTION_SETTINGS))
            for (intent in choices) {
                try {
                    host.startActivity(intent)
                    promise.resolve(intent.action)
                    return@runOnUiQueueThread
                } catch (_: android.content.ActivityNotFoundException) {
                    // Vendor omitted this activity.
                } catch (_: SecurityException) {
                    // Some vendor settings screens are restricted to system apps.
                } catch (_: IllegalArgumentException) {
                    // Vendor does not support this enrollment request.
                }
            }
            promise.reject("SETTINGS_UNAVAILABLE", "Open phone Settings and go to Security to configure a screen lock or biometric.")
        }
    }
}
