package app.seyru.mobile.storage

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class ContactRow(
    val routeId: String,
    val localAlias: String,
    val peerIdentityFp: String,
    val verified: Boolean,
    val identityChanged: Boolean,
    val blocked: Boolean,
    val strictestMode: String,
    val unreadCount: Int,
    val unreadKind: String,
)

data class MessageRow(
    val messageHandle: String,
    val routeId: String,
    val direction: String,
    val kind: String,
    val status: String,
    val sealedPayload: ByteArray,
    val payloadIv: ByteArray,
    val viewOnceSeconds: Int,
    val consumed: Boolean,
    val createdAtMs: Long,
    val expiresAtMs: Long,
)

/**
 * Local encrypted SQLite WAL storage (S03 / B02).
 * Stores ciphertext payloads wrapped with the biometric-released master key.
 * Enforces atomic unread-to-transient read transition and 24-hour expiry sweep.
 */
class SeyruDatabase(context: Context) : SQLiteOpenHelper(context, "seyru_local.db", null, 3) {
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
            CREATE TABLE invites (
                invite_id TEXT PRIMARY KEY,
                route_id TEXT NOT NULL,
                invite_secret TEXT NOT NULL,
                peer_fp TEXT NOT NULL,
                safety_code TEXT NOT NULL,
                agreed_mode TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL
            );
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE replay_markers (
                marker TEXT PRIMARY KEY,
                expires_at_ms INTEGER NOT NULL
            );
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE signal_state (
                state_key TEXT PRIMARY KEY,
                sealed_blob BLOB NOT NULL,
                iv BLOB NOT NULL
            );
            """.trimIndent(),
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS invites (
                    invite_id TEXT PRIMARY KEY,
                    route_id TEXT NOT NULL,
                    invite_secret TEXT NOT NULL,
                    peer_fp TEXT NOT NULL,
                    safety_code TEXT NOT NULL,
                    agreed_mode TEXT NOT NULL,
                    expires_at_ms INTEGER NOT NULL
                );
                """.trimIndent(),
            )
        }
        if (oldVersion < 3) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS signal_state (
                    state_key TEXT PRIMARY KEY,
                    sealed_blob BLOB NOT NULL,
                    iv BLOB NOT NULL
                );
                """.trimIndent(),
            )
        }
    }

    fun sweepExpired(nowMs: Long) {
        writableDatabase.delete("messages", "expires_at_ms <= ?", arrayOf(nowMs.toString()))
        writableDatabase.delete("invites", "expires_at_ms <= ?", arrayOf(nowMs.toString()))
        writableDatabase.delete("replay_markers", "expires_at_ms <= ?", arrayOf(nowMs.toString()))
    }

    fun upsertContact(
        routeId: String,
        localAlias: String,
        peerIdentityFp: String,
        strictestMode: String,
        nowMs: Long,
    ) {
        val cv = ContentValues().apply {
            put("route_id", routeId)
            put("local_alias", localAlias)
            put("peer_identity_fp", peerIdentityFp)
            put("verified", 1)
            put("identity_changed", 0)
            put("blocked", 0)
            put("strictest_mode", strictestMode)
            put("created_at_ms", nowMs)
        }
        writableDatabase.insertWithOnConflict("contacts", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun listContacts(): List<ContactRow> {
        val db = readableDatabase
        val out = mutableListOf<ContactRow>()
        db.rawQuery(
            """
            SELECT c.route_id, c.local_alias, c.peer_identity_fp, c.verified, c.identity_changed, c.blocked, c.strictest_mode,
                   (SELECT COUNT(*) FROM messages m WHERE m.route_id = c.route_id AND m.direction = 'in' AND m.consumed = 0) AS unread_count,
                   COALESCE((SELECT m.kind FROM messages m WHERE m.route_id = c.route_id AND m.direction = 'in' AND m.consumed = 0 ORDER BY m.created_at_ms DESC LIMIT 1), 'none') AS unread_kind
            FROM contacts c
            ORDER BY c.created_at_ms DESC
            """.trimIndent(),
            null,
        ).use { cur ->
            while (cur.moveToNext()) {
                out.add(
                    ContactRow(
                        routeId = cur.getString(0),
                        localAlias = cur.getString(1),
                        peerIdentityFp = cur.getString(2),
                        verified = cur.getInt(3) == 1,
                        identityChanged = cur.getInt(4) == 1,
                        blocked = cur.getInt(5) == 1,
                        strictestMode = cur.getString(6),
                        unreadCount = cur.getInt(7),
                        unreadKind = cur.getString(8),
                    ),
                )
            }
        }
        return out
    }

    fun renameContact(routeId: String, alias: String) {
        val cv = ContentValues().apply { put("local_alias", alias) }
        writableDatabase.update("contacts", cv, "route_id = ?", arrayOf(routeId))
    }

    fun setBlocked(routeId: String, blocked: Boolean) {
        val cv = ContentValues().apply {
            put("blocked", if (blocked) 1 else 0)
            if (!blocked) {
                put("verified", 0)
            }
        }
        writableDatabase.update("contacts", cv, "route_id = ?", arrayOf(routeId))
    }

    fun removeContact(routeId: String) {
        writableDatabase.delete("contacts", "route_id = ?", arrayOf(routeId))
    }

    fun saveInvite(
        inviteId: String,
        routeId: String,
        secret: String,
        peerFp: String,
        safetyCode: String,
        agreedMode: String,
        expiresAtMs: Long,
    ) {
        val cv = ContentValues().apply {
            put("invite_id", inviteId)
            put("route_id", routeId)
            put("invite_secret", secret)
            put("peer_fp", peerFp)
            put("safety_code", safetyCode)
            put("agreed_mode", agreedMode)
            put("expires_at_ms", expiresAtMs)
        }
        writableDatabase.insertWithOnConflict("invites", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getInvite(inviteId: String): Map<String, Any>? {
        readableDatabase.rawQuery(
            "SELECT route_id, invite_secret, peer_fp, safety_code, agreed_mode, expires_at_ms FROM invites WHERE invite_id = ?",
            arrayOf(inviteId),
        ).use { cur ->
            if (!cur.moveToFirst()) return null
            return mapOf(
                "routeId" to cur.getString(0),
                "inviteSecret" to cur.getString(1),
                "peerFp" to cur.getString(2),
                "safetyCode" to cur.getString(3),
                "agreedMode" to cur.getString(4),
                "expiresAtMs" to cur.getLong(5),
            )
        }
    }

    fun deleteInvite(inviteId: String) {
        writableDatabase.delete("invites", "invite_id = ?", arrayOf(inviteId))
    }

    fun insertMessage(row: MessageRow) {
        val cv = ContentValues().apply {
            put("message_handle", row.messageHandle)
            put("route_id", row.routeId)
            put("direction", row.direction)
            put("kind", row.kind)
            put("status", row.status)
            put("sealed_payload", row.sealedPayload)
            put("payload_iv", row.payloadIv)
            put("view_once_seconds", row.viewOnceSeconds)
            put("consumed", if (row.consumed) 1 else 0)
            put("created_at_ms", row.createdAtMs)
            put("expires_at_ms", row.expiresAtMs)
        }
        writableDatabase.insertWithOnConflict("messages", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun listMessagesForRoute(routeId: String, nowMs: Long): List<MessageRow> {
        val out = mutableListOf<MessageRow>()
        readableDatabase.rawQuery(
            """
            SELECT message_handle, route_id, direction, kind, status, sealed_payload, payload_iv, view_once_seconds, consumed, created_at_ms, expires_at_ms
            FROM messages WHERE route_id = ? AND expires_at_ms > ? ORDER BY created_at_ms ASC
            """.trimIndent(),
            arrayOf(routeId, nowMs.toString()),
        ).use { cur ->
            while (cur.moveToNext()) {
                out.add(
                    MessageRow(
                        messageHandle = cur.getString(0),
                        routeId = cur.getString(1),
                        direction = cur.getString(2),
                        kind = cur.getString(3),
                        status = cur.getString(4),
                        sealedPayload = cur.getBlob(5),
                        payloadIv = cur.getBlob(6),
                        viewOnceSeconds = cur.getInt(7),
                        consumed = cur.getInt(8) == 1,
                        createdAtMs = cur.getLong(9),
                        expiresAtMs = cur.getLong(10),
                    ),
                )
            }
        }
        return out
    }

    fun getMessage(messageHandle: String): MessageRow? {
        readableDatabase.rawQuery(
            """
            SELECT message_handle, route_id, direction, kind, status, sealed_payload, payload_iv, view_once_seconds, consumed, created_at_ms, expires_at_ms
            FROM messages WHERE message_handle = ?
            """.trimIndent(),
            arrayOf(messageHandle),
        ).use { cur ->
            if (!cur.moveToFirst()) return null
            return MessageRow(
                messageHandle = cur.getString(0),
                routeId = cur.getString(1),
                direction = cur.getString(2),
                kind = cur.getString(3),
                status = cur.getString(4),
                sealedPayload = cur.getBlob(5),
                payloadIv = cur.getBlob(6),
                viewOnceSeconds = cur.getInt(7),
                consumed = cur.getInt(8) == 1,
                createdAtMs = cur.getLong(9),
                expiresAtMs = cur.getLong(10),
            )
        }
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

    fun clearAllForRoute(routeId: String) {
        writableDatabase.delete("messages", "route_id = ?", arrayOf(routeId))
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

    fun updateMessageStatus(messageHandle: String, newStatus: String) {
        val cv = ContentValues().apply { put("status", newStatus) }
        writableDatabase.update("messages", cv, "message_handle = ?", arrayOf(messageHandle))
    }

    fun hasReplayMarker(marker: String, nowMs: Long): Boolean {
        readableDatabase.rawQuery(
            "SELECT 1 FROM replay_markers WHERE marker = ? AND expires_at_ms > ?",
            arrayOf(marker, nowMs.toString()),
        ).use { cur -> return cur.moveToFirst() }
    }

    fun recordReplayMarker(marker: String, expiresAtMs: Long) {
        val cv = ContentValues().apply {
            put("marker", marker)
            put("expires_at_ms", expiresAtMs)
        }
        writableDatabase.insertWithOnConflict("replay_markers", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun putSealedSignalState(masterKey32: ByteArray, stateKey: String, plaintext: ByteArray) {
        val (sealed, iv) = sealBytes(masterKey32, plaintext)
        val cv = ContentValues().apply {
            put("state_key", stateKey)
            put("sealed_blob", sealed)
            put("iv", iv)
        }
        writableDatabase.insertWithOnConflict("signal_state", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getUnsealedSignalState(masterKey32: ByteArray, stateKey: String): ByteArray? {
        readableDatabase.rawQuery(
            "SELECT sealed_blob, iv FROM signal_state WHERE state_key = ?",
            arrayOf(stateKey),
        ).use { cur ->
            if (!cur.moveToFirst()) return null
            return unsealBytes(masterKey32, cur.getBlob(0), cur.getBlob(1))
        }
    }

    fun deleteSignalStatesByPrefix(prefix: String) {
        writableDatabase.delete("signal_state", "state_key LIKE ?", arrayOf("$prefix%"))
    }

    fun listSealedSignalKeysByPrefix(prefix: String): List<String> {
        val out = mutableListOf<String>()
        readableDatabase.rawQuery(
            "SELECT state_key FROM signal_state WHERE state_key LIKE ?",
            arrayOf("$prefix%"),
        ).use { cur ->
            while (cur.moveToNext()) {
                out.add(cur.getString(0))
            }
        }
        return out
    }

    fun wipeAll() {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("messages", null, null)
            db.delete("invites", null, null)
            db.delete("contacts", null, null)
            db.delete("replay_markers", null, null)
            db.delete("signal_state", null, null)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }
}
