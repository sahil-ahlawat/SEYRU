package app.seyru.mobile.security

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
)

/**
 * Hardware-backed Android Keystore wrapper bound to BIOMETRIC_STRONG.
 * Never accepts boolean-only authentication; releases wrapped master key solely through CryptoObject.
 */
class SeyruKeystoreManager(private val context: Context) {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val WRAPPING_KEY_ALIAS = "app.seyru.mobile.biometric_wrap_v1"
        private const val PREF_FILE = "seyru_wrapped_key_v1"
        private const val PREF_WRAPPED_CIPHERTEXT = "wrapped_master_ct"
        private const val PREF_WRAPPED_IV = "wrapped_master_iv"
    }

    fun checkCapabilities(): BiometricCapabilities {
        val bm = BiometricManager.from(context)
        val strongStatus = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        return BiometricCapabilities(
            available = strongStatus != BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE &&
                strongStatus != BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE,
            enrolled = strongStatus == BiometricManager.BIOMETRIC_SUCCESS,
            strong = strongStatus == BiometricManager.BIOMETRIC_SUCCESS,
        )
    }

    fun ensureWrappingKeyExists() {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (ks.containsAlias(WRAPPING_KEY_ALIAS)) {
            return
        }
        val builder = KeyGenParameterSpec.Builder(
            WRAPPING_KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
        }
        val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        kg.init(builder.build())
        kg.generateKey()
    }

    fun authenticateAndUnwrapMasterKey(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        onSuccess: (ByteArray) -> Unit,
        onError: (String, Boolean) -> Unit,
    ) {
        try {
            ensureWrappingKeyExists()
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            val secretKey = ks.getKey(WRAPPING_KEY_ALIAS, null) as SecretKey
            val prefs = context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
            val existingCt = prefs.getString(PREF_WRAPPED_CIPHERTEXT, null)
            val existingIv = prefs.getString(PREF_WRAPPED_IV, null)

            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            val isEnroll = existingCt == null || existingIv == null
            if (isEnroll) {
                cipher.init(Cipher.ENCRYPT_MODE, secretKey)
            } else {
                val iv = android.util.Base64.decode(existingIv, android.util.Base64.NO_WRAP)
                cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, iv))
            }

            val executor = ContextCompat.getMainExecutor(context)
            val prompt = BiometricPrompt(
                activity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val authedCipher = result.cryptoObject?.cipher
                        if (authedCipher == null) {
                            onError("Missing authenticated CryptoObject.", false)
                            return
                        }
                        if (isEnroll) {
                            val rawMaster = ByteArray(32).also { SecureRandom().nextBytes(it) }
                            val wrapped = authedCipher.doFinal(rawMaster)
                            prefs.edit()
                                .putString(
                                    PREF_WRAPPED_CIPHERTEXT,
                                    android.util.Base64.encodeToString(wrapped, android.util.Base64.NO_WRAP),
                                )
                                .putString(
                                    PREF_WRAPPED_IV,
                                    android.util.Base64.encodeToString(authedCipher.iv, android.util.Base64.NO_WRAP),
                                )
                                .apply()
                            onSuccess(rawMaster)
                        } else {
                            val ct = android.util.Base64.decode(existingCt, android.util.Base64.NO_WRAP)
                            val rawMaster = authedCipher.doFinal(ct)
                            onSuccess(rawMaster)
                        }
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
            onError("Biometric enrollment changed. Identity key invalidated.", false)
        } catch (ex: Exception) {
            onError(ex.message ?: "Biometric initialization error", false)
        }
    }

    fun wipeKeys() {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (ks.containsAlias(WRAPPING_KEY_ALIAS)) {
            ks.deleteEntry(WRAPPING_KEY_ALIAS)
        }
        context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE).edit().clear().apply()
    }
}
