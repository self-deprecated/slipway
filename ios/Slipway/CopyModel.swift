import Foundation

// Copy (docs/adr/0006-copy.md): one piece of text an agent writes and you mark up where it stands. The server's
// src/copy.ts keeps it; this is its API as the app uses it, and the word diff the /copy page animates (a port of
// src/copy-diff.js). Offsets into the text count UTF-16 code units, as JavaScript's do and NSString's do.

/// Where the Copy tab's stack goes: a piece of copy on a server.
struct CopyRoute: Hashable {
    let server: String
    let id: String
}

struct CopyChip: Codable, Hashable, Identifiable {
    var id: String
    var at: Int
    var text: String
}

struct CopyComment: Codable, Hashable, Identifiable {
    var id: String
    var start: Int
    var end: Int
    var quote: String
    var text: String
    var lost: Bool?
}

struct CopyNote: Codable, Hashable, Identifiable {
    var id: String
    var text: String
}

struct CopyMarkup: Codable, Hashable {
    var chips: [CopyChip]
    var comments: [CopyComment]
    var notes: [CopyNote]
}

struct CopyReason: Codable, Hashable {
    let quote: String
    let why: String
}

struct CopyRevision: Decodable, Hashable, Identifiable {
    let n: Int
    let by: String
    let text: String
    let summary: String?
    let reasons: [CopyReason]?
    /// An agent revision: the round of markup it answers, anchored in the revision before it.
    let markup: CopyMarkup?
    /// An owner revision that brought revision `restored` back.
    let restored: Int?
    let at: Date
    var id: Int { n }
    var byAgent: Bool { by == "agent" }
}

struct CopyDraft: Decodable, Hashable {
    let base: Int
    let text: String
    let chips: [CopyChip]
    let comments: [CopyComment]
    let notes: [CopyNote]
    let held: Bool?
}

struct CopyRound: Decodable, Hashable {
    let base: Int
    let chips: [CopyChip]
    let comments: [CopyComment]
    let notes: [CopyNote]
    let sent: Date
    let delivered: Date?
}

struct CopyApproval: Decodable, Hashable {
    let revision: Int
    let at: Date
}

/// Where your markup is: the draft's `due` (when it goes on its own), and the agent's side: sending, failed, saved
/// (no thread: the agent collects it with `slipway copy wait`) or delivered.
struct CopyStatus: Decodable, Hashable {
    struct Draft: Decodable, Hashable {
        let due: Date?
        let held: Bool
    }

    struct Agent: Decodable, Hashable {
        let state: String
        let kind: String?
        let due: Date?
        let error: String?
        let at: Date?
    }

    let draft: Draft
    let agent: Agent?
}

struct CopyItem: Decodable, Identifiable {
    let id: String
    let title: String
    let platform: String
    let author: String?
    let thread: String?
    let media: [String]
    /// As the server wrote it: the long poll's `since`.
    let updated: String
    let revisions: [CopyRevision]
    let draft: CopyDraft?
    let round: CopyRound?
    let approved: CopyApproval?
    let seen: Int
    let status: CopyStatus
    let idleSeconds: Int

    var latest: CopyRevision { revisions[revisions.count - 1] }
    func revision(_ n: Int) -> CopyRevision? { revisions.first { $0.n == n } }
    /// What changed enough to start the page over: a revision, a round sent or answered, an approval.
    var shape: String { "\(revisions.count)|\(round != nil)|\(approved?.revision ?? 0)" }
}

/// What the list shows of a piece of copy.
struct CopyOverview: Decodable, Identifiable, Hashable {
    let id: String
    let title: String
    let platform: String
    let created: Date
    let updated: Date
    let revision: Int
    let by: String
    var unseen: Bool
    let drafts: Int
    let withAgent: Bool
    let approved: CopyApproval?
    /// Not from the server: which one it came from.
    var server = ""
    var route: CopyRoute { CopyRoute(server: server, id: id) }

    private enum CodingKeys: String, CodingKey {
        case id, title, platform, created, updated, revision, by, unseen, drafts, withAgent, approved
    }
}

/// The draft as the server takes it: your markup and own edits on revision `base`.
struct CopyDraftBody: Encodable {
    let base: Int
    let text: String
    let chips: [CopyChip]
    let comments: [CopyComment]
    let notes: [CopyNote]
    let held: Bool
}

extension Backend {
    func copyItems() async throws -> [CopyOverview] {
        try await get(baseURL.appending(path: "api/copy/items"))
    }

    /// The item; with `since` (its `updated`), held until it changes or `wait` seconds pass.
    func copyItem(_ id: String, since: String? = nil, wait: Int = 45) async throws -> CopyItem {
        var url = copyURL(id)
        if let since { url = url.appending(queryItems: [URLQueryItem(name: "wait", value: "\(wait)"), URLQueryItem(name: "since", value: since)]) }
        return try await get(url)
    }

    func saveCopyDraft(_ id: String, _ draft: CopyDraftBody) async throws -> CopyItem {
        try await call(copyURL(id).appending(path: "draft"), method: "PUT", body: draft)
    }

