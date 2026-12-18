package app.seyru.mobile.storage

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import java.security.SecureRandom

/**
 * Local encrypted SQLite WAL storage (S03 / B02).
 * Stores ciphertext payloads wrapped with the biometric-released master key.
 * Enforces atomic unread-to-transient read transition and 24-hour expiry sweep.
 */
class SeyruDatabase(context: Context) : SQLiteOpenHelper(context, "seyru_local.db", null, 1) {
    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.setForeignKeyConstraintsEnabled(true)
        db.rawQuery("PRAGMA busy_timeout=5000;", null).use { }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE contacts (
                route_id TEXT PRIMARY KEY,
                local_alias TEXT NOT NULL,
                peer_identity_fp TEXT NOT NULL,
                verified INTEGER NOT NULL DEFAULT 1,
                identity_changed INTEGER NOT NULL DEFAULT 0,
                blocked INTEGER NOT NULL DEFAULT 0,
                strictest_mode TEXT NOT NULL DEFAULT 'high',
                created_at_ms INTEGER NOT NULL
            );
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE messages (
                message_handle TEXT PRIMARY KEY,
                route_id TEXT NOT NULL REFERENCES contacts(route_id) ON DELETE CASCADE,
                direction TEXT NOT NULL,
                kind TEXT NOT NULL,
                status TEXT NOT NULL,
                sealed_payload BLOB NOT NULL,
                payload_iv BLOB NOT NULL,
                view_once_seconds INTEGER NOT NULL DEFAULT 0,
                consumed INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL
            );
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_messages_route_exp ON messages(route_id, expires_at_ms);")
        db.execSQL(
            """
            CREATE TABLE replay_markers (
                marker TEXT PRIMARY KEY,
                expires_at_ms INTEGER NOT NULL
            );
            """.trimIndent(),
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun sweepExpired(nowMs: Long) {
        writableDatabase.delete("messages", "expires_at_ms <= ?", arrayOf(nowMs.toString()))
        writableDatabase.delete("replay_markers", "expires_at_ms <= ?", arrayOf(nowMs.toString()))
    }

    fun markViewOnceConsumedBeforeRender(messageHandle: String): Boolean {
        val db = writableDatabase
        db.beginTransaction()
        return try {
            val cv = ContentValues().apply { put("consumed", 1) }
            val updated = db.update(
                "messages",
                cv,
                "message_handle = ? AND consumed = 0",
                arrayOf(messageHandle),
            )
            db.setTransactionSuccessful()
            updated == 1
        } finally {
            db.endTransaction()
        }
    }

    fun clearReadIncomingForRoute(routeId: String) {
        writableDatabase.delete(
            "messages",
            "route_id = ? AND direction = 'in' AND kind = 'text'",
            arrayOf(routeId),
        )
    }

    fun sealBytes(masterKey32: ByteArray, plaintext: ByteArray): Pair<ByteArray, ByteArray> {
        val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(masterKey32, "AES"), GCMParameterSpec(128, iv))
        return cipher.doFinal(plaintext) to iv
    }

    fun unsealBytes(masterKey32: ByteArray, ciphertext: ByteArray, iv: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(masterKey32, "AES"), GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertext)
    }

    fun wipeAll() {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("messages", null, null)
            db.delete("contacts", null, null)
            db.delete("replay_markers", null, null)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }
}
