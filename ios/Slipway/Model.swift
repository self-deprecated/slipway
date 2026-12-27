import ClerkKit
import Foundation
import Observation
import UIKit
import UserNotifications

// MARK: What the server sends (see src/server.ts)

/// What a release was deployed from, and the page the agent wants looked at.
struct ReleaseInfo: Decodable, Hashable {
    let id: String
    let sha: String?
    let branch: String?
    let dirty: Bool?
    let subject: String?
    let message: String?
    let agent: String?
    let by: String?
    /// "/settings"; nil means the home page.
    let path: String?

    /// "main@a1b2c3d* · claude-code" (* = uncommitted changes).
    var source: String {
        var parts: [String] = []
        if let sha {
            let branch = branch.flatMap { $0 == "HEAD" ? nil : $0 }
            parts.append("\(branch.map { "\($0)@" } ?? "")\(sha)\(dirty == true ? "*" : "")")
        }
        if let agent { parts.append(agent) }
        if let by, by != "owner" { parts.append("via \(by)") }
        return parts.joined(separator: " · ")
    }

    var summary: String? { message ?? subject }
}

/// One app in the inbox: its latest release, whether you've looked at it, and your notes on it.
struct InboxEntry: Decodable, Identifiable, Hashable {
    struct Counts: Decodable, Hashable {
        let draft: Int
        let sent: Int
    }

    /// The server it's on (its base URL); not in the server's reply, which only knows itself.
    var server = ""
    let name: String
    let url: String
    let kind: String
    /// Process apps only: running, starting, idle or crashed.
    let status: String?
    var expiresAt: Date?
    let updated: Date
    let release: ReleaseInfo
    var unseen: Bool
    var notes: Counts

    var id: String { "\(server) \(name)" }

    private enum CodingKeys: String, CodingKey {
        case name, url, kind, status, expiresAt, updated, release, unseen, notes
    }
}

struct Release: Decodable, Identifiable, Hashable {
    let id: String
    let current: Bool
    let created: Date
    let sha: String?
    let branch: String?
    let dirty: Bool?
    let subject: String?
    let message: String?
    let agent: String?
    let by: String?
    let path: String?

    var info: ReleaseInfo {
        ReleaseInfo(id: id, sha: sha, branch: branch, dirty: dirty, subject: subject, message: message, agent: agent, by: by, path: path)
    }
}

/// The element a note is about, as the page had it when you tapped it.
struct Target: Codable, Hashable {
    struct Rect: Codable, Hashable {
        let x: Double
        let y: Double
        let width: Double
        let height: Double
    }

    struct Size: Codable, Hashable {
        let width: Double
        let height: Double
    }

    let selector: String
    let text: String?
    let html: String?
    let rect: Rect
    let viewport: Size
}

/// A note on an app: a draft until you send your updates, then waiting for the agent, then done.
struct Note: Decodable, Identifiable, Hashable {
    let id: String
    let release: String?
    let path: String
    let text: String
    let target: Target?
    let image: Bool
    let author: String
    let created: Date
    let sent: Date?
    let done: Date?

    var isDraft: Bool { sent == nil }
}

enum AppTab: Hashable {
    case inbox, yaynay, copy
}

/// Where the navigation stack goes: an app's review screen on a server, at a page.
struct Route: Hashable {
    let server: String
    let app: String
    var path: String?
}

/// A Slipway server this phone is connected to (Slipway Cloud or a paired self-hosted server).
struct Server: Codable, Hashable, Identifiable {
    /// The base URL, "https://slip.example.com", without a trailing slash.
    let url: String
    /// Who paired: the name the server knows them by, for the Settings list.
    var name: String?
    /// True for the default hosted Slipway Cloud server.
    var isCloud: Bool?

    var id: String { url }
    var host: String { URL(string: url)?.host() ?? url }
    var label: String { isCloud == true ? "Slipway Cloud" : host }

    /// "https://slip.example.com/" and " slip.example.com " are both "https://slip.example.com".
    static func normalized(_ text: String) -> String? {
        var text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "https://" + text }
        while text.hasSuffix("/") { text.removeLast() }
        guard let url = URL(string: text), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host() != nil else { return nil }
        return text
    }

    static func isLocalHost(_ urlString: String) -> Bool {
        guard let host = URL(string: urlString)?.host()?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host.hasSuffix(".local") || host.hasSuffix(".localhost")
    }
}

