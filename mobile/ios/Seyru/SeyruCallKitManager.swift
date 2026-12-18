import CallKit
import Foundation
import PushKit

/// CallKit + PushKit manager enforcing generic caller label pending authentication (B03 / S04).
@objc(SeyruCallKitManager)
public final class SeyruCallKitManager: NSObject, CXProviderDelegate, PKPushRegistryDelegate {
    private let provider: CXProvider
    private let controller = CXCallController()
    private var voipRegistry: PKPushRegistry?

    @objc
    public override init() {
        let config = CXProviderConfiguration(localizedName: "Seyru")
        config.supportsVideo = true
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        self.provider = CXProvider(configuration: config)
        super.init()
        self.provider.setDelegate(self, queue: nil)
    }

    @objc
    public func registerVoipPush() {
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.voipRegistry = registry
    }

    public func pushRegistry(
        _ registry: PKPushRegistry,
        didReceiveIncomingPushWith payload: PKPushPayload,
        for type: PKPushType,
        completion: @escaping () -> Void
    ) {
        guard type == .voIP else {
            completion()
            return
        }
        let uuid = UUID()
        let update = CXCallUpdate()
        // Generic caller label until authenticated (B03)
        update.remoteHandle = CXHandle(type: .generic, value: "Seyru call")
        update.localizedCallerName = "Seyru call"
        update.hasVideo = false
        provider.reportNewIncomingCall(with: uuid, update: update) { _ in
            completion()
        }
    }

    public func pushRegistry(
        _ registry: PKPushRegistry,
        didUpdate pushCredentials: PKPushCredentials,
        for type: PKPushType
    ) {}

    public func providerDidReset(_ provider: CXProvider) {}
}
