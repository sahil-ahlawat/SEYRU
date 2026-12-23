import CryptoKit
import Foundation
import LibSignalClient

public struct RouteCapConfig: Codable {
    public let routeId: String
    public let readCapability: String
    public let writeCapability: String
    public let peerWriteRouteId: String
    public let peerWriteCapability: String
    public let mode: String
    public let afterSeq: Int64
}

public struct EncryptedWireEnvelope {
    public let routeId: String
    public let peerRouteId: String
    public let writeCapability: String
    public let envelopeBase64: String
    public let ciphertextType: UInt8
}

public struct DecryptedWireEnvelope {
    public let kind: String
    public let bodyText: String
    public let targetDeliveryId: String?
}

/// Real audited Signal PQXDH + Double Ratchet engine (LibSignalClient v0.58.2)
/// backed by SQLite state encrypted under the Keychain/CryptoKit master key.
/// Clears in-memory protocol state cleanly on lock or wipe.
public final class SeyruSignalEngine {
    private let database: SeyruDatabase
    private let lock = NSLock()
    private var activeStore: InMemorySignalProtocolStore?
    private let nullContext = NullContext()

    public init(database: SeyruDatabase) {
        self.database = database
    }

    public func clearMemory() {
        lock.lock()
        defer { lock.unlock() }
        activeStore = nil
    }