/// What a pairing link (`slipway pair` prints it as a QR code) says: slipway://pair?server=…&code=…
struct PairingLink: Equatable {
    let server: String
    let code: String

    init?(_ url: URL) {
        guard url.scheme == "slipway", url.host() == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let server = items.first(where: { $0.name == "server" })?.value.flatMap(Server.normalized),
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty
        else { return nil }
        self.server = server
        self.code = code
    }

    init(server: String, code: String) {
        self.server = server
        self.code = code
    }
}

// MARK: Server

/// HTTP client for the Slipway server's app API. Every request gets a fresh Clerk session token.
struct Backend {
    let baseURL: URL
    let token: @MainActor @Sendable () async throws -> String

    func inbox() async throws -> [InboxEntry] {
        try await request(url("api/inbox"), timeout: 10)
    }

    /// Becomes an owner of this server with a code from `slipway pair`.
    func pair(code: String, name: String?) async throws {
        let _: Ok = try await request(url("api/pair"), method: "POST", body: Pairing(code: code, name: name))
    }

    func releases(_ app: String) async throws -> [Release] {
        try await request(url("api/apps/\(app)/releases"))
    }

    func seen(_ app: String, release: String) async throws {
        let _: Ok = try await request(url("api/apps/\(app)/seen"), method: "POST", body: ["release": release])
    }

    func pin(_ app: String) async throws {
        let _: Ok = try await request(url("api/apps/\(app)/pin"), method: "POST", body: [String: String]())
    }

    /// Mints a short-lived single-use ticket for an isolated cloud preview host (`*.slipway.link`).
    func previewTicket(_ app: String) async throws -> String {
        struct Ticket: Decodable { let url: String }
        let reply: Ticket = try await request(url("api/apps/\(app)/ticket"), method: "POST", body: [String: String]())
        return reply.url
    }

    /// Permanently deletes the signed-in user's Slipway Cloud workspace and account.
    func deleteAccount() async throws {
        let _: Ok = try await request(url("api/account"), method: "DELETE")
    }

    /// Drafts and sent notes, unless a state ("draft", "sent", "done", "all") is given.
    func notes(_ app: String, state: String = "open") async throws -> [Note] {
        try await request(url("api/apps/\(app)/feedback").appending(queryItems: [URLQueryItem(name: "state", value: state)]))
    }

    func addNote(_ app: String, _ note: NewNote) async throws -> Note {
        try await request(url("api/apps/\(app)/feedback"), method: "POST", body: note)
    }

    func editNote(_ app: String, id: String, text: String) async throws -> Note {
        try await request(url("api/apps/\(app)/feedback/\(id)"), method: "PATCH", body: ["text": text])
    }

    func deleteNote(_ app: String, id: String) async throws {
        let _: Deleted = try await request(url("api/apps/\(app)/feedback/\(id)"), method: "DELETE")
    }

    /// "I've given my updates": the drafts go to the agent. Returns how many.
    func send(_ app: String) async throws -> Int {
        let reply: Sent = try await request(url("api/apps/\(app)/feedback/send"), method: "POST", body: [String: String]())
        return reply.sent
    }

    func noteImage(_ app: String, id: String) async throws -> Data {
        try await data(URLRequest(url: url("api/apps/\(app)/feedback/\(id)/image")))
    }

    /// Pushes for this server go to the relay's push id, encrypted with the key.
    func registerDevice(pushId: String, key: String) async throws {
        let _: Ok = try await request(url("api/devices"), method: "POST", body: ["pushId": pushId, "key": key])
    }

    func removeDevice(pushId: String) async throws {
        let _: Ok = try await request(url("api/devices/\(pushId)"), method: "DELETE")
    }

    // The relay (when baseURL is the relay's).

    /// Trades the APNs token for the push id servers send to.
    func registerWithRelay(token: String, environment: String) async throws -> String {
        let reply: Registered = try await request(url("v1/devices"), method: "POST", body: ["token": token, "environment": environment])
        return reply.pushId
    }

    func removeFromRelay(pushId: String) async throws {
        let _: Ok = try await request(url("v1/devices/\(pushId)"), method: "DELETE")
    }

    struct NewNote: Encodable {
        let release: String?
        let path: String
        let text: String
        let target: Target?
        /// Base64 JPEG.
        let image: String?
        /// If true, sends the note immediately on servers that support one-step send.
        var send: Bool? = nil
    }

