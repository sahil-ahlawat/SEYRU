package app.seyru.mobile.security

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class BiometricCapabilities(
    val available: Boolean,
    val enrolled: Boolean,
    val strong: Boolean,
    val deviceLockEnrolled: Boolean = enrolled,
    val kind: String = "none",
    val displayName: String = "Device lock",
)

/**
 * Dynamic Android Keystore + BiometricPrompt manager.
 *
 * Delegates authentication modality choice to the operating system so devices decide
 * whether they have biometrics (Class 2/3 face, fingerprint, iris), device screen lock
 * (PIN/pattern/password), or none configured yet. Avoids hard-requiring BIOMETRIC_STRONG
 * or invalidating local keys when users update enrolled biometrics.
 */
class SeyruKeystoreManager(private val context: Context) {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val WRAPPING_KEY_ALIAS_V1 = "app.seyru.mobile.biometric_wrap_v1"
        private const val WRAPPING_KEY_ALIAS_V2 = "app.seyru.mobile.device_wrap_v2"
        private const val PREF_FILE = "seyru_wrapped_key_v1"
        private const val PREF_WRAPPED_CT_V1 = "wrapped_master_ct"
        private const val PREF_WRAPPED_IV_V1 = "wrapped_master_iv"
        private const val PREF_WRAPPED_CT_V2 = "wrapped_master_ct_v2"
        private const val PREF_WRAPPED_IV_V2 = "wrapped_master_iv_v2"
    }

    private fun isDeviceSecure(): Boolean {
        val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        return km?.isDeviceSecure == true
    }

    fun checkCapabilities(): BiometricCapabilities {
        val bm = BiometricManager.from(context)
        val strongStatus = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        val weakStatus = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK)
        val anyBioAvailable =
            (strongStatus != BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE &&
                strongStatus != BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE &&
                strongStatus != BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED) ||
                (weakStatus != BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE &&
                    weakStatus != BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE &&
                    weakStatus != BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED)
        val strongEnrolled = strongStatus == BiometricManager.BIOMETRIC_SUCCESS
        val anyBioEnrolled = strongEnrolled || weakStatus == BiometricManager.BIOMETRIC_SUCCESS
        val secureLock = isDeviceSecure()
        val deviceLockEnrolled = anyBioEnrolled || secureLock

        val kind = when {
            anyBioEnrolled -> "biometric"
            secureLock -> "device_credential"
            else -> "none"
        }
        val displayName = when (kind) {
            "biometric" -> "Device biometrics"
            "device_credential" -> "Screen lock"
            else -> "None set"
        }
        return BiometricCapabilities(
            available = anyBioAvailable,
            enrolled = anyBioEnrolled,
            strong = strongEnrolled,
            deviceLockEnrolled = deviceLockEnrolled,
            kind = kind,
            displayName = displayName,
        )
    }

    private fun ensureDynamicWrappingKeyExists(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (ks.containsAlias(WRAPPING_KEY_ALIAS_V2)) {
            return ks.getKey(WRAPPING_KEY_ALIAS_V2, null) as SecretKey
        }
        val builder = KeyGenParameterSpec.Builder(
            WRAPPING_KEY_ALIAS_V2,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            // Keep local encryption hardware-backed when supported without breaking users
            // who use face unlock, PIN/pattern/password, or enroll a new biometric later.
            .setUserAuthenticationRequired(false)

        val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        kg.init(builder.build())
        return kg.generateKey()
    }

    private fun loadOrCreateDynamicMasterKey(): ByteArray {
        val secretKey = ensureDynamicWrappingKeyExists()
        val prefs = context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
        val existingCt = prefs.getString(PREF_WRAPPED_CT_V2, null)
        val existingIv = prefs.getString(PREF_WRAPPED_IV_V2, null)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        if (existingCt == null || existingIv == null) {
            cipher.init(Cipher.ENCRYPT_MODE, secretKey)
            val rawMaster = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val wrapped = cipher.doFinal(rawMaster)
            persistV2Master(rawMaster, wrapped, cipher.iv)
            return rawMaster
        }
        val iv = android.util.Base64.decode(existingIv, android.util.Base64.NO_WRAP)
        val ct = android.util.Base64.decode(existingCt, android.util.Base64.NO_WRAP)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, iv))
        return cipher.doFinal(ct)
    }

    private fun persistV2Master(rawMaster: ByteArray, wrapped: ByteArray? = null, iv: ByteArray? = null) {
        val prefs = context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
        val ctBytes: ByteArray
        val ivBytes: ByteArray
        if (wrapped != null && iv != null) {
            ctBytes = wrapped
            ivBytes = iv
        } else {
            val secretKey = ensureDynamicWrappingKeyExists()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, secretKey)
            ctBytes = cipher.doFinal(rawMaster)
            ivBytes = cipher.iv
        }
        prefs.edit()
            .putString(
                PREF_WRAPPED_CT_V2,
                android.util.Base64.encodeToString(ctBytes, android.util.Base64.NO_WRAP),
            )
            .putString(
                PREF_WRAPPED_IV_V2,
                android.util.Base64.encodeToString(ivBytes, android.util.Base64.NO_WRAP),
            )
            .apply()
    }

    private fun hasLegacyV1Key(): Boolean {
        val prefs = context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
        if (prefs.getString(PREF_WRAPPED_CT_V2, null) != null) return false
        val hasPrefs = prefs.getString(PREF_WRAPPED_CT_V1, null) != null &&
            prefs.getString(PREF_WRAPPED_IV_V1, null) != null
        if (!hasPrefs) return false
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        return ks.containsAlias(WRAPPING_KEY_ALIAS_V1)
    }

    @Suppress("DEPRECATION")
    private fun buildDynamicPromptInfo(title: String, subtitle: String): BiometricPrompt.PromptInfo {
        val builder = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle(subtitle)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Let the OS choose any enrolled biometric (fingerprint, face, iris) or screen lock.
            builder.setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.BIOMETRIC_WEAK or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            )
        } else {
            // Pre-API 30 fallback: allow enrolled biometric or device credential without throwing.
            builder.setDeviceCredentialAllowed(true)
        }
        return builder.build()
    }

    fun authenticateAndUnwrapMasterKey(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        onSuccess: (ByteArray) -> Unit,
        onError: (String, Boolean) -> Unit,
    ) {
        val caps = checkCapabilities()

        // Seamlessly migrate existing v1 (BIOMETRIC_STRONG-bound) identities when strong bio works.
        if (hasLegacyV1Key() && caps.strong) {
            authenticateLegacyV1AndMigrate(activity, title, subtitle, onSuccess, onError)
            return
        }

        // If the device has no biometric and no screen lock configured, do not block the user.
        if (!caps.deviceLockEnrolled) {
            try {
                onSuccess(loadOrCreateDynamicMasterKey())
            } catch (ex: Exception) {
                onError(ex.message ?: "Unable to initialize local device key", false)
            }
            return
        }

        try {
            val executor = ContextCompat.getMainExecutor(context)
            val prompt = BiometricPrompt(
                activity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            onSuccess(loadOrCreateDynamicMasterKey())
                        } catch (ex: Exception) {
                            onError(ex.message ?: "Unable to unlock local device key", false)
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        val lockout = errorCode == BiometricPrompt.ERROR_LOCKOUT ||
                            errorCode == BiometricPrompt.ERROR_LOCKOUT_PERMANENT
                        onError(errString.toString(), lockout)
                    }
                },
            )
            prompt.authenticate(buildDynamicPromptInfo(title, subtitle))
        } catch (ex: Exception) {
            onError(ex.message ?: "Device authentication error", false)
        }
    }

    private fun authenticateLegacyV1AndMigrate(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        onSuccess: (ByteArray) -> Unit,
        onError: (String, Boolean) -> Unit,
    ) {
        try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            val secretKey = ks.getKey(WRAPPING_KEY_ALIAS_V1, null) as SecretKey
            val prefs = context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
            val existingCt = prefs.getString(PREF_WRAPPED_CT_V1, null) ?: run {
                onSuccess(loadOrCreateDynamicMasterKey())
                return
            }
            val existingIv = prefs.getString(PREF_WRAPPED_IV_V1, null) ?: run {
                onSuccess(loadOrCreateDynamicMasterKey())
                return
            }
            val iv = android.util.Base64.decode(existingIv, android.util.Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, iv))

            val executor = ContextCompat.getMainExecutor(context)
            val prompt = BiometricPrompt(
                activity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val authedCipher = result.cryptoObject?.cipher ?: run {
                            onError("Missing authenticated CryptoObject.", false)
                            return
                        }
                        val ct = android.util.Base64.decode(existingCt, android.util.Base64.NO_WRAP)
                        val rawMaster = authedCipher.doFinal(ct)
                        // Re-wrap under v2 so future biometric updates never lock the user out.
                        runCatching {
                            persistV2Master(rawMaster)
                            prefs.edit()
                                .remove(PREF_WRAPPED_CT_V1)
                                .remove(PREF_WRAPPED_IV_V1)
                                .apply()
                        }
                        onSuccess(rawMaster)
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        val lockout = errorCode == BiometricPrompt.ERROR_LOCKOUT ||
                            errorCode == BiometricPrompt.ERROR_LOCKOUT_PERMANENT
                        onError(errString.toString(), lockout)
                    }
                },
            )
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle(title)
                .setSubtitle(subtitle)
                .setNegativeButtonText("Cancel")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()
            prompt.authenticate(info, BiometricPrompt.CryptoObject(cipher))
        } catch (_: KeyPermanentlyInvalidatedException) {
            onError("Biometric enrollment changed. Erase your local identity and pair again.", false)
        } catch (ex: Exception) {
            onError(ex.message ?: "Biometric initialization error", false)
        }
    }

    fun wipeKeys() {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        for (alias in listOf(WRAPPING_KEY_ALIAS_V1, WRAPPING_KEY_ALIAS_V2)) {
            if (ks.containsAlias(alias)) {
                ks.deleteEntry(alias)
            }
        }
        context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE).edit().clear().apply()
    }
}
