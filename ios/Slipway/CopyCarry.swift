import Foundation

/// Carries the changes from `base` to `mine` over to `next`, which was made from `base` too (a port of `carry` in
/// src/copy-diff.js). Places count UTF-16 code units.
struct CopyCarry {
    struct Edit: Hashable {
        let at: Int
        let del: String
        let ins: String
    }

    private struct Span {
        let from: Int, to: Int // in `base`
        let at: Int // in the other text
        let del: String, ins: String
        var length: Int { ins.utf16Count }
        var grows: Int { ins.utf16Count - del.utf16Count }
        var same = false, fits = false
    }

    private let theirs: [Span]
    private let changes: [Span]
    /// The changes to make in `next`: `at` is where, before any of them is made.
    let put: [Edit]
    /// Those that `next` changed the same words of.
    let left: [Edit]

    init(from base: String, mine: String, to next: String) {
        let theirs = Self.spans(base, next)
        let changes = Self.spans(base, mine).map { m in
            var m = m
            let near = theirs.filter { m.from <= $0.to && $0.from <= m.to }
            m.same = near.count == 1 && near[0].from == m.from && near[0].to == m.to && near[0].ins == m.ins
            m.fits = near.isEmpty
            return m
        }
        self.theirs = theirs
        self.changes = changes
        let fitting = changes.filter(\.fits).map { Edit(at: Self.place($0.from, theirs) ?? 0, del: $0.del, ins: $0.ins) }
        // Swift takes "é" and "e" with an accent for the same word, though their lengths differ: an edit that would miss
        // the words it was made to is left over instead.
        let hits = { (e: Edit) in next.utf16Slice(e.at, e.at + e.del.utf16Count).utf16.elementsEqual(e.del.utf16) && e.at <= next.utf16Count }
        put = fitting.filter(hits)
        left = changes.filter { !$0.fits && !$0.same }.map { Edit(at: $0.at, del: $0.del, ins: $0.ins) } + fitting.filter { !hits($0) }
    }

    /// A place in `mine`, in `next` once `put` are made, or nil when what was there is gone.
    func move(_ at: Int) -> Int? {
        var p = at // in `base`
        var shift = 0
        for m in changes {
            if at < m.at { break }
            if at <= m.at + m.length {
                let start = m.fits || m.same ? Self.place(m.from, theirs) : nil
                return start.map { $0 + shift + at - m.at }
            }
            p -= m.grows
            if m.fits { shift += m.grows }
        }
        return Self.place(p, theirs).map { $0 + shift }
    }

    private static func spans(_ a: String, _ b: String) -> [Span] {
        var from = 0, at = 0
        var out: [Span] = []
        for seg in CopyDiff.diff(a, b) {
            switch seg {
            case let .eq(s):
                from += s.utf16Count
                at += s.utf16Count
            case let .chg(del, ins):
                out.append(Span(from: from, to: from + del.utf16Count, at: at, del: del, ins: ins))
                from += del.utf16Count
                at += ins.utf16Count
            }
        }
        return out
    }

    /// Where a place in `base` is in the text those changes made.
    private static func place(_ p: Int, _ changes: [Span]) -> Int? {
        var shift = 0
        for t in changes {
            if t.from < p, p < t.to { return nil }
            if t.from < p { shift += t.grows }
        }
        return p + shift
    }
}
