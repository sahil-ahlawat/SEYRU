import UIKit

@main
class AppDelegate: RCTAppDelegate {
    private let callKitManager = SeyruCallKitManager()

    override func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        self.moduleName = "Seyru"
        self.initialProps = [:]
        callKitManager.registerVoipPush()
        let ok = super.application(application, didFinishLaunchingWithOptions: launchOptions)
        if let rootView = self.window?.rootViewController?.view {
            SceneDelegate.installCover(on: rootView)
        }
        return ok
    }

    override func applicationWillResignActive(_ application: UIApplication) {
        SceneDelegate.setPrivacyCoverVisible(true)
        super.applicationWillResignActive(application)
    }

    override func applicationDidEnterBackground(_ application: UIApplication) {
        SceneDelegate.setPrivacyCoverVisible(true)
        super.applicationDidEnterBackground(application)
    }

    override func sourceURL(for bridge: RCTBridge) -> URL? {
        return bundleURL()
    }

    override func bundleURL() -> URL? {
        #if DEBUG
        if let bundled = Bundle.main.url(forResource: "main", withExtension: "jsbundle") {
            return bundled
        }
        return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
        #else
        return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
        #endif
    }
}
