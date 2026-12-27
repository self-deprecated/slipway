import ClerkKit
import ClerkKitUI
import SwiftUI

@main
struct SlipwayApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        Billing.configure()
        let model = Self.makeModel()
        _model = State(initialValue: model)
        AppDelegate.model = model // a notification's tap can arrive before any view exists
    }

    private static func makeModel() -> AppModel {
        let args = ProcessInfo.processInfo.arguments
        let value = { (flag: String) in args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
        // UI tests start from a clean install, signed in with a session token minted for the test server.
        if args.contains("-uiTestReset") {
            UserDefaults.standard.removePersistentDomain(forName: Bundle.main.bundleIdentifier ?? "")
            PushStore.reset()
        }
        if let token = value("-uiTestToken") {
            let model = AppModel(signIn: .test(token))
            if let server = value("-uiTestServer").flatMap(Server.normalized) {
                model.add(Server(url: server))
                // A notification as the server would seal it, opened as the notification extension opens it (the
                // Simulator doesn't run notification extensions for pushes it's sent).
                if let key = value("-uiTestPushKey"), let sealed = value("-uiTestOpen") {
                    PushStore.setKey(key, for: server)
                    model.notice = PushStore.open(sealed).map { "\($0.title): \($0.body)" } ?? "Couldn't open the notification."
                }
            }
            return model
        }
        let key = Bundle.main.object(forInfoDictionaryKey: "ClerkPublishableKey") as? String ?? ""
        guard !key.isEmpty else { return AppModel(signIn: .notConfigured) }
        Clerk.configure(publishableKey: key)
        return AppModel(signIn: .clerk)
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if model.isSignedIn {
                    RootView()
                } else {
                    SignedOutView()
                }
            }
            .environment(model)
            .onOpenURL { model.handle($0) }
            .alert(model.notice ?? "", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
                Button("OK", role: .cancel) {}
            }
            .confirmationDialog(
                "Pair with \(model.pendingPairingConfirmation.map { Server(url: $0.server).host } ?? "server")?",
                isPresented: Binding(
                    get: { model.pendingPairingConfirmation != nil },
                    set: { if !$0 { model.pendingPairingConfirmation = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let link = model.pendingPairingConfirmation {
                    Button("Pair with \(Server(url: link.server).host)") {
                        model.pendingPairingConfirmation = nil
                        Task { await model.pair(link) }
                    }
                }
                Button("Cancel", role: .cancel) { model.pendingPairingConfirmation = nil }
            } message: {
                if let link = model.pendingPairingConfirmation {
                    Text("This signs your Slipway account into \(link.server).")
                }
            }
            .onChange(of: model.accountId, initial: true) { old, _ in model.accountChanged(from: old) }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await model.becameActive() } }
            }
            .sheet(isPresented: Binding(get: { model.showingPaywall }, set: { model.showingPaywall = $0 })) {
                Paywall().environment(model)
            }
        }
    }
}

/// Adapts by size class: TabView + NavigationStack on compact (iPhone in any orientation, iPad Slide Over),
/// unified NavigationSplitView on regular canvas (iPad full screen & wide Split View).
private struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    var body: some View {
        if sizeClass == .regular && verticalSizeClass == .regular {
            RegularRootView()
        } else {
            @Bindable var model = model
            TabView(selection: $model.tab) {
                NavigationStack(path: $model.path) {
                    InboxView()
                        // The review's own toolbar (Markup, Send updates) sits where the tab bar would.
                        .navigationDestination(for: Route.self) { ReviewView(route: $0).toolbar(.hidden, for: .tabBar) }
                }
                .tabItem { Label("Inbox", systemImage: "tray") }
                .tag(AppTab.inbox)
                NavigationStack {
                    YayNayView()
                }
                .tabItem { Label("Yay/Nay", systemImage: "hand.thumbsup") }
                .badge(model.waitingCards)
                .tag(AppTab.yaynay)
                NavigationStack(path: $model.copyPath) {
                    CopyListView()
                        // The copy's own dock (status, Send now, Approve) sits where the tab bar would.
                        .navigationDestination(for: CopyRoute.self) {
                            CopyItemView(route: $0, backend: model.backend($0.server)).toolbar(.hidden, for: .tabBar)
                        }
                }
                .tabItem { Label("Copy", systemImage: "text.quote") }
                .badge(model.unseenCopy)
                .tag(AppTab.copy)
            }
        }
    }
}

