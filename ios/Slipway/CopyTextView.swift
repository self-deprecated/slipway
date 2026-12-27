import SwiftUI
import UIKit

// The copy's text, in a UITextView: select words and Comment in the edit menu (or, while editing, Comment or // at
// the caret for a comment written into the text), tap a comment or change to open it, and Edit to type into it.
// What it shows (CopyRender) has things in it that aren't the text (comments written in, cut marks, the feed's
// fold), so it keeps a map back to offsets into the text.

/// What the text view shows, and for each of its UTF-16 units the offset into the copy's text it is (-1: not text).
struct CopyRender {
    var string: NSAttributedString
    var map: [Int]

    static var font: UIFont { .preferredFont(forTextStyle: .body) }
    static let paragraph: NSParagraphStyle = {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = 3
        return p
    }()

    static var base: [NSAttributedString.Key: Any] { [.font: font, .foregroundColor: UIColor.label, .paragraphStyle: paragraph] }
    static let added = UIColor.systemGreen.withAlphaComponent(0.2)
    static let commented = UIColor.systemYellow.withAlphaComponent(0.4)

    static func link(_ kind: String, _ id: String) -> URL { URL(string: "copy-mark://\(kind)/\(id)")! }

    /// The text you type into while editing, with your comments marked.
    static func plain(_ text: String, highlights: [Range<Int>]) -> NSAttributedString {
        let out = NSMutableAttributedString(string: text, attributes: base)
        mark(out, highlights)
        return out
    }

    static func mark(_ out: NSMutableAttributedString, _ highlights: [Range<Int>]) {
        for r in highlights where r.upperBound <= out.length && !r.isEmpty {
            out.addAttribute(.backgroundColor, value: commented, range: NSRange(location: r.lowerBound, length: r.count))
        }
    }

    /// A comment written into the text at a place: the agent writes it in there. It looks like the other comments.
    static func chip(_ text: String, id: String?, alpha: CGFloat = 1) -> NSAttributedString {
        var attrs = base
        attrs[.font] = UIFont.preferredFont(forTextStyle: .callout).withTraits(.traitItalic)
        attrs[.foregroundColor] = UIColor.secondaryLabel.withAlphaComponent(alpha)
        attrs[.backgroundColor] = commented.withAlphaComponent(0.4 * alpha)
        if let id { attrs[.link] = link("chip", id) }
        return NSAttributedString(string: "\u{2009}✎ \(text)\u{2009}", attributes: attrs)
    }

    /// The newest revision (with your draft on it) or an earlier one, settled: its changes marked, your markup on it.
    /// `pending`: the words a comment is being written on, marked meanwhile.
    @MainActor static func settled(editor: CopyEditor, item: CopyItem, pending: [Range<Int>] = []) -> CopyRender {
        let text = editor.shownText
        var c = CopyComposer(text: text)
        let shown = editor.shown ?? item.latest
        if editor.showChanges, text == shown.text, shown.n > 1 {
            var at = 0
            for change in editor.changes {
                guard let index = change.index else {
                    at += change.text.utf16Count
                    continue
                }
                let length = change.ins.utf16Count
                if !change.ins.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    c.style(at ..< at + length, [.backgroundColor: added, .link: link("change", "\(index)")])
                } else if !change.del.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    var attrs = base
                    attrs[.foregroundColor] = UIColor.systemRed
                    attrs[.link] = link("change", "\(index)")
                    c.decorate(at: at, NSAttributedString(string: "\u{2009}⊖\u{2009}", attributes: attrs))
                }
                at += length
            }
        } else if editor.isLatest, let latest = editor.latest, text != latest.text {
            // Your own edits, since the newest revision.
            var at = 0
            for seg in CopyDiff.diff(latest.text, text) {
                switch seg {
                case let .eq(s): at += s.utf16Count
                case let .chg(_, ins):
                    let length = ins.utf16Count
                    if length > 0 {
                        c.style(at ..< at + length, [.underlineStyle: NSUnderlineStyle.single.rawValue, .underlineColor: UIColor.tintColor])
                    }
                    at += length
                }
            }
        }
        if editor.isLatest {
            if let round = item.round, round.base == shown.n {
                // Sent with the round: marked, but they're the agent's now.
                for comment in round.comments where comment.lost != true && comment.end <= text.utf16Count {
                    c.style(comment.start ..< comment.end, [.underlineStyle: NSUnderlineStyle.patternDot.union(.single).rawValue, .underlineColor: UIColor.secondaryLabel])
                }
            }
            for range in pending where range.upperBound <= text.utf16Count {
                c.style(range, [.backgroundColor: commented])
            }
            for comment in editor.comments where comment.lost != true && comment.end <= text.utf16Count {
                c.style(comment.start ..< comment.end, [.backgroundColor: commented, .link: link("comment", comment.id)])
            }
            for written in editor.chips {
                c.decorate(at: written.at, CopyRender.chip(written.text, id: written.id))
            }
        }
        if item.platform == "linkedin", !editor.editing, let fold = copyFold(text) {
            // Where the feed's "…see more" falls: a note about the preview, not a link.
            var attrs = base
            attrs[.font] = UIFont.preferredFont(forTextStyle: .caption2)
            attrs[.foregroundColor] = UIColor.secondaryLabel
            attrs[.backgroundColor] = UIColor.tertiarySystemFill
            c.decorate(at: fold, NSAttributedString(string: "\u{2009}Feed cuts here\u{2009}", attributes: attrs), order: -1)
        }
        return c.build()
    }

    /// Partway through a revision's arrival: struck words fade out, each comment written into the text fades into what it became, new
    /// words fade in.
    @MainActor static func playing(editor: CopyEditor, n: Int) -> CopyRender {
        let p = editor.progress
        let phase = { (a: Double, b: Double) -> CGFloat in
            let t = max(0, min(1, (p - a) / (b - a)))
            return CGFloat(t * t * (3 - 2 * t))
        }
        let out = NSMutableAttributedString()
        for change in editor.changes {
            guard change.isChange else {
                out.append(NSAttributedString(string: change.text, attributes: base))
                continue
            }
            if let chipText = change.chip {
                let a = 1 - phase(0.12, 0.5)
                if a > 0.02 { out.append(CopyRender.chip(chipText, id: nil, alpha: a)) }
            }
            if !change.del.isEmpty {
                let a = 1 - phase(0.3, 0.7)
                if a > 0.02 {
                    var attrs = base
                    attrs[.foregroundColor] = UIColor.systemRed.withAlphaComponent(a)
                    if p > 0.06 {
                        attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                        attrs[.strikethroughColor] = UIColor.systemRed.withAlphaComponent(a)
                    }
                    out.append(NSAttributedString(string: change.del, attributes: attrs))
                }
            }
            if !change.ins.isEmpty, p >= 0.45 {
                let a = phase(0.45, 0.95)
                var attrs = base
                attrs[.foregroundColor] = UIColor.label.withAlphaComponent(a)
                attrs[.backgroundColor] = added.withAlphaComponent(0.2 * a)
                out.append(NSAttributedString(string: change.ins, attributes: attrs))
            }
        }
        return CopyRender(string: out, map: Array(repeating: -1, count: out.length))
    }
}