    private func ensureStoreLocked(masterKey: Data) throws -> InMemorySignalProtocolStore {
        if let s = activeStore {
            return s
        }

        let store: InMemorySignalProtocolStore
        if let localBytes = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: "local_identity"),
           let meta = try JSONSerialization.jsonObject(with: localBytes) as? [String: Any],
           let idB64 = meta["identityKeyPairB64"] as? String,
           let idData = Data(base64Encoded: idB64),
           let regNum = meta["registrationId"] as? NSNumber {
            let idPair = try IdentityKeyPair(bytes: idData)
            store = InMemorySignalProtocolStore(identity: idPair, registrationId: regNum.uint32Value)

            for keyName in database.listSealedSignalKeys(prefix: "pk:") {
                if let raw = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: keyName) {
                    let rec = try PreKeyRecord(bytes: raw)
                    try store.storePreKey(rec, id: rec.id, context: nullContext)
                }
            }
            for keyName in database.listSealedSignalKeys(prefix: "spk:") {
                if let raw = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: keyName) {
                    let rec = try SignedPreKeyRecord(bytes: raw)
                    try store.storeSignedPreKey(rec, id: rec.id, context: nullContext)
                }
            }
            for keyName in database.listSealedSignalKeys(prefix: "kpk:") {
                if let raw = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: keyName) {
                    let rec = try KyberPreKeyRecord(bytes: raw)
                    try store.storeKyberPreKey(rec, id: rec.id, context: nullContext)
                }
            }
            for keyName in database.listSealedSignalKeys(prefix: "sess:") {
                let rid = String(keyName.dropFirst(5))
                if let raw = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: keyName) {
                    let addr = try ProtocolAddress(name: rid, deviceId: 1)
                    try store.storeSession(try SessionRecord(bytes: raw), for: addr, context: nullContext)
                }
            }
            for keyName in database.listSealedSignalKeys(prefix: "peer_id:") {
                let rid = String(keyName.dropFirst(8))
                if let raw = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: keyName) {
                    let addr = try ProtocolAddress(name: rid, deviceId: 1)
                    _ = try store.saveIdentity(try IdentityKey(bytes: raw), for: addr, context: nullContext)
                }
            }
        } else {
            let idPair = IdentityKeyPair.generate()
            let regId = UInt32.random(in: 1...16380)
            store = InMemorySignalProtocolStore(identity: idPair, registrationId: regId)
            let meta: [String: Any] = [
                "identityKeyPairB64": Data(idPair.serialize()).base64EncodedString(),
                "registrationId": regId,
            ]
            let metaData = try JSONSerialization.data(withJSONObject: meta)
            try database.putSealedSignalState(masterKey: masterKey, stateKey: "local_identity", plaintext: metaData)
            try generateAndPersistPreKeysLocked(masterKey: masterKey, store: store)
        }

        activeStore = store
        return store
    }

    private func generateAndPersistPreKeysLocked(masterKey: Data, store: InMemorySignalProtocolStore) throws {
        let nowMs = UInt64(Date().timeIntervalSince1970 * 1000)
        let idPair = try store.identityKeyPair(context: nullContext)

        let pkPriv = PrivateKey.generate()
        let pkId = UInt32.random(in: 1...2147483646)
        let pkRec = try PreKeyRecord(id: pkId, publicKey: pkPriv.publicKey, privateKey: pkPriv)
        try store.storePreKey(pkRec, id: pkId, context: nullContext)
        try database.putSealedSignalState(masterKey: masterKey, stateKey: "pk:\(pkId)", plaintext: Data(pkRec.serialize()))

        let spkPriv = PrivateKey.generate()
        let spkId = UInt32.random(in: 1...2147483646)
        let spkSig = idPair.privateKey.generateSignature(message: spkPriv.publicKey.serialize())
        let spkRec = try SignedPreKeyRecord(
            id: spkId,
            timestamp: nowMs,
            privateKey: spkPriv,
            signature: spkSig
        )
        try store.storeSignedPreKey(spkRec, id: spkId, context: nullContext)
        try database.putSealedSignalState(masterKey: masterKey, stateKey: "spk:\(spkId)", plaintext: Data(spkRec.serialize()))

        let kemPair = KEMKeyPair.generate()
        let kpkId = UInt32.random(in: 1...2147483646)
        let kpkSig = idPair.privateKey.generateSignature(message: kemPair.publicKey.serialize())
        let kpkRec = try KyberPreKeyRecord(id: kpkId, timestamp: nowMs, keyPair: kemPair, signature: kpkSig)
        try store.storeKyberPreKey(kpkRec, id: kpkId, context: nullContext)
        try database.putSealedSignalState(masterKey: masterKey, stateKey: "kpk:\(kpkId)", plaintext: Data(kpkRec.serialize()))

        let latest: [String: Any] = [
            "preKeyId": pkId,
            "signedPreKeyId": spkId,
            "kyberPreKeyId": kpkId,
        ]
        try database.putSealedSignalState(
            masterKey: masterKey,
            stateKey: "active_prekeys",
            plaintext: try JSONSerialization.data(withJSONObject: latest)
        )
    }

    public func exportPreKeyBundleJson(masterKey: Data, routeId: String, writeCapability: String) throws -> String {
        lock.lock()
        defer { lock.unlock() }

        let store = try ensureStoreLocked(masterKey: masterKey)
        try generateAndPersistPreKeysLocked(masterKey: masterKey, store: store)
        guard let activeData = try database.getUnsealedSignalState(masterKey: masterKey, stateKey: "active_prekeys"),
              let ids = try JSONSerialization.jsonObject(with: activeData) as? [String: Any],
              let pkId = (ids["preKeyId"] as? NSNumber)?.uint32Value,
              let spkId = (ids["signedPreKeyId"] as? NSNumber)?.uint32Value,
              let kpkId = (ids["kyberPreKeyId"] as? NSNumber)?.uint32Value else {
            throw NSError(domain: "SeyruSignal", code: -2)
        }

        let pkRec = try store.loadPreKey(id: pkId, context: nullContext)
        let spkRec = try store.loadSignedPreKey(id: spkId, context: nullContext)
        let kpkRec = try store.loadKyberPreKey(id: kpkId, context: nullContext)
        let idPair = try store.identityKeyPair(context: nullContext)
        let regId = try store.localRegistrationId(context: nullContext)

        let payload: [String: Any] = [
            "v": 1,
            "routeId": routeId,
            "writeCapability": writeCapability,
            "registrationId": regId,
            "deviceId": 1,
            "identityKeyB64": Data(idPair.publicKey.serialize()).base64EncodedString(),
            "preKeyId": pkRec.id,
            "preKeyB64": Data(try pkRec.publicKey().serialize()).base64EncodedString(),
            "signedPreKeyId": spkRec.id,
            "signedPreKeyB64": Data(try spkRec.publicKey().serialize()).base64EncodedString(),
            "signedPreKeySigB64": Data(spkRec.signature).base64EncodedString(),
            "kyberPreKeyId": kpkRec.id,
            "kyberPreKeyB64": Data(try kpkRec.publicKey().serialize()).base64EncodedString(),
            "kyberPreKeySigB64": Data(kpkRec.signature).base64EncodedString(),
        ]
        let raw = try JSONSerialization.data(withJSONObject: payload)
        return String(data: raw, encoding: .utf8) ?? "{}"
    }

    public func establishPeerSession(
        masterKey: Data,
        localRouteId: String,
        peerWriteRouteId: String,
        peerWriteCapability: String,
        bundleJson: String,
        mode: String,
        readCapability: String = "",
        localWriteCapability: String = ""
    ) throws -> (safetyCode: String, verified: Bool) {
        lock.lock()
        defer { lock.unlock() }

        let store = try ensureStoreLocked(masterKey: masterKey)
        guard let bData = bundleJson.data(using: .utf8),
              let b = try JSONSerialization.jsonObject(with: bData) as? [String: Any],
              let idKeyBytes = Data(base64Encoded: b["identityKeyB64"] as? String ?? ""),
              let pkBytes = Data(base64Encoded: b["preKeyB64"] as? String ?? ""),
              let spkBytes = Data(base64Encoded: b["signedPreKeyB64"] as? String ?? ""),
              let spkSigBytes = Data(base64Encoded: b["signedPreKeySigB64"] as? String ?? ""),
              let kpkBytes = Data(base64Encoded: b["kyberPreKeyB64"] as? String ?? ""),
              let kpkSigBytes = Data(base64Encoded: b["kyberPreKeySigB64"] as? String ?? "") else {
            throw NSError(domain: "SeyruSignal", code: -3)
        }

        let regId = (b["registrationId"] as? NSNumber)?.uint32Value ?? 1
        let devId = (b["deviceId"] as? NSNumber)?.uint32Value ?? 1
        let pkId = (b["preKeyId"] as? NSNumber)?.uint32Value ?? 1
        let spkId = (b["signedPreKeyId"] as? NSNumber)?.uint32Value ?? 1
        let kpkId = (b["kyberPreKeyId"] as? NSNumber)?.uint32Value ?? 1

        let peerIdentity = try IdentityKey(bytes: idKeyBytes)
        let bundle = try PreKeyBundle(
            registrationId: regId,
            deviceId: devId,
            prekeyId: pkId,
            prekey: try PublicKey(pkBytes),
            signedPrekeyId: spkId,
            signedPrekey: try PublicKey(spkBytes),
            signedPrekeySignature: spkSigBytes,
            identity: peerIdentity,
            kyberPrekeyId: kpkId,
            kyberPrekey: try KEMPublicKey(kpkBytes),
            kyberPrekeySignature: kpkSigBytes
        )

        let remoteAddr = try ProtocolAddress(name: localRouteId, deviceId: 1)
        let existingPeer = try store.identity(for: remoteAddr, context: nullContext)
        let identityChanged = existingPeer != nil && existingPeer != peerIdentity
        guard !identityChanged else { throw URLError(.cannotDecodeContentData) }

        try processPreKeyBundle(
            bundle,
            for: remoteAddr,
            sessionStore: store,
            identityStore: store,
            now: Date(),
            context: nullContext
        )

        try database.putSealedSignalState(
            masterKey: masterKey,
            stateKey: "peer_id:\(localRouteId)",
            plaintext: Data(peerIdentity.serialize())
        )
        if let sess = try store.loadSession(for: remoteAddr, context: nullContext) {
            try database.putSealedSignalState(
                masterKey: masterKey,
                stateKey: "sess:\(localRouteId)",
                plaintext: Data(sess.serialize())
            )
        }

        try saveRouteCapsLocked(
            masterKey: masterKey,
            caps: RouteCapConfig(
                routeId: localRouteId,
                readCapability: readCapability,
                writeCapability: localWriteCapability,
                peerWriteRouteId: peerWriteRouteId,
                peerWriteCapability: peerWriteCapability,
                mode: mode,
                afterSeq: 0
            )
        )

        let idPair = try store.identityKeyPair(context: nullContext)
        var hashInput = Data(idPair.publicKey.serialize())
        hashInput.append(idKeyBytes)
        let digest = SHA256.hash(data: hashInput)
        let hexChunks = Array(digest).prefix(15).map { String(format: "%02X", $0) }
        var pairs: [String] = []
        var idx = 0
        while idx < hexChunks.count {
            let next = min(idx + 2, hexChunks.count)
            pairs.append(hexChunks[idx..<next].joined())
            idx += 2
        }
        return (pairs.joined(separator: " "), !identityChanged)
    }

    public func saveRouteCaps(masterKey: Data, caps: RouteCapConfig) throws {
        lock.lock()
        defer { lock.unlock() }
        try saveRouteCapsLocked(masterKey: masterKey, caps: caps)
    }

    private func saveRouteCapsLocked(masterKey: Data, caps: RouteCapConfig) throws {
        let encoded = try JSONEncoder().encode(caps)
        try database.putSealedSignalState(masterKey: masterKey, stateKey: "rcaps:\(caps.routeId)", plaintext: encoded)
    }

    public func loadRouteCaps(masterKey: Data, routeId: String) -> RouteCapConfig? {
        lock.lock()
        defer { lock.unlock() }
        return loadRouteCapsLocked(masterKey: masterKey, routeId: routeId)
    }

    private func loadRouteCapsLocked(masterKey: Data, routeId: String) -> RouteCapConfig? {
        guard let raw = try? database.getUnsealedSignalState(masterKey: masterKey, stateKey: "rcaps:\(routeId)") else {
            return nil
        }
        return try? JSONDecoder().decode(RouteCapConfig.self, from: raw)
    }

    public func listAllRouteCaps(masterKey: Data) -> [RouteCapConfig] {
        lock.lock()
        defer { lock.unlock() }
        var out: [RouteCapConfig] = []
        for k in database.listSealedSignalKeys(prefix: "rcaps:") {
            let rid = String(k.dropFirst(6))
            if let c = loadRouteCapsLocked(masterKey: masterKey, routeId: rid) {
                out.append(c)
            }
        }
        return out
    }

    public func encryptOutgoing(
        masterKey: Data,
        routeId: String,
        kind: String,
        bodyText: String,
        deliveryId: String
    ) throws -> EncryptedWireEnvelope {
        lock.lock()
        defer { lock.unlock() }

        let store = try ensureStoreLocked(masterKey: masterKey)
        guard let caps = loadRouteCapsLocked(masterKey: masterKey, routeId: routeId) else {
            throw NSError(domain: "SeyruSignal", code: -4)
        }
        let remoteAddr = try ProtocolAddress(name: routeId, deviceId: 1)
        guard let existingSess = try store.loadSession(for: remoteAddr, context: nullContext),
              existingSess.hasCurrentState else {
            throw NSError(domain: "SeyruSignal", code: -5)
        }

        let innerObj: [String: Any] = [
            "v": 1,
            "kind": kind,
            "deliveryId": deliveryId,
            "body": bodyText,
        ]
        let innerBytes = try JSONSerialization.data(withJSONObject: innerObj)
        let ct = try signalEncrypt(
            message: innerBytes,
            for: remoteAddr,
            sessionStore: store,
            identityStore: store,
            now: Date(),
            context: nullContext
        )

        if let updatedSess = try store.loadSession(for: remoteAddr, context: nullContext) {
            try database.putSealedSignalState(masterKey: masterKey, stateKey: "sess:\(routeId)", plaintext: Data(updatedSess.serialize()))
        }

        let wireObj: [String: Any] = [
            "v": 1,
            "type": Int(ct.messageType.rawValue),
            "ctB64": Data(ct.serialize()).base64EncodedString(),
        ]
        let wireData = try JSONSerialization.data(withJSONObject: wireObj)

        let targetRoute = caps.peerWriteRouteId.isEmpty ? routeId : caps.peerWriteRouteId
        let writeCap = caps.peerWriteCapability.isEmpty ? caps.writeCapability : caps.peerWriteCapability
        return EncryptedWireEnvelope(
            routeId: routeId,
            peerRouteId: targetRoute,
            writeCapability: writeCap,
            envelopeBase64: wireData.base64EncodedString(),
            ciphertextType: ct.messageType.rawValue
        )
    }

    public func decryptIncoming(
        masterKey: Data,
        routeId: String,
        envelopeBase64: String
    ) throws -> DecryptedWireEnvelope {
        lock.lock()
        defer { lock.unlock() }

        let store = try ensureStoreLocked(masterKey: masterKey)
        let remoteAddr = try ProtocolAddress(name: routeId, deviceId: 1)

        guard let wireRaw = Data(base64Encoded: envelopeBase64),
              let wireObj = try JSONSerialization.jsonObject(with: wireRaw) as? [String: Any],
              let ctB64 = wireObj["ctB64"] as? String,
              let ctData = Data(base64Encoded: ctB64) else {
            throw NSError(domain: "SeyruSignal", code: -6)
        }
        guard let rawType = wireObj["type"] as? Int, let msgTypeRaw = UInt8(exactly:rawType),
              msgTypeRaw == CiphertextMessage.MessageType.preKey.rawValue || msgTypeRaw == CiphertextMessage.MessageType.whisper.rawValue
        else { throw URLError(.cannotDecodeContentData) }

        let plainBytes: [UInt8]
        if msgTypeRaw == CiphertextMessage.MessageType.preKey.rawValue {
            let preKeyMsg = try PreKeySignalMessage(bytes: ctData)
            plainBytes = try signalDecryptPreKey(
                message: preKeyMsg,
                from: remoteAddr,
                sessionStore: store,
                identityStore: store,
                preKeyStore: store,
                signedPreKeyStore: store,
                kyberPreKeyStore: store,
                context: nullContext
            )
        } else {
            let sigMsg = try SignalMessage(bytes: ctData)
            plainBytes = try signalDecrypt(
                message: sigMsg,
                from: remoteAddr,
                sessionStore: store,
                identityStore: store,
                context: nullContext
            )
        }

        if let updatedSess = try store.loadSession(for: remoteAddr, context: nullContext) {
            try database.putSealedSignalState(masterKey: masterKey, stateKey: "sess:\(routeId)", plaintext: Data(updatedSess.serialize()))
        }

        guard let inner = try JSONSerialization.jsonObject(with: Data(plainBytes)) as? [String: Any] else {
            throw NSError(domain: "SeyruSignal", code: -7)
        }
        return DecryptedWireEnvelope(
            kind: inner["kind"] as? String ?? "text",
            bodyText: inner["body"] as? String ?? "",
            targetDeliveryId: inner["deliveryId"] as? String
        )
    }
}
