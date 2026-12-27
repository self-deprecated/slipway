import Foundation
import Observation

/// One piece of copy as you mark it up: the server's item, your draft on it (kept here and saved as you go, as the
/// /copy page does), and the revision arriving. Markup goes to the agent once you pause for the server's idle time or
/// press Send now; the server decides when, and says so in `item.status`.
@MainActor @Observable
final class CopyEditor {
    let route: CopyRoute
    @ObservationIgnored private let backend: Backend?
    private(set) var item: CopyItem?
    var error: String?
    var gone = false

    // The draft: your own edits of the text, and your markup on it. Offsets are UTF-16, as the server's are.
    private(set) var text = ""
    private(set) var chips: [CopyChip] = []
    private(set) var comments: [CopyComment] = []
    private(set) var notes: [CopyNote] = []
    private(set) var held = false
    /// A note on the whole post, being written.
    var newNote = ""
    /// Why something you wrote is in the notes now.
    private(set) var kept: String?

    /// The revision showing, when it isn't the newest.
    var viewing: Int?
    var editing = false
    var showChanges = true
    /// The arrival animation: which revision, and how far along (0…1).
    private(set) var playingN: Int?
    private(set) var progress: Double = 0

    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var playTask: Task<Void, Never>?
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var saving = false
    /// The draft as the server last had it from here: what differs from it isn't saved yet.
    @ObservationIgnored private var synced: Draft?
    /// How often the text was started over, and where the last time took the places in it (for the caret).
    @ObservationIgnored private(set) var restarts = 0
    @ObservationIgnored private(set) var carried: CopyCarry?
    @ObservationIgnored private var played: Set<Int> = []
    @ObservationIgnored private var changeCache: (key: String, value: [CopyChange])?

    init(route: CopyRoute, backend: Backend?) {
        self.route = route
        self.backend = backend
    }

    // MARK: Where things stand

    var latest: CopyRevision? { item?.latest }
    var shownN: Int { viewing ?? latest?.n ?? 0 }
    var shown: CopyRevision? { item?.revision(shownN) ?? latest }
    var isLatest: Bool { viewing == nil || viewing == latest?.n }
    var playing: Bool { playingN != nil }
    /// Markup (comments, notes) can be added: the newest revision, not approved, not mid-animation.
    var canMark: Bool { item != nil && item?.approved == nil && isLatest && !playing }
    /// The text itself can change (edits, comments written into it): also not while the agent has a round.
    var canEdit: Bool { canMark && item?.round == nil }
    var ownEdits: Bool { latest.map { text != $0.text } ?? false }
    var lostComments: [CopyComment] { comments.filter { $0.lost == true } }
    var draftCount: Int { chips.count + comments.count + notes.count + (ownEdits ? 1 : 0) }
    /// The text showing: your draft of the newest revision, or an earlier revision as it was.
    var shownText: String { isLatest ? text : shown?.text ?? "" }

    /// The shown revision's changes against the one before it, with the instructions they answered and the reasons.
    var changes: [CopyChange] {
        guard let rev = shown, let prev = item?.revision(rev.n - 1) else { return [] }
        let key = "\(item?.id ?? "")|\(rev.n)"
        if let cache = changeCache, cache.key == key { return cache.value }
        let value = copyChanges(from: prev.text, chips: rev.markup?.chips ?? [], to: rev.text, reasons: rev.reasons)
        changeCache = (key, value)
        return value
    }

    // MARK: Loading and following

    func load() async {
        guard let backend else {
            error = "This server isn't connected any more."
            return
        }
        let asked = item?.updated
        do {
            receive(try await backend.copyItem(route.id), asked: asked, startOver: true)
            error = nil
        } catch {
            fail(error)
        }
    }