/// Builds a CopyRender: the text, styles over ranges of it, and things put in between its characters.
struct CopyComposer {
    let text: String
    private var styles: [(Range<Int>, [NSAttributedString.Key: Any])] = []
    private var decorations: [(at: Int, order: Int, string: NSAttributedString)] = []

    init(text: String) { self.text = text }

    mutating func style(_ range: Range<Int>, _ attrs: [NSAttributedString.Key: Any]) {
        styles.append((range, attrs))
    }

    mutating func decorate(at: Int, _ string: NSAttributedString, order: Int = 0) {
        decorations.append((at, order, string))
    }

    func build() -> CopyRender {
        let ns = text as NSString
        let out = NSMutableAttributedString()
        var map: [Int] = []
        var shown = [Int](repeating: 0, count: ns.length + 1) // text offset → where it is in `out`
        var pos = 0
        func append(to end: Int) {
            guard end > pos else { return }
            for k in pos ..< end { shown[k] = out.length + k - pos }
            map += Array(pos ..< end)
            out.append(NSAttributedString(string: ns.substring(with: NSRange(location: pos, length: end - pos)), attributes: CopyRender.base))
            pos = end
        }
        for d in decorations.sorted(by: { ($0.at, $0.order) < ($1.at, $1.order) }) {
            append(to: max(pos, min(d.at, ns.length)))
            out.append(d.string)
            map += Array(repeating: -1, count: d.string.length)
        }
        append(to: ns.length)
        shown[ns.length] = out.length
        // Styles go on the text only, a run at a time, so they never reach into what's between its characters.
        for (range, attrs) in styles {
            var k = max(0, range.lowerBound)
            let end = min(range.upperBound, ns.length)
            while k < end {
                var e = k + 1
                while e < end, shown[e] == shown[e - 1] + 1 { e += 1 }
                out.addAttributes(attrs, range: NSRange(location: shown[k], length: shown[e - 1] + 1 - shown[k]))
                k = e
            }
        }
        return CopyRender(string: out, map: map)
    }
}

