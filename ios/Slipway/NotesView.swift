import SwiftUI
import UIKit

/// Your notes on an app: drafts you can still change, those sent to the agent, and those it has dealt with.
/// Sending is the "I've given my updates" moment: the agent picks them up with `slipway feedback <app>`.
struct NotesView: View {
    let server: String
    let app: String
    @Binding var notes: [Note]
    var onClose: (() -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var editing: Note?
    @State private var editText = ""
    @State private var sending = false
    @State private var sentCount: Int?
    @State private var error: String?

    private var drafts: [Note] { notes.filter(\.isDraft) }
    private var sent: [Note] { notes.filter { $0.sent != nil && $0.done == nil } }
    private var done: [Note] { notes.filter { $0.done != nil } }
    private var command: String { "slipway feedback \(app)" }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Section { Text(error).font(.footnote).foregroundStyle(.red) }
                }
                if notes.isEmpty {
                    ContentUnavailableView("No notes", systemImage: "pencil.tip.crop.circle", description: Text("Turn on Markup and tap what should change."))
                }
                if !drafts.isEmpty {
                    Section {
                        ForEach(drafts) { note in
                            Button {
                                editText = note.text
                                editing = note
                            } label: {
                                NoteRow(server: server, app: app, note: note)
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button {
                                    editText = note.text
                                    editing = note
                                } label: {
                                    Label("Edit", systemImage: "pencil")
                                }
                                Button(role: .destructive) {
                                    Task { await delete(note) }
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                        }
                        .onDelete { offsets in
                            let doomed = offsets.map { drafts[$0] }
                            Task { for note in doomed { await delete(note) } }
                        }
                    } header: {
                        Text("Drafts")
                    } footer: {
                        Text("Only you can see these until you send them.")
                    }
                }
                if !sent.isEmpty {
                    Section("Waiting for the agent") {
                        ForEach(sent) { NoteRow(server: server, app: app, note: $0) }
                    }
                }
                if !done.isEmpty {
                    Section("Done") {
                        ForEach(done) { NoteRow(server: server, app: app, note: $0).opacity(0.6) }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if !drafts.isEmpty {
                    Button { Task { await send() } } label: {
                        Text("Send updates (\(drafts.count))").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(sending)
                    .padding()
                    .background(.bar)
                    .accessibilityIdentifier("sendUpdates")
                }
            }
            .navigationTitle("Notes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        if let onClose { onClose() } else { dismiss() }
                    }
                }
            }
            .alert("Edit note", isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
                TextField("What should change?", text: $editText)
                Button("Save") { if let note = editing { Task { await edit(note) } } }
                Button("Cancel", role: .cancel) {}
            }
            .alert(
                "Sent \(sentCount ?? 0) note\(sentCount == 1 ? "" : "s")",
                isPresented: Binding(get: { sentCount != nil }, set: { if !$0 { sentCount = nil } })
            ) {
                Button("Copy command") { UIPasteboard.general.string = command }
                Button("OK", role: .cancel) {}
            } message: {
                Text("Tell your agent to run: \(command)")
            }
        }
    }

    private func send() async {
        guard let backend = model.backend(server) else { return }
        sending = true
        defer { sending = false }
        do {
            let count = try await backend.send(app)
            notes = try await backend.notes(app, state: "all")
            sentCount = count
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func edit(_ note: Note) async {
        let text = editText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let backend = model.backend(server) else { return }
        do {
            let updated = try await backend.editNote(app, id: note.id, text: text)
            if let i = notes.firstIndex(where: { $0.id == note.id }) { notes[i] = updated }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func delete(_ note: Note) async {
        guard let backend = model.backend(server) else { return }
        do {
            try await backend.deleteNote(app, id: note.id)
            notes.removeAll { $0.id == note.id }
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct NoteRow: View {
    let server: String
    let app: String
    let note: Note

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            if note.image {
                NoteImage(server: server, app: app, note: note)
                    .frame(width: 76, height: 60)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(note.text).font(.body)
                if let target = note.target {
                    Text(target.text.flatMap { $0.isEmpty ? nil : $0 } ?? target.selector)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                Text("\(note.path) · \(ago(note.created))").font(.caption2.monospaced()).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }
}

/// A note's screenshot around its element, fetched with the account's token.
private struct NoteImage: View {
    let server: String
    let app: String
    let note: Note
    @Environment(AppModel.self) private var model
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            Color.secondary.opacity(0.12)
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            }
        }
        .task(id: note.id) {
            guard image == nil, let data = try? await model.backend(server)?.noteImage(app, id: note.id), let full = UIImage(data: data) else { return }
            image = note.target.map { full.around($0) } ?? full
        }
    }
}

/// An app's releases, newest first, with what each came from.
struct ReleasesView: View {
    let server: String
    let app: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var releases: [Release] = []
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                if let entry = model.entry(server, app) {
                    Section {
                        Link(entry.url, destination: URL(string: entry.url) ?? URL(string: "https://invalid")!)
                            .font(.footnote)
                        if let expiresAt = entry.expiresAt {
                            LabeledContent("Expires", value: expiresIn(expiresAt))
                        }
                        if let status = entry.status {
                            LabeledContent("Status") { HStack { StatusDot(status: status); Text(status) } }
                        }
                    }
                }
                Section("Releases") {
                    ForEach(releases) { release in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(ago(release.created)).font(.subheadline.weight(release.current ? .semibold : .regular))
                                if release.current { Badge(text: "live", color: .green) }
                            }
                            if let summary = release.info.summary { Text(summary).font(.subheadline) }
                            let source = release.info.source
                            if !source.isEmpty {
                                Text(source).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            if let path = release.path {
                                Text("Look at \(path)").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            .navigationTitle(app)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .task {
                do {
                    releases = try await model.backend(server)?.releases(app) ?? []
                } catch {
                    self.error = error.localizedDescription
                }
            }
        }
        .frame(
            minWidth: sizeClass == .regular ? 360 : nil,
            idealWidth: sizeClass == .regular ? 400 : nil,
            minHeight: sizeClass == .regular ? 420 : nil,
            idealHeight: sizeClass == .regular ? 500 : nil
        )
    }
}
