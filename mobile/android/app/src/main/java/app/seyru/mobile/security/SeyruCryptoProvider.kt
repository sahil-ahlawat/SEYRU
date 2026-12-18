package app.seyru.mobile.security

import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Cryptographic provider boundary (S01 / ADR-0002).
 * Verifies audited org.signal.libsignal linkage before allowing message transport in release builds,
 * and handles authenticated streaming media chunk encryption with chunk-index + fileId AAD.
 */
object SeyruCryptoProvider {
    fun isAuditedSignalLinked(): Boolean {
        return try {
            Class.forName("org.signal.libsignal.protocol.SessionCipher")
            true
        } catch (_: ClassNotFoundException) {
            false
        }
    }

    fun encryptMediaChunk(
        cek: ByteArray,
        baseNonce12: ByteArray,
        fileId: ByteArray,
        chunkIndex: Int,
        isFinal: Boolean,
        plaintext: ByteArray,
    ): ByteArray {
        require(cek.size == 32) { "CEK must be 256-bit" }
        require(baseNonce12.size == 12) { "Nonce must be 96-bit" }

        val chunkNonce = deriveChunkNonce(baseNonce12, chunkIndex)
        val aad = buildChunkAad(fileId, chunkIndex, isFinal)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.ENCRYPT_MODE,
            SecretKeySpec(cek, "AES"),
            GCMParameterSpec(128, chunkNonce),
        )
        cipher.updateAAD(aad)
        return cipher.doFinal(plaintext)
    }

    fun decryptMediaChunk(
        cek: ByteArray,
        baseNonce12: ByteArray,
        fileId: ByteArray,
        chunkIndex: Int,
        isFinal: Boolean,
        ciphertext: ByteArray,
    ): ByteArray {
        require(cek.size == 32) { "CEK must be 256-bit" }
        require(baseNonce12.size == 12) { "Nonce must be 96-bit" }

        val chunkNonce = deriveChunkNonce(baseNonce12, chunkIndex)
        val aad = buildChunkAad(fileId, chunkIndex, isFinal)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            SecretKeySpec(cek, "AES"),
            GCMParameterSpec(128, chunkNonce),
        )
        cipher.updateAAD(aad)
        return cipher.doFinal(ciphertext)
    }

    private fun deriveChunkNonce(baseNonce12: ByteArray, chunkIndex: Int): ByteArray {
        val out = baseNonce12.copyOf()
        out[8] = (out[8].toInt() xor ((chunkIndex ushr 24) and 0xFF)).toByte()
        out[9] = (out[9].toInt() xor ((chunkIndex ushr 16) and 0xFF)).toByte()
        out[10] = (out[10].toInt() xor ((chunkIndex ushr 8) and 0xFF)).toByte()
        out[11] = (out[11].toInt() xor (chunkIndex and 0xFF)).toByte()
        return out
    }

    private fun buildChunkAad(fileId: ByteArray, chunkIndex: Int, isFinal: Boolean): ByteArray {
        val out = ByteArray(fileId.size + 5)
        System.arraycopy(fileId, 0, out, 0, fileId.size)
        val offset = fileId.size
        out[offset] = ((chunkIndex ushr 24) and 0xFF).toByte()
        out[offset + 1] = ((chunkIndex ushr 16) and 0xFF).toByte()
        out[offset + 2] = ((chunkIndex ushr 8) and 0xFF).toByte()
        out[offset + 3] = (chunkIndex and 0xFF).toByte()
        out[offset + 4] = if (isFinal) 1 else 0
        return out
    }
}
