package app.seyru.mobile.security

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Cross-platform E2EE helper (wire-identical to WebCrypto P-256 and Apple CryptoKit).
 * - Public key: standard Base64 of 65-byte uncompressed SEC1 point (0x04 || X(32) || Y(32)).
 * - Shared key: HKDF-SHA256(ikm=ECDH(myPriv, peerPub), salt="seyru-xchat-v1",
 *               info="seyru-xpair-v1|" + min(pubA,pubB) + "|" + max(pubA,pubB), len=32).
 * - Ciphertext: standard Base64 of (iv12 || aesGcmCiphertext || tag16).
 */
object SeyruCrossPair {
    private const val CURVE = "secp256r1"
    private const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    private val rng = SecureRandom()

    data class KeyPairData(val pubB64: String, val privPkcs8B64: String)

    private fun ecSpec(): ECParameterSpec {
        val params = AlgorithmParameters.getInstance("EC")
        params.init(ECGenParameterSpec(CURVE))
        return params.getParameterSpec(ECParameterSpec::class.java)
    }

    private fun toFixed32(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        return when {
            raw.size == 32 -> raw
            raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
            else -> ByteArray(32 - raw.size) + raw
        }
    }

    fun newPermanentCode(): String {
        val chars = CharArray(10) { ALPHABET[rng.nextInt(ALPHABET.length)] }
        return "SRY-${String(chars, 0, 5)}-${String(chars, 5, 5)}"
    }

    fun normalizeCodeCore(input: String): String {
        val s = input.trim().uppercase()
            .replace('O', '0')
            .replace('I', '1')
            .replace('L', '1')
            .replace(Regex("[^0-9A-Z]"), "")
        val core = if (s.startsWith("SRY") && s.length == 13) s.substring(3) else s
        require(core.length == 10 && core.all { it in ALPHABET }) { "Invalid Seyru ID" }
        return core
    }

    fun formatCode(core: String): String = "SRY-${core.substring(0, 5)}-${core.substring(5, 10)}"

    fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)
    fun sha256Hex(text: String): String = sha256(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    fun handleCodeDigestHex(core: String): String = sha256Hex("seyru-handle-v1|$core")
    fun handleKey32(core: String): ByteArray = sha256("seyru-handle-key-v1|$core".toByteArray(Charsets.UTF_8))

    fun generateKeyPair(): KeyPairData {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec(CURVE), rng)
        val kp = kpg.generateKeyPair()
        val pub = kp.public as ECPublicKey
        val sec1 = ByteArray(65)
        sec1[0] = 0x04
        toFixed32(pub.w.affineX).copyInto(sec1, 1)
        toFixed32(pub.w.affineY).copyInto(sec1, 33)
        return KeyPairData(
            pubB64 = Base64.getEncoder().encodeToString(sec1),
            privPkcs8B64 = Base64.getEncoder().encodeToString(kp.private.encoded),
        )
    }

    private fun loadPrivate(privPkcs8B64: String): PrivateKey =
        KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(privPkcs8B64)))

    private fun loadPublic(pubB64: String): PublicKey {
        val sec1 = Base64.getDecoder().decode(pubB64)
        require(sec1.size == 65 && sec1[0] == 0x04.toByte()) { "Invalid P-256 public key" }
        val x = BigInteger(1, sec1.copyOfRange(1, 33))
        val y = BigInteger(1, sec1.copyOfRange(33, 65))
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), ecSpec()))
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray): ByteArray {
        val prk = hmacSha256(salt, ikm)
        return hmacSha256(prk, info + byteArrayOf(1))
    }

    fun deriveSharedKey32(privPkcs8B64: String, myPubB64: String, peerPubB64: String): ByteArray {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(loadPrivate(privPkcs8B64))
        ka.doPhase(loadPublic(peerPubB64), true)
        val secret = ka.generateSecret()
        val (p1, p2) = if (myPubB64 <= peerPubB64) myPubB64 to peerPubB64 else peerPubB64 to myPubB64
        return hkdfSha256(
            ikm = secret,
            salt = "seyru-xchat-v1".toByteArray(Charsets.UTF_8),
            info = "seyru-xpair-v1|$p1|$p2".toByteArray(Charsets.UTF_8),
        )
    }

    fun sealBase64(key32: ByteArray, plaintextUtf8: String): String {
        val iv = ByteArray(12).also { rng.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key32, "AES"), GCMParameterSpec(128, iv))
        val ct = cipher.doFinal(plaintextUtf8.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv + ct)
    }

    fun openBase64(key32: ByteArray, combinedB64: String): String {
        val raw = Base64.getDecoder().decode(combinedB64)
        require(raw.size > 28) { "Ciphertext too short" }
        val iv = raw.copyOfRange(0, 12)
        val ct = raw.copyOfRange(12, raw.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key32, "AES"), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ct), Charsets.UTF_8)
    }

    fun randomOwnerSecret(): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also { rng.nextBytes(it) })
}