    private struct Pairing: Encodable {
        let code: String
        let name: String?
    }

    private struct Ok: Decodable {}
    private struct Deleted: Decodable {}
    private struct Sent: Decodable { let sent: Int }
    private struct Registered: Decodable { let pushId: String }

    private func url(_ path: String) -> URL { baseURL.appending(path: path) }

    // For the API's other parts (YayNayView.swift).
    func get<T: Decodable>(_ url: URL) async throws -> T { try await request(url) }

    func send<B: Encodable>(_ url: URL, method: String, body: B) async throws {
        let _: Ok = try await request(url, method: method, body: body)
    }

    func call<T: Decodable, B: Encodable>(_ url: URL, method: String, body: B) async throws -> T {
        try await request(url, method: method, body: body)
    }

    func fetch(_ url: URL) async throws -> Data { try await data(URLRequest(url: url)) }

    private func request<T: Decodable>(_ url: URL, method: String = "GET", timeout: TimeInterval = 60) async throws -> T {
        try await request(url, method: method, body: nil as String?, timeout: timeout)
    }

    private func request<T: Decodable, B: Encodable>(_ url: URL, method: String, body: B?, timeout: TimeInterval = 60) async throws -> T {
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let body = try await data(req)
        do {
            let value = try Self.decoder.decode(T.self, from: body)
            if let list = value as? [Any] { await Trace.shared.add("decoded \(list.count)") }
            return value
        } catch {
            await Trace.shared.add("decode failed: \(error)")
            throw error
        }
    }

    private func data(_ request: URLRequest) async throws -> Data {
        var req = request
        let path = req.url?.path() ?? "?"
        await Trace.shared.add("\(path): getting token")
        let token: String
        do {
            token = try await self.token()
        } catch {
            await Trace.shared.add("\(path): no token: \(error.localizedDescription)")
            throw error
        }
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        #if DEBUG
        req.setValue(await Trace.shared.header, forHTTPHeaderField: "X-Slipway-Trace")
        #endif
        await Trace.shared.add("\(path): sent")
        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            await Trace.shared.add("\(path): failed: \(error.localizedDescription)")
            throw error
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        await Trace.shared.add("\(path): \(status), \(data.count) bytes")
        guard (200..<300).contains(status) else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw BackendError(message: message ?? "HTTP \(status)", status: status)
        }
        return data
    }

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            if let date = try? Date(text, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)) {
                return date
            }
            return try Date(text, strategy: .iso8601)
        }
        return d
    }()
}

struct BackendError: LocalizedError {
    let message: String
    /// The HTTP status, or 0 for an error raised before a request (signed out, say).
    var status = 0
    var errorDescription: String? { message }
}

// MARK: App state

/// How the app signs in: with Clerk, with a fixed token (UI tests), or not at all when the build has no publishable key.
enum SignIn: Equatable {
    case clerk
    case test(String)
    case notConfigured
}

@MainActor @Observable
final class AppModel {
    let signIn: SignIn
    /// The paired servers, kept in UserDefaults.
    private(set) var servers: [Server] = []
    /// Every server's apps, newest deploy first.
    var inbox: [InboxEntry] = []
    private(set) var pendingInboxServers: [Server] = []
    private var inboxErrors: [String: String] = [:]
    var error: String? {
        inboxErrors.isEmpty ? nil : inboxErrors.values.sorted().joined(separator: "\n")
    }
    /// Something to tell you once: a pairing that worked or didn't.
    var notice: String?
    /// The navigation stack: a push's tap replaces it with that app's review screen.
    var path: [Route] = []
    /// The active review route, backed by `path` so compact stack and regular split view stay in sync across resizes.
    var selectedRoute: Route? {
        get { path.last }
        set { path = newValue.map { [$0] } ?? [] }
    }
    /// The tab showing: the inbox, or Yay/Nay's questions.
    var tab: AppTab = .inbox
    /// The Yay/Nay batch a notification's tap asked for: its cards come first.
    var yaynayBatch: String?
    /// Every server's copy, the newest first (CopyView.swift). Older self-hosted servers may have none.
    var copyItems: [CopyOverview] = []
    /// The Copy tab's navigation stack: a push's tap replaces it with that piece of copy.
    var copyPath: [CopyRoute] = []
    /// The piece of copy showing, backed by `copyPath` like `selectedRoute` is by `path`.
    var selectedCopy: CopyRoute? {
        get { copyPath.last }
        set { copyPath = newValue.map { [$0] } ?? [] }
    }
    /// Copy with a revision you haven't seen arrive: the Copy tab's badge.
    var unseenCopy: Int { copyItems.filter(\.unseen).count }
    /// A pairing link opened from the Camera app while signed in; shown for explicit host confirmation before sending a token.
    var pendingPairingConfirmation: PairingLink?
    /// Optional return URL when deep-linked from a companion app like 10 & 2.
    var returnURL: URL?
    /// A pairing link opened while signed out, paired once someone signs in.
    private var pendingPairing: PairingLink?
    /// A non-pairing deep link (review / yaynay) received while signed out.
    private var pendingDeepLink: URL?
    /// Bumped by each refresh: only the latest one may replace the inbox.
    private var refreshes = 0
    /// What each server last answered, for Settings: "45 apps, 06:49:25" or the error.
    private(set) var lastChecked: [String: String] = [:]
    /// The account's Self Deprecated plan: its session token's `plan` claim, "member" once paid.
    private(set) var plan: String?
    var showingPaywall = false
    /// Why the relay last refused this phone's notifications, if it did.
    private(set) var pushRefused: String?
    /// Yay/Nay cards waiting for an answer, on every server: the Yay/Nay tab's badge and the app icon's.
    private(set) var waitingCards = 0

