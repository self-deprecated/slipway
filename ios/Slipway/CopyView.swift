import AVKit
import SwiftUI
import UIKit

// The Copy tab: what agents are writing with you (docs/adr/0006-copy.md), as the /copy page shows it. Select words
// and Comment on them; while editing, Comment (or type //) at a place to have the agent write something in there.
// Comments are written in the bar at the bottom, so the text stays in view. Edit the text yourself, add notes on the
// whole post. It goes to the agent when you pause; its next revision plays in where you're looking.

// MARK: The list

struct CopyListView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            ForEach(model.copyItems) { item in
                Button {
                    model.openCopy(item.id, server: item.server)
                } label: {
                    CopyRow(item: item, host: model.servers.count > 1 ? Server(url: item.server).host : nil)
                        .padding(18)
                        .paper()
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("copyRow-\(item.id)")
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Harbor.canvas)
        .overlay {
            if model.copyItems.isEmpty {
                ContentUnavailableView {
                    Label("Review a draft", systemImage: "text.quote")
                } description: {
                    Text("Ask your agent to send a draft with `slipway copy new`. Select words to comment or suggest a rewrite.")
                }
            }
        }
        .navigationTitle("Copy")
        .refreshable { await model.refreshCopy() }
        .task { await model.refreshCopy() }
    }
}

struct CopyRow: View {
    let item: CopyOverview
    var host: String?

    var body: some View {
        HStack(spacing: 12) {
            CopyPlatformIcon(platform: item.platform)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if item.unseen {
                        Circle().fill(.tint).frame(width: 8, height: 8).accessibilityLabel("New revision")
                    }
                    Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(Harbor.ink).lineLimit(2)
                }
                Text(subtitle).font(.caption).foregroundStyle(Harbor.muted).lineLimit(2)
            }
            Spacer(minLength: 0)
            if item.approved != nil {
                Image(systemName: "checkmark.seal.fill").foregroundStyle(.green).accessibilityLabel("Approved")
            } else if item.withAgent {
                Text("With agent").font(.caption.weight(.medium)).padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.15), in: Capsule())
            } else if item.drafts > 0 {
                Text("\(item.drafts) marked").font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("copyRow-\(item.id)")
    }

    private var subtitle: String {
        let who = item.by == "agent" ? "the agent" : "you"
        return ["Revision \(item.revision) by \(who)", ago(item.updated), host].compactMap { $0 }.joined(separator: " · ")
    }
}

struct CopyPlatformIcon: View {
    let platform: String

    var body: some View {
        let (label, tint): (String, Color) = switch platform {
        case "linkedin": ("in", Color(red: 0.04, green: 0.4, blue: 0.76))
        case "x": ("𝕏", .primary)
        default: ("Aa", .secondary)
        }
        Text(label)
            .font(.system(size: 15, weight: .bold, design: .rounded))
            .foregroundStyle(platform == "x" ? Color(uiColor: .systemBackground) : .white)
            .frame(width: 34, height: 34)
            .background(tint, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityHidden(true)
    }
}

// MARK: One piece of copy

/// What the bar at the bottom is doing instead of showing the status: a comment being written (on words, or at a
/// place in the text, where the agent writes it in), an existing one being changed, or a change's reason.
enum CopyComposing: Equatable {
    case words(Range<Int>)
    case place(Int)
    case mark(String)
    case change(CopyChange)
}

struct CopyItemView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var widthClass
    @State private var editor: CopyEditor
    @State private var composing: CopyComposing?
    @State private var comment = ""
    /// What the comment said when it was opened.
    @State private var opened = ""
    @FocusState private var commentFocused: Bool
    @FocusState private var noteFocused: Bool

