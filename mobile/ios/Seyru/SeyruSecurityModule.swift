import CoreImage
import UniformTypeIdentifiers
import ImageIO
import AVFoundation
import UserNotifications
import CryptoKit
import Foundation
import LibSignalClient
import Security
import UIKit

@objc(SeyruSecurityModule)
public final class SeyruSecurityModule: RCTEventEmitter {
    private static let modeKey = "seyru.profile.mode.v1"
    private let keychain = SeyruKeychainManager()
    private let database: SeyruDatabase?
    private lazy var signalEngine: SeyruSignalEngine? = self.database.map { SeyruSignalEngine(database: $0) }
    private var transientMasterKey: Data?
    private var watchdogTimer: Timer?
    private var activeCalls: [String: [String: Any]] = [:]
    private var activeRecordings: [String: String] = [:]
    private var activeMediaViews: [String: Data] = [:]
    private var volatileMaxMessages: [String: [(MessageRow, String)]] = [:]
    private var volatileReplayIds: Set<String> = []
    private var deliveryToHandleMap: [String: (String, Bool)] = [:]
    private var activeLiveRoutes: Set<String> = []

    private lazy var cameraGuard = SeyruCameraGuard(fsm: self.fsm)

    public lazy var fsm: SeyruViewerGuardFSM = {
        SeyruViewerGuardFSM(
            onStateChanged: { [weak self] snap in
                if snap.state == .visible { UserDefaults.standard.set(snap.mode.rawValue, forKey: SeyruSecurityModule.modeKey) }
                self?.sendEvent(withName: "SeyruGuardStateChanged", body: snap.toDictionary())
            },
            onPurgeSensitiveState: { [weak self] in
                if var key = self?.transientMasterKey {
                    key.resetBytes(in: 0..<key.count)
                }
                self?.transientMasterKey = nil
                self?.linkKeys = nil
                self?.signalEngine?.clearMemory()
                self?.volatileMaxMessages.removeAll()
                self?.volatileReplayIds.removeAll()
                self?.deliveryToHandleMap.removeAll()
                self?.activeLiveRoutes.removeAll()
                self?.clearLive()
                self?.activeMediaViews.removeAll()
                self?.cameraGuard.stop()
                DispatchQueue.main.async {
                    SceneDelegate.setPrivacyCoverVisible(true)
                }
            }
        )
    }()

