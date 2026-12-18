import CryptoKit
import Foundation
import React
import Security
import UIKit

@objc(SeyruSecurityModule)
public final class SeyruSecurityModule: RCTEventEmitter {
    private let keychain = SeyruKeychainManager()
    private let database: SeyruDatabase?
    private var transientMasterKey: Data?
    private var watchdogTimer: Timer?
    private var activeCalls: [String: [String: Any]] = [:]
    private var activeRecordings: [String: String] = [:]
    private var activeMediaViews: [String: Data] = [:]

    private lazy var cameraGuard = SeyruCameraGuard(fsm: self.fsm)

    public lazy var fsm: SeyruViewerGuardFSM = {
        SeyruViewerGuardFSM(
            onStateChanged: { [weak self] snap in
                self?.sendEvent(withName: "SeyruGuardStateChanged", body: snap.toDictionary())
            },
            onPurgeSensitiveState: { [weak self] in
                if var key = self?.transientMasterKey {
                    key.resetBytes(in: 0..<key.count)
                }
                self?.transientMasterKey = nil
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
        let frontCam = UIImagePickerController.isCameraDeviceAvailable(.front)
        resolve([
            "biometricAvailable": bio.available,
            "biometricEnrolled": bio.enrolled,
            "biometricStrong": bio.strong,
            "frontCameraAvailable": frontCam,
            "cameraPermissionGranted": false,
            "micPermissionGranted": false,
            "notificationPermissionGranted": false,
            "captureProtectionSupported": true,
            "integrityRiskSignal": false,
            "auditedProtocolLinked": NSClassFromString("LibSignalClient.SessionCipher") != nil,
        ])
    }

    @objc
    public func getGuardSnapshot(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        resolve(fsm.snapshot().toDictionary())
    }

    @objc
    public func initializeIdentity(
        _ mode: String,
        acceptedTermsVersion: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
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
                self.transientMasterKey = key
                self.fsm.onBiometricSuccess(callbackGeneration: gen, settingsOnly: settingsOnly)
                let snap = self.fsm.snapshot()
                if snap.state == .checking {
                    self.cameraGuard.start(generation: snap.sessionGeneration)
                } else if snap.state == .visible {
                    DispatchQueue.main.async {
                        SceneDelegate.setPrivacyCoverVisible(false)
                    }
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
        fsm.setMode(ProtectionMode(rawValue: mode) ?? .high)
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
            [
                "routeId": c.routeId,
                "localAlias": c.localAlias,
                "verified": c.verified,
                "identityChanged": c.identityChanged,
                "blocked": c.blocked,
                "unreadCount": c.unreadCount,
                "unreadKind": c.unreadKind,
                "strictestMode": c.strictestMode,
            ]
        }
        resolve(mapped)
    }

    @objc
    public func createInvite(
        _ generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        let inviteId = UUID().uuidString
        let routeId = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        var secretBytes = Data(count: 32)
        _ = secretBytes.withUnsafeMutableBytes { ptr in
            SecRandomCopyBytes(kSecRandomDefault, 32, ptr.baseAddress!)
        }
        let secret = secretBytes.base64EncodedString()
        let digest = SHA256.hash(data: secretBytes)
        let fp = digest.prefix(8).map { String(format: "%02X", $0) }.joined()
        let safetyCode = stride(from: 0, to: fp.count, by: 4).map { idx -> String in
            let start = fp.index(fp.startIndex, offsetBy: idx)
            let end = fp.index(start, offsetBy: min(4, fp.count - idx))
            return String(fp[start..<end])
        }.joined(separator: " ")

        let expMs = Int64(Date().timeIntervalSince1970 * 1000) + 5 * 60_000
        let mode = fsm.snapshot().mode.rawValue
        database?.saveInvite(inviteId: inviteId, routeId: routeId, secret: secret, fp: fp, safetyCode: safetyCode, mode: mode, expMs: expMs)
        let payloadObj: [String: Any] = ["v": 1, "inviteId": inviteId, "routeId": routeId, "secret": secret, "fp": fp, "mode": mode, "expMs": expMs]
        let payloadData = (try? JSONSerialization.data(withJSONObject: payloadObj)) ?? Data()
        let payloadStr = String(data: payloadData, encoding: .utf8) ?? "{}"
        let iso = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(expMs) / 1000.0))
        resolve(["inviteId": inviteId, "qrPayload": payloadStr, "expiresAtUtc": iso])
    }

    @objc
    public func cancelInvite(
        _ inviteId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        database?.deleteInvite(inviteId: inviteId)
        resolve(nil)
    }

    @objc
    public func inspectInvite(
        _ qrPayload: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard let data = qrPayload.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let inviteId = obj["inviteId"] as? String,
              let routeId = obj["routeId"] as? String,
              let fp = obj["fp"] as? String,
              let secret = obj["secret"] as? String,
              let expMs = obj["expMs"] as? Int64 else {
            reject("EXPIRED_INVITE", "Invalid invitation payload", nil)
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        guard nowMs < expMs else {
            reject("EXPIRED_INVITE", "Invitation expired", nil)
            return
        }
        let mode = (obj["mode"] as? String) ?? "high"
        let safetyCode = stride(from: 0, to: fp.count, by: 4).map { idx -> String in
            let start = fp.index(fp.startIndex, offsetBy: idx)
            let end = fp.index(start, offsetBy: min(4, fp.count - idx))
            return String(fp[start..<end])
        }.joined(separator: " ")
        database?.saveInvite(inviteId: inviteId, routeId: routeId, secret: secret, fp: fp, safetyCode: safetyCode, mode: mode, expMs: expMs)
        let iso = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(expMs) / 1000.0))
        resolve([
            "inviteId": inviteId,
            "routeId": routeId,
            "safetyCode": safetyCode,
            "peerIdentityFingerprint": fp,
            "expiresAtUtc": iso,
            "agreedMode": mode,
        ])
    }

    @objc
    public func confirmPairing(
        _ inviteId: String,
        localAlias: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard fsm.isVisible(expectedGeneration: UInt64(max(0, generation))) else {
            reject("STALE_SESSION", "Session locked or stale", nil)
            return
        }
        guard let inv = database?.takeInvite(inviteId: inviteId) else {
            reject("EXPIRED_INVITE", "Invitation not found or expired", nil)
            return
        }
        let trimmed = localAlias.trimmingCharacters(in: .whitespacesAndNewlines)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        database?.upsertContact(routeId: inv.routeId, alias: trimmed, fp: inv.fp, mode: inv.mode, nowMs: nowMs)
        resolve([
            "routeId": inv.routeId,
            "localAlias": trimmed,
            "verified": true,
            "identityChanged": false,
            "blocked": false,
            "unreadCount": 0,
            "unreadKind": "none",
            "strictestMode": inv.mode,
        ])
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
        database?.clearAllForRoute(routeId: routeId)
        resolve(nil)
    }

    @objc
    public func openConversation(
        _ routeId: String,
        generation: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let key = requireUnlockedKey(generation: generation, reject: reject) else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        database?.sweepExpired(nowMs: nowMs)
        let rows = database?.listMessages(routeId: routeId, nowMs: nowMs) ?? []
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
        database?.clearReadIncoming(routeId: routeId)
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
        guard NSClassFromString("LibSignalClient.SessionCipher") != nil else {
            reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable", nil)
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let expMs = nowMs + 24 * 60 * 60_000
        let handle = UUID().uuidString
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
        database?.wipeAll()
        keychain.wipeKeys()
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