    /// Marking up and notifications need the membership (docs/adr/0001-free-server-paid-app.md). With billing off (no
    /// RevenueCat key in this build) nothing is locked.
    var isMember: Bool { !Billing.available || plan == "member" }

    /// The default Slipway Cloud URL configured in this build, if any.
    var cloudURL: String? {
        let raw = Bundle.main.object(forInfoDictionaryKey: "SlipwayCloudURL") as? String ?? ""
        return raw.isEmpty ? nil : Server.normalized(raw)
    }

    init(signIn: SignIn) {
        self.signIn = signIn
        if let account = accountId {
            loadServers(for: account)
        }
    }

    private func serversKey(for account: String) -> String { "servers:\(account)" }

    private func loadServers(for account: String) {
        if let data = UserDefaults.standard.data(forKey: serversKey(for: account)),
           let saved = try? JSONDecoder().decode([Server].self, from: data)
        {
            servers = saved
        } else if case .clerk = signIn,
                  let legacy = UserDefaults.standard.data(forKey: "servers"),
                  let saved = try? JSONDecoder().decode([Server].self, from: legacy)
        {
            // One-time migration from pre-scoped storage to this account, then clear legacy key.
            servers = saved
            UserDefaults.standard.removeObject(forKey: "servers")
            saveServers()
        } else {
            servers = []
        }
        // Real Clerk users always get their isolated Slipway Cloud workspace automatically.
        if case .clerk = signIn, let cloud = cloudURL, !servers.contains(where: { $0.url == cloud }) {
            servers.insert(Server(url: cloud, name: displayName, isCloud: true), at: 0)
            saveServers()
        }
    }

    var accountId: String? {
        switch signIn {
        case .clerk: Clerk.shared.user?.id
        case .test: "test"
        case .notConfigured: nil
        }
    }

    var isSignedIn: Bool { accountId != nil }

    /// The signed-in person as servers list them: their email, when Clerk knows it.
    private var displayName: String? {
        switch signIn {
        case .clerk: Clerk.shared.user?.primaryEmailAddress?.emailAddress
        case .test: "UI test"
        case .notConfigured: nil
        }
    }

    func backend(_ server: String) -> Backend? {
        guard isSignedIn, let url = URL(string: server), url.scheme != nil else { return nil }
        switch signIn {
        case let .test(token):
            return Backend(baseURL: url) { token }
        case .clerk, .notConfigured:
            // Bound to the account signed in now: if another one has taken its place by the time a request goes out,
            // the request fails instead of carrying the first account's notes under the second's name.
            let expected = accountId
            return Backend(baseURL: url) {
                guard Clerk.shared.user?.id == expected else { throw BackendError(message: "You signed in as someone else.") }
                // Clerk caches the token and refreshes it before its one-minute expiry.
                guard let token = try await Clerk.shared.auth.getToken() else { throw BackendError(message: "You're signed out.") }
                return token
            }
        }
    }