/// Regular-width iPad shell: sidebar with Yay/Nay, Copy and the Apps inbox, detail with full-width visual review, deck
/// or copy.
private struct RegularRootView: View {
    @Environment(AppModel.self) private var model
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var showingSettings = false
    @State private var addingServer = false

    private enum SidebarItem: Hashable {
        case yaynay
        case copy(CopyRoute)
        case app(server: String, name: String)
    }

    private var selection: Binding<SidebarItem?> {
        Binding(
            get: {
                if model.tab == .yaynay { return .yaynay }
                if model.tab == .copy { return model.selectedCopy.map(SidebarItem.copy) }
                if let route = model.selectedRoute { return .app(server: route.server, name: route.app) }
                return nil
            },
            set: { item in
                switch item {
                case .yaynay:
                    model.tab = .yaynay
                case let .copy(route):
                    model.tab = .copy
                    model.selectedCopy = route
                case let .app(server, name):
                    model.tab = .inbox
                    if model.selectedRoute?.server != server || model.selectedRoute?.app != name {
                        let path = model.entry(server, name)?.release.path
                        model.selectedRoute = Route(server: server, app: name, path: path)
                    }
                case nil:
                    model.tab = .inbox
                    model.selectedRoute = nil
                }
            }
        )
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            List(selection: selection) {
                Section {
                    HStack {
                        Label("Yay/Nay", systemImage: "hand.thumbsup")
                        Spacer()
                        if model.waitingCards > 0 {
                            Text("\(model.waitingCards)")
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 2)
                                .background(Color.accentColor, in: Capsule())
                                .foregroundStyle(Harbor.onAccent)
                        }
                    }
                    .tag(SidebarItem.yaynay)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityIdentifier("yaynaySidebar")
                }

                if !model.copyItems.isEmpty {
                    Section("Copy") {
                        ForEach(model.copyItems) { item in
                            CopyRow(item: item, host: model.servers.count > 1 ? Server(url: item.server).host : nil)
                                .tag(SidebarItem.copy(item.route))
                        }
                    }
                }

                Section("Previews") {
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                            .font(.footnote)
                    }
                    if !model.servers.isEmpty && !model.loaded {
                        HStack {
                            Spacer()
                            ProgressView()
                            Spacer()
                        }
                    } else if !model.servers.isEmpty && model.loaded && model.inbox.isEmpty && model.error == nil {
                        Text("What your agents deploy shows up here.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(model.inbox) { entry in
                        InboxRow(entry: entry, host: model.servers.count > 1 ? Server(url: entry.server).host : nil, sidebar: true)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("preview-\(entry.name)")
                            .tag(SidebarItem.app(server: entry.server, name: entry.name))
                            .contextMenu { InboxRowMenu(entry: entry) }
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)
            .background(Harbor.canvas)
            .refreshable { await model.refresh() }
            .navigationTitle("Slipway")
            .navigationSplitViewColumnWidth(min: 280, ideal: 320, max: 380)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                        .keyboardShortcut(",", modifiers: .command)
                }
            }
        } detail: {
            // One stable NavigationStack across detail states so iPadOS keeps toolbars and titles intact on switch.
            NavigationStack {
                if model.tab == .yaynay {
                    YayNayView()
                } else if model.tab == .copy {
                    if let route = model.selectedCopy {
                        CopyItemView(route: route, backend: model.backend(route.server)).id(route)
                    } else {
                        ContentUnavailableView("Select a post", systemImage: "text.quote", description: Text("Choose copy from the sidebar to mark it up."))
                    }
                } else if let route = model.selectedRoute {
                    // Keyed by route so switching apps or following a push always loads the right page and notes.
                    ReviewView(route: route).id(route)
                } else if model.servers.isEmpty {
                    NoServersView(addingServer: $addingServer)
                } else {
                    WorkspaceOverview()
                }
            }
        }
        .background {
            // Global iPad keyboard shortcuts for switching between Inbox, Yay/Nay and Copy.
            Group {
                Button("") { model.tab = .inbox }.keyboardShortcut("1", modifiers: .command)
                Button("") { model.tab = .yaynay }.keyboardShortcut("2", modifiers: .command)
                Button("") { model.tab = .copy }.keyboardShortcut("3", modifiers: .command)
            }
            .frame(width: 0, height: 0)
            .opacity(0)
            .accessibilityHidden(true)
        }
        .sheet(isPresented: $showingSettings) { SettingsView() }
        .sheet(isPresented: $addingServer) { AddServerView() }
    }
}

