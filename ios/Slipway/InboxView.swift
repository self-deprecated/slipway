import SwiftUI

/// Every app, newest deploy first: what the agent said about it, and whether you've looked yet.
struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openExternalURL
    @State private var showingSettings = false
    @State private var addingServer = false

    var body: some View {
        List {
            if let error = model.error {
                Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red).font(.footnote) }
            }
            ForEach(model.inbox) { entry in
                let serverLabel = model.servers.count > 1 ? model.servers.first(where: { $0.url == entry.server })?.label : nil
                NavigationLink(value: Route(server: entry.server, app: entry.name, path: entry.release.path)) {
                    InboxRow(entry: entry, host: serverLabel)
                }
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
        }
        .listStyle(.plain)
        .overlay {
            if model.servers.isEmpty {
                NoServersView(addingServer: $addingServer)
            } else if model.loaded && model.inbox.isEmpty && model.error == nil {
                // Touches pass through to the list, so pulling down still refreshes.
                ContentUnavailableView("Nothing yet", systemImage: "tray", description: Text("What your agents deploy shows up here."))
                    .allowsHitTesting(false)
            } else if !model.loaded {
                ProgressView().allowsHitTesting(false)
            }
        }
        .sheet(isPresented: $addingServer) { AddServerView() }
        .refreshable { await model.refresh() }
        .navigationTitle("Slipway")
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
}

struct NoServersView: View {
    @Binding var addingServer: Bool

    var body: some View {
        ContentUnavailableView {
            Label("No servers yet", systemImage: "server.rack")
        } description: {
            Text("Run `slipway pair` on your Slipway server and scan its code with the Camera app.")
        } actions: {
            Button("Add a server") { addingServer = true }.buttonStyle(.borderedProminent)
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
    /// The server's host, when there's more than one server.
    let host: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Circle()
                .fill(entry.unseen ? Color.accentColor : .clear)
                .frame(width: 9, height: 9)
                .accessibilityLabel(entry.unseen ? "New" : "")
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(entry.name).font(.headline).lineLimit(1)
                    if let status = entry.status { StatusDot(status: status) }
                    Spacer(minLength: 4)
                    Text(ago(entry.updated)).font(.caption).foregroundStyle(.secondary)
                }
                if let summary = entry.release.summary {
                    Text(summary).font(.subheadline).lineLimit(3)
                }
                let source = [entry.release.source, host ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
                if !source.isEmpty {
                    Text(source).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                }
                if entry.notes.draft > 0 || entry.notes.sent > 0 || entry.expiresAt != nil {
                    HStack(spacing: 6) {
                        if entry.notes.draft > 0 { Badge(text: "\(entry.notes.draft) draft", color: .orange) }
                        if entry.notes.sent > 0 { Badge(text: "\(entry.notes.sent) with agent", color: .blue) }
                        if let expiresAt = entry.expiresAt {
                            Text("expires \(expiresIn(expiresAt))").font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .padding(.vertical, 4)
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