    func entry(_ server: String, _ app: String) -> InboxEntry? { inbox.first { $0.server == server && $0.name == app } }

    /// Every server's inbox, fetched side by side. A server that can't be reached keeps its last entries and says so.
    func refresh() async {
        refreshes += 1
        let generation = refreshes
        let backends = servers.compactMap { server in backend(server.url).map { (server, $0) } }
        Trace.shared.add("refresh \(generation): \(backends.count) of \(servers.count) servers, signed in \(isSignedIn)")
        pendingInboxServers = backends.map { $0.0 }
        inboxErrors = [:]
        var offline = Set<String>()
        await withTaskGroup(of: (Server, Result<[InboxEntry], Error>).self) { group in
            for (server, backend) in backends {
                group.addTask {
                    // Bound first: `return (server, .success(try await backend.inbox()))` came back empty in Release builds.
                    do {
                        let entries = try await backend.inbox()
                        return (server, .success(entries))
                    } catch { return (server, .failure(error)) }
                }
            }
            for await (server, result) in group {
                guard generation == refreshes else {
                    group.cancelAll()
                    return
                }
                guard servers.contains(where: { $0.url == server.url }) else { continue }
                pendingInboxServers.removeAll { $0.url == server.url }
                let time = Date.now.formatted(date: .omitted, time: .standard)
                switch result {
                case let .success(entries):
                    lastChecked[server.url] = "\(entries.count) apps, \(time)"
                    // Replace only this server's rows. Other servers can still be loading or offline.
                    let others = inbox.filter { $0.server != server.url }
                    let received = entries.map { var e = $0; e.server = server.url; return e }
                    inbox = (others + received).sorted { $0.updated > $1.updated }
                case let .failure(error):
                    lastChecked[server.url] = "\(error.localizedDescription), \(time)"
                    var message = error.localizedDescription
                    if let network = error as? URLError,
                       [.timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet, .dnsLookupFailed].contains(network.code) {
                        offline.insert(server.url)
                        if server.isCloud != true {
                            message += " Check Tailscale and pull down to retry."
                        }
                    }
                    inboxErrors[server.url] = "\(server.label): \(message)"
                }
            }
        }
        guard generation == refreshes else { return }
        Trace.shared.add("refresh \(generation): showing \(inbox.count)")
        if backends.isEmpty { lastChecked["none"] = "no server to ask (\(servers.count) saved, signed in: \(isSignedIn))" }
        // Don't wait through a second timeout for the same unreachable server. The badge needs all servers.
        let unavailable = offline
        async let copy: Void = refreshCopy(skipping: unavailable)
        if unavailable.isEmpty { await countWaitingCards() }
        await copy
    }

    /// Every server's copy, side by side. A server that can't answer (or has no Copy) keeps what it had.
    func refreshCopy(skipping offline: Set<String> = []) async {
        let backends = servers.compactMap { server in backend(server.url).map { (server.url, $0) } }
        let results = await withTaskGroup(of: (String, [CopyOverview]?).self) { group in
            for (server, backend) in backends {
                group.addTask { (server, offline.contains(server) ? nil : try? await backend.copyItems()) }
            }
            return await group.reduce(into: []) { $0.append($1) }
        }
        var merged: [CopyOverview] = []
        for (server, items) in results {
            if let items {
                merged += items.map { var i = $0; i.server = server; return i }
            } else {
                merged += copyItems.filter { $0.server == server }
            }
        }
        copyItems = merged.sorted { $0.created > $1.created }
    }

    /// Opens a piece of copy on the Copy tab, from a push or a link. A push from an older server has no server key:
    /// then it's the only server's.
    func openCopy(_ id: String, server: String?) {
        guard let server = server ?? (servers.count == 1 ? servers[0].url : nil) else { return }
        tab = .copy
        copyPath = [CopyRoute(server: server, id: id)]
    }

    /// Counts every server's unanswered Yay/Nay cards. If one doesn't answer, the count stays as it was.
    func countWaitingCards() async {
        let backends = servers.compactMap { server in backend(server.url) }
        let counts = await withTaskGroup(of: Int?.self) { group in
            for backend in backends {
                group.addTask { try? await backend.yaynayDeck(batch: nil).cards.count }
            }
            return await group.reduce(into: [Int?]()) { $0.append($1) }
        }
        if counts.contains(nil) { return }
        setWaitingCards(counts.reduce(0) { $0 + ($1 ?? 0) })
    }

