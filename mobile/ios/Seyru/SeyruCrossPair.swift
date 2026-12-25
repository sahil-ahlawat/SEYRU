import CryptoKit
import Foundation
import Security

/// Cross-platform E2EE helper (wire-identical to WebCrypto P-256 and Android SeyruCrossPair).
/// - Public key: standard Base64 of 65-byte uncompressed SEC1 point (0x04 || X(32) || Y(32)).
/// - Shared key: HKDF-SHA256(ikm=ECDH(myPriv, peerPub), salt="seyru-xchat-v1",
///               info="seyru-xpair-v1|" + min(pubA,pubB) + "|" + max(pubA,pubB), len=32).
/// - Ciphertext: standard Base64 of (iv12 || aesGcmCiphertext || tag16).
enum SeyruCrossPair {
    private static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    private static let allowedSet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    static func newPermanentCode() -> String {
        var bytes = [UInt8](repeating: 0, count: 10)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let chars = bytes.map { alphabet[Int($0) % alphabet.count] }
        return "SRY-\(String(chars[0..<5]))-\(String(chars[5..<10]))"
    }

    static func normalizeCodeCore(_ input: String) throws -> String {
        let s = input.uppercased()
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")
            .filter { $0.isASCII && ($0.isNumber || $0.isLetter) }
        let core = s.hasPrefix("SRY") && s.count == 13 ? String(s.dropFirst(3)) : s
        guard core.count == 10, core.allSatisfy({ allowedSet.contains($0) }) else {
            throw NSError(domain: "SeyruCrossPair", code: -1)
        }
        return core
    }

    static func formatCode(_ core: String) -> String {
        "SRY-\(core.prefix(5))-\(core.suffix(5))"
    }

    static func sha256(_ data: Data) -> Data {
        Data(SHA256.hash(data: data))
    }

    static func sha256Hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func handleCodeDigestHex(_ core: String) -> String {
        sha256Hex("seyru-handle-v1|\(core)")
    }

    static func handleKey32(_ core: String) -> Data {
        sha256(Data("seyru-handle-key-v1|\(core)".utf8))
    }

    static func generateKeyPair() -> (pubB64: String, privRawB64: String) {
        let priv = P256.KeyAgreement.PrivateKey()
        let pubX963 = priv.publicKey.x963Representation
        return (pubX963.base64EncodedString(), priv.rawRepresentation.base64EncodedString())
    }

    static func deriveSharedKey32(privRawB64: String, myPubB64: String, peerPubB64: String) throws -> Data {
        guard let privData = Data(base64Encoded: privRawB64),
              let peerData = Data(base64Encoded: peerPubB64) else {
            throw NSError(domain: "SeyruCrossPair", code: -2)
        }
        let priv = try P256.KeyAgreement.PrivateKey(rawRepresentation: privData)
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: peerData)
        let shared = try priv.sharedSecretFromKeyAgreement(with: peer)
        let (p1, p2) = myPubB64 <= peerPubB64 ? (myPubB64, peerPubB64) : (peerPubB64, myPubB64)
        let sym = shared.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Data("seyru-xchat-v1".utf8),
            sharedInfo: Data("seyru-xpair-v1|\(p1)|\(p2)".utf8),
            outputByteCount: 32
        )
        return sym.withUnsafeBytes { Data($0) }
    }

    static func sealBase64(key32: Data, plaintextUtf8: String) throws -> String {
        let sealed = try AES.GCM.seal(Data(plaintextUtf8.utf8), using: SymmetricKey(data: key32))
        guard let combined = sealed.combined else {
            throw NSError(domain: "SeyruCrossPair", code: -3)
        }
        return combined.base64EncodedString()
    }

    static func openBase64(key32: Data, combinedB64: String) throws -> String {
        guard let raw = Data(base64Encoded: combinedB64), raw.count > 28 else {
            throw NSError(domain: "SeyruCrossPair", code: -4)
        }
        let box = try AES.GCM.SealedBox(combined: raw)
        let pt = try AES.GCM.open(box, using: SymmetricKey(data: key32))
        guard let str = String(data: pt, encoding: .utf8) else {
            throw NSError(domain: "SeyruCrossPair", code: -5)
        }
        return str
    }

    static func randomOwnerSecret() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
