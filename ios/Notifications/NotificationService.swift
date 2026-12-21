import OSLog
import UserNotifications

private let log = Logger(subsystem: "ai.selfdeprecated.slipway", category: "notifications")

/// Turns the relay's generic "Something new to look at" into what the server said. The server encrypted it for this
/// phone, so the relay never saw it; if no paired server's key opens it, the generic alert stays.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent,
              let ciphertext = content.userInfo["e"] as? String,
              let message = PushStore.open(ciphertext)
        else {
            // Never what it says: whether it could be read, and with how many keys.
            log.notice("left a notification generic: \(PushStore.keyCount) server keys")
            return contentHandler(request.content)
        }
        content.title = message.title
        content.body = message.body
        if let app = message.app { content.threadIdentifier = app }
        // Unanswered Yay/Nay cards, as the server counted them when it sent this.
        if let badge = message.badge { content.badge = NSNumber(value: badge) }
        if message.yaynay != nil, message.cardId != nil {
            content.categoryIdentifier = "YAYNAY_SINGLE"
        }
        // The app's tap handler routes on these, as it would for an unencrypted push.
        var info = content.userInfo
        info["e"] = nil
        for (key, value) in [
            ("server", message.server),
            ("app", message.app),
            ("release", message.release),
            ("path", message.path),
            ("yaynay", message.yaynay),
            ("copy", message.copy),
            ("cardId", message.cardId),
        ] {
            if let value { info[key] = value }
        }
        content.userInfo = info
        contentHandler(content)
    }
}