    /// send, round (DELETE: take it back), approve (POST) or reopen (DELETE approve), restore, seen.
    func copyAction(_ id: String, _ action: String, method: String = "POST", revision: Int? = nil) async throws -> CopyItem {
        try await call(copyURL(id).appending(path: action), method: method, body: ["revision": revision])
    }

    func copyMedia(_ id: String, _ file: String) async throws -> Data {
        try await fetch(copyURL(id).appending(path: "media/\(file)"))
    }

    private func copyURL(_ id: String) -> URL { baseURL.appending(path: "api/copy/items/\(id)") }
}

// MARK: The word diff

/// A run of the text both revisions share, or a change: what went and what came.
enum CopySeg: Hashable {
    case eq(String)
    case chg(del: String, ins: String)
}

enum CopyDiff {
    private static let tokenPattern = try! NSRegularExpression(pattern: #"\s+|[\p{L}\p{N}'’&-]+|[^\s\p{L}\p{N}]"#)

    /// Words, runs of whitespace and single punctuation marks: the unit the diff works in.
    static func tokens(_ s: String) -> [String] {
        let ns = s as NSString
        return tokenPattern.matches(in: s, range: NSRange(location: 0, length: ns.length)).map { ns.substring(with: $0.range) }
    }

    /// Word diff of two strings, as src/copy-diff.js makes it, so the app and the page show the same changes.
    static func diff(_ a: String, _ b: String) -> [CopySeg] {
        let A = tokens(a), B = tokens(b)
        var head = 0
        while head < A.count, head < B.count, A[head] == B[head] { head += 1 }
        var tail = 0
        while tail < A.count - head, tail < B.count - head, A[A.count - 1 - tail] == B[B.count - 1 - tail] { tail += 1 }
        // Tokens as numbers, so the table compares integers.
        var ids: [String: Int] = [:]
        func number(_ t: String) -> Int {
            if let n = ids[t] { return n }
            ids[t] = ids.count
            return ids.count - 1
        }
        let a2 = A[head ..< (A.count - tail)].map(number)
        let b2 = B[head ..< (B.count - tail)].map(number)
        let n = a2.count, m = b2.count, W = m + 1
        // Past 4 million cells (as src/copy-diff.js's MAX_CELLS), what lies between the shared ends is one change.
        let whole = (n + 1) * W > 4_000_000
        var d = [UInt32](repeating: 0, count: whole ? 0 : (n + 1) * W)
        if !whole, n > 0, m > 0 {
            for i in stride(from: n - 1, through: 0, by: -1) {
                for j in stride(from: m - 1, through: 0, by: -1) {
                    d[i * W + j] = a2[i] == b2[j] ? d[(i + 1) * W + j + 1] + 1 : max(d[(i + 1) * W + j], d[i * W + j + 1])
                }
            }
        }
        enum Op { case eq, del, ins }
        var ops: [(Op, String)] = A[0 ..< head].map { (.eq, $0) }
        var i = 0, j = 0
        if whole {
            ops += a2.indices.map { (.del, A[head + $0]) } + b2.indices.map { (.ins, B[head + $0]) }
            i = n
            j = m
        }
        while i < n || j < m {
            if i < n, j < m, a2[i] == b2[j] {
                ops.append((.eq, A[head + i])); i += 1; j += 1
            } else if j >= m || (i < n && d[(i + 1) * W + j] >= d[i * W + j + 1]) {
                ops.append((.del, A[head + i])); i += 1
            } else {
                ops.append((.ins, B[head + j])); j += 1
            }
        }
        for s in A[(A.count - tail)...] { ops.append((.eq, s)) }

        // A lone space between two changes belongs to the change, or every other word flickers.
        struct Group { var eq: Bool; var s = ""; var del = ""; var ins = "" }
        var grouped: [Group] = []
        let blank = { (s: String) in !s.isEmpty && s.allSatisfy { $0 == " " || $0 == "\t" } }
        for (k, o) in ops.enumerated() {
            if o.0 == .eq {
                if blank(o.1), grouped.last?.eq == false, k + 1 < ops.count, ops[k + 1].0 != .eq {
                    grouped[grouped.count - 1].del += o.1
                    grouped[grouped.count - 1].ins += o.1
                } else if grouped.last?.eq == true {
                    grouped[grouped.count - 1].s += o.1
                } else {
                    grouped.append(Group(eq: true, s: o.1))
                }
            } else {
                if grouped.last?.eq != false { grouped.append(Group(eq: false)) }
                if o.0 == .del { grouped[grouped.count - 1].del += o.1 } else { grouped[grouped.count - 1].ins += o.1 }
            }
        }
        // Spaces shared at a change's edges go back to the unchanged text.
        var out: [CopySeg] = []
        func eq(_ s: String) {
            guard !s.isEmpty else { return }
            if case let .eq(last) = out.last { out[out.count - 1] = .eq(last + s) } else { out.append(.eq(s)) }
        }
        let space = { (c: Character?) in c == " " || c == "\t" }
        for var g in grouped {
            if g.eq {
                eq(g.s)
                continue
            }
            var pre = "", post = ""
            while !g.del.isEmpty, !g.ins.isEmpty, g.del.first == g.ins.first, space(g.del.first) {
                pre.append(g.del.removeFirst())
                g.ins.removeFirst()
            }
            while !g.del.isEmpty, !g.ins.isEmpty, g.del.last == g.ins.last, space(g.del.last) {
                post = String(g.del.removeLast()) + post
                g.ins.removeLast()
            }
            eq(pre)
            if g.del == g.ins { eq(g.del) } else { out.append(.chg(del: g.del, ins: g.ins)) }
            eq(post)
        }
        return out
    }
}

/// A piece of one revision shown against the one before: unchanged text, or a change with the instruction it
/// answered (the chip whose place it touches turns into it) and the agent's reason.
struct CopyChange: Hashable {
    var text = "" // unchanged text
    var del = ""
    var ins = ""
    var chip: String?
    var why: String?
    /// Which change it is, in order (nil: unchanged text).
    var index: Int?
    var isChange: Bool { index != nil }
}

/// One revision's segments against the text before it, with the instructions that were in that text.
func copyChanges(from old: String, chips: [CopyChip], to new: String, reasons: [CopyReason]?) -> [CopyChange] {
    var pending = chips.sorted { $0.at < $1.at }
    var out: [CopyChange] = []
    let lone = { (c: CopyChip) in out.append(CopyChange(chip: c.text, index: -1)) }
    var op = 0
    for seg in CopyDiff.diff(old, new) {
        switch seg {
        case let .chg(del, ins):
            let os = op, oe = op + del.utf16.count
            op = oe
            var change = CopyChange(del: del, ins: ins, index: -1)
            while let c = pending.first, c.at >= os, c.at <= oe {
                pending.removeFirst()
                if change.chip == nil, !ins.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { change.chip = c.text } else { lone(c) }
            }
            out.append(change)
        case let .eq(s):
            let os = op, oe = op + s.utf16.count
            op = oe
            var start = os
            var rest = s
            while let c = pending.first, c.at < oe {
                pending.removeFirst()
                let cut = max(0, c.at - start)
                if cut > 0 {
                    out.append(CopyChange(text: rest.utf16Prefix(cut)))
                    rest = rest.utf16Dropping(cut)
                    start += cut
                }
                lone(c)
            }
            if !rest.isEmpty { out.append(CopyChange(text: rest)) }
        }
    }
    pending.forEach(lone)
    let norm = { (s: String) in s.split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased() }
    let hit = { (x: String, q: String) in !x.isEmpty && (q == x || (x.count >= 4 && q.contains(x)) || (q.count >= 4 && x.contains(q))) }
    var g = 0
    for k in out.indices where out[k].index != nil {
        out[k].index = g
        g += 1
        let ins = norm(out[k].ins), del = norm(out[k].del)
        out[k].why = reasons?.first { r in let q = norm(r.quote); return hit(ins, q) || hit(del, q) }?.why
    }
    return out
}

/// Where LinkedIn's "…see more" lands: about three feed lines or 210 characters, whichever comes first (UTF-16
/// offset, or nil when it all shows).
func copyFold(_ text: String) -> Int? {
    let u = Array(text.utf16)
    var line = 0, col = 0, i = 0
    let newline = UInt16(10), space = UInt16(32)
    let isSpace = { (c: UInt16) in c == space || c == newline || c == 9 || c == 13 }
    while i < u.count {
        if i >= 210 { break }
        if u[i] == newline { line += 1; col = 0 } else { col += 1; if col > 75 { line += 1; col = 1 } }
        if line >= 3 { break }
        i += 1
    }
    if i >= u.count { return nil }
    if !isSpace(u[i]), let sp = u[..<i].lastIndex(of: space), sp > 0 { i = sp }
    while i > 0, isSpace(u[i - 1]) { i -= 1 }
    return i
}

/// How long X counts a text: every link is 23.
func copyXLength(_ text: String) -> Int {
    let links = try! NSRegularExpression(pattern: #"https?://\S+"#)
    let ns = text as NSString
    var count = ns.length
    for m in links.matches(in: text, range: NSRange(location: 0, length: ns.length)) { count += 23 - m.range.length }
    return count
}

extension String {
    var utf16Count: Int { utf16.count }

    /// The first `n` UTF-16 code units (rounded to a whole character).
    func utf16Prefix(_ n: Int) -> String { (self as NSString).substring(to: Swift.min(n, utf16.count)) }
    func utf16Dropping(_ n: Int) -> String { (self as NSString).substring(from: Swift.min(n, utf16.count)) }
    func utf16Slice(_ start: Int, _ end: Int) -> String {
        let ns = self as NSString
        let s = Swift.max(0, Swift.min(start, ns.length)), e = Swift.max(s, Swift.min(end, ns.length))
        return ns.substring(with: NSRange(location: s, length: e - s))
    }
}