    /// Long-polls the item while the screen is open: a revision, a round delivered, a countdown restarted.
    func follow() async {
        while !Task.isCancelled, !gone {
            guard let backend, let since = item?.updated else {
                try? await Task.sleep(for: .seconds(2))
                continue
            }
            do {
                let fresh = try await backend.copyItem(route.id, since: since)
                if !Task.isCancelled { receive(fresh, asked: since) }
            } catch {
                if Task.isCancelled { return }
                if (error as? BackendError)?.status == 404 { gone = true; return }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    /// `asked`: the item's `updated` when this reply was asked for. Replies can come out of order: one that's no newer
    /// than what came since has nothing to tell.
    private func receive(_ fresh: CopyItem, asked: String?, startOver: Bool = false) {
        if let now = item?.updated, now != asked, fresh.updated <= now { return }
        let before = item
        item = fresh
        var typingOn = false
        if startOver || before?.shape != fresh.shape { typingOn = hydrate() }
        let last = fresh.latest
        guard last.n > fresh.seen else { return }
        if typingOn {
            // What was being typed is on the new text: playing it in would take the keyboard away.
            played.insert(last.n)
            Task { await seen(last.n) }
        } else if last.byAgent, last.n > 1, !played.contains(last.n) {
            play(last.n, markSeen: true)
        } else if !playing {
            Task { await seen(last.n) }
        }
    }

    private struct Draft: Equatable {
        var text: String
        var chips: [CopyChip]
        var comments: [CopyComment]
        var notes: [CopyNote]
        var held: Bool
    }

    private var draft: Draft { Draft(text: text, chips: chips, comments: comments, notes: notes, held: held) }

    /// The draft as the server has it, or a clean one on the newest revision, with what wasn't saved yet put on it.
    /// True when that was an edit being typed, and typing can go on.
    private func hydrate() -> Bool {
        guard let item else { return false }
        let mine = draft, was = synced
        saveTask?.cancel()
        dirty = false
        if let d = item.draft, d.base == item.latest.n {
            text = d.text
            chips = d.chips
            comments = d.comments
            notes = d.notes
            held = d.held ?? false
        } else {
            text = item.latest.text
            chips = []
            comments = []
            notes = []
            held = false
        }
        viewing = nil
        synced = draft
        restarts += 1
        carried = was.map { CopyCarry(from: $0.text, mine: mine.text, to: text) }
        let placed = was.map { keepUnsaved(mine, was: $0) } ?? false
        if !canEdit { editing = false }
        return editing && placed
    }

    /// Puts on the text just loaded what `mine` (the draft as it was) had and the server hadn't got yet, as the /copy
    /// page does. An edit goes back in where the words around it are still there. One to words that changed too, or to
    /// a text that's locked now, is kept as a note, so the agent's words are never overwritten unseen and nothing you
    /// wrote is gone. True when edits went back in and none was left over.
    private func keepUnsaved(_ mine: Draft, was: Draft) -> Bool {
        guard mine != was, let item, let carried else { return false }
        let locked = item.round != nil || item.approved != nil
        var said: [String] = []
        func say(_ s: String) {
            var rest = s
            while rest.count > 1000 { // a note takes 2,000 UTF-16 units
                said.append(String(rest.prefix(1000)))
                rest = String(rest.dropFirst(1000))
            }
            said.append(rest)
        }
        for edit in locked ? carried.put + carried.left : carried.left {
            let del = edit.del.trimmingCharacters(in: .whitespacesAndNewlines), ins = edit.ins.trimmingCharacters(in: .whitespacesAndNewlines)
            if del.isEmpty, ins.isEmpty { continue }
            say(ins.isEmpty ? "Cut “\(del)”" : del.isEmpty ? "Add “\(ins)”" : "“\(del)” → “\(ins)”")
        }
        let placed = locked ? [] : carried.put
        for edit in placed.reversed() { replace(at: edit.at, length: edit.del.utf16Count, with: edit.ins) }

        let marks = { (d: Draft) in d.chips.map { ($0.id, $0.text) } + d.comments.map { ($0.id, $0.text) } + d.notes.map { ($0.id, $0.text) } }
        let had = Dictionary(marks(was), uniquingKeysWith: { a, _ in a })
        let sent = Set((item.round.map { $0.chips.map(\.id) + $0.comments.map(\.id) + $0.notes.map(\.id) }) ?? [])
        // A mark sent meanwhile is the agent's; what was still being changed in it is a new one.
        let id = { (old: String) in sent.contains(old) ? Self.newId(String(old.prefix(1))) : old }
        var marked = false
        for chip in mine.chips where had[chip.id] != chip.text {
            marked = true
            if item.approved != nil {
                say(chip.text)
            } else if let i = chips.firstIndex(where: { $0.id == chip.id }) {
                chips[i].text = chip.text
            } else if !locked, let at = carried.move(chip.at) {
                chips.append(CopyChip(id: chip.id, at: min(max(at, 0), text.utf16Count), text: chip.text))
            } else {
                let before = mine.text.utf16Slice(chip.at - 60, chip.at).split(whereSeparator: \.isWhitespace).joined(separator: " ")
                say(before.isEmpty ? "At the start: \(chip.text)" : "After “\(before)”: \(chip.text)")
            }
        }
        chips.sort { $0.at < $1.at }
        for comment in mine.comments where had[comment.id] != comment.text {
            marked = true
            if item.approved != nil {
                say(comment.text)
            } else if let i = comments.firstIndex(where: { $0.id == comment.id }) {
                comments[i].text = comment.text
            } else {
                var c = comment
                c.id = id(comment.id)
                let near = carried.move(comment.start) ?? comment.start
                if comment.lost != true, let at = nearest(comment.quote, to: near) {
                    c.start = at
                    c.end = at + comment.quote.utf16Count
                } else {
                    c.start = 0
                    c.end = 0
                    c.lost = true
                }
                comments.append(c)
            }
        }
        for note in mine.notes where had[note.id] != note.text {
            marked = true
            if item.approved != nil {
                say(note.text)
            } else if let i = notes.firstIndex(where: { $0.id == note.id }) {
                notes[i].text = note.text
            } else {
                notes.append(CopyNote(id: id(note.id), text: note.text))
            }
        }
        guard marked || !placed.isEmpty || !said.isEmpty else { return false }
        if item.approved != nil { // takes no markup, so it waits in the field for one
            keepForNote(said.joined(separator: " · "), because: "Approved while you were writing. What wasn't saved is here, should you reopen it.")
            return false
        }
        notes += said.map { CopyNote(id: Self.newId("n"), text: $0) }
        if !said.isEmpty { kept = "The text changed as you wrote. What doesn't fit it any more is kept as a note." }
        held = held || mine.held
        touch()
        return !placed.isEmpty && carried.left.isEmpty
    }

    /// The place `words` are at, the nearest one to `near`.
    private func nearest(_ words: String, to near: Int) -> Int? {
        guard !words.isEmpty else { return nil }
        let ns = text as NSString
        var best: Int?, from = 0
        while from < ns.length {
            let hit = ns.range(of: words, options: .literal, range: NSRange(location: from, length: ns.length - from))
            if hit.location == NSNotFound { break }
            if best.map({ abs(hit.location - near) < abs($0 - near) }) ?? true { best = hit.location }
            from = hit.location + 1
        }
        return best
    }

    /// Something written that has no place in the text any more: it goes in the note being written.
    func keepForNote(_ words: String, because reason: String) {
        newNote = [newNote.trimmingCharacters(in: .whitespacesAndNewlines), words].filter { !$0.isEmpty }.joined(separator: " · ")
        kept = reason
    }

    private func fail(_ error: Error) {
        if (error as? BackendError)?.status == 404 { gone = true }
        self.error = error.localizedDescription
    }

    // MARK: The arrival

    /// Plays a revision in over the one before: struck words go, instructions turn into what they became.
    func play(_ n: Int, markSeen: Bool = false) {
        guard n > 1 else { return }
        played.insert(n)
        playTask?.cancel()
        editing = false
        viewing = nil
        playingN = n
        progress = 0
        playTask = Task {
            let frames = 66
            for f in 0 ... frames {
                if Task.isCancelled { break }
                progress = Double(f) / Double(frames)
                try? await Task.sleep(for: .milliseconds(f == 0 ? 500 : 40))
            }
            playingN = nil
            if markSeen { await seen(n) }
        }
    }

    func skip() {
        playTask?.cancel()
        playingN = nil
        if let n = latest?.n, n > (item?.seen ?? 0) { Task { await seen(n) } }
    }

    private func seen(_ n: Int) async {
        let asked = item?.updated
        guard let backend, let fresh = try? await backend.copyAction(route.id, "seen", revision: n) else { return }
        receive(fresh, asked: asked)
    }

    // MARK: Your draft

    /// Applies the text view's change to the draft: markup after it moves with it, and markup on words that went goes.
    func edit(to new: String) {
        guard canEdit, new != text else { return }
        let old = Array(text.utf16), now = Array(new.utf16)
        var p = 0
        while p < old.count, p < now.count, old[p] == now[p] { p += 1 }
        var s = 0
        while s < old.count - p, s < now.count - p, old[old.count - 1 - s] == now[now.count - 1 - s] { s += 1 }
        replace(at: p, length: old.count - p - s, with: new.utf16Slice(p, now.count - s), result: new)
    }

    /// Replaces `length` code units at `at` with `replacement`, keeping markup in place around it.
    private func replace(at loc: Int, length len: Int, with replacement: String, result: String? = nil) {
        let r = replacement.utf16Count, delta = r - len
        let start = { (p: Int) in p < loc ? p : p >= loc + len ? p + delta : loc }
        let end = { (p: Int) in p <= loc ? p : p >= loc + len ? p + delta : loc + r }
        let next = result ?? (text as NSString).replacingCharacters(in: NSRange(location: loc, length: len), with: replacement)
        text = next
        comments = comments.compactMap { c in
            guard c.lost != true else { return c }
            var c = c
            c.start = start(c.start)
            c.end = end(c.end)
            guard c.end > c.start else { return nil }
            c.quote = next.utf16Slice(c.start, c.end)
            return c
        }
        chips = chips.map { var c = $0; c.at = $0.at <= loc ? $0.at : end($0.at); return c }
        touch()
    }

    /// Puts a change's old words back in place of its new ones.
    func putBack(_ change: CopyChange) {
        guard canEdit, let at = offset(of: change), let rev = shown, text == rev.text else { return }
        replace(at: at, length: change.ins.utf16Count, with: change.del)
    }

    /// Where a change's new words start in the shown revision.
    func offset(of change: CopyChange) -> Int? {
        var at = 0
        for c in changes {
            if c.index == change.index, c.isChange { return at }
            at += c.isChange ? c.ins.utf16Count : c.text.utf16Count
        }
        return nil
    }

    func addComment(_ range: Range<Int>, _ body: String) {
        let body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canMark, !body.isEmpty, range.upperBound <= text.utf16Count, !range.isEmpty else { return }
        comments.append(CopyComment(id: Self.newId("c"), start: range.lowerBound, end: range.upperBound, quote: text.utf16Slice(range.lowerBound, range.upperBound), text: body))
        touch()
    }

    func addChip(at: Int, _ body: String) {
        let body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canEdit, !body.isEmpty else { return }
        chips.append(CopyChip(id: Self.newId("i"), at: min(at, text.utf16Count), text: body))
        chips.sort { $0.at < $1.at }
        touch()
    }

    func addNote(_ body: String) {
        let body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canMark, !body.isEmpty else { return }
        kept = nil
        notes.append(CopyNote(id: Self.newId("n"), text: body))
        touch()
    }

    /// Rewords a mark, or removes it when the words are gone.
    func update(_ id: String, _ body: String) {
        let body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canMark else { return }
        if body.isEmpty { return remove(id) }
        if let i = comments.firstIndex(where: { $0.id == id }) { comments[i].text = body }
        if let i = chips.firstIndex(where: { $0.id == id }), canEdit { chips[i].text = body }
        if let i = notes.firstIndex(where: { $0.id == id }) { notes[i].text = body }
        touch()
    }

    func remove(_ id: String) {
        guard canMark else { return }
        kept = nil
        comments.removeAll { $0.id == id }
        if canEdit { chips.removeAll { $0.id == id } }
        notes.removeAll { $0.id == id }
        touch()
    }

    /// Still writing (a comment in the bar, a note on the whole post): the pause before it's sent starts again, by saving
    /// the draft once it's past half the pause, so what's written goes along with the rest.
    func keepAlive(now: Date = .now) {
        guard let item, item.round == nil, !held, draftCount > 0, let due = item.status.draft.due else { return }
        if due.timeIntervalSince(now) < min(8, Double(item.idleSeconds) / 2) { touch() }
    }

    func toggleHold() {
        held.toggle()
        touch(now: true)
    }

    /// Saves the draft shortly after the last change (each save restarts the pause before it's sent).
    private func touch(now: Bool = false) {
        dirty = true
        saveTask?.cancel()
        saveTask = Task {
            if !now { try? await Task.sleep(for: .milliseconds(400)) }
            guard !Task.isCancelled else { return }
            // Its own task: the next change cancels the pause, never a save on its way.
            await Task { await save() }.value
        }
    }

    /// One save at a time, so an older draft never lands after a newer one.
    private func save() async {
        while saving { try? await Task.sleep(for: .milliseconds(50)) }
        guard dirty, let backend, let latest else { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            error = "The text can't be empty."
            return
        }
        saving = true
        defer { saving = false }
        dirty = false
        let sent = draft, asked = item?.updated, start = restarts
        let body = CopyDraftBody(base: latest.n, text: sent.text, chips: sent.chips, comments: sent.comments, notes: sent.notes, held: sent.held)
        do {
            let fresh = try await backend.saveCopyDraft(route.id, body)
            error = nil
            if start == restarts { synced = sent }
            receive(fresh, asked: asked)
        } catch {
            // The text was started over meanwhile, with what wasn't saved on it: that's saved in its turn.
            guard start == restarts else { return }
            self.error = error.localizedDescription
            dirty = true
            // Someone else moved it on (a revision, the web page): start again from what the server has.
            if (error as? BackendError)?.status == 409 { await load() }
        }
    }

    /// Saves now what's waiting to be saved.
    private func flush() async {
        saveTask?.cancel()
        await save()
    }

    // MARK: Actions

    func send() async { await act { try await $0.copyAction(self.route.id, "send") } }
    func takeBack() async { await act { try await $0.copyAction(self.route.id, "round", method: "DELETE") } }
    func approve() async { await act { try await $0.copyAction(self.route.id, "approve") } }
    func reopen() async { await act { try await $0.copyAction(self.route.id, "approve", method: "DELETE") } }
    func restore(_ n: Int) async { await act { try await $0.copyAction(self.route.id, "restore", revision: n) } }

    private func act(_ fn: (Backend) async throws -> CopyItem) async {
        guard let backend else { return }
        await flush()
        guard !dirty else { return } // the draft didn't save (why is in `error`): acting now would lose it
        let asked = item?.updated
        do {
            let fresh = try await fn(backend)
            error = nil
            receive(fresh, asked: asked, startOver: true)
        } catch {
            self.error = error.localizedDescription
            await load()
        }
    }

    private static func newId(_ prefix: String) -> String {
        prefix + String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(10)).lowercased()
    }
}

// MARK: Status

/// The bar at the bottom: where your markup is, and what you can do next (the /copy page's dock).
struct CopyDock {
    enum Tone { case plain, ok, busy, draft, bad }
    enum Action: Hashable { case skip, reopen, latest, restore, takeBack, hold, send, approve }
    struct Button: Hashable {
        let label: String
        let action: Action
        var prominent = false
    }

    var tone: Tone = .plain
    var what = ""
    var detail = ""
    var buttons: [Button] = []
    /// How much of the pause before it's sent is left (0…1).
    var left: Double?
}

extension CopyEditor {
    func dock(now: Date) -> CopyDock {
        guard let item, let latest else { return CopyDock() }
        let n = latest.n, agent = item.status.agent, d = draftCount
        let plural = { (count: Int, word: String) in "\(count) \(word)\(count == 1 ? "" : "s")" }
        let clock = { (date: Date?) in date?.formatted(date: .omitted, time: .shortened) ?? "" }
        func agentLine(_ a: CopyStatus.Agent, approval: Bool = false) -> String {
            let what = approval ? "The approval" : "Your markup"
            switch a.state {
            case "sending": return "\(what) is on its way to the agent's thread"
            case "failed": return "Couldn't reach the agent: \(a.error ?? "")\(a.due.map { " · trying again at \(clock($0))" } ?? "")"
            case "saved": return "No thread: the agent collects it with slipway copy wait \(item.id)"
            default: return "The agent has it · \(clock(a.at))"
            }
        }
        var dock = CopyDock()
        if let p = playingN {
            dock = CopyDock(tone: .busy, what: "Revision \(p) arrived", detail: "Struck words go, green words are new", buttons: [.init(label: "Skip", action: .skip)])
        } else if let approved = item.approved {
            dock.tone = agent?.state == "failed" ? .bad : .ok
            dock.what = "Approved · revision \(approved.revision)"
            dock.detail = agent?.kind == "approved" ? agentLine(agent!, approval: true) : "The agent takes it from here"
            dock.buttons = [.init(label: "Reopen", action: .reopen)]
        } else if !isLatest {
            dock.what = "Revision \(shownN) of \(n)"
            dock.detail = d > 0 ? "\(plural(d, "draft")) waiting on the newest text" : "An earlier version, read only"
            dock.buttons = (item.round == nil ? [.init(label: "Restore", action: .restore)] : []) + [.init(label: "Newest", action: .latest, prominent: true)]
        } else if let round = item.round {
            let state = agent?.kind == "round" ? agent!.state : "delivered"
            dock.tone = state == "failed" ? .bad : .busy
            dock.what = state == "delivered" ? "Agent is revising" : state == "saved" ? "Waiting for the agent to collect it" : state == "failed" ? "Not delivered yet" : "Sending to the agent…"
            dock.detail = state == "delivered"
                ? (d > 0 ? "\(plural(d, "comment")) for the next round · the text is locked" : "Sent \(clock(round.sent)) · the text is locked; comments still work, for the next round")
                : agent.map { agentLine($0) } ?? ""
            dock.buttons = [.init(label: "Take back", action: .takeBack)]
        } else if d > 0 {
            dock.tone = .draft
            let due = held ? nil : item.status.draft.due
            let seconds = due.map { max(0, Int($0.timeIntervalSince(now).rounded(.up))) }
            dock.what = held ? "Sending paused" : seconds.map { "Sends in \($0)s" } ?? "\(plural(d, "draft")) · not sent"
            dock.detail = [
                (notes.count, "note"), (comments.count + chips.count, "comment"), (ownEdits ? 1 : 0, "edit"),
            ].filter { $0.0 > 0 }.map { plural($0.0, $0.1) }.joined(separator: " · ")
            dock.buttons = [.init(label: held ? "Resume" : "Hold", action: .hold), .init(label: "Send now", action: .send, prominent: true)]
            if let due { dock.left = max(0, min(1, due.timeIntervalSince(now) / Double(item.idleSeconds))) }
        } else {
            dock.tone = n > 1 ? .ok : .plain
            dock.what = latest.byAgent ? "Revision \(n) is in" : "Revision \(n) · yours"
            if let agent, agent.state == "failed" {
                dock.tone = .bad
                dock.detail = agentLine(agent)
            } else {
                dock.detail = (n > 1 && changes.contains(where: \.isChange) ? "Tap a change to see why." : "Select words to comment.") + " Approve sends the final text to the agent."
            }
            dock.buttons = [.init(label: "Approve", action: .approve, prominent: true)]
        }
        return dock
    }
}