    /// The icon's badge too; a push sets it while the app is closed (the server counts the same cards).
    func setWaitingCards(_ count: Int) {
        waitingCards = count
        UNUserNotificationCenter.current().setBadgeCount(count)
    }

    /// Opens an app's review screen, from a push or the inbox. A push from an older server has no server key: then
    /// it's the only server's.
    func open(_ app: String, server: String?, path: String?) {
        guard let server = server ?? (servers.count == 1 ? servers[0].url : nil) else { return }
        tab = .inbox
        self.path = [Route(server: server, app: app, path: path)]
    }

    /// Opens the Yay/Nay tab at a batch, from a push.
    func openYayNay(batch: String) {
        tab = .yaynay
        yaynayBatch = batch
    }

    /// The review screen opened: the latest release counts as seen.
    func markSeen(_ server: String, _ app: String) async {
        guard let i = inbox.firstIndex(where: { $0.server == server && $0.name == app }), inbox[i].unseen else { return }
        inbox[i].unseen = false
        try? await backend(server)?.seen(app, release: inbox[i].release.id)
    }

    /// Pins an expiring app so it stays indefinitely.
    func pin(_ server: String, _ app: String) async {
        do {
            try await backend(server)?.pin(app)
            if let i = inbox.firstIndex(where: { $0.server == server && $0.name == app }) {
                inbox[i].expiresAt = nil
            }
        } catch {
            notice = "Couldn't pin \(app): \(error.localizedDescription)"
        }
    }

    /// Answers a single-card Yay/Nay notification directly from the lock screen.
    func answerFromNotification(server: String?, batch: String, cardId: String, verdict: String) async {
        guard let target = server ?? cloudURL ?? (servers.count == 1 ? servers[0].url : nil),
              let backend = backend(target)
        else { return }
        let url = backend.baseURL.appending(path: "api/yaynay/batches/\(batch)/cards/\(cardId)/verdict")
        try? await backend.send(url, method: "PUT", body: YayNayVerdict(verdict: verdict))
        await countWaitingCards()
    }

    /// The review screen's notes changed: keep the inbox's counts in step.
    func noteCounts(_ server: String, _ app: String, _ notes: [Note]) {
        guard let i = inbox.firstIndex(where: { $0.server == server && $0.name == app }) else { return }
        inbox[i].notes = InboxEntry.Counts(draft: notes.filter(\.isDraft).count, sent: notes.filter { $0.sent != nil && $0.done == nil }.count)
    }

    /// Signed in, out, or as someone else. On initial launch `onChange(..., initial: true)` passes `old == accountId`,
    /// so we only clear state when actually switching away from a previous account.
    func accountChanged(from old: String?) {
        if old != nil, old != accountId {
            servers = []
            inbox = []
            refreshes += 1
            pendingInboxServers = []
            inboxErrors = [:]
            lastChecked = [:]
            path = []
            copyItems = []
            copyPath = []
            plan = nil
            pushRefused = nil
            returnURL = nil
        }
        guard let account = accountId else { return }
        if case .clerk = signIn { loadServers(for: account) }
        pendingInboxServers = servers
        Task {
            if case .clerk = signIn { try? await Billing.logIn(account) } // the paywall tries again before selling
            await checkMembership()
            if let link = pendingPairing {
                pendingPairing = nil
                pendingPairingConfirmation = link
            }
            if let deepLink = pendingDeepLink {
                pendingDeepLink = nil
                handle(deepLink)
            }
            await refresh()
            await enablePush()
        }
    }

    func signOut() async {
        // This phone stops getting the account's notifications, and forgets the keys to read them.
        if let pushId = PushStore.pushId {
            for server in servers { try? await backend(server.url)?.removeDevice(pushId: pushId) }
            if let relay = relayURL { try? await backend(relay)?.removeFromRelay(pushId: pushId) }
        }
        PushStore.reset()
        UserDefaults.standard.removeObject(forKey: "registered")
        await Billing.logOut()
        if case .clerk = signIn { try? await Clerk.shared.auth.signOut() }
    }

    /// Permanently deletes the signed-in user's Slipway Cloud data and Self Deprecated account (Guideline 5.1.1(v)).
    func deleteAccount() async throws {
        if let cloud = cloudURL, let cloudBackend = backend(cloud) {
            try await cloudBackend.deleteAccount()
        }
        if let account = accountId {
            UserDefaults.standard.removeObject(forKey: serversKey(for: account))
        }
        await signOut()
    }

