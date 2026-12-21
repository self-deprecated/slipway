import UIKit
import UserNotifications

/// Push notifications: the device token, banners in the foreground, lock-screen Yay/Nay actions, and deep-link routing.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    @MainActor static var model: AppModel?

    static let yaynaySingleCategory = "YAYNAY_SINGLE"
    static let actionYay = "ACTION_YAY"
    static let actionNay = "ACTION_NAY"

    func application(_ application: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        ARDiagnostics.shared.register()
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let yay = UNNotificationAction(identifier: Self.actionYay, title: "Yay", options: [])
        let nay = UNNotificationAction(identifier: Self.actionNay, title: "Nay", options: [.destructive])
        let category = UNNotificationCategory(identifier: Self.yaynaySingleCategory, actions: [yay, nay], intentIdentifiers: [], options: [])
        center.setNotificationCategories([category])
        // Refresh the token on every launch once notifications are allowed; it can change.
        center.getNotificationSettings { settings in
            if settings.authorizationStatus == .authorized {
                DispatchQueue.main.async { application.registerForRemoteNotifications() }
            }
        }
        return true
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in await Self.model?.registerDevice(token) }
    }

    func application(_: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("push registration failed: \(error.localizedDescription)")
    }

    /// In the foreground: show it, and pick up the deploy it announces.
    func userNotificationCenter(
        _: UNUserNotificationCenter,
        willPresent _: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        Task { @MainActor in await Self.model?.refresh() }
        completionHandler([.banner, .list, .sound])
    }

    /// A tap opens the app's review screen, Yay/Nay batch or piece of copy; quick actions answer single-card pushes from the lock screen.
    func userNotificationCenter(
        _: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let app = info["app"] as? String
        let server = (info["server"] as? String).flatMap(Server.normalized)
        let path = info["path"] as? String
        let batch = info["yaynay"] as? String
        let copyItem = info["copy"] as? String
        let cardId = info["cardId"] as? String
        let actionId = response.actionIdentifier
        Task { @MainActor in
            defer { completionHandler() }
            guard let model = Self.model else { return }
            if (actionId == Self.actionYay || actionId == Self.actionNay), let batch, let cardId {
                let verdict = actionId == Self.actionYay ? "yay" : "nay"
                await model.answerFromNotification(server: server, batch: batch, cardId: cardId, verdict: verdict)
                return
            }
            if let copyItem {
                model.openCopy(copyItem, server: server)
            } else if let batch {
                model.openYayNay(batch: batch)
            } else if let app {
                model.open(app, server: server, path: path)
            }
            await model.refresh()
        }
    }
}