struct CopyTextView: UIViewRepresentable {
    let render: CopyRender
    let editing: Bool
    let editText: String
    /// Where the places in the text went the last time it was started over, and how often it was.
    let carried: CopyCarry?
    let restarts: Int
    let highlights: [Range<Int>]
    let selectable: Bool
    let canComment: Bool
    let canInstruct: Bool
    let onTap: (URL) -> Void
    let onComment: (Range<Int>) -> Void
    let onInstruct: (Int) -> Void
    let onEdit: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isScrollEnabled = false
        view.isEditable = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.linkTextAttributes = [:]
        view.adjustsFontForContentSizeCategory = true
        view.delegate = context.coordinator
        view.accessibilityIdentifier = "copyText"
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        if editing {
            if !view.isEditable || view.text != editText {
                let caret = view.isEditable ? view.selectedRange.location : nil
                view.attributedText = CopyRender.plain(editText, highlights: highlights)
                coordinator.highlights = highlights
                if let caret { // a revision arrived as you typed: the caret stays with the words around it
                    let at = coordinator.restarts == restarts ? caret : carried?.move(caret) ?? caret
                    view.selectedRange = NSRange(location: min(max(at, 0), view.textStorage.length), length: 0)
                }
            } else if coordinator.highlights != highlights, view.markedTextRange == nil {
                // Marks only: restyle in place, so the caret stays where it is.
                let storage = view.textStorage
                storage.beginEditing()
                storage.setAttributes(CopyRender.base, range: NSRange(location: 0, length: storage.length))
                CopyRender.mark(storage, highlights)
                storage.endEditing()
                coordinator.highlights = highlights
            }
            coordinator.restarts = restarts
            coordinator.map = []
            view.typingAttributes = CopyRender.base
            if !view.isEditable {
                view.isEditable = true
                view.isSelectable = true
                view.becomeFirstResponder()
            }
        } else {
            coordinator.restarts = restarts
            if view.isEditable {
                view.isEditable = false
                view.resignFirstResponder()
            }
            view.isSelectable = selectable
            if !view.attributedText.isEqual(to: render.string) { view.attributedText = render.string }
            coordinator.map = render.map
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context _: Context) -> CGSize? {
        let width = proposal.width ?? uiView.window?.bounds.width ?? 360
        let size = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: ceil(size.height))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: CopyTextView?
        /// The render's map; empty while editing, when what's shown is the text itself.
        var map: [Int] = []
        var highlights: [Range<Int>] = []
        /// The text it shows is from this start.
        var restarts = 0

        /// The text's offsets under a range of what's shown, if it covers any text.
        private func textRange(_ range: NSRange) -> Range<Int>? {
            if map.isEmpty { return range.length > 0 ? range.location ..< range.location + range.length : nil }
            let covered = (range.location ..< min(range.location + range.length, map.count)).map { map[$0] }.filter { $0 >= 0 }
            guard let first = covered.first, let last = covered.last else { return nil }
            return first ..< last + 1
        }

        /// The text's offset at a place in what's shown: the next character of text there.
        private func textOffset(_ location: Int) -> Int {
            if map.isEmpty { return location }
            if let next = map[min(location, map.count)...].first(where: { $0 >= 0 }) { return next }
            return (map.last(where: { $0 >= 0 }) ?? -1) + 1
        }

        /// One Comment: on the words selected, or, with only a caret (while editing), at that place in the text.
        func textView(_: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard let parent else { return nil }
            var mine: [UIMenuElement] = []
            if parent.canComment, let words = textRange(range) {
                mine.append(UIAction(title: "Comment", image: UIImage(systemName: "text.bubble")) { _ in parent.onComment(words) })
            } else if parent.canInstruct, range.length == 0 {
                let at = textOffset(range.location)
                mine.append(UIAction(title: "Comment", image: UIImage(systemName: "text.bubble")) { _ in parent.onInstruct(at) })
            }
            return UIMenu(children: mine + suggestedActions)
        }

        /// While editing, // (not a link's) starts a comment written into the text right there, as on the web page.
        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "/", range.length == 0, range.location >= 1, let parent, parent.canInstruct, view.markedTextRange == nil else { return true }
            let ns = (view.text ?? "") as NSString
            guard ns.character(at: range.location - 1) == 47 else { return true } // "/"
            if range.location >= 2, [47, 58].contains(ns.character(at: range.location - 2)) { return true } // "///", "://"
            let at = range.location - 1
            view.textStorage.replaceCharacters(in: NSRange(location: at, length: 1), with: "")
            view.selectedRange = NSRange(location: at, length: 0)
            parent.onEdit(view.text ?? "")
            parent.onInstruct(at)
            return false
        }

        func textView(_: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case let .link(url) = textItem.content, url.scheme == "copy-mark" else { return defaultAction }
            return UIAction { [weak self] _ in self?.parent?.onTap(url) }
        }

        /// A mark opens on a tap; holding it shows no link menu.
        func textView(_: UITextView, menuConfigurationFor _: UITextItem, defaultMenu _: UIMenu) -> UITextItem.MenuConfiguration? { nil }

        func textViewDidChange(_ view: UITextView) {
            guard view.markedTextRange == nil else { return } // mid-composition (a keyboard's marked text): wait for it
            parent?.onEdit(view.text ?? "")
        }
    }
}

private extension UIFont {
    func withTraits(_ traits: UIFontDescriptor.SymbolicTraits) -> UIFont {
        guard let descriptor = fontDescriptor.withSymbolicTraits(traits) else { return self }
        return UIFont(descriptor: descriptor, size: pointSize)
    }
}
