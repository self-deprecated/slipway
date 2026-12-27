// The app's CopyEditor against a real Slipway server, with replies held back so that things cross: whatever the owner
// has written and the server hasn't got yet must survive. scripts/ios-e2e.sh compiles this with the app's own
// CopyModel.swift, CopyCarry.swift and CopyEditor.swift for the Mac, and runs it.
import Foundation

struct BackendError: LocalizedError {
    let message: String
    var status = 0
    var errorDescription: String? { message }
}

/// The app's Backend (Model.swift) without its sign-in. `wire` runs around each request.
struct Backend: Sendable {
    let baseURL: URL
    let token: String
    let wire: Wire

    func get<T: Decodable>(_ url: URL) async throws -> T { try await send(url, "GET", nil) }
    func call<T: Decodable, B: Encodable>(_ url: URL, method: String, body: B) async throws -> T {
        try await send(url, method, JSONEncoder().encode(body))
    }
    func fetch(_ url: URL) async throws -> Data { Data() }

    private func send<T: Decodable>(_ url: URL, _ method: String, _ body: Data?) async throws -> T {
        let what = "\(method) \(url.lastPathComponent)"
        await wire.before?(what)
        let (status, data) = try await http(url, method, body, token)
        await wire.after?(what)
        guard (200 ..< 300).contains(status) else { throw BackendError(message: String(decoding: data, as: UTF8.self), status: status) }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { d in
            try Date(d.singleValueContainer().decode(String.self), strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true))
        }
        return try decoder.decode(T.self, from: data)
    }
}

@MainActor final class Wire {
    var before: ((String) async -> Void)?
    var after: ((String) async -> Void)?
}

