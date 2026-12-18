import UIKit

/// Scene lifecycle + capture/snapshot cover manager (S02 / S03).
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private static weak var coverWindow: UIView?

    func sceneWillResignActive(_ scene: UIScene) {
        Self.setPrivacyCoverVisible(true)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        Self.setPrivacyCoverVisible(true)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        NotificationCenter.default.addObserver(
            forName: UIApplication.userDidTakeScreenshotNotification,
            object: nil,
            queue: .main
        ) { _ in
            Self.setPrivacyCoverVisible(true)
        }
        NotificationCenter.default.addObserver(
            forName: UIScreen.capturedDidChangeNotification,
            object: nil,
            queue: .main
        ) { _ in
            if UIScreen.main.isCaptured {
                Self.setPrivacyCoverVisible(true)
            }
        }
    }

    static func installCover(on rootView: UIView) {
        let cover = UIView(frame: rootView.bounds)
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.backgroundColor = UIColor(red: 7.0/255.0, green: 23.0/255.0, blue: 25.0/255.0, alpha: 1.0)
        cover.isHidden = true
        cover.accessibilityElementsHidden = true
        rootView.addSubview(cover)
        coverWindow = cover
    }

    static func setPrivacyCoverVisible(_ visible: Bool) {
        coverWindow?.isHidden = !visible
        coverWindow?.superview?.accessibilityElementsHidden = visible
    }
}