    /// The app came to the front. The relay's registration lapses unless it's renewed (docs/adr/0003-push-relay.md),
    /// so it's renewed here, at most daily, alongside the inbox rather than after it (a slow server mustn't hold it
    /// up). That also turns notifications on for a membership that arrived since.
    func becameActive() async {
        guard isSignedIn else { return }
        async let inbox: Void = refresh()
        await checkMembership()
        let last = UserDefaults.standard.object(forKey: "registered") as? Date ?? .distantPast
        if Date.now.timeIntervalSince(last) > 86_400 { await enablePush() }
        await inbox
    }

    // MARK: Membership

    /// Reads the plan from a session token; `fresh` skips Clerk's cached token, which predates a purchase. Without a
    /// token (offline, say) the plan stays as it was.
    func checkMembership(fresh: Bool = false) async {
        let token: String? = switch signIn {
        case .clerk: try? await Clerk.shared.auth.getToken(.init(skipCache: fresh))
        case let .test(token): token
        case .notConfigured: nil
        }
        if let token { plan = Self.plan(in: token) }
    }

    /// A session token's `plan` claim, read without verifying it: servers and the relay verify the token themselves.
    nonisolated static func plan(in token: String) -> String? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var base64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return claims["plan"] as? String
    }

    /// After a purchase or restore, RevenueCat tells Self Deprecated, which sets the plan on the Clerk account. Waits up
    /// to half a minute for a session token that says so, then turns on notifications.
    func purchased() async {
        for attempt in 0 ..< 10 {
            if attempt > 0 { try? await Task.sleep(for: .seconds(3)) }
            await checkMembership(fresh: true)
            if plan == "member" { break }
        }
        if plan == "member" {
            await enablePush()
        } else {
            notice = "Your membership is on its way: it can take a minute to reach your account."
        }
    }

    // MARK: Servers

    /// A slipway:// link: pairing (with host confirmation), or deep-linking directly to a mockup or Yay/Nay batch (e.g. from 10 & 2).
    func handle(_ url: URL) {
        if let link = PairingLink(url) {
            if isSignedIn { pendingPairingConfirmation = link } else { pendingPairing = link }
            return
        }
        guard url.scheme == "slipway", let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return }
        guard isSignedIn else {
            pendingDeepLink = url
            return
        }
        let param = { (name: String) in items.first(where: { $0.name == name })?.value }
        if let ret = param("returnTo").flatMap(URL.init(string:)), let scheme = ret.scheme, !["http", "https"].contains(scheme.lowercased()) {
            returnURL = ret
        }
        switch url.host() {
        case "review":
            if let app = param("app"), !app.isEmpty {
                let server = param("server").flatMap(Server.normalized) ?? cloudURL ?? servers.first?.url
                open(app, server: server, path: param("path"))
            }
        case "copy":
            if let id = param("item"), !id.isEmpty {
                openCopy(id, server: param("server").flatMap(Server.normalized) ?? servers.first?.url)
            } else {
                tab = .copy
            }
        case "yaynay":
            if let batch = param("batch"), !batch.isEmpty {
                openYayNay(batch: batch)
            } else {
                tab = .yaynay
            }
        default:
            break
        }
    }

    /// Becomes an owner of the server with the code, then adds it. Returns whether that worked; why not is in `notice`.
    @discardableResult
    func pair(_ link: PairingLink) async -> Bool {
        #if !DEBUG
        if link.server.hasPrefix("http://"), !Server.isLocalHost(link.server) {
            notice = "Servers must use HTTPS."
            return false
        }
        #endif
        guard let backend = backend(link.server) else {
            notice = "That isn't a server address."
            return false
        }
        do {
            try await backend.pair(code: link.code.trimmingCharacters(in: .whitespaces).uppercased(), name: displayName)
        } catch {
            notice = "Couldn't pair with \(Server(url: link.server).host): \(error.localizedDescription)"
            return false
        }
        add(Server(url: link.server, name: displayName))
        notice = "Paired with \(Server(url: link.server).host)."
        await refresh()
        await registerCachedDevice()
        return true
    }

    /// Adds a server without pairing: one this account already owns (UI tests).
    func add(_ server: Server) {
        servers.removeAll { $0.url == server.url }
        servers.append(server)
        saveServers()
    }

    func remove(_ server: Server) async {
        guard server.isCloud != true else { return }
        if let pushId = PushStore.pushId { try? await backend(server.url)?.removeDevice(pushId: pushId) }
        PushStore.forget(server.url)
        servers.removeAll { $0.url == server.url }
        pendingInboxServers.removeAll { $0.url == server.url }
        inboxErrors[server.url] = nil
        inbox.removeAll { $0.server == server.url }
        path.removeAll { $0.server == server.url }
        copyItems.removeAll { $0.server == server.url }
        copyPath.removeAll { $0.server == server.url }
        saveServers()
    }

    private func saveServers() {
        guard let account = accountId else { return }
        UserDefaults.standard.set(try? JSONEncoder().encode(servers), forKey: serversKey(for: account))
    }

    // MARK: Push notifications

    /// The push relay, when this build has one (docs/adr/0003-push-relay.md). Without it the app never asks to notify.
    private var relayURL: String? {
        let url = Bundle.main.object(forInfoDictionaryKey: "SlipwayRelayURL") as? String ?? ""
        return url.isEmpty ? nil : url
    }

    /// Asks for notification permission and registers for pushes; the token arrives in the app delegate.
    func enablePush() async {
        // UI tests run without notification prompts.
        guard relayURL != nil, isMember, case .clerk = signIn else { return }
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
        await registerCachedDevice()
    }

    /// Remembers the APNs token and registers it. A token that arrives before Clerk restores the session is registered
    /// once the account is known.
    func registerDevice(_ token: String) async {
        UserDefaults.standard.set(token, forKey: "deviceToken")
        await registerCachedDevice()
    }

    /// The relay gives the token a push id; each server gets that id and a key of its own to encrypt with.
    private func registerCachedDevice() async {
        guard isMember, let relay = relayURL, let token = UserDefaults.standard.string(forKey: "deviceToken"),
              let backend = backend(relay)
        else { return }
        let pushId: String
        do {
            pushId = try await backend.registerWithRelay(token: token, environment: Self.environment)
            pushRefused = nil
        } catch let error as BackendError where error.status == 402 {
            pushRefused = "Notifications are off: the relay says this account isn't a member yet."
            return
        } catch {
            return
        }
        PushStore.pushId = pushId
        // Renewed once every server has the push id; until then each time the app comes to the front.
        var everywhere = true
        for server in servers {
            do {
                try await self.backend(server.url)?.registerDevice(pushId: pushId, key: PushStore.key(for: server.url))
            } catch {
                everywhere = false
            }
        }
        if everywhere { UserDefaults.standard.set(Date.now, forKey: "registered") }
    }

    #if DEBUG
    private static let environment = "sandbox"
    #else
    private static let environment = "production"
    #endif
}

