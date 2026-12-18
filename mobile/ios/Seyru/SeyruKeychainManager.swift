import Foundation
import LocalAuthentication
import Security

/// Keychain protection bound to ThisDeviceOnly and biometryCurrentSet (S01).
/// Never accepts boolean-only authentication; master secret is released only via SecItemCopyMatching with LAContext.
public final class SeyruKeychainManager {
    private static let service = "app.seyru.mobile.master"
    private static let account = "device_master_key_v1"

    public func checkCapabilities() -> (available: Bool, enrolled: Bool, strong: Bool) {
        let ctx = LAContext()
        var error: NSError?
        let canEval = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        if canEval {
            return (true, true, true)
        }
        let code = (error as? LAError)?.code
        let available = code != .biometryNotAvailable
        return (available, false, false)
    }

    public func authenticateAndLoadOrCreateMasterKey(
        reason: String,
        completion: @escaping (Result<Data, Error>) -> Void
    ) {
        let ctx = LAContext()
        ctx.localizedCancelTitle = "Cancel"
        ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, err in
            if let err = err {
                completion(.failure(err))
                return
            }
            guard ok else {
                completion(.failure(NSError(domain: "SeyruAuth", code: -1)))
                return
            }
            do {
                if let existing = try self.readProtectedKey(context: ctx) {
                    completion(.success(existing))
                } else {
                    let created = try self.createProtectedKey()
                    completion(.success(created))
                }
            } catch {
                completion(.failure(error))
            }
        }
    }

    private func readProtectedKey(context: LAContext) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecReturnData as String: true,
            kSecUseAuthenticationContext as String: context,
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
        var accessErr: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
            .biometryCurrentSet,
            &accessErr
        ) else {
            throw accessErr!.takeRetainedValue()
        }
        let attrs: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecValueData as String: bytes,
            kSecAttrAccessControl as String: access,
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