/// iPad opens on the work that needs a decision. A preview is loaded only after the user picks it.
private struct WorkspaceOverview: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HarborHeader(subtitle: model.inboxSummary, height: 258)
                let pending = model.inbox.filter { $0.unseen || $0.notes.draft > 0 }
                if !model.inbox.isEmpty {
                    sectionTitle(pending.isEmpty ? "Latest previews" : "Next to review")
                    VStack(spacing: 12) {
                        ForEach((pending.isEmpty ? model.inbox : pending).prefix(4)) { entry in
                            Button {
                                model.open(entry.name, server: entry.server, path: entry.release.path)
                            } label: {
                                HStack(spacing: 18) {
                                    InboxRow(entry: entry, host: model.servers.count > 1 ? Server(url: entry.server).label : nil)
                                    Image(systemName: "arrow.up.right").font(.title3.weight(.medium)).foregroundStyle(.tint)
                                }
                                .padding(22)
                                .paper()
                            }
                            .buttonStyle(.plain)
                        }
                    }
                } else if model.loaded {
                    ContentUnavailableView("Ready for your first preview", systemImage: "tray",
                                           description: Text("Ask your agent to run `slipway deploy` in your project."))
                }
                if model.waitingCards > 0 {
                    Button { model.tab = .yaynay } label: {
                        HStack {
                            Label("Yay/Nay", systemImage: "hand.thumbsup")
                            Spacer()
                            Text(model.waitingCards == 1 ? "1 decision" : "\(model.waitingCards) decisions")
                            Image(systemName: "chevron.right")
                        }
                        .font(.headline)
                        .padding(22)
                        .paper()
                    }
                }
                if !model.copyItems.isEmpty {
                    sectionTitle("Recent copy")
                    ForEach(model.copyItems.prefix(3)) { item in
                        Button { model.openCopy(item.id, server: item.server) } label: {
                            CopyRow(item: item).padding(20).paper()
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(32)
            .frame(maxWidth: 710)
            .frame(maxWidth: .infinity)
        }
        .background(Harbor.canvas)
        .refreshable { await model.refresh() }
    }

    private func sectionTitle(_ title: String) -> some View {
        Text(title).font(.title2.bold()).foregroundStyle(Harbor.ink).padding(.top, 6)
    }
}

/// Clerk's sign-in, or why there isn't one.
private struct SignedOutView: View {
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        // Do NOT wrap AuthView in an outer ScrollView: ClerkKitUI's AuthView embeds its own NavigationStack +
        // ScrollView, and an outer ScrollView proposes an unbounded height that collapses AuthView to 0 pt.
        GeometryReader { bounds in
            signInContent(showHeader: bounds.size.height > 590 && verticalSizeClass != .compact)
        }
    }

    private func signInContent(showHeader: Bool) -> some View {
        VStack(spacing: 16) {
            if showHeader {
                HarborHeader(subtitle: "Review what your agents build.")
                    .padding(.horizontal)
            }
            switch model.signIn {
            case .clerk:
                if Clerk.shared.isLoaded {
                    // ClerkKitUI's views read Clerk from the environment and crash without it.
                    AuthView(isDismissible: false)
                        .environment(Clerk.shared)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ProgressView().padding(.top, 40)
                }
            case .test, .notConfigured:
                Text("Sign-in isn't configured in this build: it needs CLERK_PUBLISHABLE_KEY in ios/project.yml.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding()
            }
        }
        .padding(.top, sizeClass == .regular ? 48 : 12)
        .frame(maxWidth: sizeClass == .regular ? 460 : .infinity, maxHeight: .infinity, alignment: .top)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
