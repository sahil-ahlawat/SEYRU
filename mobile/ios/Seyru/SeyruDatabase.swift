import CryptoKit
import Foundation
import SQLite3

public struct ContactRow {
    public let routeId: String
    public let localAlias: String
    public let peerIdentityFp: String
    public let verified: Bool
    public let identityChanged: Bool
    public let blocked: Bool
    public let strictestMode: String
    public let unreadCount: Int
    public let unreadKind: String
}

public struct MessageRow {
    public let messageHandle: String
    public let routeId: String
    public let direction: String
    public let kind: String
    public let status: String
    public let sealedPayload: Data
    public let viewOnceSeconds: Int
    public let consumed: Bool
    public let createdAtMs: Int64
    public let expiresAtMs: Int64
}

/// Local encrypted SQLite WAL store for iOS using CryptoKit AES-GCM + SQLite3.
public final class SeyruDatabase {
    private var db: OpaquePointer?
    private let queue = DispatchQueue(label: "app.seyru.mobile.db")
    private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    public init(directoryUrl: URL) throws {
        try FileManager.default.createDirectory(at: directoryUrl, withIntermediateDirectories: true)
        var mutableDir = directoryUrl
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutableDir.setResourceValues(values)

        let dbPath = directoryUrl.appendingPathComponent("seyru_local.db").path
        guard sqlite3_open(dbPath, &db) == SQLITE_OK else {
            throw NSError(domain: "SeyruDB", code: 1)
        }
        try exec("PRAGMA journal_mode=WAL;")
        try exec("PRAGMA foreign_keys=ON;")
        try exec("PRAGMA busy_timeout=5000;")
        try createSchema()
    }

    deinit {
        if let db = db {
            sqlite3_close(db)
        }
    }