    public override init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Seyru", isDirectory: true)
        self.database = try? SeyruDatabase(directoryUrl: appSupport)
        super.init()
        DispatchQueue.main.async {
            self.watchdogTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                self?.fsm.tickWatchdog()
            }
        }
    }

    public override static func requiresMainQueueSetup() -> Bool { true }

    public override func supportedEvents() -> [String]! {
        return ["SeyruGuardStateChanged"]
    }

    private func requireUnlockedKey(generation: Double, reject: RCTPromiseRejectBlock) -> Data? {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return nil
        }
        guard let key = transientMasterKey else {
            reject("KEY_UNAVAILABLE", "Master wrapping key unavailable", nil)
            return nil
        }
        return key
    }

    @objc
    public func getCapabilities(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let bio = keychain.checkCapabilities()
        let frontCam = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front) != nil
        UNUserNotificationCenter.current().getNotificationSettings { settings in
        resolve([
            "biometricAvailable": bio.available,
            "biometricEnrolled": bio.enrolled,
            "biometricStrong": bio.strong,
            "deviceLockEnrolled": bio.deviceLockEnrolled,
            "biometricKind": bio.kind,
            "biometricDisplayName": bio.displayName,
            "frontCameraAvailable": frontCam,
            "cameraPermissionGranted": AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
            "micPermissionGranted": AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
            "notificationPermissionGranted": settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional,
            "captureProtectionSupported": true,
            "integrityRiskSignal": false,
            "auditedProtocolLinked": NSClassFromString("LibSignalClient.PreKeyBundle") != nil || NSClassFromString("LibSignalClient.SessionRecord") != nil,
        ])
        }
    }

    private struct Parcel: Codable {
        var info: Data
        var bytes: Data
        var meta: [String: Any] { (try? JSONSerialization.jsonObject(with: info)) as? [String: Any] ?? [:] }
    }
    private var root: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("live-v1")
    }
    private var ram: [String: Parcel] = [:]
    private var sending: Parcel?
    private var partial: Parcel?
    private var expected = -1
    private let part = 16384
    private let invalid = URLError(.cannotDecodeContentData)
    private var selected: (String, URL)?
    private var picker: FileChoice?
    private var pendingQrTicket: (String, Date)?
    private var pendingProfilePhoto: (String, Date)?
    private weak var preview: UIImageView?

    private func clearLive() {
        ram.removeAll()
        partial = nil
        sending = nil
        expected = -1
        DispatchQueue.main.async { self.preview?.removeFromSuperview() }
    }
    private func allowedMedia(_ route: String, _ key: Data) throws -> String {
        guard let c = database?.listContacts().first(where: { $0.routeId == route }),
              c.verified, !c.identityChanged, !c.blocked,
              let caps = signalEngine?.loadRouteCaps(masterKey: key, routeId: route) else { throw invalid }
        let modes = [c.strictestMode, caps.mode, fsm.snapshot().mode.rawValue]
        if modes.contains("maximum") {
            guard activeLiveRoutes.contains(route) else { throw invalid }
            return "maximum"
        }
        return modes.contains("high") ? "high" : "standard"
    }
    private func path(_ id: String) throws -> URL {
        guard id.utf8.count == 32, id.allSatisfy({ "0123456789abcdef".contains($0) }) else { throw invalid }
        return root.appendingPathComponent(id)
    }
    private func persist(_ p: Parcel, _ key: Data) throws {
        guard let id = p.meta["id"] as? String, let db = database else { throw invalid }
        let url = try path(id)
        if p.meta["mode"] as? String == "maximum" {
            guard ram.count < 6 || ram[id] != nil else { throw invalid }
            ram[id] = p
            return
        }
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let others = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.fileSizeKey]).filter { $0 != url }
        var used = 0
        for other in others {
            let values = try other.resourceValues(forKeys: [.fileSizeKey])
            used += values.fileSize ?? 0
        }
        guard others.count < 32, used + p.bytes.count <= 50331648 else { throw invalid }
        let raw = try PropertyListEncoder().encode(p)
        let sealed = try db.seal(masterKey: key, plaintext: raw)
        try sealed.write(to: url, options: [.atomic, .completeFileProtection])
    }
    private func loadParcel(_ id: String, _ key: Data) throws -> Parcel {
        if let p = ram[id] { return p }
        guard let db = database else { throw invalid }
        let raw = try db.unseal(masterKey: key, combined: Data(contentsOf: path(id)))
        let p = try PropertyListDecoder().decode(Parcel.self, from: raw)
        guard p.meta["id"] as? String == id else { throw invalid }
        return p
    }
    private func discard(_ id: String) {
        ram.removeValue(forKey: id)
        if let url = try? path(id) { try? FileManager.default.removeItem(at: url) }
        if sending?.meta["id"] as? String == id { sending = nil }
        if partial?.meta["id"] as? String == id { partial = nil; expected = -1 }
    }
    private var wallTime: Double { Date().timeIntervalSince1970 * 1000 }
    private func sweep(_ route: String, _ key: Data, _ mode: String, erase: Bool) throws -> String {
        var rows: [[String: Any]] = []
        let ids = (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
        for id in ids + Array(ram.keys) {
            guard let m = try? loadParcel(id, key).meta else { continue }
            let same = m["route"] as? String == route
            if (m["until"] as? Double ?? 0) <= wallTime || (erase && same) || (same && m["draft"] as? Bool == true) { discard(id) }
            else if same && m["mode"] as? String == mode && m["draft"] as? Bool != true { rows.append(m) }
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: rows), as: UTF8.self)
    }
    private func parcelFor(_ id: String, _ route: String, _ mode: String, _ key: Data) throws -> Parcel {
        let p: Parcel
        if let prev = sending, prev.meta["id"] as? String == id { p = prev }
        else { p = try loadParcel(id, key) }
        guard p.meta["route"] as? String == route, p.meta["mode"] as? String == mode,
              (p.meta["until"] as? Double ?? 0) > wallTime else { throw invalid }
        return p
    }
    private func mediaBody(_ route: String, _ text: String, _ key: Data, incoming: Bool, live: Bool) throws -> String {
        let mode = try allowedMedia(route, key)
        guard var f = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let id = f["id"] as? String else { throw invalid }
        _ = try path(id)
        if f["t"] as? String != "data" {
            guard f["bytes"] == nil, text.utf8.count <= 512 else { throw invalid }
            return text
        }
        guard let i = f["i"] as? Int, (0..<512).contains(i) else { throw invalid }
        let start = i * part
        if incoming {
            guard live, expected == i, partial?.bytes.count == start,
                  partial?.meta["id"] as? String == id, partial?.meta["route"] as? String == route,
                  partial?.meta["mode"] as? String == mode,
                  (partial?.meta["until"] as? Double ?? 0) > wallTime,
                  let size = partial?.meta["size"] as? Int,
                  let b = f["bytes"] as? String, let chunk = Data(base64Encoded: b),
                  chunk.count == min(part, size - start) else { throw invalid }
            partial?.bytes.append(chunk)
            expected = -1
            f = ["t":"data","i":i,"id":id]
        } else {
            let p = try parcelFor(id, route, mode, key)
            guard p.meta["out"] as? Bool == true, p.meta["draft"] as? Bool != true, start < p.bytes.count else { throw invalid }
            sending = p
            f["bytes"] = p.bytes.subdata(in: start..<min(start + part, p.bytes.count)).base64EncodedString()
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: f), as: UTF8.self)
    }
    private final class FileChoice: NSObject, UIDocumentPickerDelegate {
        let done: (URL?) -> Void
        init(_ callback: @escaping (URL?) -> Void) { done = callback; super.init() }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { done(urls.first) }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { done(nil) }
    }
    private var window: UIWindow? {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }.first { $0.isKeyWindow }
    }
    private func choose(_ route: String, _ folder: Bool, _ generation: Double,
                        _ resolve: @escaping RCTPromiseResolveBlock, _ reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            guard let vc = self.window?.rootViewController, self.picker == nil,
                  self.fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
                reject("MEDIA_UNAVAILABLE", "Unlock to select a file", nil)
                return
            }
            let sheet = UIDocumentPickerViewController(forOpeningContentTypes: folder ? [.folder] : [.data], asCopy: false)
            let choice = FileChoice { url in
                if let url = url { self.selected = (route, url) }
                self.picker = nil
                resolve("")
            }
            self.picker = choice
            sheet.delegate = choice
            vc.present(sheet, animated: true)
        }
    }
    private func showPicture(_ p: Parcel, _ gen: Double) throws {
        guard let source = CGImageSourceCreateWithData(p.bytes as CFData, nil),
              let img = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 2048
              ] as CFDictionary) else { throw invalid }
        DispatchQueue.main.async {
            guard let host = self.window?.rootViewController?.view,
                  self.fsm.isVisible(expectedGeneration: UInt64(max(0, gen))) else { return }
            let view = UIImageView(image: UIImage(cgImage: img))
            view.frame = host.bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.contentMode = .scaleAspectFit
            view.backgroundColor = .black
            view.isUserInteractionEnabled = true
            view.accessibilityLabel = "Photo. Tap to close"
            view.addGestureRecognizer(UITapGestureRecognizer(target: view, action: #selector(UIView.removeFromSuperview)))
            self.preview?.removeFromSuperview()
            host.addSubview(view)
            self.preview = view
            let seconds = p.meta["once"] as? Bool == true ? 10.0 : 60.0
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak view] in view?.removeFromSuperview() }
        }
    }
    private func isValidProfilePhotoDataUri(_ uri: String) -> Bool {
        if uri.isEmpty { return true }
        guard uri.utf8.count <= 48_000 else { return false }
        return uri.hasPrefix("data:image/jpeg;base64,") || uri.hasPrefix("data:image/png;base64,")
    }

    private func encodeProfilePhoto(from url: URL) -> String? {
        guard let data = try? Data(contentsOf: url),
              let image = UIImage(data: data),
              let cg = image.cgImage else { return nil }
        let side = min(cg.width, cg.height)
        let cropRect = CGRect(x: (cg.width - side) / 2, y: (cg.height - side) / 2, width: side, height: side)
        guard let square = cg.cropping(to: cropRect) else { return nil }
        let targetSide = CGFloat(min(256, side))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: targetSide, height: targetSide), format: format)
        let resized = renderer.image { _ in
            UIImage(cgImage: square).draw(in: CGRect(x: 0, y: 0, width: targetSide, height: targetSide))
        }
        var quality: CGFloat = 0.78
        while quality >= 0.35 {
            if let jpeg = resized.jpegData(compressionQuality: quality), jpeg.count <= 30_000 {
                return "data:image/jpeg;base64," + jpeg.base64EncodedString()
            }
            quality -= 0.1
        }
        return resized.jpegData(compressionQuality: 0.35).map { "data:image/jpeg;base64," + $0.base64EncodedString() }
    }

    @objc
    public func profileVault(_ op: String, payload: String, generation: Double, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject), let db = database else { return }
        do {
            switch op {
            case "get":
                if let raw = try db.getUnsealedSignalState(masterKey: key, stateKey: "my_profile_v1") {
                    resolve(String(decoding: raw, as: UTF8.self))
                } else {
                    let obj: [String: Any] = ["displayName": "", "photoDataUri": "", "shareName": true, "sharePhoto": true]
                    resolve(String(decoding: try JSONSerialization.data(withJSONObject: obj), as: UTF8.self))
                }
            case "save":
                guard let obj = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any] else { throw invalid }
                let name = String(((obj["displayName"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
                let photo = (obj["photoDataUri"] as? String) ?? ""
                guard isValidProfilePhotoDataUri(photo) else { throw invalid }
                let saved: [String: Any] = [
                    "displayName": name,
                    "photoDataUri": photo,
                    "shareName": (obj["shareName"] as? Bool) ?? true,
                    "sharePhoto": (obj["sharePhoto"] as? Bool) ?? true,
                ]
                let data = try JSONSerialization.data(withJSONObject: saved)
                try db.putSealedSignalState(masterKey: key, stateKey: "my_profile_v1", plaintext: data)
                resolve(String(decoding: data, as: UTF8.self))
            case "pickPhoto":
                DispatchQueue.main.async {
                    guard let vc = self.window?.rootViewController, self.picker == nil else { resolve(""); return }
                    let sheet = UIDocumentPickerViewController(forOpeningContentTypes: [.image], asCopy: true)
                    let choice = FileChoice { url in
                        self.picker = nil
                        guard let url = url else { resolve(""); return }
                        let access = url.startAccessingSecurityScopedResource()
                        defer { if access { url.stopAccessingSecurityScopedResource() } }
                        let encoded = self.encodeProfilePhoto(from: url) ?? ""
                        if !encoded.isEmpty { self.pendingProfilePhoto = (encoded, Date().addingTimeInterval(120)) }
                        resolve(encoded)
                    }
                    self.picker = choice
                    sheet.delegate = choice
                    vc.present(sheet, animated: true)
                }
            case "claimPhoto":
                let saved = pendingProfilePhoto
                pendingProfilePhoto = nil
                if let saved = saved, saved.1 > Date() { resolve(saved.0) } else { resolve("") }
            default:
                reject("INVALID_OP", "Unsupported profile operation", nil)
            }
        } catch {
            reject("PROFILE_ERROR", "Unable to update profile", nil)
        }
    }

    @objc
    public func mediaVault(_ op: String, payload: String, generation: Double, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        do {
            guard let args = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any],
                  let route = args["route"] as? String else { throw invalid }
            var m = args["item"] as? [String: Any] ?? [:]
            let mode = try allowedMedia(route, key)
            let id = m["id"] as? String ?? ""
            var result = ""
            switch op {
            case "mode": result = mode
            case "list": result = try sweep(route, key, mode, erase: false)
            case "pick": choose(route, false, generation, resolve, reject); return
            case "claim":
                if let (r, url) = selected, r == route {
                    selected = nil
                    let access = url.startAccessingSecurityScopedResource()
                    defer { if access { url.stopAccessingSecurityScopedResource() } }
                    let ext = url.pathExtension.lowercased()
                    let limit = mode == "maximum" ? 2097152 : 8388608
                    guard ["jpg","jpeg","png","mp4","mov","m4a","mp3","pdf","docx","xlsx","pptx"].contains(ext),
                          let input = InputStream(url: url) else { throw invalid }
                    input.open()
                    defer { input.close() }
                    var buf = [UInt8](repeating: 0, count: part)
                    var bytes = Data()
                    while true {
                        let n = input.read(&buf, maxLength: part)
                        guard n >= 0, bytes.count + n <= limit else { throw invalid }
                        if n == 0 { break }
                        bytes.append(contentsOf: buf.prefix(n))
                    }
                    guard !bytes.isEmpty, fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else { throw invalid }
                    m["id"] = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
                    m["mode"] = mode; m["out"] = true; m["draft"] = true; m["route"] = route
                    m["ext"] = ext; m["once"] = false; m["size"] = bytes.count
                    let info = try JSONSerialization.data(withJSONObject: m)
                    try persist(Parcel(info: info, bytes: bytes), key)
                    result = String(decoding: info, as: UTF8.self)
                }
            case "store":
                guard m["mode"] as? String == mode else { throw invalid }
                m["route"] = route
                var bytes = Data()
                if m["out"] as? Bool == true {
                    let p = try parcelFor(id, route, mode, key)
                    guard p.meta["out"] as? Bool == true else { throw invalid }
                    bytes = p.bytes
                } else {
                    let target = try path(id)
                    guard !FileManager.default.fileExists(atPath: target.path), ram[id] == nil else { throw invalid }
                }
                try persist(Parcel(info: JSONSerialization.data(withJSONObject: m), bytes: bytes), key)
            case "expect":
                guard let i = args["index"] as? Int, (0..<512).contains(i) else { throw invalid }
                if i == 0 {
                    let p = try parcelFor(id, route, mode, key)
                    guard p.meta["out"] as? Bool == false, p.meta["complete"] as? Bool != true else { throw invalid }
                    partial = p
                }
                guard partial?.meta["id"] as? String == id, i * part == partial?.bytes.count else { throw invalid }
                expected = i
            case "complete":
                guard var p = partial, p.meta["id"] as? String == id, p.meta["route"] as? String == route,
                      p.bytes.count == p.meta["size"] as? Int else { throw invalid }
                var info = p.meta
                info["complete"] = true
                p.info = try JSONSerialization.data(withJSONObject: info)
                try persist(p, key)
                partial = nil
            case "open":
                let p = try parcelFor(id, route, mode, key)
                guard p.meta["complete"] as? Bool == true, let ext = p.meta["ext"] as? String else { throw invalid }
                if ["jpg","jpeg","png"].contains(ext) {
                    try showPicture(p, generation)
                    if p.meta["once"] as? Bool == true { discard(id) }
                } else {
                    guard p.meta["once"] as? Bool == false else { throw invalid }
                    choose("save:\(route):\(id)", true, generation, resolve, reject)
                    return
                }
            case "export":
                if let (r, url) = selected, r == "save:\(route):\(id)" {
                    selected = nil
                    let p = try parcelFor(id, route, mode, key)
                    guard p.meta["complete"] as? Bool == true, p.meta["once"] as? Bool == false,
                          let ext = p.meta["ext"] as? String, url.startAccessingSecurityScopedResource() else { throw invalid }
                    defer { url.stopAccessingSecurityScopedResource() }
                    try p.bytes.write(to: url.appendingPathComponent("Seyru-\(id.prefix(8)).\(ext)"), options: .withoutOverwriting)
                }
            case "drop":
                if (try? loadParcel(id, key).meta["route"] as? String) == route { discard(id) }
            default: throw invalid
            }
            resolve(result)
        } catch { reject("MEDIA_UNAVAILABLE", "File unavailable or unsupported", nil) }
    }

    private var linkKeys: Data?
    private var linkGeneration: Double = -1

    @objc
    public func webCompanion(_ op: String, payload: String, generation: Double, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        if op == "clear" { linkKeys = nil; resolve(""); return }
        guard requireUnlockedKey(generation: generation, reject: reject) != nil else { return }
        do {
            guard fsm.snapshot().mode == .standard, payload.utf8.count <= 16384 else { throw URLError(.badURL) }
            if op == "begin" {
                let parts = payload.split(separator: ".")
                guard parts.count == 2, parts[0].count == 32,
                      let raw = Data(base64Encoded: String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "=") else { throw URLError(.badURL) }
                let pair = P256.KeyAgreement.PrivateKey()
                let peer = try P256.KeyAgreement.PublicKey(x963Representation: raw)
                let shared = try pair.sharedSecretFromKeyAgreement(with: peer)
                let key = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(parts[0].utf8), sharedInfo: Data("seyru-companion-v1".utf8), outputByteCount: 68)
                let keys = key.withUnsafeBytes { Data($0) }
                linkKeys = keys
                linkGeneration = generation
                let code = keys.suffix(4).map { String(format: "%02X", $0) }.joined()
                resolve(pair.publicKey.x963Representation.base64EncodedString() + "." + code)
                return
            }
            guard let keys = linkKeys, linkGeneration == generation else { throw URLError(.badURL) }
            if op == "seal" {
                let box = try AES.GCM.seal(Data(payload.utf8), using: SymmetricKey(data: keys.prefix(32)))
                guard let packet = box.combined else { throw URLError(.badURL) }
                resolve(packet.base64EncodedString())
            } else {
                guard op == "open", let packet = Data(base64Encoded: payload) else { throw URLError(.badURL) }
                let box = try AES.GCM.SealedBox(combined: packet)
                let data = try AES.GCM.open(box, using: SymmetricKey(data: keys[32..<64]))
                resolve(String(decoding: data, as: UTF8.self))
            }
        } catch { reject("LINK_FAILED", "Browser link unavailable", nil) }
    }

    @objc
    public func confirmGuardFrame(_ generation: Double, state: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            let snap = self.fsm.snapshot()
            let valid = UIApplication.shared.applicationState == .active && !UIScreen.main.isCaptured && Double(snap.sessionGeneration) == generation && snap.state.rawValue == state
            if valid { SceneDelegate.setPrivacyCoverVisible(false) }
            resolve(valid)
        }
    }

    @objc
    public func requestMediaPermission(_ kind: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            if kind == "notifications" {
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in resolve(granted) }
                return
            }
            guard kind == "camera" || kind == "microphone" else { reject("INVALID_PERMISSION", "Unsupported permission", nil); return }
            let media: AVMediaType = kind == "camera" ? .video : .audio
            switch AVCaptureDevice.authorizationStatus(for: media) {
            case .authorized: resolve(true)
            case .notDetermined: AVCaptureDevice.requestAccess(for: media) { granted in resolve(granted) }
            default: resolve(false)
            }
        }
    }

    @objc
    public func getGuardSnapshot(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let saved = UserDefaults.standard.string(forKey: Self.modeKey)
        let current = fsm.snapshot()
        if let saved, current.state == .locked, current.lastReason == .initial {
            fsm.setMode(ProtectionMode(rawValue: saved) ?? .high)
        }
        var result = fsm.snapshot().toDictionary()
        result["profileReady"] = saved != nil
        resolve(result)
    }

    @objc
    public func initializeIdentity(
        _ mode: String,
        acceptedTermsVersion: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard UserDefaults.standard.string(forKey: Self.modeKey) == nil else {
            reject("ALREADY_SET_UP", "Unlock your existing profile", nil)
            return
        }
        fsm.setMode(ProtectionMode(rawValue: mode) ?? .high)
        requestUnlockInternal(settingsOnly: false, resolve: resolve, reject: reject)
    }

    @objc
    public func requestUnlock(
        _ generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        requestUnlockInternal(settingsOnly: false, resolve: resolve, reject: reject)
    }

    @objc
    public func switchToStandardMode(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        fsm.setMode(.standard)
        requestUnlockInternal(settingsOnly: false, resolve: resolve, reject: reject)
    }

    @objc
    public func requestSettingsUnlock(
        _ generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let gen = fsm.beginBiometricAuth()
        keychain.authenticateAndLoadOrCreateMasterKey(reason: "Unlock Seyru Privacy Settings") { result in
            switch result {
            case .success(var key):
                key.resetBytes(in: 0..<key.count)
                let ok = self.fsm.onBiometricSuccess(callbackGeneration: gen, settingsOnly: true)
                resolve(["authorized": ok, "generation": Double(self.fsm.snapshot().sessionGeneration)])
            case .failure(let err):
                self.fsm.onBiometricFailure(callbackGeneration: gen)
                reject("AUTH_FAILED", err.localizedDescription, err)
            }
        }
    }

    private func requestUnlockInternal(
        settingsOnly: Bool,
        resolve: @escaping RCTPromiseResolveBlock,
        reject: @escaping RCTPromiseRejectBlock
    ) {
        let gen = fsm.beginBiometricAuth()
        keychain.authenticateAndLoadOrCreateMasterKey(reason: "Unlock Seyru conversations") { result in
            switch result {
            case .success(let key):
                guard self.fsm.onBiometricSuccess(callbackGeneration: gen, settingsOnly: settingsOnly) else {
                    reject("STALE_SESSION", "Please unlock again", nil)
                    return
                }
                self.transientMasterKey = key
                let snap = self.fsm.snapshot()
                if snap.state == .checking {
                    self.cameraGuard.start(generation: snap.sessionGeneration)

                }
                resolve(snap.toDictionary())
            case .failure(let err):
                self.fsm.onBiometricFailure(callbackGeneration: gen)
                reject("AUTH_FAILED", err.localizedDescription, err)
            }
        }
    }

    @objc
    public func lockNow(
        _ reason: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        resolve(fsm.lock(reason: .userLock).toDictionary())
    }

    @objc
    public func setProtectionMode(
        _ mode: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Must be unlocked to change mode", nil)
            return
        }
        let selected = ProtectionMode(rawValue: mode) ?? .high
        UserDefaults.standard.set(selected.rawValue, forKey: Self.modeKey)
        fsm.setMode(selected)
        resolve(fsm.snapshot().toDictionary())
    }

    @objc
    public func listContacts(
        _ generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        database?.sweepExpired(nowMs: nowMs)
        let rows = database?.listContacts() ?? []
        let mapped = rows.map { c -> [String: Any] in
            var dict: [String: Any] = [
                "routeId": c.routeId,
                "localAlias": c.localAlias,
                "verified": c.verified,
                "identityChanged": c.identityChanged,
                "blocked": c.blocked,
                "unreadCount": c.unreadCount,
                "unreadKind": c.unreadKind,
                "strictestMode": c.strictestMode,
            ]
            if let key = transientMasterKey,
               let raw = try? database?.getUnsealedSignalState(masterKey: key, stateKey: "peer_profile_v1:\(c.routeId)"),
               let obj = try? JSONSerialization.jsonObject(with: raw) as? [String: Any] {
                if let name = obj["displayName"] as? String, !name.isEmpty { dict["peerDisplayName"] = name }
                if let photo = obj["photoDataUri"] as? String, !photo.isEmpty, isValidProfilePhotoDataUri(photo) {
                    dict["peerPhotoDataUri"] = photo
                }
            }
            return dict
        }
        resolve(mapped)
    }

    private func launchQrGalleryPicker(
        _ resolve: @escaping RCTPromiseResolveBlock,
        _ reject: @escaping RCTPromiseRejectBlock
    ) {
        DispatchQueue.main.async {
            guard let vc = self.window?.rootViewController, self.picker == nil else {
                resolve("")
                return
            }
            let sheet = UIDocumentPickerViewController(forOpeningContentTypes: [.image], asCopy: true)
            let choice = FileChoice { url in
                self.picker = nil
                guard let url = url else { resolve(""); return }
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url),
                      let image = UIImage(data: data),
                      let cgImage = image.cgImage,
                      let ticket = SeyruCameraGuard.decodeQr(from: cgImage) else {
                    resolve("")
                    return
                }
                self.pendingQrTicket = (ticket, Date().addingTimeInterval(120))
                resolve(ticket)
            }
            self.picker = choice
            sheet.delegate = choice
            vc.present(sheet, animated: true)
        }
    }

    private func loadOrCreatePermanentId(master: Data, db: SeyruDatabase) throws -> [String: Any] {
        if let raw = try? db.getUnsealedSignalState(masterKey: master, stateKey: "my_permanent_id_v1"),
           let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any] {
            return obj
        }
        let code = SeyruCrossPair.newPermanentCode()
        let core = try SeyruCrossPair.normalizeCodeCore(code)
        let kp = SeyruCrossPair.generateKeyPair()
        let obj: [String: Any] = [
            "code": code,
            "core": core,
            "pubB64": kp.pubB64,
            "privB64": kp.privRawB64,
            "ownerSecret": SeyruCrossPair.randomOwnerSecret(),
        ]
        try savePermanentId(master: master, db: db, obj: obj)
        return obj
    }

    private func savePermanentId(master: Data, db: SeyruDatabase, obj: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: obj)
        try db.putSealedSignalState(masterKey: master, stateKey: "my_permanent_id_v1", plaintext: data)
    }

    @objc
    public func pairDevice(_ op: String, payload: String, generation: Double, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let master = requireUnlockedKey(generation: generation, reject: reject) else { return }
        do {
            guard let db = database, let engine = signalEngine, payload.utf8.count <= 30000,
                  let p = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String:Any] else { throw invalid }
            let gen = UInt64(max(0,generation))
            let current = fsm.snapshot().mode
            if op == "stop" { cameraGuard.endScan(); resolve(""); return }
            if op == "xp_get" {
                let me = try loadOrCreatePermanentId(master: master, db: db)
                let core = me["core"] as? String ?? ""
                let out: [String: Any] = [
                    "code": me["code"] as? String ?? "",
                    "codeDigestHex": SeyruCrossPair.handleCodeDigestHex(core),
                    "ownerSecret": me["ownerSecret"] as? String ?? "",
                    "ownerDigestHex": SeyruCrossPair.sha256Hex(me["ownerSecret"] as? String ?? ""),
                    "pubB64": me["pubB64"] as? String ?? "",
                    "inboxRouteId": me["inboxRouteId"] as? String ?? "",
                    "inboxReadCap": me["inboxReadCap"] as? String ?? "",
                    "inboxWriteCap": me["inboxWriteCap"] as? String ?? "",
                    "registered": (me["registered"] as? Bool) ?? false,
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "xp_save_inbox" {
                var me = try loadOrCreatePermanentId(master: master, db: db)
                guard let routeId = p["routeId"] as? String,
                      let readCap = p["readCap"] as? String,
                      let writeCap = p["writeCap"] as? String else { throw invalid }
                me["inboxRouteId"] = routeId
                me["inboxReadCap"] = readCap
                me["inboxWriteCap"] = writeCap
                me["registered"] = (p["registered"] as? Bool) ?? true
                try savePermanentId(master: master, db: db, obj: me)
                let core = me["core"] as? String ?? ""
                let cardObj: [String: Any] = [
                    "v": 1,
                    "routeId": routeId,
                    "writeCap": writeCap,
                    "pubB64": me["pubB64"] as? String ?? "",
                    "proto": "xpair-v1",
                ]
                let cardJson = String(decoding: try JSONSerialization.data(withJSONObject: cardObj), as: UTF8.self)
                let cardEnc = try SeyruCrossPair.sealBase64(key32: SeyruCrossPair.handleKey32(core), plaintextUtf8: cardJson)
                let out: [String: String] = [
                    "code": me["code"] as? String ?? "",
                    "codeDigestHex": SeyruCrossPair.handleCodeDigestHex(core),
                    "ownerDigestHex": SeyruCrossPair.sha256Hex(me["ownerSecret"] as? String ?? ""),
                    "cardEnc": cardEnc,
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "xp_code_digest" {
                let core = try SeyruCrossPair.normalizeCodeCore(p["code"] as? String ?? "")
                let out: [String: String] = [
                    "code": SeyruCrossPair.formatCode(core),
                    "codeDigestHex": SeyruCrossPair.handleCodeDigestHex(core),
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "xp_open_card" {
                let core = try SeyruCrossPair.normalizeCodeCore(p["code"] as? String ?? "")
                let cardEnc = p["cardEnc"] as? String ?? ""
                resolve(try SeyruCrossPair.openBase64(key32: SeyruCrossPair.handleKey32(core), combinedB64: cardEnc))
                return
            }
            if op == "xp_add_contact" {
                let me = try loadOrCreatePermanentId(master: master, db: db)
                guard let peerRouteId = p["peerRouteId"] as? String,
                      let peerWriteCap = p["peerWriteCap"] as? String,
                      let peerPubB64 = p["peerPubB64"] as? String,
                      let localRouteId = p["localRouteId"] as? String,
                      let localReadCap = p["localReadCap"] as? String,
                      let localWriteCap = p["localWriteCap"] as? String,
                      let myPub = me["pubB64"] as? String,
                      let myPriv = me["privB64"] as? String,
                      peerRouteId != localRouteId, peerPubB64 != myPub else { throw invalid }
                let rawAlias = (p["alias"] as? String ?? "New contact").trimmingCharacters(in: .whitespacesAndNewlines)
                let alias = String((rawAlias.isEmpty ? "New contact" : rawAlias).prefix(48))
                let mode = p["mode"] as? String ?? "standard"
                let sharedKey = try SeyruCrossPair.deriveSharedKey32(privRawB64: myPriv, myPubB64: myPub, peerPubB64: peerPubB64)
                try db.putSealedSignalState(masterKey: master, stateKey: "xpair_key_v1:\(localRouteId)", plaintext: Data(sharedKey.base64EncodedString().utf8))
                try db.putSealedSignalState(masterKey: master, stateKey: "xpair_pub_v1:\(peerPubB64)", plaintext: Data(localRouteId.utf8))
                try engine.saveRouteCaps(masterKey: master, caps: RouteCapConfig(
                    routeId: localRouteId,
                    readCapability: localReadCap,
                    writeCapability: localWriteCap,
                    peerWriteRouteId: peerRouteId,
                    peerWriteCapability: peerWriteCap,
                    mode: mode,
                    afterSeq: 0
                ))
                db.upsertContact(routeId: localRouteId, alias: alias, fp: SeyruCrossPair.sha256Hex(peerPubB64), mode: mode, nowMs: Int64(Date().timeIntervalSince1970 * 1000))
                let knockInnerObj: [String: String] = [
                    "type": "xpair",
                    "routeId": localRouteId,
                    "writeCap": localWriteCap,
                    "pubB64": myPub,
                    "name": alias,
                ]
                let knockInner = String(decoding: try JSONSerialization.data(withJSONObject: knockInnerObj), as: UTF8.self)
                let knockCt = try SeyruCrossPair.sealBase64(key32: sharedKey, plaintextUtf8: knockInner)
                let knockWireObj: [String: Any] = ["xp": 1, "fromPub": myPub, "ct": knockCt]
                let knockWireData = try JSONSerialization.data(withJSONObject: knockWireObj)
                let out: [String: String] = [
                    "routeId": localRouteId,
                    "peerRouteId": peerRouteId,
                    "peerWriteCap": peerWriteCap,
                    "knockEnvelopeBase64": knockWireData.base64EncodedString(),
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "xp_delete_info" {
                guard let raw = try? db.getUnsealedSignalState(masterKey: master, stateKey: "my_permanent_id_v1"),
                      let me = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
                      let core = me["core"] as? String else {
                    resolve("")
                    return
                }
                let out: [String: String] = [
                    "routeId": me["inboxRouteId"] as? String ?? "",
                    "codeDigestHex": SeyruCrossPair.handleCodeDigestHex(core),
                    "ownerSecret": me["ownerSecret"] as? String ?? "",
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "labOwner" {
                let b = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
                resolve(b)
                return
            }
            if op == "newId" {
                let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
                var bytes = [UInt8](repeating: 0, count: 10)
                _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
                let chars = bytes.map { alphabet[Int($0) % alphabet.count] }
                resolve("SRY-\(String(chars[0..<5]))-\(String(chars[5..<10]))")
                return
            }
            if op == "deriveId" {
                let raw = (p["code"] as? String ?? "")
                    .uppercased()
                    .replacingOccurrences(of: "O", with: "0")
                    .replacingOccurrences(of: "I", with: "1")
                    .replacingOccurrences(of: "L", with: "1")
                    .filter { $0.isASCII && ($0.isNumber || $0.isLetter) }
                let core = raw.hasPrefix("SRY") && raw.count == 13 ? String(raw.dropFirst(3)) : raw
                let allowed = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
                guard core.count == 10, core.allSatisfy({ allowed.contains($0) }) else { throw invalid }
                let formatted = "SRY-\(core.prefix(5))-\(core.suffix(5))"
                func shaData(_ s: String) -> Data { Data(SHA256.hash(data: Data(s.utf8))) }
                func b64url(_ d: Data) -> String {
                    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
                }
                func shaHex(_ s: String) -> String {
                    SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
                }
                let derivedKey = b64url(shaData("seyru-bundle-key-v1|\(core)"))
                let derivedSecret = b64url(shaData("seyru-secret-v1|\(core)"))
                let out: [String: String] = [
                    "code": formatted,
                    "key": derivedKey,
                    "secret": derivedSecret,
                    "digest": shaHex(derivedSecret),
                    "codeDigest": shaHex("seyru-code-v1|\(core)"),
                ]
                resolve(String(decoding: try JSONSerialization.data(withJSONObject: out), as: UTF8.self))
                return
            }
            if op == "pickQr" {
                launchQrGalleryPicker(resolve, reject)
                return
            }
            if op == "claimQr" {
                let saved = pendingQrTicket
                pendingQrTicket = nil
                if let saved = saved, saved.1 > Date() {
                    resolve(saved.0)
                } else {
                    resolve("")
                }
                return
            }
            if op == "scan" {
                cameraGuard.scan(generation: gen, rear: true, onPickGallery: {
                    self.launchQrGalleryPicker(resolve, reject)
                }) { resolve($0) }
                return
            }
            if op == "qr" {
                guard let text = p["text"] as? String, (16...220).contains(text.count),
                      let filter = CIFilter(name:"CIQRCodeGenerator") else { throw invalid }
                filter.setValue(Data(text.utf8), forKey:"inputMessage")
                guard let output = filter.outputImage?.transformed(by:CGAffineTransform(scaleX:10,y:10)),
                      let cg = CIContext().createCGImage(output, from:output.extent),
                      let png = UIImage(cgImage:cg).pngData() else { throw invalid }
                resolve(png.base64EncodedString())
                return
            }
            func fresh() -> String {
                SymmetricKey(size:.bits256).withUnsafeBytes { Data($0) }.base64EncodedString()
                    .replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_").replacingOccurrences(of:"=",with:"")
            }
            func hash(_ s: String) -> String {
                SHA256.hash(data:Data(s.utf8)).map { String(format:"%02x",$0) }.joined()
            }
            guard let role = p["role"] as? String, ["creator","redeemer"].contains(role),
                  let mode = p["mode"] as? String, mode == current.rawValue,
                  let route = p["route"] as? String, route.range(of:"^[a-f0-9]{32}$",options:.regularExpression) != nil,
                  let raw = p["key"] as? String else { throw invalid }
            let kt = raw.isEmpty ? fresh() : raw
            guard let key = Data(base64Encoded:kt.replacingOccurrences(of:"-",with:"+").replacingOccurrences(of:"_",with:"/")+"="), key.count == 32 else { throw invalid }
            if op == "pack" {
                guard let write = p["write"] as? String else { throw invalid }
                let json = try engine.exportPreKeyBundleJson(masterKey:master,routeId:route,writeCapability:write)
                guard var obj = try JSONSerialization.jsonObject(with:Data(json.utf8)) as? [String:Any] else { throw invalid }
                obj["role"] = role
                obj["mode"] = mode
                let sealed = try db.seal(masterKey:key,plaintext:JSONSerialization.data(withJSONObject:obj))
                let secret = fresh()
                let out = ["secret":secret,"digest":hash(secret),"key":kt,"sealed":sealed.base64EncodedString()]
                resolve(String(decoding:try JSONSerialization.data(withJSONObject:out),as:UTF8.self))
                return
            }
            func openBundle(_ text:String) throws -> [String:Any] {
                guard let bytes = Data(base64Encoded:text), (29...9000).contains(bytes.count),
                      let obj = try JSONSerialization.jsonObject(with:db.unseal(masterKey:key,combined:bytes)) as? [String:Any] else { throw self.invalid }
                return obj
            }
            guard let mine = p["mine"] as? String, let sealed = p["sealed"] as? String,
                  let invite = p["invite"] as? String, let peer = p["peer"] as? String, peer != route,
                  let until = p["until"] as? Double, until > wallTime else { throw invalid }
            let local = try openBundle(mine)
            let remote = try openBundle(sealed)
            let creator = role == "creator"
            guard local["role"] as? String == role, local["routeId"] as? String == route,
                  remote["role"] as? String == (creator ? "redeemer" : "creator"),
                  remote["mode"] as? String == mode, local["mode"] as? String == mode,
                  remote["routeId"] as? String == peer, remote["deviceId"] as? Int == 1,
                  let identity = remote["identityKeyB64"] as? String, Data(base64Encoded:identity)?.count == 33,
                  identity != local["identityKeyB64"] as? String, let write = remote["writeCapability"] as? String,
                  write.range(of:"^[A-Za-z0-9_-]{43}$",options:.regularExpression) != nil else { throw invalid }
            let ordered = creator ? mine+"|"+sealed : sealed+"|"+mine
            let digits = Array(hash("seyru-pair-v2|"+invite+"|"+ordered).prefix(24).uppercased())
            let code = stride(from:0,to:24,by:4).map { String(digits[$0..<($0+4)]) }.joined(separator:" ")
            if op == "inspect" { resolve(code); return }
            guard op == "finish", let alias = (p["alias"] as? String)?.trimmingCharacters(in:.whitespacesAndNewlines),
                  (1...48).contains(alias.count), let read = p["read"] as? String, let own = p["write"] as? String,
                  local["writeCapability"] as? String == own,
                  !db.listContacts().contains(where:{ $0.routeId == route || $0.peerIdentityFp == hash(identity) }) else { throw invalid }
            let bundle = String(decoding:try JSONSerialization.data(withJSONObject:remote),as:UTF8.self)
            let result = try engine.establishPeerSession(masterKey:master,localRouteId:route,peerWriteRouteId:peer,peerWriteCapability:write,bundleJson:bundle,mode:mode,readCapability:read,localWriteCapability:own)
            guard result.verified, fsm.isVisible(expectedGeneration:gen) else { throw invalid }
            db.upsertContact(routeId:route,alias:alias,fp:hash(identity),mode:mode,nowMs:Int64(wallTime))
            guard db.listContacts().contains(where:{ $0.routeId == route && $0.verified }) else { throw invalid }
            resolve(code)
        } catch { reject("PAIR_FAILED","Could not verify this invitation. Check for an existing contact or request a fresh code.",nil) }
    }

    @objc
    public func renameContact(
        _ routeId: String,
        localAlias: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        database?.renameContact(routeId: routeId, alias: localAlias.trimmingCharacters(in: .whitespacesAndNewlines))
        resolve(nil)
    }

    @objc
    public func blockContact(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        if let key = transientMasterKey { _ = try? sweep(routeId, key, "", erase: true) }
        database?.setBlocked(routeId: routeId, blocked: true)
        resolve(nil)
    }

    @objc
    public func unblockContact(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        database?.setBlocked(routeId: routeId, blocked: false)
        resolve(nil)
    }

    @objc
    public func removeContact(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        if let key = transientMasterKey { _ = try? sweep(routeId, key, "", erase: true) }
        database?.deleteSignalStates(prefix: "peer_profile_v1:\(routeId)")
        database?.removeContact(routeId: routeId)
        resolve(nil)
    }

    @objc
    public func clearConversation(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        if let key = transientMasterKey { _ = try? sweep(routeId, key, "", erase: true) }
        database?.clearAllForRoute(routeId: routeId)
        resolve(nil)
    }

    private func isMaximumRoute(_ routeId: String) -> Bool {
        if fsm.snapshot().mode == .maximum { return true }
        return database?.listContacts().contains(where: { $0.routeId == routeId && $0.strictestMode == "maximum" }) ?? false
    }

    private func normalizeRetention(_ raw: String?) -> String {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "6h": return "6h"
        case "24h": return "24h"
        default: return "after_view"
        }
    }

    private func saveRetentionMode(master: Data, routeId: String, mode: String) {
        try? database?.putSealedSignalState(masterKey: master, stateKey: "retention_v1:\(routeId)", plaintext: Data(normalizeRetention(mode).utf8))
    }

    private func loadRetentionMode(master: Data, routeId: String) -> String {
        guard let raw = try? database?.getUnsealedSignalState(masterKey: master, stateKey: "retention_v1:\(routeId)"),
              let s = String(data: raw, encoding: .utf8) else { return "after_view" }
        return normalizeRetention(s)
    }

    private func retentionTtlMs(_ mode: String) -> Int64 {
        switch mode {
        case "6h": return 6 * 3_600_000
        case "24h": return 24 * 3_600_000
        default: return 0
        }
    }

    @objc
    public func openConversation(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        activeLiveRoutes.insert(routeId)
        if isMaximumRoute(routeId) {
            let list = volatileMaxMessages[routeId] ?? []
            resolve(list.map { messageRowToDict($0.0, ephemeralLabel: $0.1) })
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        database?.sweepExpired(nowMs: nowMs)
        let ttl = retentionTtlMs(loadRetentionMode(master: key, routeId: routeId))
        let rows = (database?.listMessages(routeId: routeId, nowMs: nowMs) ?? []).filter { row in
            ttl == 0 || nowMs < row.createdAtMs + ttl
        }
        let mapped = rows.map { row -> [String: Any] in
            var label: String?
            if row.kind == "text", let pt = try? database?.unseal(masterKey: key, combined: row.sealedPayload) {
                label = String(data: pt, encoding: .utf8)
            }
            return messageRowToDict(row, ephemeralLabel: label)
        }
        resolve(mapped)
    }

    @objc
    public func closeConversation(
        _ routeId: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let liveIds = ram.filter { $0.value.meta["route"] as? String == routeId }.map { $0.key }
        for id in liveIds { discard(id) }
        activeLiveRoutes.remove(routeId)
        volatileMaxMessages.removeValue(forKey: routeId)
        let retention = transientMasterKey.map { loadRetentionMode(master: $0, routeId: routeId) } ?? "after_view"
        if retention == "after_view" {
            database?.clearAllForRoute(routeId: routeId)
        }
        resolve(nil)
    }

    @objc
    public func sendEncryptedText(
        _ routeId: String,
        draftText: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let isMax = isMaximumRoute(routeId)
        let expMs = nowMs + (isMax ? 60_000 : 24 * 60 * 60_000)
        let handle = UUID().uuidString
        if isMax {
            let row = MessageRow(
                messageHandle: handle,
                routeId: routeId,
                direction: "out",
                kind: "text",
                status: "queued",
                sealedPayload: Data(),
                viewOnceSeconds: 0,
                consumed: false,
                createdAtMs: nowMs,
                expiresAtMs: expMs
            )
            var list = volatileMaxMessages[routeId] ?? []
            list.append((row, draftText))
            volatileMaxMessages[routeId] = list
            resolve(messageRowToDict(row, ephemeralLabel: draftText))
            return
        }
        let sealed = (try? database?.seal(masterKey: key, plaintext: Data(draftText.utf8))) ?? Data()
        let row = MessageRow(
            messageHandle: handle,
            routeId: routeId,
            direction: "out",
            kind: "text",
            status: "queued",
            sealedPayload: sealed,
            viewOnceSeconds: 0,
            consumed: false,
            createdAtMs: nowMs,
            expiresAtMs: expMs
        )
        database?.insertMessage(row)
        resolve(messageRowToDict(row, ephemeralLabel: draftText))
    }

    @objc
    public func buildLocalPreKeyBundle(
        _ routeId: String,
        writeCapability: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        do {
            let bundle = try engine.exportPreKeyBundleJson(masterKey: key, routeId: routeId, writeCapability: writeCapability)
            resolve(bundle)
        } catch {
            reject("SIGNAL_BUNDLE_ERROR", error.localizedDescription, error)
        }
    }

    @objc
    public func establishPeerSignalSession(
        _ routeId: String,
        readCapability: String,
        writeCapability: String,
        peerWriteRouteId: String,
        peerWriteCapability: String,
        bundleJson: String,
        mode: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        do {
            let res = try engine.establishPeerSession(
                masterKey: key,
                localRouteId: routeId,
                peerWriteRouteId: peerWriteRouteId,
                peerWriteCapability: peerWriteCapability,
                bundleJson: bundleJson,
                mode: mode,
                readCapability: readCapability,
                localWriteCapability: writeCapability
            )
            resolve(["safetyCode": res.safetyCode, "verified": res.verified])
        } catch {
            reject("SIGNAL_SESSION_ERROR", error.localizedDescription, error)
        }
    }

    @objc
    public func prepareOutgoingSignalEnvelope(
        _ routeId: String,
        kind: String,
        bodyText: String,
        deliveryId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        let liveOnly = isMaximumRoute(routeId)
        if liveOnly && kind != "text" && kind != "receipt" && kind != "attachment" && kind != "profile" && kind != "call" && kind != "retention" {
            reject("UNSUPPORTED_LIVE_MEDIA", "Maximum mode allows ephemeral text only", nil)
            return
        }
        do {
            if kind == "retention" { saveRetentionMode(master: key, routeId: routeId, mode: bodyText) }
            let body = kind == "attachment" ? try mediaBody(routeId, bodyText, key, incoming: false, live: liveOnly) : bodyText
            let wire: EncryptedWireEnvelope
            if let xpKeyRaw = try? database?.getUnsealedSignalState(masterKey: key, stateKey: "xpair_key_v1:\(routeId)"),
               let xpKeyStr = String(data: xpKeyRaw, encoding: .utf8),
               let xpKey = Data(base64Encoded: xpKeyStr),
               let db = database,
               let caps = engine.loadRouteCaps(masterKey: key, routeId: routeId) {
                let me = try loadOrCreatePermanentId(master: key, db: db)
                let myPub = me["pubB64"] as? String ?? ""
                var innerObj: [String: String] = [
                    "type": kind,
                    "deliveryId": deliveryId,
                    "body": body,
                    "text": kind == "text" ? body : "",
                ]
                if kind == "retention" { innerObj["mode"] = normalizeRetention(body) }
                let innerJson = String(decoding: try JSONSerialization.data(withJSONObject: innerObj), as: UTF8.self)
                let ct = try SeyruCrossPair.sealBase64(key32: xpKey, plaintextUtf8: innerJson)
                let outerData = try JSONSerialization.data(withJSONObject: ["xp": 1, "fromPub": myPub, "ct": ct])
                wire = EncryptedWireEnvelope(
                    routeId: routeId,
                    peerRouteId: caps.peerWriteRouteId,
                    writeCapability: caps.peerWriteCapability,
                    envelopeBase64: outerData.base64EncodedString(),
                    ciphertextType: 99
                )
            } else {
                wire = try engine.encryptOutgoing(
                    masterKey: key,
                    routeId: routeId,
                    kind: kind,
                    bodyText: body,
                    deliveryId: deliveryId
                )
            }
            let handle = UUID().uuidString
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if kind == "text" {
                let expMs = nowMs + (liveOnly ? 60_000 : 24 * 60 * 60_000)
                if liveOnly {
                    let row = MessageRow(
                        messageHandle: handle,
                        routeId: routeId,
                        direction: "out",
                        kind: "text",
                        status: "queued",
                        sealedPayload: Data(),
                        viewOnceSeconds: 0,
                        consumed: false,
                        createdAtMs: nowMs,
                        expiresAtMs: expMs
                    )
                    var list = volatileMaxMessages[routeId] ?? []
                    list.append((row, bodyText))
                    volatileMaxMessages[routeId] = list
                    deliveryToHandleMap[deliveryId] = (handle, true)
                } else {
                    let sealed = try database?.seal(masterKey: key, plaintext: Data(bodyText.utf8)) ?? Data()
                    let row = MessageRow(
                        messageHandle: handle,
                        routeId: routeId,
                        direction: "out",
                        kind: "text",
                        status: "queued",
                        sealedPayload: sealed,
                        viewOnceSeconds: 0,
                        consumed: false,
                        createdAtMs: nowMs,
                        expiresAtMs: expMs
                    )
                    database?.insertMessage(row)
                    deliveryToHandleMap[deliveryId] = (handle, false)
                }
            }
            resolve([
                "routeId": wire.routeId,
                "peerRouteId": wire.peerRouteId,
                "writeCapability": wire.writeCapability,
                "envelopeBase64": wire.envelopeBase64,
                "ciphertextType": Int(wire.ciphertextType),
                "liveOnly": liveOnly,
                "messageHandle": handle,
            ])
        } catch {
            reject("SIGNAL_ENCRYPT_ERROR", error.localizedDescription, error)
        }
    }

    @objc
    public func markMessageSent(
        _ messageHandle: String,
        seq: Double,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        for (rid, list) in volatileMaxMessages {
            if let idx = list.firstIndex(where: { $0.0.messageHandle == messageHandle }) {
                let old = list[idx].0
                let updated = MessageRow(
                    messageHandle: old.messageHandle,
                    routeId: old.routeId,
                    direction: old.direction,
                    kind: old.kind,
                    status: old.status == "delivered" ? "delivered" : "awaiting_ack",
                    sealedPayload: old.sealedPayload,
                    viewOnceSeconds: old.viewOnceSeconds,
                    consumed: old.consumed,
                    createdAtMs: old.createdAtMs,
                    expiresAtMs: old.expiresAtMs
                )
                var mutable = list
                mutable[idx] = (updated, list[idx].1)
                volatileMaxMessages[rid] = mutable
                resolve(messageRowToDict(updated, ephemeralLabel: list[idx].1))
                return
            }
        }
        guard let row = database?.getMessage(messageHandle: messageHandle) else {
            reject("UNKNOWN", "Message handle not found", nil)
            return
        }
        if row.status != "delivered" { database?.updateMessageStatus(messageHandle: messageHandle, newStatus: "awaiting_ack") }
        let updated = MessageRow(
            messageHandle: row.messageHandle,
            routeId: row.routeId,
            direction: row.direction,
            kind: row.kind,
            status: row.status == "delivered" ? "delivered" : "awaiting_ack",
            sealedPayload: row.sealedPayload,
            viewOnceSeconds: row.viewOnceSeconds,
            consumed: row.consumed,
            createdAtMs: row.createdAtMs,
            expiresAtMs: row.expiresAtMs
        )
        var label: String?
        if row.kind == "text", let pt = try? database?.unseal(masterKey: key, combined: row.sealedPayload) {
            label = String(data: pt, encoding: .utf8)
        }
        resolve(messageRowToDict(updated, ephemeralLabel: label))
    }

    @objc
    public func receiveIncomingSignalEnvelope(
        _ routeId: String,
        seq: Double,
        deliveryId: String,
        payloadBase64: String,
        liveOnly: Bool,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        let isMax = liveOnly || isMaximumRoute(routeId)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let replayKey = "\(routeId):\(deliveryId)"
        if isMax {
            if volatileReplayIds.contains(replayKey) {
                resolve(["handled": false])
                return
            }
        } else {
            if database?.hasReplayMarker(marker: replayKey, nowMs: nowMs) == true {
                resolve(["handled": false])
                return
            }
        }

        do {
            let decKind: String
            let decBody: String
            var effectiveRouteId = routeId
            if let db = database,
               let rawWireData = Data(base64Encoded: payloadBase64),
               let xpOuter = (try? JSONSerialization.jsonObject(with: rawWireData)) as? [String: Any],
               (xpOuter["xp"] as? Int) == 1,
               let fromPub = xpOuter["fromPub"] as? String,
               let ct = xpOuter["ct"] as? String {
                let me = try loadOrCreatePermanentId(master: key, db: db)
                let myPub = me["pubB64"] as? String ?? ""
                let myPriv = me["privB64"] as? String ?? ""
                let mappedRoute = (try? db.getUnsealedSignalState(masterKey: key, stateKey: "xpair_pub_v1:\(fromPub)"))
                    .flatMap { String(data: $0, encoding: .utf8) }
                let storedKey: Data? = (mappedRoute ?? Optional(routeId)).flatMap { rid in
                    (try? db.getUnsealedSignalState(masterKey: key, stateKey: "xpair_key_v1:\(rid)"))
                        .flatMap { String(data: $0, encoding: .utf8) }
                        .flatMap { Data(base64Encoded: $0) }
                }
                let xpKey = try storedKey ?? SeyruCrossPair.deriveSharedKey32(privRawB64: myPriv, myPubB64: myPub, peerPubB64: fromPub)
                let innerStr = try SeyruCrossPair.openBase64(key32: xpKey, combinedB64: ct)
                guard let inner = try JSONSerialization.jsonObject(with: Data(innerStr.utf8)) as? [String: Any],
                      let innerType = inner["type"] as? String else { throw invalid }
                if innerType == "xpair" {
                    guard let peerRouteId = inner["routeId"] as? String,
                          let peerWriteCap = inner["writeCap"] as? String else { throw invalid }
                    let rawName = (inner["name"] as? String ?? "New contact").trimmingCharacters(in: .whitespacesAndNewlines)
                    let peerName = String((rawName.isEmpty ? "New contact" : rawName).prefix(48))
                    let shared = try SeyruCrossPair.deriveSharedKey32(privRawB64: myPriv, myPubB64: myPub, peerPubB64: fromPub)
                    try db.putSealedSignalState(masterKey: key, stateKey: "xpair_key_v1:\(peerRouteId)", plaintext: Data(shared.base64EncodedString().utf8))
                    try db.putSealedSignalState(masterKey: key, stateKey: "xpair_pub_v1:\(fromPub)", plaintext: Data(peerRouteId.utf8))
                    let modeStr = fsm.snapshot().mode.rawValue
                    try engine.saveRouteCaps(masterKey: key, caps: RouteCapConfig(
                        routeId: peerRouteId,
                        readCapability: me["inboxReadCap"] as? String ?? "",
                        writeCapability: me["inboxWriteCap"] as? String ?? "",
                        peerWriteRouteId: peerRouteId,
                        peerWriteCapability: peerWriteCap,
                        mode: modeStr,
                        afterSeq: 0
                    ))
                    db.upsertContact(routeId: peerRouteId, alias: peerName, fp: SeyruCrossPair.sha256Hex(fromPub), mode: modeStr, nowMs: nowMs)
                    if isMax { volatileReplayIds.insert(replayKey) }
                    else { db.recordReplayMarker(marker: replayKey, expiresAtMs: nowMs + 48 * 60 * 60_000) }
                    resolve(["handled": true, "profileUpdatedRouteId": peerRouteId])
                    return
                }
                if let mappedRoute = mappedRoute { effectiveRouteId = mappedRoute }
                guard ["text", "receipt", "attachment", "profile", "call", "retention"].contains(innerType) else { throw invalid }
                decKind = innerType
                if innerType == "retention" {
                    decBody = inner["mode"] as? String ?? inner["body"] as? String ?? "after_view"
                } else if let b = inner["body"] as? String, !b.isEmpty {
                    decBody = b
                } else if innerType == "text" {
                    decBody = inner["text"] as? String ?? ""
                } else if innerType == "receipt" {
                    decBody = inner["targetDeliveryId"] as? String ?? inner["body"] as? String ?? ""
                } else {
                    decBody = innerStr
                }
            } else {
                let dec = try engine.decryptIncoming(masterKey: key, routeId: routeId, envelopeBase64: payloadBase64)
                guard dec.targetDeliveryId == deliveryId, ["text","receipt","attachment","profile","call","retention"].contains(dec.kind) else { throw invalid }
                decKind = dec.kind
                decBody = dec.bodyText
            }
            if isMax { volatileReplayIds.insert(replayKey) }
            else { database?.recordReplayMarker(marker:replayKey, expiresAtMs:nowMs + 48 * 60 * 60_000) }
            if decKind == "retention" {
                let modeVal = normalizeRetention(decBody)
                saveRetentionMode(master: key, routeId: effectiveRouteId, mode: modeVal)
                resolve(["handled": true, "routeId": effectiveRouteId, "retentionMode": modeVal])
                return
            }
            if decKind == "call" {
                resolve(["handled": true, "routeId": effectiveRouteId, "callSignal": decBody])
                return
            }
            if decKind == "profile" {
                guard let obj = try JSONSerialization.jsonObject(with: Data(decBody.utf8)) as? [String: Any] else { throw invalid }
                let pName = String(((obj["displayName"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
                let pPhoto = (obj["photoDataUri"] as? String) ?? ""
                guard isValidProfilePhotoDataUri(pPhoto) else { throw invalid }
                let data = try JSONSerialization.data(withJSONObject: ["displayName": pName, "photoDataUri": pPhoto])
                try database?.putSealedSignalState(masterKey: key, stateKey: "peer_profile_v1:\(effectiveRouteId)", plaintext: data)
                resolve(["handled": true, "profileUpdatedRouteId": effectiveRouteId])
                return
            }
            if decKind == "attachment" {
                let body = try mediaBody(effectiveRouteId, decBody, key, incoming: true, live: liveOnly)
                resolve(["handled": true, "routeId": effectiveRouteId, "attachment": body])
                return
            }
            if decKind == "receipt" {
                let targetId = decBody
                if let (handle, isVol) = deliveryToHandleMap[targetId] {
                    if isVol {
                        if var list = volatileMaxMessages[effectiveRouteId],
                           let idx = list.firstIndex(where: { $0.0.messageHandle == handle }) {
                            let old = list[idx].0
                            let updated = MessageRow(
                                messageHandle: old.messageHandle,
                                routeId: old.routeId,
                                direction: old.direction,
                                kind: old.kind,
                                status: "delivered",
                                sealedPayload: old.sealedPayload,
                                viewOnceSeconds: old.viewOnceSeconds,
                                consumed: old.consumed,
                                createdAtMs: old.createdAtMs,
                                expiresAtMs: old.expiresAtMs
                            )
                            list[idx] = (updated, list[idx].1)
                            volatileMaxMessages[effectiveRouteId] = list
                            deliveryToHandleMap.removeValue(forKey:targetId)
                            resolve(["handled":true,"routeId":effectiveRouteId,"message":messageRowToDict(updated,ephemeralLabel:list[idx].1)])
                            return
                        }
                    } else if let row = database?.getMessage(messageHandle:handle), row.routeId == effectiveRouteId, row.direction == "out" {
                        database?.updateMessageStatus(messageHandle: handle, newStatus: "delivered")
                        deliveryToHandleMap.removeValue(forKey:targetId)
                        if let updated = database?.getMessage(messageHandle:handle) {
                            let pt = try? database?.unseal(masterKey:key,combined:row.sealedPayload)
                            resolve(["handled":true,"routeId":effectiveRouteId,"message":messageRowToDict(updated,ephemeralLabel:pt.flatMap { String(data:$0,encoding:.utf8) })])
                            return
                        }
                    }
                }
                resolve(["handled": true])
                return
            }

            let handle = UUID().uuidString
            let expMs = nowMs + (isMax ? 60_000 : 24 * 60 * 60_000)
            let row: MessageRow
            if isMax {
                row = MessageRow(
                    messageHandle: handle,
                    routeId: effectiveRouteId,
                    direction: "in",
                    kind: "text",
                    status: "delivered",
                    sealedPayload: Data(),
                    viewOnceSeconds: 0,
                    consumed: false,
                    createdAtMs: nowMs,
                    expiresAtMs: expMs
                )
                var list = volatileMaxMessages[effectiveRouteId] ?? []
                list.append((row, decBody))
                volatileMaxMessages[effectiveRouteId] = list
            } else {
                let sealed = try database?.seal(masterKey: key, plaintext: Data(decBody.utf8)) ?? Data()
                row = MessageRow(
                    messageHandle: handle,
                    routeId: effectiveRouteId,
                    direction: "in",
                    kind: "text",
                    status: "delivered",
                    sealedPayload: sealed,
                    viewOnceSeconds: 0,
                    consumed: false,
                    createdAtMs: nowMs,
                    expiresAtMs: expMs
                )
                database?.insertMessage(row)
            }

            var out: [String: Any] = [
                "handled": true,
                "routeId": effectiveRouteId,
                "message": messageRowToDict(row, ephemeralLabel: decBody),
                "receiptForDeliveryId": deliveryId,
            ]
            if let caps = engine.loadRouteCaps(masterKey: key, routeId: effectiveRouteId) {
                if !caps.peerWriteRouteId.isEmpty { out["peerWriteRouteId"] = caps.peerWriteRouteId }
                if !caps.peerWriteCapability.isEmpty { out["peerWriteCapability"] = caps.peerWriteCapability }
            }
            resolve(out)
        } catch {
            reject("SIGNAL_DECRYPT_ERROR", error.localizedDescription, error)
        }
    }

    @objc
    public func getMuxSubscriptions(
        _ generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        let allCaps = engine.listAllRouteCaps(masterKey: key)
        var subs: [[String: Any]] = []
        var seen = Set<String>()
        let meObj: [String: Any]? = (try? database?.getUnsealedSignalState(masterKey: key, stateKey: "my_permanent_id_v1"))
            .flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
        let inboxRoute = meObj?["inboxRouteId"] as? String ?? ""
        let inboxRead = meObj?["inboxReadCap"] as? String ?? ""
        let allowed = Set((database?.listContacts() ?? []).filter { $0.verified && !$0.blocked && !$0.identityChanged }.map { $0.routeId })
        for c in allCaps where allowed.contains(c.routeId) {
            if c.readCapability.isEmpty { continue }
            let isMax = c.mode == "maximum" || fsm.snapshot().mode == .maximum
            let liveActive = !isMax || activeLiveRoutes.contains(c.routeId)
            if isMax && !liveActive { continue }
            let subRouteId = (!inboxRoute.isEmpty && c.readCapability == inboxRead) ? inboxRoute : c.routeId
            if seen.contains(subRouteId) { continue }
            seen.insert(subRouteId)
            subs.append([
                "routeId": subRouteId,
                "readCapability": c.readCapability,
                "afterSeq": c.afterSeq,
                "liveActive": liveActive,
            ])
        }
        if !inboxRoute.isEmpty && !inboxRead.isEmpty && !seen.contains(inboxRoute) {
            subs.append([
                "routeId": inboxRoute,
                "readCapability": inboxRead,
                "afterSeq": 0,
                "liveActive": true,
            ])
        }
        resolve(subs)
    }

    @objc
    public func updateRouteCursor(
        _ routeId: String,
        afterSeq: Double,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject),
              let engine = signalEngine else {
            return
        }
        let newSeq = Int64(afterSeq)
        if let caps = engine.loadRouteCaps(masterKey: key, routeId: routeId), newSeq > caps.afterSeq {
            let updated = RouteCapConfig(
                routeId: caps.routeId,
                readCapability: caps.readCapability,
                writeCapability: caps.writeCapability,
                peerWriteRouteId: caps.peerWriteRouteId,
                peerWriteCapability: caps.peerWriteCapability,
                mode: caps.mode,
                afterSeq: newSeq
            )
            try? engine.saveRouteCaps(masterKey: key, caps: updated)
        }
        resolve(nil)
    }

    @objc
    public func retryEncryptedMessage(
        _ messageHandle: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        guard let row = database?.getMessage(messageHandle: messageHandle) else {
            reject("UNKNOWN", "Message expired or removed", nil)
            return
        }
        var label: String?
        if row.kind == "text", let pt = try? database?.unseal(masterKey: key, combined: row.sealedPayload) {
            label = String(data: pt, encoding: .utf8)
        }
        resolve(messageRowToDict(row, ephemeralLabel: label))
    }

    @objc
    public func captureAndSendMedia(
        _ routeId: String,
        kind: String,
        ttlSeconds: Double,
        caption: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        let normKind = kind == "picker" ? "photo" : kind
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let expMs = nowMs + 24 * 60 * 60_000
        let handle = UUID().uuidString
        let sealed = (try? database?.seal(masterKey: key, plaintext: Data(caption.utf8))) ?? Data()
        let row = MessageRow(
            messageHandle: handle,
            routeId: routeId,
            direction: "out",
            kind: normKind,
            status: "queued",
            sealedPayload: sealed,
            viewOnceSeconds: min(60, max(5, Int(ttlSeconds))),
            consumed: false,
            createdAtMs: nowMs,
            expiresAtMs: expMs
        )
        database?.insertMessage(row)
        resolve(messageRowToDict(row, ephemeralLabel: caption))
    }

    @objc
    public func startVoiceRecording(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        let recHandle = UUID().uuidString
        activeRecordings[recHandle] = routeId
        resolve(["recordingHandle": recHandle])
    }

    @objc
    public func stopAndSendVoiceRecording(
        _ recordingHandle: String,
        caption: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let routeId = activeRecordings.removeValue(forKey: recordingHandle) else {
            reject("UNKNOWN", "No active recording", nil)
            return
        }
        captureAndSendMedia(routeId, kind: "voice", ttlSeconds: 60, caption: caption, generation: generation, resolver: resolve, rejecter: reject)
    }

    @objc
    public func cancelMediaUpload(
        _ uploadHandle: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        resolve(nil)
    }

    @objc
    public func openViewOnceMedia(
        _ messageHandle: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard requireUnlockedKey(generation: generation, reject: reject) != nil else { return }
        guard let row = database?.getMessage(messageHandle: messageHandle),
              database?.markViewOnceConsumedBeforeRender(messageHandle: messageHandle) == true else {
            reject("UNKNOWN", "Media already opened or expired", nil)
            return
        }
        let mediaHandle = UUID().uuidString
        activeMediaViews[mediaHandle] = Data(count: 32)
        resolve(["mediaHandle": mediaHandle, "ttlSeconds": row.viewOnceSeconds > 0 ? row.viewOnceSeconds : 5])
    }

    @objc
    public func closeViewOnceMedia(
        _ mediaHandle: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        activeMediaViews.removeValue(forKey: mediaHandle)
        resolve(nil)
    }

    @objc
    public func submitSafetyReport(
        _ routeId: String,
        reason: String,
        selectedMessageHandle: String?,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        let reportId = UUID().uuidString
        let digest = SHA256.hash(data: Data("\(reportId):\(routeId):\(reason)".utf8)).map { String(format: "%02x", $0) }.joined()
        resolve(["reportId": reportId, "statusCapabilityDigest": digest])
    }

    @objc
    public func startCall(
        _ routeId: String,
        video: Bool,
        relayOnly: Bool,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        let enforceRelay = fsm.snapshot().mode == .maximum || relayOnly
        let callHandle = UUID().uuidString
        let callDict: [String: Any] = [
            "callHandle": callHandle,
            "routeId": routeId,
            "isVideo": video,
            "relayOnly": enforceRelay,
            "state": "outgoing",
            "muted": false,
            "cameraEnabled": video,
            "speakerEnabled": false,
            "audioRouteLabel": "Earpiece",
            "durationSeconds": 0,
            "heldCountdownSeconds": 15,
        ]
        activeCalls[callHandle] = callDict
        resolve(callDict)
    }

    @objc
    public func acceptCall(
        _ callHandle: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard var call = activeCalls[callHandle] else {
            reject("UNKNOWN", "Call not found", nil)
            return
        }
        call["state"] = "active"
        activeCalls[callHandle] = call
        resolve(call)
    }

    @objc
    public func declineCall(
        _ callHandle: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        activeCalls.removeValue(forKey: callHandle)
        resolve(nil)
    }

    @objc
    public func setCallMuted(
        _ callHandle: String,
        muted: Bool,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard var call = activeCalls[callHandle] else {
            reject("UNKNOWN", "Call not found", nil)
            return
        }
        call["muted"] = muted
        activeCalls[callHandle] = call
        resolve(call)
    }

    @objc
    public func setCallVideoEnabled(
        _ callHandle: String,
        enabled: Bool,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard var call = activeCalls[callHandle] else {
            reject("UNKNOWN", "Call not found", nil)
            return
        }
        call["cameraEnabled"] = enabled
        activeCalls[callHandle] = call
        resolve(call)
    }

    @objc
    public func flipCallCamera(
        _ callHandle: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard let call = activeCalls[callHandle] else {
            reject("UNKNOWN", "Call not found", nil)
            return
        }
        guard fsm.snapshot().mode != .maximum else {
            reject("CAMERA_CONTENTION", "Rear camera flip disabled in Maximum mode", nil)
            return
        }
        resolve(call)
    }

    @objc
    public func toggleSpeaker(
        _ callHandle: String,
        speaker: Bool,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard var call = activeCalls[callHandle] else {
            reject("UNKNOWN", "Call not found", nil)
            return
        }
        call["speakerEnabled"] = speaker
        call["audioRouteLabel"] = speaker ? "Speaker" : "Earpiece"
        activeCalls[callHandle] = call
        resolve(call)
    }

    @objc
    public func endCall(
        _ callHandle: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        activeCalls.removeValue(forKey: callHandle)
        resolve(nil)
    }

    @objc
    public func eraseIdentity(
        _ timeoutMs: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        fsm.lock(reason: .userLock)
        try? FileManager.default.removeItem(at: root)
        selected = nil
        database?.wipeAll()
        keychain.wipeKeys()
        UserDefaults.standard.removeObject(forKey: Self.modeKey)
        resolve(["erased": true, "pendingRevocations": 0])
    }

    private func messageRowToDict(_ row: MessageRow, ephemeralLabel: String?) -> [String: Any] {
        let fmt = ISO8601DateFormatter()
        var out: [String: Any] = [
            "messageHandle": row.messageHandle,
            "routeId": row.routeId,
            "direction": row.direction,
            "kind": row.kind,
            "status": row.status,
            "createdAtUtc": fmt.string(from: Date(timeIntervalSince1970: TimeInterval(row.createdAtMs) / 1000.0)),
            "expiresAtUtc": fmt.string(from: Date(timeIntervalSince1970: TimeInterval(row.expiresAtMs) / 1000.0)),
            "consumed": row.consumed,
        ]
        if row.viewOnceSeconds > 0 {
            out["viewOnceSeconds"] = row.viewOnceSeconds
        }
        if let label = ephemeralLabel {
            out["ephemeralViewLabel"] = label
        }
        return out
    }
}