// MARK: Formatting

/// "just now", "12m ago", "5h ago", "3d ago", as the dashboard says it.
func ago(_ date: Date, now: Date = .now) -> String {
    let minutes = Int((now.timeIntervalSince(date) / 60).rounded())
    if minutes < 1 { return "just now" }
    if minutes < 60 { return "\(minutes)m ago" }
    if minutes < 48 * 60 { return "\(Int((Double(minutes) / 60).rounded()))h ago" }
    return "\(Int((Double(minutes) / 1440).rounded()))d ago"
}

/// "within the hour", "in 5h", "in 3d".
func expiresIn(_ date: Date, now: Date = .now) -> String {
    let hours = date.timeIntervalSince(now) / 3600
    if hours < 1 { return "within the hour" }
    if hours < 48 { return "in \(Int(hours.rounded()))h" }
    return "in \(Int((hours / 24).rounded()))d"
}

/// Diagnostics: the app's last steps, shown in Settings and sent to the server with each request
/// (X-Slipway-Trace), which logs them.
@MainActor @Observable
final class Trace {
    static let shared = Trace()
    private(set) var lines: [String] = []

    func add(_ line: String) {
        let time = Date.now.formatted(.dateTime.hour().minute().second())
        lines.append("\(time) \(line)")
        if lines.count > 30 { lines.removeFirst(lines.count - 30) }
    }

    /// The last steps on one line, ASCII only.
    var header: String {
        let text = lines.suffix(8).joined(separator: " | ")
        return String(String.UnicodeScalarView(text.unicodeScalars.filter { $0.isASCII && $0.value >= 32 }).suffix(900))
    }
}
