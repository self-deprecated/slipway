import ClerkKit
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    #if DEBUG
    @AppStorage("simpleAR") private var simpleAR = false
    #endif
    @State private var addingServer = false
    @State private var buying = false
    @State private var restoring = false
    @State private var confirmingDelete = false
    @State private var deleting = false
    @State private var deleteError: String?

    private var hasSelfHosted: Bool { model.servers.contains { $0.isCloud != true } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if let email = Clerk.shared.user?.primaryEmailAddress?.emailAddress {
                        LabeledContent("Signed in as", value: email)
                    }
                    Button("Sign out") {
                        Task {
                            await model.signOut()
                            dismiss()
                        }
                    }
                    if case .clerk = model.signIn {
                        Button(deleting ? "Deleting account…" : "Delete account", role: .destructive) {
                            confirmingDelete = true
                        }
                        .disabled(deleting)
                    }
                    if let deleteError {
                        Text(deleteError).font(.footnote).foregroundStyle(.red)
                    }
                } header: {
                    Text("Account")
                } footer: {
                    if let refused = model.pushRefused { Text(refused) }
                }

                if Billing.available {
                    Section {
                        LabeledContent("Membership", value: model.plan == "member" ? "Member" : "Not a member")
                        if model.plan != "member" { Button("Become a member") { buying = true } }
                        Button(restoring ? "Restoring…" : "Restore purchases") { Task { await restore() } }
                            .disabled(restoring)
                    } header: {
                        Text("Self Deprecated")
                    } footer: {
                        Text("One membership covers every Self Deprecated app on this account.")
                    }
                }

                Section {
                    ForEach(model.servers) { server in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(server.label)
                                    if server.isCloud == true {
                                        Badge(text: "Cloud", color: .accentColor)
                                    }
                                }
                                Text(server.url).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .deleteDisabled(server.isCloud == true)
                        .contextMenu {
                            if server.isCloud != true {
                                Button(role: .destructive) {
                                    Task { await model.remove(server) }
                                } label: {
                                    Label("Remove server", systemImage: "trash")
                                }
                            }
                        }
                    }
                    .onDelete { offsets in
                        let doomed = offsets.map { model.servers[$0] }.filter { $0.isCloud != true }
                        Task { for server in doomed { await model.remove(server) } }
                    }
                    Button("Add self-hosted server") { addingServer = true }
                } header: {
                    Text("Servers")
                } footer: {
                    Text(
                        hasSelfHosted
                            ? "Slipway Cloud works anywhere. Self-hosted servers are reached over your tailnet (Tailscale)."
                            : "Your Slipway Cloud workspace works anywhere. You can also pair a self-hosted Tailscale server."
                    )
                }

                Section("About") {
                    Link("Privacy Policy", destination: URL(string: "https://slipway.link/privacy")!)
                    Link("Support", destination: URL(string: "https://slipway.link/support")!)
                    if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
                        LabeledContent("Version", value: version)
                    }
                }

                #if DEBUG
                Section("Diagnostics") {
                    NavigationLink("Live AR report") { ARReportView() }
                    Toggle("Test with one box", isOn: $simpleAR)
                    DisclosureGroup("Recent trace") {
                        ForEach(model.servers) { server in
                            Text("\(server.host): \(model.lastChecked[server.url] ?? "not checked")")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        Text(Trace.shared.lines.suffix(12).joined(separator: "\n"))
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                }
                #endif
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $addingServer) { AddServerView() }
            .sheet(isPresented: $buying) { Paywall() }
            .confirmationDialog(
                "Delete your Self Deprecated account?",
                isPresented: $confirmingDelete,
                titleVisibility: .visible
            ) {
                Button("Delete account permanently", role: .destructive) {
                    Task { await deleteAccount() }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This permanently deletes your Slipway Cloud previews, notes, Yay/Nay history, push registrations, and your shared Self Deprecated account (also used by 10 & 2). This cannot be undone.")
            }
        }
    }

    private func restore() async {
        restoring = true
        defer { restoring = false }
        do {
            guard let account = model.accountId else { return }
            try await Billing.restore(for: account)
            await model.purchased()
        } catch {
            model.notice = error.localizedDescription
        }
    }

    private func deleteAccount() async {
        deleting = true
        deleteError = nil
        defer { deleting = false }
        do {
            try await model.deleteAccount()
            dismiss()
        } catch {
            deleteError = error.localizedDescription
        }
    }
}

/// Pairing by hand: the server's address and the code `slipway pair` prints. Scanning its QR code with the Camera
/// app does the same in one step.
struct AddServerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var code = ""
    @State private var pairing = false
    @State private var error: String?
    @FocusState private var field: Field?

    private enum Field { case address, code }

    private var canPair: Bool { !pairing && !address.isEmpty && !code.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("On your self-hosted server, run `slipway pair`. Scan its QR code with the Camera app, or type what it prints here.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Section {
                    TextField("slip.example.com", text: $address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.next)
                        .focused($field, equals: .address)
                        .onSubmit { field = .code }
                        .accessibilityIdentifier("serverAddress")
                    TextField("Code", text: $code)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                        .submitLabel(.done)
                        .focused($field, equals: .code)
                        .onSubmit { if canPair { Task { await pair() } } }
                        .accessibilityIdentifier("pairingCode")
                } footer: {
                    if let error { Text(.init(error)).foregroundStyle(.red) }
                }
            }
            .navigationTitle("Add a server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair") { Task { await pair() } }
                        .disabled(!canPair)
                        .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
    }

    private func pair() async {
        guard let server = Server.normalized(address) else {
            error = "That isn't a server address."
            return
        }
        pairing = true
        defer { pairing = false }
        if await model.pair(PairingLink(server: server, code: code)) {
            dismiss()
        } else {
            error = model.notice
            model.notice = nil
        }
    }
}
