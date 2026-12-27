import SwiftUI

/// A display name for the navigation bar and lists. The exact slug remains in the URL and CLI commands.
func previewTitle(_ name: String) -> String {
    name.components(separatedBy: "--").map { $0.replacingOccurrences(of: "-", with: " ").capitalized }.joined(separator: " / ")
}

struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openExternalURL
    @State private var showingSettings = false
    @State private var addingServer = false
    @State private var filter = Filter.all

    private enum Filter: String, CaseIterable {
        case all = "All previews"
        case new = "Unseen"
        case drafts = "With drafts"

        func matches(_ entry: InboxEntry) -> Bool {
            switch self {
            case .all: true
            case .new: entry.unseen
            case .drafts: entry.notes.draft > 0
            }
        }
    }

    private var entries: [InboxEntry] { model.inbox.filter(filter.matches) }

    var body: some View {
        List {
            if !model.servers.isEmpty {
                HarborHeader(subtitle: model.inboxSummary)
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
            InboxStatus()
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            if !model.inbox.isEmpty {
                filterBar
                    .listRowInsets(EdgeInsets(top: 8, leading: 21, bottom: 4, trailing: 18))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                if entries.isEmpty {
                    ContentUnavailableView {
                        Label(filter == .new ? "All caught up" : "No drafts", systemImage: "checkmark.circle")
                    } actions: {
                        Button("Show all previews") { filter = .all }
                    }
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
                ForEach(entries) { entry in
                    let serverLabel = model.servers.count > 1 ? model.servers.first(where: { $0.url == entry.server })?.label : nil
                    Button {
                        model.open(entry.name, server: entry.server, path: entry.release.path)
                    } label: {
                        InboxRow(entry: entry, host: serverLabel)
                            .padding(16)
                            .paper()
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("preview-\(entry.name)")
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                    .listRowBackground(Color.clear)
                    .swipeActions(edge: .trailing) {
                        if entry.expiresAt != nil {
                            Button {
                                Task { await model.pin(entry.server, entry.name) }
                            } label: {
                                Label("Pin", systemImage: "pin.fill")
                            }
                            .tint(.indigo)
                        }
                    }
                    .contextMenu { InboxRowMenu(entry: entry) }
                }
            } else if model.pendingInboxServers.isEmpty && !model.servers.isEmpty && model.error == nil {
                ContentUnavailableView("Ready for your first preview", systemImage: "tray",
                                       description: Text("Ask your agent to run `slipway deploy` in your project. The preview will appear here."))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Harbor.canvas)
        .overlay {
            if model.servers.isEmpty {
                NoServersView(addingServer: $addingServer)
            }
        }
        .sheet(isPresented: $addingServer) { AddServerView() }
        .refreshable { await model.refresh() }
        .navigationTitle("Inbox")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let ret = model.returnURL {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Back") {
                        model.returnURL = nil
                        openExternalURL(ret)
                    }
                    .font(.subheadline.weight(.semibold))
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { showingSettings = true } label: { Image(systemName: "gearshape") }
                    .accessibilityLabel("Settings")
            }
        }
        .sheet(isPresented: $showingSettings) { SettingsView() }
    }

    private var filterBar: some View {
        HStack {
            Text(filter.rawValue)
                .font(.title2.bold())
                .foregroundStyle(Harbor.ink)
                .accessibilityAddTraits(.isHeader)
            if filter != .all {
                Text("\(entries.count)").font(.headline).foregroundStyle(Harbor.muted)
            }
            Spacer()
            Menu {
                Picker("Filter", selection: $filter) {
                    ForEach(Filter.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
            } label: {
                Image(systemName: filter == .all ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                    .font(.title2)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("Filter previews")
            .accessibilityValue(filter.rawValue)
        }
    }
}

extension AppModel {
    var inboxSummary: String {
        switch inbox.filter(\.unseen).count {
        case 0: inbox.isEmpty ? "Your preview inbox" : "All previews seen"
        case 1: "1 new preview"
        case let n: "\(n) new previews"
        }
    }
}

/// What's wrong or still loading. Shared by the phone inbox and the iPad sidebar.
struct InboxStatus: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let error = model.error {
            Label(error, systemImage: "exclamationmark.triangle")
                .foregroundStyle(Harbor.coral)
                .font(.footnote)
        }
        if !model.pendingInboxServers.isEmpty {
            HStack {
                ProgressView()
                Text("Loading \(model.pendingInboxServers.map(\.label).joined(separator: ", "))…")
                    .font(.footnote)
                    .foregroundStyle(Harbor.muted)
            }
        }
    }
}

struct NoServersView: View {
    @Binding var addingServer: Bool

    var body: some View {
        ContentUnavailableView {
            Label("No servers yet", systemImage: "server.rack")
        } description: {
            Text("Run `slipway pair` on your Slipway server and scan its code with the Camera app.")
        } actions: {
            Button("Add a server") { addingServer = true }.harborAction()
        }
    }
}

struct InboxRowMenu: View {
    let entry: InboxEntry
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            UIPasteboard.general.string = entry.url
        } label: {
            Label("Copy URL", systemImage: "doc.on.doc")
        }
        if let url = URL(string: entry.url) {
            Button {
                openURL(url)
            } label: {
                Label("Open in Safari", systemImage: "safari")
            }
        }
    }
}

struct InboxRow: View {
    let entry: InboxEntry
    let host: String?
    var sidebar = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            row(now: context.date)
        }
    }

    private func row(now: Date) -> some View {
        HStack(alignment: .top, spacing: sidebar ? 10 : 14) {
            ProjectMark(name: entry.name, size: sidebar ? 38 : 50)
                .overlay(alignment: .topTrailing) {
                    if entry.unseen {
                        Circle().fill(Color.accentColor)
                            .frame(width: 12, height: 12)
                            .overlay(Circle().stroke(Harbor.paper, lineWidth: 2))
                            .offset(x: 2, y: -2)
                            .accessibilityLabel("New")
                    }
                }
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    Text(previewTitle(entry.name))
                        .font(sidebar ? .subheadline.bold() : .headline)
                        .foregroundStyle(Harbor.ink)
                        .lineLimit(2)
                        .accessibilityIdentifier(entry.name)
                    if let status = entry.status { StatusDot(status: status) }
                    Spacer(minLength: 0)
                    if !sidebar {
                        Text(ago(entry.updated, now: now)).font(.caption).foregroundStyle(Harbor.muted).layoutPriority(1)
                    }
                }
                if let summary = entry.release.summary {
                    Text(summary)
                        .font(sidebar ? .footnote : .subheadline)
                        .lineSpacing(1)
                        .lineLimit(sidebar ? 2 : 3)
                        .foregroundStyle(Harbor.ink)
                }
                let source = [entry.release.source, host ?? "", sidebar ? ago(entry.updated, now: now) : ""]
                    .filter { !$0.isEmpty }.joined(separator: " · ")
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { sourceLabel(source); Spacer(minLength: 0); statusLabels }
                    VStack(alignment: .leading, spacing: 5) {
                        sourceLabel(source)
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) { statusLabels }
                            VStack(alignment: .leading, spacing: 4) { statusLabels }
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.vertical, sidebar ? 5 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func sourceLabel(_ source: String) -> some View {
        if !source.isEmpty {
            HStack(spacing: 6) {
                Image(systemName: "terminal").accessibilityHidden(true)
                Text(source).lineLimit(1)
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(Harbor.muted)
        }
    }

    @ViewBuilder private var statusLabels: some View {
        if entry.notes.draft > 0 {
            Badge(text: entry.notes.draft == 1 ? "1 draft" : "\(entry.notes.draft) drafts", color: Harbor.ochre)
        }
        if entry.notes.sent > 0 { Badge(text: "\(entry.notes.sent) with agent", color: Harbor.mint) }
        if let expiresAt = entry.expiresAt {
            Text("Expires \(expiresIn(expiresAt))").font(.caption2).foregroundStyle(Harbor.muted)
        }
    }
}

struct StatusDot: View {
    let status: String

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 7, height: 7)
            .accessibilityLabel(status)
    }

    private var color: Color {
        switch status {
        case "running": .green
        case "crashed": .red
        case "starting": .yellow
        default: .gray
        }
    }
}

struct Badge: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule())
            .foregroundStyle(color)
    }
}