    private func exec(_ sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error"
            sqlite3_free(errMsg)
            throw NSError(domain: "SeyruDB", code: Int(rc), userInfo: [NSLocalizedDescriptionKey: msg])
        }
    }

    private func createSchema() throws {
        try exec("""
        CREATE TABLE IF NOT EXISTS contacts (
            route_id TEXT PRIMARY KEY,
            local_alias TEXT NOT NULL,
            peer_identity_fp TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 1,
            identity_changed INTEGER NOT NULL DEFAULT 0,
            blocked INTEGER NOT NULL DEFAULT 0,
            strictest_mode TEXT NOT NULL DEFAULT 'high',
            created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
            message_handle TEXT PRIMARY KEY,
            route_id TEXT NOT NULL REFERENCES contacts(route_id) ON DELETE CASCADE,
            direction TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            sealed_payload BLOB NOT NULL,
            view_once_seconds INTEGER NOT NULL DEFAULT 0,
            consumed INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_route_exp ON messages(route_id, expires_at_ms);
        CREATE TABLE IF NOT EXISTS invites (
            invite_id TEXT PRIMARY KEY,
            route_id TEXT NOT NULL,
            invite_secret TEXT NOT NULL,
            peer_fp TEXT NOT NULL,
            safety_code TEXT NOT NULL,
            agreed_mode TEXT NOT NULL,
            expires_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS replay_markers (
            marker TEXT PRIMARY KEY,
            expires_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS signal_state (
            state_key TEXT PRIMARY KEY,
            sealed_blob BLOB NOT NULL
        );
        """)
    }

    public func sweepExpired(nowMs: Int64) {
        queue.sync {
            try? exec("DELETE FROM messages WHERE expires_at_ms <= \(nowMs);")
            try? exec("DELETE FROM invites WHERE expires_at_ms <= \(nowMs);")
            try? exec("DELETE FROM replay_markers WHERE expires_at_ms <= \(nowMs);")
        }
    }

    public func seal(masterKey: Data, plaintext: Data) throws -> Data {
        let key = SymmetricKey(data: masterKey)
        let sealed = try AES.GCM.seal(plaintext, using: key)
        guard let combined = sealed.combined else {
            throw NSError(domain: "SeyruCrypto", code: -1)
        }
        return combined
    }

    public func unseal(masterKey: Data, combined: Data) throws -> Data {
        let key = SymmetricKey(data: masterKey)
        let box = try AES.GCM.SealedBox(combined: combined)
        return try AES.GCM.open(box, using: key)
    }

    public func upsertContact(routeId: String, alias: String, fp: String, mode: String, nowMs: Int64) {
        queue.sync {
            var stmt: OpaquePointer?
            let sql = """
            INSERT OR REPLACE INTO contacts(route_id, local_alias, peer_identity_fp, verified, identity_changed, blocked, strictest_mode, created_at_ms)
            VALUES(?, ?, ?, 1, 0, 0, ?, ?);
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 2, (alias as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 3, (fp as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 4, (mode as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_int64(stmt, 5, nowMs)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func listContacts() -> [ContactRow] {
        return queue.sync {
            var out: [ContactRow] = []
            var stmt: OpaquePointer?
            let sql = """
            SELECT c.route_id, c.local_alias, c.peer_identity_fp, c.verified, c.identity_changed, c.blocked, c.strictest_mode,
                   (SELECT COUNT(*) FROM messages m WHERE m.route_id = c.route_id AND m.direction = 'in' AND m.consumed = 0),
                   COALESCE((SELECT m.kind FROM messages m WHERE m.route_id = c.route_id AND m.direction = 'in' AND m.consumed = 0 ORDER BY m.created_at_ms DESC LIMIT 1), 'none')
            FROM contacts c ORDER BY c.created_at_ms DESC;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    let routeId = String(cString: sqlite3_column_text(stmt, 0))
                    let alias = String(cString: sqlite3_column_text(stmt, 1))
                    let fp = String(cString: sqlite3_column_text(stmt, 2))
                    let verified = sqlite3_column_int(stmt, 3) == 1
                    let changed = sqlite3_column_int(stmt, 4) == 1
                    let blocked = sqlite3_column_int(stmt, 5) == 1
                    let mode = String(cString: sqlite3_column_text(stmt, 6))
                    let unread = Int(sqlite3_column_int(stmt, 7))
                    let kind = String(cString: sqlite3_column_text(stmt, 8))
                    out.append(ContactRow(
                        routeId: routeId,
                        localAlias: alias,
                        peerIdentityFp: fp,
                        verified: verified,
                        identityChanged: changed,
                        blocked: blocked,
                        strictestMode: mode,
                        unreadCount: unread,
                        unreadKind: kind
                    ))
                }
            }
            sqlite3_finalize(stmt)
            return out
        }
    }

    public func renameContact(routeId: String, alias: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "UPDATE contacts SET local_alias = ? WHERE route_id = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (alias as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 2, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func setBlocked(routeId: String, blocked: Bool) {
        queue.sync {
            var stmt: OpaquePointer?
            let sql = blocked
                ? "UPDATE contacts SET blocked = 1 WHERE route_id = ?;"
                : "UPDATE contacts SET blocked = 0, verified = 0 WHERE route_id = ?;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func removeContact(routeId: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "DELETE FROM contacts WHERE route_id = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func saveInvite(inviteId: String, routeId: String, secret: String, fp: String, safetyCode: String, mode: String, expMs: Int64) {
        queue.sync {
            var stmt: OpaquePointer?
            let sql = "INSERT OR REPLACE INTO invites(invite_id, route_id, invite_secret, peer_fp, safety_code, agreed_mode, expires_at_ms) VALUES(?, ?, ?, ?, ?, ?, ?);"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (inviteId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 2, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 3, (secret as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 4, (fp as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 5, (safetyCode as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 6, (mode as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_int64(stmt, 7, expMs)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func takeInvite(inviteId: String) -> (routeId: String, fp: String, mode: String)? {
        return queue.sync {
            var stmt: OpaquePointer?
            var found: (String, String, String)?
            if sqlite3_prepare_v2(db, "SELECT route_id, peer_fp, agreed_mode FROM invites WHERE invite_id = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (inviteId as NSString).utf8String, -1, sqliteTransient)
                if sqlite3_step(stmt) == SQLITE_ROW {
                    found = (
                        String(cString: sqlite3_column_text(stmt, 0)),
                        String(cString: sqlite3_column_text(stmt, 1)),
                        String(cString: sqlite3_column_text(stmt, 2))
                    )
                }
            }
            sqlite3_finalize(stmt)
            if found != nil {
                deleteInviteLocked(inviteId)
            }
            return found
        }
    }

    public func deleteInvite(inviteId: String) {
        queue.sync { deleteInviteLocked(inviteId) }
    }

    private func deleteInviteLocked(_ inviteId: String) {
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "DELETE FROM invites WHERE invite_id = ?;", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, (inviteId as NSString).utf8String, -1, sqliteTransient)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    public func insertMessage(_ row: MessageRow) {
        queue.sync {
            var stmt: OpaquePointer?
            let sql = """
            INSERT OR REPLACE INTO messages(message_handle, route_id, direction, kind, status, sealed_payload, view_once_seconds, consumed, created_at_ms, expires_at_ms)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (row.messageHandle as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 2, (row.routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 3, (row.direction as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 4, (row.kind as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 5, (row.status as NSString).utf8String, -1, sqliteTransient)
                row.sealedPayload.withUnsafeBytes { raw in
                    sqlite3_bind_blob(stmt, 6, raw.baseAddress, Int32(row.sealedPayload.count), sqliteTransient)
                }
                sqlite3_bind_int(stmt, 7, Int32(row.viewOnceSeconds))
                sqlite3_bind_int(stmt, 8, row.consumed ? 1 : 0)
                sqlite3_bind_int64(stmt, 9, row.createdAtMs)
                sqlite3_bind_int64(stmt, 10, row.expiresAtMs)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func listMessages(routeId: String, nowMs: Int64) -> [MessageRow] {
        return queue.sync {
            var out: [MessageRow] = []
            var stmt: OpaquePointer?
            let sql = """
            SELECT message_handle, route_id, direction, kind, status, sealed_payload, view_once_seconds, consumed, created_at_ms, expires_at_ms
            FROM messages WHERE route_id = ? AND expires_at_ms > ? ORDER BY created_at_ms ASC;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_int64(stmt, 2, nowMs)
                while sqlite3_step(stmt) == SQLITE_ROW {
                    let blobPtr = sqlite3_column_blob(stmt, 5)
                    let blobLen = Int(sqlite3_column_bytes(stmt, 5))
                    let data = blobPtr.map { Data(bytes: $0, count: blobLen) } ?? Data()
                    out.append(MessageRow(
                        messageHandle: String(cString: sqlite3_column_text(stmt, 0)),
                        routeId: String(cString: sqlite3_column_text(stmt, 1)),
                        direction: String(cString: sqlite3_column_text(stmt, 2)),
                        kind: String(cString: sqlite3_column_text(stmt, 3)),
                        status: String(cString: sqlite3_column_text(stmt, 4)),
                        sealedPayload: data,
                        viewOnceSeconds: Int(sqlite3_column_int(stmt, 6)),
                        consumed: sqlite3_column_int(stmt, 7) == 1,
                        createdAtMs: sqlite3_column_int64(stmt, 8),
                        expiresAtMs: sqlite3_column_int64(stmt, 9)
                    ))
                }
            }
            sqlite3_finalize(stmt)
            return out
        }
    }

    public func getMessage(messageHandle: String) -> MessageRow? {
        return queue.sync {
            var stmt: OpaquePointer?
            var row: MessageRow?
            let sql = """
            SELECT message_handle, route_id, direction, kind, status, sealed_payload, view_once_seconds, consumed, created_at_ms, expires_at_ms
            FROM messages WHERE message_handle = ?;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (messageHandle as NSString).utf8String, -1, sqliteTransient)
                if sqlite3_step(stmt) == SQLITE_ROW {
                    let blobPtr = sqlite3_column_blob(stmt, 5)
                    let blobLen = Int(sqlite3_column_bytes(stmt, 5))
                    let data = blobPtr.map { Data(bytes: $0, count: blobLen) } ?? Data()
                    row = MessageRow(
                        messageHandle: String(cString: sqlite3_column_text(stmt, 0)),
                        routeId: String(cString: sqlite3_column_text(stmt, 1)),
                        direction: String(cString: sqlite3_column_text(stmt, 2)),
                        kind: String(cString: sqlite3_column_text(stmt, 3)),
                        status: String(cString: sqlite3_column_text(stmt, 4)),
                        sealedPayload: data,
                        viewOnceSeconds: Int(sqlite3_column_int(stmt, 6)),
                        consumed: sqlite3_column_int(stmt, 7) == 1,
                        createdAtMs: sqlite3_column_int64(stmt, 8),
                        expiresAtMs: sqlite3_column_int64(stmt, 9)
                    )
                }
            }
            sqlite3_finalize(stmt)
            return row
        }
    }

    public func markViewOnceConsumedBeforeRender(messageHandle: String) -> Bool {
        return queue.sync {
            var stmt: OpaquePointer?
            var changed = 0
            if sqlite3_prepare_v2(db, "UPDATE messages SET consumed = 1 WHERE message_handle = ? AND consumed = 0;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (messageHandle as NSString).utf8String, -1, sqliteTransient)
                if sqlite3_step(stmt) == SQLITE_DONE {
                    changed = Int(sqlite3_changes(db))
                }
            }
            sqlite3_finalize(stmt)
            return changed == 1
        }
    }

    public func clearReadIncoming(routeId: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "DELETE FROM messages WHERE route_id = ? AND direction = 'in' AND kind = 'text';", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func clearAllForRoute(routeId: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "DELETE FROM messages WHERE route_id = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (routeId as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func updateMessageStatus(messageHandle: String, newStatus: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "UPDATE messages SET status = ? WHERE message_handle = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (newStatus as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_text(stmt, 2, (messageHandle as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func hasReplayMarker(marker: String, nowMs: Int64) -> Bool {
        return queue.sync {
            var stmt: OpaquePointer?
            var found = false
            if sqlite3_prepare_v2(db, "SELECT 1 FROM replay_markers WHERE marker = ? AND expires_at_ms > ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (marker as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_int64(stmt, 2, nowMs)
                found = sqlite3_step(stmt) == SQLITE_ROW
            }
            sqlite3_finalize(stmt)
            return found
        }
    }

    public func recordReplayMarker(marker: String, expiresAtMs: Int64) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO replay_markers(marker, expires_at_ms) VALUES(?, ?);", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (marker as NSString).utf8String, -1, sqliteTransient)
                sqlite3_bind_int64(stmt, 2, expiresAtMs)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func putSealedSignalState(masterKey: Data, stateKey: String, plaintext: Data) throws {
        let sealed = try seal(masterKey: masterKey, plaintext: plaintext)
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO signal_state(state_key, sealed_blob) VALUES(?, ?);", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (stateKey as NSString).utf8String, -1, sqliteTransient)
                _ = sealed.withUnsafeBytes { ptr in
                    sqlite3_bind_blob(stmt, 2, ptr.baseAddress, Int32(sealed.count), sqliteTransient)
                }
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func getUnsealedSignalState(masterKey: Data, stateKey: String) throws -> Data? {
        var sealedData: Data?
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT sealed_blob FROM signal_state WHERE state_key = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, (stateKey as NSString).utf8String, -1, sqliteTransient)
                if sqlite3_step(stmt) == SQLITE_ROW {
                    let ptr = sqlite3_column_blob(stmt, 0)
                    let len = Int(sqlite3_column_bytes(stmt, 0))
                    sealedData = ptr.map { Data(bytes: $0, count: len) }
                }
            }
            sqlite3_finalize(stmt)
        }
        guard let boxData = sealedData else { return nil }
        return try unseal(masterKey: masterKey, combined: boxData)
    }

    public func deleteSignalStates(prefix: String) {
        queue.sync {
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "DELETE FROM signal_state WHERE state_key LIKE ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, ((prefix + "%") as NSString).utf8String, -1, sqliteTransient)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    public func listSealedSignalKeys(prefix: String) -> [String] {
        return queue.sync {
            var out: [String] = []
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT state_key FROM signal_state WHERE state_key LIKE ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, ((prefix + "%") as NSString).utf8String, -1, sqliteTransient)
                while sqlite3_step(stmt) == SQLITE_ROW {
                    if let cstr = sqlite3_column_text(stmt, 0) {
                        out.append(String(cString: cstr))
                    }
                }
            }
            sqlite3_finalize(stmt)
            return out
        }
    }

    public func wipeAll() {
        queue.sync {
            try? exec("DELETE FROM messages; DELETE FROM invites; DELETE FROM contacts; DELETE FROM replay_markers; DELETE FROM signal_state;")
        }
    }
}
