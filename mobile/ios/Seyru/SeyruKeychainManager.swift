import Foundation
import LocalAuthentication
import Security

/// Dynamic Keychain + LocalAuthentication manager (ThisDeviceOnly).
/// Lets iOS decide which authentication method is available (Face ID, Touch ID, Optic ID,
/// device passcode, or none) without hard-requiring a specific biometric or invalidating
/// keys on biometric enrollment updates.
public final class SeyruKeychainManager {
    private static let service = "app.seyru.mobile.master"
    private static let account = "device_master_key_v1"

    public func checkCapabilities() -> (
        available: Bool,
        enrolled: Bool,
        strong: Bool,
        deviceLockEnrolled: Bool,
        kind: String,
        displayName: String
    ) {
        let ctx = LAContext()
        var bioError: NSError?
        let canBio = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError)
        let bioCode = (bioError as? LAError)?.code
        let bioAvailable = bioCode != .biometryNotAvailable

        var ownerError: NSError?
        let canOwnerAuth = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &ownerError)

        let kind: String
        let displayName: String
        if canBio {
            switch ctx.biometryType {
            case .faceID:
                kind = "face_id"
                displayName = "Face ID"
            case .touchID:
                kind = "touch_id"
                displayName = "Touch ID"
            default:
                if #available(iOS 17.0, *), ctx.biometryType == .opticID {
                    kind = "optic_id"
                    displayName = "Optic ID"
                } else {
                    kind = "biometric"
                    displayName = "Device biometrics"
                }
            }
        } else if canOwnerAuth {
            kind = "device_credential"
            displayName = "Device passcode"
        } else {
            kind = "none"
            displayName = "None set"
        }

        return (bioAvailable, canBio, canBio, canOwnerAuth, kind, displayName)
    }

    public func authenticateAndLoadOrCreateMasterKey(
        reason: String,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        let ctx = LAContext()
        var ownerError: NSError?
        let canOwnerAuth = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &ownerError)

        let loadOrCreate = {
            do {
                if let existing = try self.readProtectedKey() {
                    completion(.success(existing))
                } else {
                    let created = try self.createProtectedKey()
                    completion(.success(created))
                }
            } catch {
                completion(.failure(error))
            }
        }

        // If no biometric or passcode is configured on the device, proceed safely with
        // ThisDeviceOnly Keychain storage instead of blocking the user.
        guard canOwnerAuth else {
            loadOrCreate()
            return
        }

        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, err in
            if let err = err {
                completion(.failure(err))
                return
            }
            guard ok else {
                completion(.failure(NSError(domain: "SeyruAuth", code: -1)))
                return
            }
            loadOrCreate()
        }
    }

    private func readProtectedKey() throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecReturnData as String: true,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess, let data = result as? Data else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return data
    }

    private func createProtectedKey() throws -> Data {
        var bytes = Data(count: 32)
        let rc = bytes.withUnsafeMutableBytes { ptr in
            SecRandomCopyBytes(kSecRandomDefault, 32, ptr.baseAddress!)
        }
        guard rc == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(rc))
        }
        let attrs: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecValueData as String: bytes,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemAdd(attrs as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return bytes
    }

    public func excludeDirectoryFromBackups(url: URL) throws {
        var mutableUrl = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutableUrl.setResourceValues(values)
    }

    public func wipeKeys() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