    private var writing: Bool {
        if let composing, case .change = composing { return !editor.newNote.isEmpty }
        return composing != nil || !editor.newNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    init(route: CopyRoute, backend: Backend?) {
        _editor = State(initialValue: CopyEditor(route: route, backend: backend))
    }

    // On iPad the explanation can sit directly below the post alongside the other review tools.
    // The compact layout keeps it pinned above the keyboard so it stays within reach.
    private var inlineChange: CopyChange? {
        guard widthClass == .regular, case let .change(change) = composing else { return nil }
        return change
    }

    private var post: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let error = editor.error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
            if editor.gone {
                ContentUnavailableView("This copy was removed", systemImage: "trash")
            } else if let item = editor.item {
                revisionLine(item)
                CopyPostCard(item: item, editor: editor, media: { CopyMediaView(route: editor.route, files: item.media, backend: model.backend(editor.route.server)) }) {
                    textView(item)
                }
                if editor.editing && !editor.chips.isEmpty { writtenInList }
                if let change = inlineChange {
                    VStack(alignment: .leading, spacing: 12) { changePanel(change) }
                        .padding(18)
                        .paper()
                        .id("changeDetails")
                }
                if composing == nil || inlineChange != nil { notesSection(item) }
                if let round = item.round { roundSection(round) }
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
            }
        }
        .padding(.horizontal)
        .padding(.top, 8)
        .padding(.bottom, 24)
        .frame(maxWidth: 680)
        .frame(maxWidth: .infinity)
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView { post }
                .onChange(of: inlineChange) {
                    if inlineChange != nil { reader.scrollTo("changeDetails") }
                }
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Harbor.canvas)
        .safeAreaInset(edge: .bottom) {
            if let composing, inlineChange == nil, editor.item != nil, !editor.gone {
                composer(composing)
            } else if editor.item != nil, !editor.gone {
                dock
            }
        }
        // A revision arriving (or the text locking) ends what the bar was writing on the old text; what was typed is kept,
        // as a note on the whole post.
        .onChange(of: editor.item?.shape) {
            let typed = comment.trimmingCharacters(in: .whitespacesAndNewlines)
            if !typed.isEmpty, typed != opened { editor.keepForNote(typed, because: "The text changed under your comment, so it's here instead.") }
            composing = nil
            comment = ""
        }
        // While a comment or a note is being written, it doesn't go to the agent without it.
        .task(id: writing) {
            while writing, !Task.isCancelled {
                editor.keepAlive()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .navigationTitle(editor.item?.title ?? "Copy")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .background { keys }
        .task { await editor.load() }
        .task { await editor.follow() }
        .onChange(of: editor.showChanges) {
            if !editor.showChanges, case .change = composing { closeComposer() }
        }
        .onChange(of: editor.item?.seen) { Task { await model.refreshCopy() } }
        .onChange(of: editor.item?.shape) { Task { await model.refreshCopy() } }
    }

    // MARK: Pieces

    private func revisionLine(_ item: CopyItem) -> some View {
        let rev = editor.shown ?? item.latest
        let who = rev.byAgent ? "Agent" : rev.restored != nil ? "Restored by you" : "You"
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Text("Revision \(rev.n) of \(item.latest.n)")
                        .font(.subheadline.bold()).foregroundStyle(Color.accentColor)
                    Text("\(who) · \(ago(rev.at))").font(.caption).foregroundStyle(Harbor.muted)
                }
                Spacer(minLength: 0)
                if rev.n > 1 && !editor.editing && !editor.playing && editor.shownText == rev.text {
                    Button { editor.showChanges.toggle() } label: {
                        Label(editor.showChanges ? "Clean" : "Changes", systemImage: editor.showChanges ? "doc.plaintext" : "highlighter")
                            .font(.footnote.weight(.semibold))
                            .frame(minHeight: 44)
                    }
                    .accessibilityLabel(editor.showChanges ? "Hide changes" : "Show changes")
                    .accessibilityIdentifier("toggleChanges")
                }
            }
            if let summary = rev.summary, !summary.isEmpty {
                Text(summary).font(.headline).foregroundStyle(Harbor.ink)
                    .accessibilityIdentifier("copyRevision")
            }
        }
        .padding(.horizontal, 4)
    }

    private func textView(_ item: CopyItem) -> some View {
        CopyTextView(
            render: render(item),
            editing: editor.editing,
            editText: editor.text,
            carried: editor.carried,
            restarts: editor.restarts,
            highlights: editor.comments.filter { $0.lost != true }.map { $0.start ..< $0.end } + pendingWords,
            selectable: !editor.playing,
            canComment: editor.canMark,
            canInstruct: editor.canEdit,
            onTap: tapped,
            onComment: { range in mark { compose(.words(range)) } },
            onInstruct: { at in mark { compose(.place(at)) } },
            onEdit: { editor.edit(to: $0) }
        )
    }

    private var writtenInList: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Comments written into the text").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(editor.chips) { chip in
                HStack {
                    Text(chip.text).font(.subheadline)
                    Spacer()
                    Button { editor.remove(chip.id) } label: { Image(systemName: "xmark.circle.fill") }
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Remove comment")
                }
                .padding(10)
                .background(Color.yellow.opacity(0.25), in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
                .onTapGesture { compose(.mark(chip.id)) }
            }
        }
    }

    private func notesSection(_ item: CopyItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if editor.canMark || !editor.notes.isEmpty || !editor.lostComments.isEmpty {
                Text("Feedback").font(.headline).foregroundStyle(Harbor.ink)
            }
            ForEach(editor.notes) { note in
                markRow(icon: "text.alignleft", text: note.text, id: note.id)
            }
            ForEach(editor.lostComments) { comment in
                markRow(icon: "text.bubble", text: "On “\(comment.quote)” (an earlier revision): \(comment.text)", id: comment.id)
            }
            if let kept = editor.kept {
                Text(kept).font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("copyKept")
            }
            if editor.canMark {
                HStack {
                    TextField("Suggest a change to the post", text: $editor.newNote, axis: .vertical)
                        .focused($noteFocused)
                        .submitLabel(.done)
                        .onSubmit(addNote)
                        .accessibilityIdentifier("copyNoteField")
                    Button("Add", action: addNote)
                        .disabled(editor.newNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .paper(radius: 15)
                if editor.newNote.isEmpty { quickNotes }
            }
        }
    }

    private var quickNotes: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 135), spacing: 8)], spacing: 6) {
            ForEach(["Shorter", "Punchier", "Less salesy", "Plainer words"], id: \.self) { quick in
                Button { mark { editor.addNote(quick) } } label: {
                    Label(quick, systemImage: "plus")
                        .font(.footnote.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 35)
                }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
            }
        }
    }

    private func roundSection(_ round: CopyRound) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("With the agent").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(round.notes) { note in
                Label(note.text, systemImage: "text.alignleft").font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(round.comments) { comment in
                Label("On “\(comment.quote)”: \(comment.text)", systemImage: "text.bubble").font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(round.chips) { chip in
                Label(chip.text, systemImage: "text.insert").font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    private func markRow(icon: String, text: String, id: String) -> some View {
        HStack(alignment: .top) {
            Image(systemName: icon).foregroundStyle(.secondary)
            Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            if editor.canMark {
                Button { editor.remove(id) } label: { Image(systemName: "xmark.circle.fill") }
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Remove")
            }
        }
        .padding(10)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
        .onTapGesture { if editor.canMark { compose(.mark(id)) } }
    }

    private var dock: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let dock = editor.dock(now: context.date)
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: dock.tone == .bad ? "exclamationmark.triangle.fill" : dock.tone == .ok ? "checkmark.circle.fill" : "circle.dotted")
                        .font(.headline)
                        .foregroundStyle(color(dock.tone))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(dock.what).font(.subheadline.weight(.semibold)).monospacedDigit().lineLimit(2)
                        if !dock.detail.isEmpty {
                            Text(dock.detail).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("copyStatus")
                    Spacer(minLength: 4)
                    ForEach(dock.buttons, id: \.self) { button in
                        dockButton(button)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                if let left = dock.left {
                    GeometryReader { geo in
                        Rectangle().fill(color(dock.tone)).frame(width: geo.size.width * left, height: 3)
                            .animation(.linear(duration: 1), value: left)
                    }
                    .frame(height: 3)
                }
            }
            .paper(radius: 20)
            .clipShape(RoundedRectangle(cornerRadius: 20))
            .shadow(color: .black.opacity(0.06), radius: 12, y: 4)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
            .frame(maxWidth: 680)
        }
    }

    @ViewBuilder private func dockButton(_ button: CopyDock.Button) -> some View {
        let b = Button(button.label) { Task { await perform(button.action) } }
        Group {
            if button.prominent { b.harborAction() } else { b.buttonStyle(.bordered) }
        }
        .modifier(DockShortcut(action: button.action))
        .accessibilityHint(button.action == .approve ? "Hands the final text back to the agent. Nothing is published." : "")
    }

    private func color(_ tone: CopyDock.Tone) -> Color {
        switch tone {
        case .plain: .secondary
        case .ok: .green
        case .busy: .accentColor
        case .draft: .orange
        case .bad: .red
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if let item = editor.item, !editor.gone {
                if editor.canEdit || editor.editing {
                    Button {
                        mark { editor.editing.toggle() }
                    } label: {
                        Label(editor.editing ? "Done" : "Edit", systemImage: editor.editing ? "checkmark" : "pencil")
                    }
                    .keyboardShortcut("e", modifiers: .command)
                    .accessibilityIdentifier("copyEdit")
                }
                Menu {
                    Picker("Revision", selection: Binding(get: { editor.shownN }, set: { editor.viewing = $0 == item.latest.n ? nil : $0 })) {
                        ForEach(item.revisions.reversed()) { rev in
                            Text("\(rev.n) · \(rev.byAgent ? "Agent" : "You")\(rev.summary.map { ": \($0)" } ?? "")").tag(rev.n)
                        }
                    }
                    Divider()
                    Toggle("Show changes", isOn: $editor.showChanges)
                    if editor.shownN > 1 {
                        Button("Replay revision \(editor.shownN)", systemImage: "play") { editor.play(editor.shownN) }
                    }
                } label: {
                    Label("Revisions", systemImage: "clock.arrow.circlepath")
                }
                .accessibilityIdentifier("copyRevisions")
            }
        }
    }

    /// Keys for a hardware keyboard: ⌘[ and ⌘] step through revisions, ⌘R replays one, ⌘N starts a note on the whole post.
    private var keys: some View {
        Group {
            Button("") { step(-1) }.keyboardShortcut("[", modifiers: .command)
            Button("") { step(1) }.keyboardShortcut("]", modifiers: .command)
            Button("") { if editor.shownN > 1 { editor.play(editor.shownN) } }.keyboardShortcut("r", modifiers: .command)
            Button("") { if editor.canMark { noteFocused = true } }.keyboardShortcut("n", modifiers: .command)
        }
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    private func step(_ by: Int) {
        guard let item = editor.item, !editor.playing else { return }
        let n = min(max(editor.shownN + by, 1), item.latest.n)
        editor.viewing = n == item.latest.n ? nil : n
    }

    // MARK: Doing things

    private func render(_ item: CopyItem) -> CopyRender {
        if let n = editor.playingN { return CopyRender.playing(editor: editor, n: n) }
        return CopyRender.settled(editor: editor, item: item, pending: pendingWords)
    }

    private func tapped(_ url: URL) {
        guard url.scheme == "copy-mark", let kind = url.host() else { return }
        let id = url.lastPathComponent
        switch kind {
        case "change":
            if let change = editor.changes.first(where: { $0.index.map(String.init) == id }) { compose(.change(change)) }
        default:
            if editor.canMark { compose(.mark(id)) }
        }
    }

    private func addNote() {
        guard !editor.newNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        mark {
            editor.addNote(editor.newNote)
            editor.newNote = ""
            noteFocused = false
        }
    }

    /// Marking up needs the membership (docs/adr/0001-free-server-paid-app.md).
    private func mark(_ fn: () -> Void) {
        if model.isMember { fn() } else { model.showingPaywall = true }
    }

    // MARK: Writing a comment, in the bar at the bottom

    /// The words a comment being written is on, marked in the text meanwhile.
    private var pendingWords: [Range<Int>] {
        if case let .words(range) = composing { return [range] }
        return []
    }

    private func compose(_ what: CopyComposing) {
        composing = what
        if case let .mark(id) = what {
            comment = editor.comments.first { $0.id == id }?.text ?? editor.chips.first { $0.id == id }?.text ?? editor.notes.first { $0.id == id }?.text ?? ""
        } else {
            comment = ""
        }
        opened = comment
        if case .change = what { commentFocused = false } else { commentFocused = true }
    }

    private func saveComment(_ text: String? = nil) {
        let body = text ?? comment
        switch composing {
        case let .words(range): editor.addComment(range, body)
        case let .place(at): editor.addChip(at: at, body)
        case let .mark(id): editor.update(id, body)
        case .change, nil: break
        }
        closeComposer()
    }

    private func closeComposer() {
        composing = nil
        comment = ""
        commentFocused = false
    }

    private func composer(_ what: CopyComposing) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if case let .change(change) = what { changePanel(change) } else { commentPanel(what) }
        }
        .padding(14)
        .paper(radius: 20)
        .shadow(color: .black.opacity(0.08), radius: 12, y: 4)
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
        .frame(maxWidth: 680)
    }

    private func clip(_ s: String, _ max: Int = 90) -> String {
        let one = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return one.count > max ? String(one.prefix(max - 1)) + "…" : one
    }

    /// What the comment is on: words, a place in the text (the agent writes it in there), or the whole post.
    private func context(_ what: CopyComposing) -> String {
        switch what {
        case let .words(range): return "On “\(clip(editor.text.utf16Slice(range.lowerBound, range.upperBound)))”"
        case .place: return "Here in the text: the agent writes it in, in place of your words"
        case let .mark(id):
            if let c = editor.comments.first(where: { $0.id == id }) { return "On “\(clip(c.quote))”" }
            if editor.chips.contains(where: { $0.id == id }) { return "In the text: the agent writes it in, in place of your words" }
            return "On the whole post"
        case .change: return ""
        }
    }

    @ViewBuilder private func commentPanel(_ what: CopyComposing) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(context(what)).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            Spacer()
            Button { closeComposer() } label: { Image(systemName: "xmark.circle.fill") }
                .foregroundStyle(.secondary)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Cancel")
        }
        HStack {
            TextField(placeholder(what), text: $comment)
                .focused($commentFocused)
                .submitLabel(.done)
                .onSubmit { saveComment() }
                .accessibilityIdentifier("copyMarkField")
            Button("Save") { saveComment() }
                .harborAction()
                .disabled(comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("copySaveMark")
        }
        HStack {
            if case .words = what, comment.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(["Too salesy", "Cut this", "Plainer", "More specific"], id: \.self) { quick in
                            Button(quick) { saveComment(quick) }
                                .buttonStyle(.bordered)
                                .buttonBorderShape(.capsule)
                                .controlSize(.small)
                        }
                    }
                }
            }
            if case let .mark(id) = what {
                Spacer(minLength: 0)
                Button("Remove", role: .destructive) {
                    editor.remove(id)
                    closeComposer()
                }
                .controlSize(.small)
            }
        }
    }

    private func placeholder(_ what: CopyComposing) -> String {
        if case .place = what { return "What should go here?" }
        if case let .mark(id) = what {
            if editor.chips.contains(where: { $0.id == id }) { return "What should go here?" }
            if editor.notes.contains(where: { $0.id == id }) { return "A note on the whole post" }
        }
        return "What should change?"
    }

    @ViewBuilder private func changePanel(_ change: CopyChange) -> some View {
        let trim = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        HStack(alignment: .firstTextBaseline) {
            Text(change.chip.map { "From your comment “\(clip($0, 60))”" } ?? "Why this changed")
                .font(.headline)
                .foregroundStyle(Harbor.ink)
            Spacer()
            Button { closeComposer() } label: { Image(systemName: "xmark.circle.fill") }
                .foregroundStyle(.secondary)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Close")
        }
        let cut = trim(change.del), new = trim(change.ins)
        VStack(alignment: .leading, spacing: 5) {
            if !cut.isEmpty {
                Label { Text(clip(cut, 120)).strikethrough() } icon: { Image(systemName: "minus") }
                    .foregroundStyle(Harbor.coral)
            }
            if !new.isEmpty {
                Label(clip(new, 160), systemImage: "plus").foregroundStyle(Harbor.mint)
            }
        }
        .font(.subheadline)
        .lineLimit(4)
        Text(change.why ?? "The agent didn't say why.")
            .font(.subheadline)
            .foregroundStyle(change.why == nil ? .secondary : .primary)
        let place = editor.offset(of: change)
        let live = editor.canEdit && editor.isLatest && editor.text == editor.shown?.text
        HStack {
            if live, !change.del.isEmpty || !change.ins.isEmpty {
                Button("Revert", systemImage: "arrow.uturn.backward") {
                    editor.putBack(change)
                    closeComposer()
                }
                .accessibilityIdentifier("copyPutBack")
            }
            if editor.canMark, editor.text == editor.shown?.text, let place, !new.isEmpty {
                Button("Comment", systemImage: "text.bubble") {
                    compose(.words(place ..< place + change.ins.utf16Count))
                }
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
    }

    private func perform(_ action: CopyDock.Action) async {
        switch action {
        case .skip: editor.skip()
        case .reopen: await editor.reopen()
        case .latest: editor.viewing = nil
        case .restore: await editor.restore(editor.shownN)
        case .takeBack: await editor.takeBack()
        case .hold: editor.toggleHold()
        case .send: await editor.send()
        case .approve: await editor.approve()
        }
    }
}

/// The dock's keys on a hardware keyboard: ⌘↩ sends, ⌘⇧A approves or reopens, Esc skips the animation.
private struct DockShortcut: ViewModifier {
    let action: CopyDock.Action

    func body(content: Content) -> some View {
        switch action {
        case .send: content.keyboardShortcut(.return, modifiers: .command)
        case .approve, .reopen: content.keyboardShortcut("a", modifiers: [.command, .shift])
        case .skip: content.keyboardShortcut(.escape, modifiers: [])
        case .hold: content.keyboardShortcut("p", modifiers: [.command, .shift])
        case .takeBack: content.keyboardShortcut("t", modifiers: [.command, .shift])
        case .latest, .restore: content
        }
    }
}

// MARK: The post, as the platform shows it

struct CopyPostCard<Media: View, Body: View>: View {
    let item: CopyItem
    let editor: CopyEditor
    @ViewBuilder let media: () -> Media
    @ViewBuilder let content: () -> Body

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if item.platform != "plain" { header }
            content()
            if !item.media.isEmpty { media() }
            footer
        }
        .padding(18)
        .paper()
    }

    private var author: String { item.author ?? "You" }

    private var header: some View {
        HStack(spacing: 10) {
            Text(initials)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .background(LinearGradient(colors: [Color(red: 0.02, green: 0.55, blue: 0.66), Color(red: 0.03, green: 0.18, blue: 0.38)], startPoint: .top, endPoint: .bottom), in: Circle())
            VStack(alignment: .leading, spacing: 1) {
                Text(author).font(.subheadline.weight(.semibold))
                Text(item.platform == "x" ? "@\(author.lowercased().filter { !$0.isWhitespace }) · now" : "Public post")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            CopyPlatformIcon(platform: item.platform).scaleEffect(0.8)
        }
    }

    private var initials: String {
        String(author.split(separator: " ").prefix(2).compactMap(\.first)).uppercased()
    }

    @ViewBuilder private var footer: some View {
        let text = editor.shownText
        switch item.platform {
        case "x":
            let count = copyXLength(text)
            Text("\(count)/280").font(.caption.monospacedDigit()).foregroundStyle(count > 280 ? .red : .secondary)
                .frame(maxWidth: .infinity, alignment: .trailing)
        case "linkedin":
            let count = text.utf16Count
            Text(copyFold(text) != nil ? "\(count) characters · 3 lines in preview" : "\(count) characters · Fits in the feed")
                .font(.caption).foregroundStyle(count > 3000 ? .red : .secondary)
        default:
            Text("\(text.utf16Count) characters").font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct CopyMediaView: View {
    let route: CopyRoute
    let files: [String]
    let backend: Backend?
    @State private var images: [String: UIImage] = [:]
    @State private var video: URL?

    var body: some View {
        Group {
            if let file = files.first, file.hasSuffix(".mp4") || file.hasSuffix(".mov") || file.hasSuffix(".webm") {
                if let video {
                    VideoPlayer(player: AVPlayer(url: video)).frame(height: 260).clipShape(RoundedRectangle(cornerRadius: 10))
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                }
            } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: files.count == 1 ? 1 : 2), spacing: 4) {
                    ForEach(files, id: \.self) { file in
                        if let image = images[file] {
                            Image(uiImage: image).resizable().scaledToFill()
                                .frame(minWidth: 0, maxWidth: .infinity)
                                .frame(height: files.count == 1 ? nil : 160)
                                .clipped()
                        } else {
                            Color.secondary.opacity(0.15).frame(height: 160).overlay(ProgressView())
                        }
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }
        }
        .task { await load() }
    }

    private func load() async {
        guard let backend else { return }
        for file in files {
            guard let data = try? await backend.copyMedia(route.id, file) else { continue }
            if file.hasSuffix(".mp4") || file.hasSuffix(".mov") || file.hasSuffix(".webm") {
                let local = FileManager.default.temporaryDirectory.appending(path: "copy-\(route.id)-\(file)")
                try? data.write(to: local, options: .atomic)
                video = local
            } else if let image = UIImage(data: data) {
                images[file] = image
            }
        }
    }
}
