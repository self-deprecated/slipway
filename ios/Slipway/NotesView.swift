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
                            NoteRow(server: server, app: app, note: note) {
                                editText = note.text
                                editing = note
                            }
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
                    }
                    Label("Only you can see drafts.", systemImage: "lock")
                        .font(.footnote)
                        .foregroundStyle(Harbor.muted)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
                if !sent.isEmpty {
                    Section("Waiting for the agent") {
                        ForEach(sent) { NoteRow(server: server, app: app, note: $0) }
                    }
                }
                if !done.isEmpty {
                    Section("Done") {
                        ForEach(done) { NoteRow(server: server, app: app, note: $0) }
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Harbor.canvas)
            .safeAreaInset(edge: .bottom) {
                if !drafts.isEmpty {
                    Button { Task { await send() } } label: {
                        Label("Send updates (\(drafts.count))", systemImage: "arrow.up")
                            .fontWeight(.semibold).frame(maxWidth: .infinity)
                    }
                    .harborAction()
                    .controlSize(.large)
                    .disabled(sending)
                    .padding()
                    .background(Harbor.canvas)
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
                Text("Your agent can collect these notes with \(command).")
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
    var onEdit: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if note.image { NoteImage(server: server, app: app, note: note) }
            if let onEdit {
                Button(action: onEdit) { detail }
                    .buttonStyle(.plain)
                    .accessibilityHint("Edit draft")
            } else {
                detail
            }
        }
        .padding(14)
        .paper()
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
        .listRowBackground(Color.clear)
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(note.target?.selector ?? "Whole page")
                    .font(.footnote.monospaced().weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .lineLimit(2)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
                if onEdit != nil {
                    Image(systemName: "pencil").font(.footnote).foregroundStyle(Harbor.muted)
                        .accessibilityHidden(true)
                }
            }
            if !note.image, let text = note.target?.text, !text.isEmpty {
                Text(text).font(.footnote).lineLimit(2).foregroundStyle(Harbor.muted)
            }
            Text(note.text).font(.body).foregroundStyle(Harbor.ink).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text(note.path).lineLimit(1).truncationMode(.middle)
                if let viewport = note.target?.viewport {
                    Text("·  \(viewport.width, specifier: "%.0f") × \(viewport.height, specifier: "%.0f")")
                        .monospacedDigit().layoutPriority(1)
                }
                Spacer(minLength: 0)
                Text(ago(note.created))
            }
            .font(.caption).foregroundStyle(Harbor.muted)
        }
        .contentShape(Rectangle())
    }
}

/// Show the whole outlined target in the crop. A tap opens the original screenshot with pinch and double-tap zoom.
private struct NoteImage: View {
    let server: String
    let app: String
    let note: Note
    @Environment(AppModel.self) private var model
    @State private var original: Data?
    @State private var preview: UIImage?
    @State private var showingImage = false
    @State private var failed = false

    var body: some View {
        Group {
            if let preview, let original {
                Button { showingImage = true } label: {
                    Image(uiImage: preview)
                        .resizable().scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(alignment: .bottomTrailing) {
                            Image(systemName: "arrow.up.left.and.arrow.down.right")
                                .font(.caption2.bold()).padding(6)
                                .foregroundStyle(.white).background(.black.opacity(0.55), in: Circle())
                                .padding(6)
                        }
                        .frame(maxWidth: .infinity, maxHeight: 178)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("View full screenshot")
                .accessibilityHint(note.target?.text ?? note.target?.selector ?? note.path)
                .fullScreenCover(isPresented: $showingImage) {
                    if let image = UIImage(data: original) {
                        ZoomableImage(image: image).ignoresSafeArea()
                            .overlay(alignment: .topTrailing) {
                                Button { showingImage = false } label: {
                                    Image(systemName: "xmark").frame(width: 44, height: 44)
                                        .foregroundStyle(.white).background(.black.opacity(0.65), in: Circle())
                                }
                                .accessibilityLabel("Close screenshot")
                                .keyboardShortcut(.cancelAction)
                                .padding()
                            }
                    }
                }
            } else if failed {
                Button("Retry screenshot") { Task { await load() } }.buttonStyle(.borderless)
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 120)
            }
        }
        .task(id: note.id) { await load() }
    }

    private func load() async {
        guard original == nil else { return }
        failed = false
        guard let data = try? await model.backend(server)?.noteImage(app, id: note.id),
              let full = UIImage(data: data) else {
            if !Task.isCancelled { failed = true }
            return
        }
        let crop = note.target.map { full.around($0) } ?? full
        preview = await crop.byPreparingThumbnail(ofSize: CGSize(width: 1080, height: 534)) ?? crop
        original = data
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
