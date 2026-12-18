import Foundation
import React
import UIKit

@objc(SeyruSecurityModule)
public final class SeyruSecurityModule: RCTEventEmitter {
    private let keychain = SeyruKeychainManager()
    private var transientMasterKey: Data?
    private var watchdogTimer: Timer?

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
                DispatchQueue.main.async {
                    SceneDelegate.setPrivacyCoverVisible(true)
                }
            }
        )
    }()

    public override init() {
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
                if snap.state == .visible {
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
    public func eraseIdentity(
        _ timeoutMs: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        fsm.lock(reason: .userLock)
        keychain.wipeKeys()
        resolve(["erased": true, "pendingRevocations": 0])
    }
}
