import CryptoKit
import Foundation
import Security

/// What the notification extension needs to read a push: the push id the relay gave this phone, and the key each
/// paired server encrypts its notifications with (docs/adr/0003-push-relay.md). Kept in the App Group, which the app
/// and the extension share; encryption keys are stored in Keychain (with transparent migration from UserDefaults).
enum PushStore {
    private static let group: String = Bundle.main.object(forInfoDictionaryKey: "AppGroupID") as? String ?? ""
    private static let keychainGroup: String = Bundle.main.object(forInfoDictionaryKey: "KeychainAccessGroup") as? String ?? ""

    private static let defaults: UserDefaults = UserDefaults(suiteName: group) ?? .standard

    private static let keychainService = "ai.selfdeprecated.slipway.pushkeys"
    private static let keychainAccount = "serverKeys"

    /// The relay's id for this phone's APNs token, which servers push to.
    static var pushId: String? {
        get { defaults.string(forKey: "pushId") }
        set { defaults.set(newValue, forKey: "pushId") }
    }

    /// Base64 keys by server URL, stored in Keychain when available (migrating any legacy UserDefaults keys).
    private static var keys: [String: String] {
        get {
            if let data = readKeychain(), let map = try? JSONDecoder().decode([String: String].self, from: data) {
                return map
            }
            if let legacy = defaults.dictionary(forKey: "pushKeys") as? [String: String], !legacy.isEmpty {
                if let data = try? JSONEncoder().encode(legacy), writeKeychain(data) {
                    defaults.removeObject(forKey: "pushKeys")
                }
                return legacy
            }
            return [:]
        }
        set {
            if let data = try? JSONEncoder().encode(newValue), writeKeychain(data) {
                defaults.removeObject(forKey: "pushKeys")
            } else {
                defaults.set(newValue, forKey: "pushKeys")
            }
        }
    }

    private static func keychainQuery() -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
        if !keychainGroup.isEmpty { q[kSecAttrAccessGroup as String] = keychainGroup }
        return q
    }

    private static func readKeychain() -> Data? {
        var q = keychainQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    @discardableResult
    private static func writeKeychain(_ data: Data) -> Bool {
        let base = keychainQuery()
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemUpdate(base as CFDictionary, attrs as CFDictionary)
        if status == errSecSuccess { return true }
        if status == errSecItemNotFound {
            var add = base
            for (k, v) in attrs { add[k] = v }
            return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
        }
        return false
    }

    /// The server's key, made the first time: 32 random bytes, base64. It never leaves this phone except to that server.
    static func key(for server: String) -> String {
        if let key = keys[server] { return key }
        let key = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).base64EncodedString() }
        var map = keys
        map[server] = key
        keys = map
        return key
    }

    /// A known key, for the UI tests.
    static func setKey(_ key: String, for server: String) {
        var map = keys
        map[server] = key
        keys = map
    }

    static var keyCount: Int { keys.count }

    static func forget(_ server: String) {
        var map = keys
        map[server] = nil
        keys = map
    }

    static func reset() {
        defaults.removeObject(forKey: "pushId")
        defaults.removeObject(forKey: "pushKeys")
        SecItemDelete(keychainQuery() as CFDictionary)
    }

    /// What a server's notification says, once decrypted.
    struct Message: Decodable {
        let title: String
        let body: String
        let server: String?
        let app: String?
        let release: String?
        let path: String?
        /// A Yay/Nay batch to answer, instead of an app.
        let yaynay: String?
        /// A piece of copy to open on the Copy tab, instead of an app.
        let copy: String?
        /// Single-card Yay/Nay id for lock-screen quick actions.
        let cardId: String?
        /// The app icon's badge: the server's unanswered Yay/Nay cards.
        let badge: Int?
    }

    /// The notification in `e` (base64 of nonce, ciphertext and tag: AES-256-GCM), if one of the servers' keys opens it.
    static func open(_ ciphertext: String) -> Message? {
        guard let data = Data(base64Encoded: ciphertext), let box = try? AES.GCM.SealedBox(combined: data) else { return nil }
        for key in keys.values {
            guard let raw = Data(base64Encoded: key),
                  let plain = try? AES.GCM.open(box, using: SymmetricKey(data: raw))
            else { continue }
            return try? JSONDecoder().decode(Message.self, from: plain)
        }
        return nil
    }
}