func http(_ url: URL, _ method: String, _ body: Data?, _ token: String) async throws -> (Int, Data) {
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.httpBody = body
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    if body != nil { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    let (data, res) = try await URLSession.shared.data(for: req)
    return ((res as! HTTPURLResponse).statusCode, data)
}

struct Failed: Error { let what: String }
func expect(_ ok: Bool, _ what: @autoclosure () -> String, line: Int = #line) throws {
    if !ok { throw Failed(what: "line \(line): \(what())") }
}

let env = ProcessInfo.processInfo.environment
let base = URL(string: env["SLIPWAY_URL"]!)!
let agentToken = env["SLIPWAY_TOKEN"]!, ownerToken = env["OWNER_TOKEN"]!
let first = "The night ferry leaves the harbor at nine. Bring a coat."

/// One post on the server, the app's editor on it, and the others who can change it.
@MainActor final class Desk {
    static var made = 0
    let id: String
    let wire = Wire()
    let editor: CopyEditor
    private var follow: Task<Void, Never>?

    init() async throws {
        Self.made += 1
        id = "desk-\(Self.made)"
        editor = CopyEditor(route: CopyRoute(server: base.absoluteString, id: id), backend: Backend(baseURL: base, token: ownerToken, wire: wire))
        try await agent("", ["id": id, "text": first])
        await editor.load()
        try expect(editor.text == first, "loaded: \(editor.text) \(editor.error ?? "")")
        try await until("the first revision is seen") { self.editor.item?.seen == 1 }
    }

    func open() { follow = Task { await editor.follow() } }
    func close() { follow?.cancel() }

    @discardableResult
    func call(_ token: String, _ method: String, _ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        let url = URL(string: "\(base)/api/copy/items\(path)")!
        let (status, data) = try await http(url, method, JSONSerialization.data(withJSONObject: body), token)
        guard (200 ..< 300).contains(status) else { throw Failed(what: "\(method) \(path): \(status) \(String(decoding: data, as: UTF8.self))") }
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    func agent(_ path: String, _ body: [String: Any]) async throws { try await call(agentToken, "POST", path, body) }
    func revise(_ text: String) async throws { try await agent("/\(id)/revisions", ["text": text]) }
    /// The owner on another device.
    func elsewhere(_ action: String, _ body: [String: Any] = [:], method: String = "POST") async throws { try await call(ownerToken, method, "/\(id)/\(action)", body) }
    func saved() async throws -> [String: Any]? {
        let url = URL(string: "\(base)/api/copy/items/\(id)")!
        let item = try await JSONSerialization.jsonObject(with: http(url, "GET", nil, ownerToken).1) as! [String: Any]
        return item["draft"] as? [String: Any]
    }

    func until(_ what: String, line: Int = #line, _ done: () async throws -> Bool) async throws {
        for _ in 0 ..< 250 {
            if try await done() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        throw Failed(what: "line \(line): never: \(what); text “\(editor.text)”, notes \(editor.notes.map(\.text)), \(editor.error ?? "no error")")
    }
    func savedText(_ text: String, line: Int = #line) async throws {
        try await until("saved “\(text)”", line: line) { try await self.saved()?["text"] as? String == text }
    }
}

@MainActor let tests: [(String, () async throws -> Void)] = [
    ("the port agrees with the page", {
        struct Case: Decodable {
            struct Edit: Decodable { let at: Int, del: String, ins: String }
            let base: String, mine: String, next: String, put: [Edit], left: [Edit], moves: [Int]
        }
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: URL(fileURLWithPath: env["CARRY_CASES"]!)))
        try expect(cases.count > 1000, "\(cases.count) cases")
        let same = { (a: [CopyCarry.Edit], b: [Case.Edit]) in a == b.map { CopyCarry.Edit(at: $0.at, del: $0.del, ins: $0.ins) } }
        for c in cases {
            let mine = CopyCarry(from: c.base, mine: c.mine, to: c.next)
            try expect(same(mine.put, c.put) && same(mine.left, c.left), "\(c)\n\(mine.put) \(mine.left)")
            try expect(c.moves.indices.allSatisfy { mine.move($0) ?? -1 == c.moves[$0] }, "moves: \(c)")
        }
    }),
    ("typing on through a revision", {
        let d = try await Desk()
        d.open()
        d.editor.editing = true
        d.editor.edit(to: first + " Dogs ride free")
        try await d.revise("The late ferry leaves the harbor at nine. Bring a coat.")
        try await d.until("the revision") { d.editor.item?.latest.n == 2 }
        let both = "The late ferry leaves the harbor at nine. Bring a coat. Dogs ride free"
        try expect(d.editor.text == both, d.editor.text)
        try expect(d.editor.editing && !d.editor.playing, "typing goes on")
        try expect(d.editor.carried?.move(4) == 4 && d.editor.carried?.move(first.utf16Count + 15) == both.utf16Count, "the caret stays with its words")
        d.editor.edit(to: both + "!")
        try await d.savedText(both + "!")
        try await d.until("seen") { d.editor.item?.seen == 2 }
        try expect(d.editor.notes.isEmpty && d.editor.error == nil, "\(d.editor.notes) \(d.editor.error ?? "")")
        d.close()
    }),
    ("an edit to words the agent changed too is a note", {
        let d = try await Desk()
        d.open()
        d.editor.editing = true
        d.editor.edit(to: first.replacingOccurrences(of: "nine", with: "eight"))
        let next = first.replacingOccurrences(of: "nine", with: "ten")
        try await d.revise(next)
        try await d.until("the note") { d.editor.notes.map(\.text) == ["“nine” → “eight”"] }
        try expect(d.editor.text == next, d.editor.text)
        try expect(d.editor.kept != nil, "it says why")
        try await d.until("saved") { ((try await d.saved()?["notes"] as? [[String: Any]])?.first?["text"] as? String) == "“nine” → “eight”" }
        d.close()
    }),
    ("marks find their words again", {
        let d = try await Desk()
        d.open()
        let at = (first as NSString).range(of: "harbor").location, coat = (first as NSString).range(of: "coat").location
        d.editor.addComment(at ..< at + 6, "Which one?")
        d.editor.addComment(coat ..< coat + 4, "Why?")
        d.editor.addChip(at: first.utf16Count, "add the price")
        d.editor.addNote("Shorter")
        try await d.revise("Tonight the ferry leaves the harbor at nine. Bring a jacket.")
        try await d.until("the revision") { d.editor.item?.latest.n == 2 }
        let marks = d.editor.comments
        try expect(marks.count == 2 && d.editor.notes.map(\.text) == ["Shorter"], "\(marks) \(d.editor.notes)")
        try expect(d.editor.text.utf16Slice(marks[0].start, marks[0].end) == "harbor", "\(marks[0])")
        try expect(marks[1].lost == true && marks[1].quote == "coat", "\(marks[1])")
        try expect(d.editor.chips.map(\.at) == [d.editor.text.utf16Count], "\(d.editor.chips)")
        try await d.until("saved") { (try await d.saved()?["comments"] as? [Any])?.count == 2 }
        d.close()
    }),
    ("a save refused because a revision came first", {
        let d = try await Desk() // not following: the refusal is the first it hears
        d.editor.edit(to: first + " Dogs ride free.")
        try await d.revise("Late: " + first)
        try await d.savedText("Late: " + first + " Dogs ride free.")
        try expect(d.editor.error == nil, d.editor.error ?? "")
    }),
    ("typing while a save is on its way, and its reply comes late", {
        let d = try await Desk()
        d.open()
        d.wire.after = { if $0 == "PUT draft" { try? await Task.sleep(for: .milliseconds(700)) } }
        d.editor.edit(to: first + " A")
        try await d.savedText(first + " A")
        d.editor.edit(to: first + " A B")
        try await Task.sleep(for: .milliseconds(450)) // past the pause: the next save waits for the reply
        d.editor.edit(to: first + " A B C")
        try await d.savedText(first + " A B C")
        try expect(d.editor.text == first + " A B C" && d.editor.error == nil, "\(d.editor.text) \(d.editor.error ?? "")")
        d.close()
    }),
    ("a round sent elsewhere locks the text", {
        let d = try await Desk()
        try await d.elsewhere("draft", ["base": 1, "text": first, "notes": [["id": "n1", "text": "Warmer"]]], method: "PUT")
        await d.editor.load()
        d.open()
        d.editor.editing = true
        d.editor.edit(to: first + " Dogs ride free.")
        try await d.elsewhere("send")
        try await d.until("the note") { d.editor.notes.map(\.text) == ["Add “Dogs ride free.”"] }
        try expect(d.editor.text == first && !d.editor.editing, d.editor.text)
        try await d.until("saved for the next round") { (try await d.saved()?["notes"] as? [Any])?.count == 1 }
        d.close()
    }),
    ("approved elsewhere", {
        let d = try await Desk()
        d.open()
        d.editor.newNote = "And"
        d.editor.edit(to: first + " Dogs ride free.")
        try await d.elsewhere("approve")
        try await d.until("approved") { d.editor.item?.approved != nil }
        try expect(d.editor.newNote == "And · Add “Dogs ride free.”" && d.editor.text == first, "\(d.editor.newNote) \(d.editor.text)")
        d.close()
    }),
    ("a revision that comes with the reply to seen", {
        let d = try await Desk()
        d.wire.before = { if $0 == "POST seen" { try? await Task.sleep(for: .milliseconds(400)) } }
        try await d.revise("Two. " + first)
        await d.editor.load()
        d.editor.skip()
        try await d.revise("Three. " + first)
        try await d.until("the third") { d.editor.item?.latest.n == 3 }
        try expect(d.editor.text == "Three. " + first, d.editor.text)
    }),
    ("restoring drops the edits it says it drops", {
        let d = try await Desk()
        try await d.revise("Two. " + first)
        await d.editor.load()
        d.editor.skip()
        d.editor.edit(to: "Two and a half. " + first)
        await d.editor.restore(1)
        try expect(d.editor.text == first && d.editor.notes.isEmpty && d.editor.error == nil, "\(d.editor.text) \(d.editor.notes) \(d.editor.error ?? "")")
    }),
]

@main struct Main {
    static func main() async {
        var failed = 0
        for (name, run) in await tests {
            do {
                try await run()
                print("✔ \(name)")
            } catch {
                failed += 1
                print("✖ \(name): \((error as? Failed)?.what ?? "\(error)")")
            }
        }
        for n in await 1 ... max(1, Desk.made) { // the UI tests' lists come next
            _ = try? await http(URL(string: "\(base)/api/copy/items/desk-\(n)")!, "DELETE", nil, agentToken)
        }
        exit(failed == 0 ? 0 : 1)
    }
}
