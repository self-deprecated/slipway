import AVKit
import SwiftUI
import WebKit

// MARK: What the server sends (src/yaynay.ts)

/// A steering question or comparison an agent put to you: answer yay, nay or maybe, pick an option, or reply by voice.
struct YayNayCard: Decodable, Identifiable, Hashable {
    struct Option: Decodable, Hashable, Identifiable {
        let id: String
        let label: String
        let description: String?
        let media: [String]?
        let url: String?
        let app: String?
        let path: String?

        var isRich: Bool {
            !(media ?? []).isEmpty || url != nil || app != nil || description != nil
        }
    }

    /// The server it's on (its base URL); not in the server's reply.
    var server = ""
    let id: String
    let batch: String
    let channel: String
    let stage: String
    let question: String
    let kind: String
    let title: String?
    let hook: String?
    let details: String?
    let media: [String]
    let url: String?
    let app: String?
    let path: String?
    let options: [Option]?
    let reasons: [String]?
    /// Your answer, in the history; none in the deck.
    let verdict: Given?

    /// An answer as the server keeps it: when you gave it, and when it reached the agent (`flushed`).
    struct Given: Decodable, Hashable {
        let verdict: String
        let choice: String?
        let reason: String?
        let note: String?
        let at: Date
        let flushed: Date?
    }

    var key: String { "\(server) \(batch) \(id)" }
    var isRichCompare: Bool { options?.contains(where: \.isRich) == true }
    var shortName: String {
        let base = title ?? question
        return base.count > 30 ? String(base.prefix(29)) + "…" : base
    }

    private enum CodingKeys: String, CodingKey {
        case id, batch, channel, stage, question, kind, title, hook, details, media, url, app, path, options, reasons, verdict
    }
}

/// A page of answered cards, the latest first; `next` fetches the page after it.
struct YayNayHistory: Decodable {
    let answers: [YayNayCard]
    let next: String?
}

struct YayNayDeck: Decodable {
    struct Rate: Decodable, Hashable {
        var yay: Int
        var nay: Int
    }

    let cards: [YayNayCard]
    let rates: [String: Rate]
}

/// Where a batch's answers are (GET /api/yaynay/deliveries).
struct YayNayDelivery: Decodable, Hashable {
    var server = ""
    let batch: String
    let state: String
    let pending: Int
    let due: Date?
    let error: String?
    let delivered: Date?

    private enum CodingKeys: String, CodingKey {
        case batch, state, pending, due, error, delivered
    }
}

/// Your answer to a card.
struct YayNayVerdict: Encodable, Hashable {
    var verdict: String // yay, nay, maybe, choice, unclear or reply
    var choice: String?
    var reason: String?
    var note: String?
}

extension Backend {
    /// Unanswered cards, the linked batch first, and like rates by channel.
    func yaynayDeck(batch: String?) async throws -> YayNayDeck {
        var url = baseURL.appending(path: "api/yaynay/deck")
        if let batch { url = url.appending(queryItems: [URLQueryItem(name: "batch", value: batch)]) }
        return try await get(url)
    }

    /// Answered cards, the latest first, a page at a time: `before` is the last page's `next`.
    func yaynayHistory(before: String?) async throws -> YayNayHistory {
        var url = baseURL.appending(path: "api/yaynay/history")
        if let before { url = url.appending(queryItems: [URLQueryItem(name: "before", value: before)]) }
        return try await get(url)
    }

    func answer(_ card: YayNayCard, _ verdict: YayNayVerdict) async throws {
        try await send(verdictURL(card), method: "PUT", body: verdict)
    }

    func undo(_ card: YayNayCard) async throws {
        try await send(verdictURL(card), method: "DELETE", body: [String: String]())
    }

    func yaynayDeliveries() async throws -> [YayNayDelivery] {
        struct Reply: Decodable { let deliveries: [YayNayDelivery] }
        let reply: Reply = try await get(baseURL.appending(path: "api/yaynay/deliveries"))
        return reply.deliveries
    }

    /// "Send now": the batch's answers go to the agent at once. Returns where they are after.
    func sendBatch(_ batch: String) async throws -> YayNayDelivery? {
        struct Reply: Decodable { let delivery: YayNayDelivery? }
        let reply: Reply = try await call(baseURL.appending(path: "api/yaynay/batches/\(batch)/send"), method: "POST", body: [String: String]())
        return reply.delivery
    }

    func mediaURL(_ card: YayNayCard, _ file: String) -> URL {
        baseURL.appending(path: "api/yaynay/batches/\(card.batch)/media/\(file)")
    }

    /// A video on disk, fetched once: media files are named by their content, so a cached one is never stale.
    func mediaFile(_ card: YayNayCard, _ file: String) async throws -> URL {
        let local = FileManager.default.temporaryDirectory.appending(path: "yaynay-\(card.batch)-\(file)")
        if FileManager.default.fileExists(atPath: local.path()) { return local }
        try await fetch(mediaURL(card, file)).write(to: local, options: .atomic)
        return local
    }

    private func verdictURL(_ card: YayNayCard) -> URL {
        baseURL.appending(path: "api/yaynay/batches/\(card.batch)/cards/\(card.id)/verdict")
    }
}

// MARK: The deck

private let videoReasons = ["weak hook", "off-topic", "boring", "bad visual", "too long"]
private let neutralReasons = ["wrong direction", "too busy", "layout", "copy", "broken"]
private let videoStages: Set<String> = ["pitch", "storyboard", "clip"]

private func reasonChips(for card: YayNayCard) -> [String] {
    if let custom = card.reasons, !custom.isEmpty { return custom }
    return videoStages.contains(card.stage) ? videoReasons : neutralReasons
}

/// Identifies an option being inspected full screen from a comparison card.
private struct InspectedOption: Identifiable {
    let card: YayNayCard
    let option: YayNayCard.Option
    var id: String { "\(card.key):\(option.id)" }
}

/// Identifies a reply or pick-with-note sheet.
private struct ReplyTarget: Identifiable {
    let card: YayNayCard
    let choice: YayNayCard.Option?
    var id: String { "\(card.key):\(choice?.id ?? "reply")" }
}

/// One card at a time from every server: fast decisions, visual comparisons, voice replies, and adaptive iPad layout.
struct YayNayView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.openURL) private var openExternalURL
    @State private var cards: [YayNayCard] = []
    @State private var rates: [String: YayNayDeck.Rate] = [:]
    @State private var history: [Answer] = []
    @State private var deliveries: [YayNayDelivery] = []
    /// The last answer receipt for adding a nay reason/note or undoing.
    @State private var receipt: Answer?
    @State private var loaded = false
    @State private var error: String?
    @State private var drag: CGFloat = 0
    @State private var writingNote = false
    @State private var note = ""
    @State private var replyTarget: ReplyTarget?
    @State private var inspectedOption: InspectedOption?
    @State private var inspectedWebCard: YayNayCard?
    @State private var showingHistory = false
    @State private var verdictTick = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    struct Answer: Hashable {
        let card: YayNayCard
        var verdict: YayNayVerdict
    }

    private var isRegular: Bool { sizeClass == .regular && verticalSizeClass == .regular }
    private var shortcutsActive: Bool {
        replyTarget == nil && inspectedOption == nil && inspectedWebCard == nil && !writingNote && !showingHistory
    }

    var body: some View {
        GeometryReader { geo in
            let splitCard = isRegular && geo.size.width >= 820 && geo.size.width > geo.size.height && cards.first?.media.isEmpty == false
            let stageWidth: CGFloat = isRegular && (splitCard || cards.first?.isRichCompare == true) ? 960 : 620
            // Reserve room for the question, delivery status and vote buttons in a compact deck.
            let mediaHeight = isRegular
                ? min(splitCard ? 570 : 780, geo.size.height * 0.62)
                : min(460, max(220, geo.size.height - (deliveryStatus == nil ? 390 : 424)))

            VStack(spacing: isRegular ? 16 : 10) {
                deliveryRow
                if let error, !cards.isEmpty {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(Harbor.coral)
                }
                if let card = cards.first {
                    let canSwipe = card.options == nil && card.media.count <= 1
                    CardView(
                        card: card,
                        backend: model.backend(card.server),
                        regular: isRegular,
                        split: splitCard,
                        mediaHeight: mediaHeight,
                        onPickOption: { option in
                            Task { await answer(YayNayVerdict(verdict: "choice", choice: option.id), for: card) }
                        },
                        onInspectOption: { option in
                            inspectedOption = InspectedOption(card: card, option: option)
                        },
                        onOpenWeb: {
                            inspectedWebCard = card
                        },
                        onVerdictFromZoom: { verdict in
                            Task { await answer(verdict, for: card) }
                        },
                        remaining: cards.count
                    )
                    .id(card.key)
                    .frame(maxHeight: splitCard ? 620 : nil)
                    .offset(x: canSwipe ? drag : 0)
                    .rotationEffect(.degrees(canSwipe && !reduceMotion ? Double(drag) / (isRegular ? 36 : 28) : 0))
                    .overlay(alignment: .top) { if canSwipe { stamp } }
                    .simultaneousGesture(canSwipe ? swipe(card) : nil)
                    .animation(reduceMotion ? nil : .spring(duration: 0.25), value: drag)
                    buttons(card)
                } else if !loaded {
                    ProgressView("Loading questions…")
                        .frame(maxHeight: .infinity)
                } else {
                    ContentUnavailableView {
                        if error == nil {
                            Label("All caught up", systemImage: "checkmark.circle")
                        } else {
                            Label("Couldn’t load questions", systemImage: "wifi.exclamationmark")
                        }
                    } description: {
                        Text(error ?? (history.isEmpty ? "Nothing to answer right now." : "Your answers are saved. Review them in History."))
                    } actions: {
                        Button("Check again") { Task { await load() } }
                    }
                    .frame(maxHeight: .infinity)
                }
                receiptRow
            }
            .frame(maxWidth: stageWidth, maxHeight: .infinity)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, isRegular ? 24 : 16)
            .padding(.top, 8)
            .padding(.bottom, isRegular ? 16 : 6)
        }
        .background(Harbor.canvas)
        .background { if shortcutsActive { keyboardShortcuts } }
        .navigationTitle("Yay/Nay")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $showingHistory) {
            YayNayHistoryView(rates: rates)
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarLeading) {
                Button { showingHistory = true } label: { Image(systemName: "clock.arrow.circlepath") }
                    .accessibilityLabel("History")
                    .accessibilityIdentifier("yaynayHistory")
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let ret = model.returnURL {
                    Button("Back") {
                        model.returnURL = nil
                        openExternalURL(ret)
                    }
                    .font(.caption.weight(.semibold))
                }
                if !history.isEmpty {
                    Button { Task { await undo() } } label: { Image(systemName: "arrow.uturn.backward") }
                        .accessibilityLabel("Undo")
                }
                Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                    .accessibilityLabel("Refresh")
            }
        }
        .task(id: model.yaynayBatch) { await load() }
        // Poll deliveries only while active and viewing Yay/Nay so we don't burn battery or DO requests in background.
        .task {
            var last = Date.distantPast
            while !Task.isCancelled {
                if scenePhase == .active && model.tab == .yaynay {
                    if !sendable.isEmpty || Date.now.timeIntervalSince(last) >= 30 {
                        await refreshDeliveries()
                        last = .now
                    }
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
        .onChange(of: cards.count) { _, count in
            if loaded, error == nil { model.setWaitingCards(count) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, cards.isEmpty { Task { await load() } }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: verdictTick)
        .sheet(item: $replyTarget) { target in
            ReplySheet(card: target.card, choice: target.choice) { text in
                if let choice = target.choice {
                    Task { await answer(YayNayVerdict(verdict: "choice", choice: choice.id, note: text), for: target.card) }
                } else {
                    Task { await answer(YayNayVerdict(verdict: "reply", note: text), for: target.card) }
                }
            }
        }
        .fullScreenCover(item: $inspectedOption) { item in
            OptionInspectorSheet(
                card: item.card,
                option: item.option,
                backend: model.backend(item.card.server),
                onPick: {
                    inspectedOption = nil
                    Task { await answer(YayNayVerdict(verdict: "choice", choice: item.option.id), for: item.card) }
                },
                onPickWithNote: {
                    inspectedOption = nil
                    replyTarget = ReplyTarget(card: item.card, choice: item.option)
                }
            )
        }
        .fullScreenCover(item: $inspectedWebCard) { card in
            CardWebSheet(
                card: card,
                backend: model.backend(card.server),
                onVerdict: { verdict in
                    inspectedWebCard = nil
                    Task { await answer(verdict, for: card) }
                },
                onSpeak: {
                    inspectedWebCard = nil
                    replyTarget = ReplyTarget(card: card, choice: nil)
                }
            )
        }
        .alert("Note for the agent", isPresented: $writingNote) {
            TextField("What should change?", text: $note)
            Button("Add") { if let target = receipt { Task { await refine(target, note: note) } } }
            Button("Cancel", role: .cancel) {}
        }
    }

    /// Hardware keyboard triage shortcuts (iPad with keyboard), matching the web deck's keys.
    @ViewBuilder private var keyboardShortcuts: some View {
        Group {
            Button("") { showingHistory = true }.keyboardShortcut("h", modifiers: [])
            Button("") { Task { await undo() } }.keyboardShortcut("z", modifiers: [])
            Button("") { Task { await sendNow() } }.keyboardShortcut(.return, modifiers: .command)
            if let card = cards.first {
                Button("") { replyTarget = ReplyTarget(card: card, choice: nil) }.keyboardShortcut("r", modifiers: [])
                Button("") { Task { await answer(YayNayVerdict(verdict: "unclear"), for: card) } }.keyboardShortcut("e", modifiers: [])
                Button("") { Task { await answer(YayNayVerdict(verdict: "maybe"), for: card) } }.keyboardShortcut("s", modifiers: [])
                if let options = card.options {
                    ForEach(Array(options.prefix(6).enumerated()), id: \.element.id) { idx, option in
                        Button("") {
                            Task { await answer(YayNayVerdict(verdict: "choice", choice: option.id), for: card) }
                        }
                        .keyboardShortcut(KeyEquivalent(Character("\(idx + 1)")), modifiers: [])
                    }
                } else {
                    Button("") { Task { await answer(YayNayVerdict(verdict: "yay"), for: card) } }.keyboardShortcut(.rightArrow, modifiers: [])
                    Button("") { Task { await answer(YayNayVerdict(verdict: "nay"), for: card) } }.keyboardShortcut(.leftArrow, modifiers: [])
                    Button("") { Task { await answer(YayNayVerdict(verdict: "maybe"), for: card) } }.keyboardShortcut(.downArrow, modifiers: [])
                }
            }
        }
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    // MARK: Pieces

    @ViewBuilder private var stamp: some View {
        if drag > 30 {
            Text("YAY").font(.title.weight(.heavy)).foregroundStyle(.green).padding(.top, 20).opacity(min(1, Double(drag) / 90))
        } else if drag < -30 {
            Text("NAY").font(.title.weight(.heavy)).foregroundStyle(.red).padding(.top, 20).opacity(min(1, Double(-drag) / 90))
        }
    }

    @ViewBuilder private var deliveryRow: some View {
        if let status = deliveryStatus {
            HStack(spacing: 8) {
                Image(systemName: status.icon)
                    .font(.footnote)
                    .foregroundStyle(status.tint)
                    .symbolEffect(.pulse, isActive: status.tone == .busy)
                VStack(alignment: .leading, spacing: 1) {
                    Text(status.text).font(.caption.weight(.medium)).foregroundStyle(Harbor.muted)
                    if let detail = status.detail {
                        Text(detail).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("deliveryStatus")
                if !sendable.isEmpty {
                    Button("Send now") { Task { await sendNow() } }
                        .harborAction()
                        .controlSize(.mini)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Harbor.paper, in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                if status.tone == .bad { RoundedRectangle(cornerRadius: 10).strokeBorder(.red.opacity(0.5)) }
            }
        }
    }

    private struct DeliveryStatus {
        enum Tone { case ok, busy, info, bad }
        let tone: Tone
        let text: String
        var detail: String?

        var icon: String {
            switch tone {
            case .ok: "checkmark.circle.fill"
            case .busy: "arrow.up.circle.fill"
            case .info: "tray.full"
            case .bad: "exclamationmark.triangle.fill"
            }
        }

        var tint: Color {
            switch tone {
            case .ok: .green
            case .busy: .accentColor
            case .info: .secondary
            case .bad: .red
            }
        }
    }

    private var sendable: [YayNayDelivery] { deliveries.filter { $0.state == "sending" || $0.state == "failed" } }

    private var deliveryStatus: DeliveryStatus? {
        func of(_ state: String) -> [YayNayDelivery] { deliveries.filter { $0.state == state } }
        func answers(_ list: [YayNayDelivery]) -> String {
            let n = list.reduce(0) { $0 + $1.pending }
            return n == 1 ? "1 answer" : "\(n) answers"
        }
        func inTime(_ list: [YayNayDelivery]) -> String {
            let due = list.compactMap(\.due).min()
            let seconds = Int((due ?? .now).timeIntervalSinceNow.rounded(.up))
            if seconds <= 2 { return "now" }
            return seconds < 90 ? "in \(seconds) s" : "at \((due ?? .now).formatted(date: .omitted, time: .shortened))"
        }
        let failed = of("failed"), sending = of("sending"), saved = of("saved")
        if !failed.isEmpty {
            return .init(tone: .bad, text: "Couldn't reach the agent with \(answers(failed)). Trying again \(inTime(failed)).", detail: failed.compactMap(\.error).first)
        }
        if !sending.isEmpty { return .init(tone: .busy, text: "Sending \(answers(sending)) to the agent \(inTime(sending))…") }
        if !saved.isEmpty {
            return .init(tone: .info, text: "\(answers(saved)) saved · Waiting for the agent")
        }
        if let last = deliveries.compactMap(\.delivered).max() {
            return .init(tone: .ok, text: "Delivered at \(last.formatted(date: .omitted, time: .shortened))")
        }
        return nil
    }

    private func buttons(_ card: YayNayCard) -> some View {
        VStack(spacing: 10) {
            if let options = card.options, !card.isRichCompare {
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(options) { option in
                            Button { Task { await answer(YayNayVerdict(verdict: "choice", choice: option.id), for: card) } } label: {
                                Text(option.label).fontWeight(.semibold).frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: min(230, CGFloat(options.count) * 64))
            }
            if card.options == nil {
                HStack(spacing: 10) {
                    vote("Nay", verdict: "nay", symbol: "xmark", tint: Harbor.coral, card: card)
                    vote("Maybe", verdict: "maybe", symbol: nil, tint: Harbor.muted, card: card)
                    vote("Yay", verdict: "yay", symbol: "checkmark", tint: Harbor.mint, card: card)
                }
            }
            HStack(spacing: 0) {
                if card.options != nil {
                    Button { Task { await answer(YayNayVerdict(verdict: "maybe"), for: card) } } label: {
                        Label("Skip", systemImage: "forward.end").frame(maxWidth: .infinity, minHeight: 44)
                    }
                }
                Button { replyTarget = ReplyTarget(card: card, choice: nil) } label: {
                    Label("Reply", systemImage: "waveform").frame(maxWidth: .infinity, minHeight: 44)
                }
                .accessibilityHint("Type or dictate a reply")
                Button { Task { await answer(YayNayVerdict(verdict: "unclear"), for: card) } } label: {
                    Label("Unclear", systemImage: "questionmark.bubble").frame(maxWidth: .infinity, minHeight: 44)
                }
                .accessibilityHint("Ask the agent to rephrase the question")
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Harbor.muted)
        }
        .frame(maxWidth: 620)
    }

    private func vote(_ title: String, verdict: String, symbol: String?, tint: Color, card: YayNayCard) -> some View {
        Button {
            Task { await answer(YayNayVerdict(verdict: verdict), for: card) }
        } label: {
            ViewThatFits(in: .horizontal) {
                if let symbol { Label(title, systemImage: symbol) }
                Text(title)
            }
            .font(.headline)
            .foregroundStyle(tint)
            .padding(.horizontal, 4)
            .frame(maxWidth: .infinity, minHeight: 56)
            .background(tint.opacity(0.13), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }

    /// Named receipt after Nay or Unclear so it's always clear which card the reason attaches to.
    @ViewBuilder private var receiptRow: some View {
        if let target = receipt {
            let unclear = target.verdict.verdict == "unclear"
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(unclear ? "Unclear on “\(target.card.shortName)” — what was unclear?" : "Nay on “\(target.card.shortName)” — why?")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer()
                    Button("Undo") { Task { await undo() } }
                        .font(.caption.weight(.semibold))
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(unclear ? [] : reasonChips(for: target.card), id: \.self) { reason in
                            Button(reason) { Task { await refine(target, reason: reason) } }
                        }
                        Button("+ note") {
                            note = ""
                            writingNote = true
                        }
                    }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.caption)
                }
            }
            .padding(10)
            .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func swipe(_ card: YayNayCard) -> some Gesture {
        DragGesture(minimumDistance: 24)
            .onChanged { value in
                guard card.options == nil, card.media.count <= 1, abs(value.translation.width) > abs(value.translation.height) else { return }
                drag = value.translation.width
            }
            .onEnded { value in
                guard card.options == nil, card.media.count <= 1, abs(value.translation.width) > 90, abs(value.translation.width) > abs(value.translation.height) else {
                    drag = 0
                    return
                }
                let yay = value.translation.width > 0
                drag = 0
                Task { await answer(YayNayVerdict(verdict: yay ? "yay" : "nay"), for: card) }
            }
    }

    // MARK: Actions

    private func load() async {
        let focus = model.yaynayBatch
        let backends = model.servers.compactMap { server in model.backend(server.url).map { (server.url, $0) } }
        let results = await withTaskGroup(of: (String, Result<YayNayDeck, Error>).self) { group in
            for (server, backend) in backends {
                group.addTask {
                    do {
                        let deck = try await backend.yaynayDeck(batch: focus)
                        return (server, .success(deck))
                    } catch { return (server, .failure(error)) }
                }
            }
            return await group.reduce(into: []) { $0.append($1) }
        }
        var merged: [YayNayCard] = []
        var allRates: [String: YayNayDeck.Rate] = [:]
        var failures: [String] = []
        for (server, result) in results {
            switch result {
            case let .success(deck):
                merged += deck.cards.map { var c = $0; c.server = server; return c }
                for (channel, rate) in deck.rates {
                    let before = allRates[channel] ?? .init(yay: 0, nay: 0)
                    allRates[channel] = .init(yay: before.yay + rate.yay, nay: before.nay + rate.nay)
                }
            case let .failure(error):
                failures.append(error.localizedDescription)
            }
        }
        if let focus { merged.sort { ($0.batch == focus ? 0 : 1) < ($1.batch == focus ? 0 : 1) } }
        cards = merged
        rates = allRates
        error = failures.isEmpty ? nil : failures.joined(separator: "\n")
        loaded = true
    }

    private func answer(_ verdict: YayNayVerdict, for targetCard: YayNayCard) async {
        guard let idx = cards.firstIndex(where: { $0.key == targetCard.key }) else { return }
        let card = cards.remove(at: idx)
        verdictTick += 1
        let entry = Answer(card: card, verdict: verdict)
        history.append(entry)
        receipt = verdict.verdict == "nay" || verdict.verdict == "unclear" ? entry : nil
        bump(card.channel, verdict.verdict, by: 1)
        do {
            try await model.backend(card.server)?.answer(card, verdict)
            await refreshDeliveries()
        } catch {
            self.error = "Not saved: \(error.localizedDescription)"
            history.removeAll { $0 == entry }
            if receipt == entry { receipt = nil }
            bump(card.channel, verdict.verdict, by: -1)
            cards.insert(card, at: min(idx, cards.count))
        }
    }

    private func refine(_ target: Answer, reason: String? = nil, note: String? = nil) async {
        receipt = nil
        var verdict = target.verdict
        if let reason { verdict.reason = reason }
        if let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty { verdict.note = note }
        if let i = history.firstIndex(of: target) { history[i].verdict = verdict }
        do { try await model.backend(target.card.server)?.answer(target.card, verdict) } catch { self.error = error.localizedDescription }
    }

    private func undo() async {
        guard let entry = history.popLast() else { return }
        if receipt == entry { receipt = nil }
        cards.insert(entry.card, at: 0)
        bump(entry.card.channel, entry.verdict.verdict, by: -1)
        do {
            try await model.backend(entry.card.server)?.undo(entry.card)
            await refreshDeliveries()
        } catch {
            cards.removeAll { $0.key == entry.card.key }
            history.append(entry)
            bump(entry.card.channel, entry.verdict.verdict, by: 1)
            self.error = "Undo failed: \(error.localizedDescription)"
        }
    }

    private func refreshDeliveries() async {
        let backends = model.servers.compactMap { server in model.backend(server.url).map { (server.url, $0) } }
        let results = await withTaskGroup(of: (String, [YayNayDelivery]?).self) { group in
            for (server, backend) in backends {
                group.addTask { (server, try? await backend.yaynayDeliveries()) }
            }
            return await group.reduce(into: []) { $0.append($1) }
        }
        deliveries = results.flatMap { server, list in
            list?.map { var d = $0; d.server = server; return d } ?? deliveries.filter { $0.server == server }
        }
    }

    private func sendNow() async {
        var stuck = false
        for d in sendable {
            do {
                if try await model.backend(d.server)?.sendBatch(d.batch)?.state == "failed" { stuck = true }
            } catch {
                self.error = "Not sent: \(error.localizedDescription)"
                stuck = true
            }
        }
        if !stuck { model.notice = "Sent to the agent." }
        await refreshDeliveries()
    }

    private func bump(_ channel: String, _ verdict: String, by n: Int) {
        guard verdict == "yay" || verdict == "nay" else { return }
        var rate = rates[channel] ?? .init(yay: 0, nay: 0)
        if verdict == "yay" { rate.yay += n } else { rate.nay += n }
        rates[channel] = rate
    }
}

// MARK: History

struct YayNayHistoryView: View {
    var rates: [String: YayNayDeck.Rate] = [:]
    @Environment(AppModel.self) private var model
    @State private var answers: [YayNayCard] = []
    @State private var next: [String: String] = [:]
    @State private var filter = "all"
    @State private var loaded = false
    @State private var loading = false
    @State private var error: String?

    private static let filters = [("all", "All"), ("yay", "Yay"), ("nay", "Nay"), ("maybe", "Maybe"), ("choice", "Picked"), ("reply", "Replies"), ("unclear", "Unclear")]

    private var shown: [YayNayCard] { answers.filter { filter == "all" || $0.verdict?.verdict == filter } }

    private var days: [(day: Date, cards: [YayNayCard])] {
        let calendar = Calendar.current
        var result: [(day: Date, cards: [YayNayCard])] = []
        for card in shown {
            let day = calendar.startOfDay(for: card.verdict?.at ?? .distantPast)
            if result.last?.day == day { result[result.count - 1].cards.append(card) } else { result.append((day, [card])) }
        }
        return result
    }

    var body: some View {
        List {
            if !rates.isEmpty {
                Section("Like rates") {
                    ForEach(rates.keys.sorted(), id: \.self) { channel in
                        if let rate = rates[channel] {
                            let total = rate.yay + rate.nay
                            LabeledContent(channel, value: total > 0 ? "\(100 * rate.yay / total)% yay (\(total))" : "–")
                        }
                    }
                }
            }
            Section {
                Picker("Show", selection: $filter) {
                    ForEach(Self.filters, id: \.0) { Text($0.1).tag($0.0) }
                }
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
            }
            ForEach(days, id: \.day) { group in
                Section(dayTitle(group.day)) {
                    ForEach(group.cards, id: \.key) { HistoryRow(card: $0) }
                }
            }
            if !next.isEmpty {
                Button(loading ? "Loading…" : "Show older") { Task { await load(more: true) } }
                    .disabled(loading)
                    .frame(maxWidth: .infinity)
            }
        }
        .overlay {
            if loaded, shown.isEmpty {
                ContentUnavailableView(answers.isEmpty ? "Nothing answered yet" : "None of these yet", systemImage: "clock.arrow.circlepath")
            } else if !loaded {
                ProgressView()
            }
        }
        .navigationTitle("History")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load(more: false) }
        .task { if !loaded { await load(more: false) } }
    }

    private func dayTitle(_ day: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(day) { return "Today" }
        if calendar.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }

    private func load(more: Bool) async {
        loading = true
        defer { loading = false }
        let backends: [(String, Backend, String?)] = model.servers.compactMap { server in
            guard let backend = model.backend(server.url) else { return nil }
            if more { return next[server.url].map { (server.url, backend, $0) } }
            return (server.url, backend, nil)
        }
        let results = await withTaskGroup(of: (String, Result<YayNayHistory, Error>).self) { group in
            for (server, backend, before) in backends {
                group.addTask {
                    do {
                        let page = try await backend.yaynayHistory(before: before)
                        return (server, .success(page))
                    } catch { return (server, .failure(error)) }
                }
            }
            return await group.reduce(into: []) { $0.append($1) }
        }
        var merged = more ? answers : []
        var failures: [String] = []
        if !more { next = [:] }
        for (server, result) in results {
            switch result {
            case let .success(page):
                merged += page.answers.map { var c = $0; c.server = server; return c }
                next[server] = page.next
            case let .failure(error):
                failures.append(error.localizedDescription)
            }
        }
        answers = merged.sorted { ($0.verdict?.at ?? .distantPast) > ($1.verdict?.at ?? .distantPast) }
        error = failures.isEmpty ? nil : failures.joined(separator: "\n")
        loaded = true
    }
}

private struct HistoryRow: View {
    let card: YayNayCard

    private var said: (text: String, tint: Color) {
        switch card.verdict?.verdict {
        case "yay": ("Yay", .green)
        case "nay": ("Nay", .red)
        case "maybe": (card.options == nil ? "Maybe" : "Skipped", .secondary)
        case "choice": (card.options?.first { $0.id == card.verdict?.choice }?.label ?? card.verdict?.choice ?? "Picked", .accentColor)
        case "reply": ("Reply", .accentColor)
        case "unclear": ("Unclear", .orange)
        default: (card.verdict?.verdict ?? "", .secondary)
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(said.text)
                .font(.caption.weight(.bold))
                .lineLimit(1)
                .foregroundStyle(said.tint)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(said.tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 6))
                .frame(minWidth: 56)
            VStack(alignment: .leading, spacing: 3) {
                Text(card.question).font(.subheadline.weight(.semibold))
                if let title = card.title { Text(title).font(.footnote).foregroundStyle(.secondary) }
                if let reason = card.verdict?.reason { Text(reason).font(.footnote).foregroundStyle(.secondary) }
                if let note = card.verdict?.note { Text("“\(note)”").font(.footnote) }
                Text(meta).font(.caption2).foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var meta: String {
        var parts = [card.channel, card.verdict?.at.formatted(date: .omitted, time: .shortened) ?? ""]
        parts.append(card.verdict?.flushed == nil ? "not with the agent yet" : "with the agent")
        return parts.joined(separator: " · ")
    }
}

// MARK: A card (adaptive iPad + rich comparison)

private struct CardView: View {
    let card: YayNayCard
    let backend: Backend?
    var regular = false
    var split = false
    var mediaHeight: CGFloat = 340
    let onPickOption: (YayNayCard.Option) -> Void
    let onInspectOption: (YayNayCard.Option) -> Void
    let onOpenWeb: () -> Void
    let onVerdictFromZoom: (YayNayVerdict) -> Void
    let remaining: Int
    @State private var contentHeight: CGFloat?

    var body: some View {
        Group {
            if split, !card.media.isEmpty, let backend {
                HStack(spacing: 24) {
                    media(backend)
                    ScrollView { textBody }
                        .frame(width: 350)
                }
                .padding(24)
                .paper(radius: 28)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: regular ? 22 : 16) {
                        textBody
                        if !card.media.isEmpty, let backend {
                            media(backend)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(regular ? 26 : 18)
                    .paper(radius: 26)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                }
                // Keep the response buttons next to short questions while long cards still scroll.
                .frame(maxHeight: contentHeight)
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicators(.hidden)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
    }

    private func media(_ backend: Backend) -> some View {
        MediaView(card: card, files: card.media, backend: backend, maxHeight: mediaHeight,
                  onVerdict: card.options == nil ? onVerdictFromZoom : nil)
            .frame(maxWidth: .infinity)
    }

    private var textBody: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: card.isRichCompare ? "rectangle.split.2x1" : "hand.thumbsup")
                Text(card.channel.uppercased()).tracking(1).lineLimit(1)
                if card.stage != "decision" {
                    Text("·  \(card.stage.uppercased())").lineLimit(1)
                }
                Spacer(minLength: 0)
                Text("\(remaining) left").monospacedDigit().foregroundStyle(Harbor.muted)
                    .layoutPriority(1)
            }
            .font(.caption.weight(.bold))
            .foregroundStyle(Color.accentColor)
            Text(card.question)
                .font(regular ? .largeTitle.bold() : .title.bold())
                .tracking(-0.65)
                .foregroundStyle(Harbor.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let title = card.title { Text(title).font(.headline).foregroundStyle(Harbor.ink) }
            if let hook = card.hook { Text(hook).font(.body).foregroundStyle(Harbor.muted).lineSpacing(2) }
            if card.url != nil || card.app != nil {
                Button(action: onOpenWeb) {
                    Label(
                        card.app.map { "Open \(previewTitle($0))" } ?? "Open \(card.url.flatMap(URL.init(string:))?.host() ?? "page")",
                        systemImage: "safari"
                    )
                    .frame(maxWidth: .infinity, minHeight: 40)
                }
                .harborAction()
            }
            if card.isRichCompare, let options = card.options {
                CompareOptionsGrid(
                    card: card,
                    options: options,
                    backend: backend,
                    regular: regular,
                    onInspect: onInspectOption,
                    onPick: onPickOption
                )
            }
            if let details = card.details {
                DisclosureGroup("Details") { Text(details).frame(maxWidth: .infinity, alignment: .leading) }
                    .foregroundStyle(Harbor.muted)
            }
        }
    }
}

/// Visual comparison grid inside a Yay/Nay card: inspect any option full-screen or pick a winner directly here.
private struct CompareOptionsGrid: View {
    let card: YayNayCard
    let options: [YayNayCard.Option]
    let backend: Backend?
    var regular = false
    let onInspect: (YayNayCard.Option) -> Void
    let onPick: (YayNayCard.Option) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    private var columns: [GridItem] {
        let count = typeSize.isAccessibilitySize ? 1 : (regular && options.count >= 3 ? 3 : 2)
        return Array(repeating: GridItem(.flexible(), spacing: 14, alignment: .top), count: count)
    }

    // Keep the options aligned without reserving poster-sized spaces for links or plain text.
    private var hasMedia: Bool { options.contains { $0.media?.isEmpty == false } }

    var body: some View {
        LazyVGrid(columns: columns, spacing: 20) {
            ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
                let letter = String("ABCDEF".dropFirst(index).prefix(1))
                VStack(alignment: .leading, spacing: 9) {
                    Button { onInspect(option) } label: {
                        Group {
                            if hasMedia {
                                Color.clear.aspectRatio(3 / 4, contentMode: .fit)
                            } else {
                                Color.clear.frame(height: 110)
                            }
                        }
                        .overlay { OptionThumbnail(card: card, option: option, backend: backend) }
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(alignment: .bottomTrailing) {
                            Image(systemName: "arrow.up.left.and.arrow.down.right")
                                .font(.caption2.weight(.bold))
                                .padding(6)
                                .background(.black.opacity(0.5), in: Circle())
                                .foregroundStyle(.white)
                                .padding(6)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Inspect \(option.label)")
                    .accessibilityIdentifier("inspectOption-\(option.id)")
                    Text(option.label).font(.headline).foregroundStyle(Harbor.ink)
                    if let desc = option.description {
                        Text(desc).font(.subheadline).foregroundStyle(Harbor.muted)
                    }
                    Button { onPick(option) } label: {
                        Text("Pick \(letter)")
                            .font(.subheadline.weight(.bold))
                            .frame(maxWidth: .infinity, minHeight: 34)
                    }
                    .harborAction()
                    .buttonBorderShape(.capsule)
                    .accessibilityLabel("Pick \(letter), \(option.label)")
                    .accessibilityIdentifier("pickOption-\(option.id)")
                }
            }
        }
        .padding(.top, 8)
    }
}

private struct OptionThumbnail: View {
    let card: YayNayCard
    let option: YayNayCard.Option
    let backend: Backend?
    @State private var image: UIImage?
    @State private var failed = false

    private var video: Bool {
        guard let file = option.media?.first else { return false }
        return file.hasSuffix(".mp4") || file.hasSuffix(".mov")
    }

    var body: some View {
        ZStack {
            Harbor.canvas
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else if video {
                Image(systemName: "play.circle.fill").font(.largeTitle).foregroundStyle(Harbor.ink)
            } else if failed {
                Label("Image unavailable", systemImage: "photo.badge.exclamationmark")
                    .font(.footnote).foregroundStyle(Harbor.muted).padding()
            } else if option.media?.isEmpty == false {
                ProgressView()
            } else {
                VStack(spacing: 6) {
                    if let app = option.app {
                        ProjectMark(name: app, size: 36)
                    } else {
                        Image(systemName: option.url != nil ? "globe" : "text.alignleft")
                            .font(.title2)
                            .foregroundStyle(Harbor.ink)
                    }
                    Text(option.url != nil || option.app != nil ? "Open preview" : "View details")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Harbor.muted)
                        .lineLimit(1)
                }
                .padding(8)
            }
        }
        .task(id: option.media?.first) {
            guard image == nil, let file = option.media?.first, !video, let backend else { return }
            failed = false
            image = (try? await backend.fetch(backend.mediaURL(card, file))).flatMap(UIImage.init(data:))
            failed = image == nil && !Task.isCancelled
        }
    }
}

// MARK: Full-screen Option & Web Inspectors

private struct OptionInspectorSheet: View {
    let card: YayNayCard
    let option: YayNayCard.Option
    let backend: Backend?
    let onPick: () -> Void
    let onPickWithNote: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var images: [String: UIImage] = [:]
    @State private var page = ""
    @State private var failed: Set<String> = []
    @StateObject private var web = WebController()

    var body: some View {
        NavigationStack {
            Group {
                if option.url != nil || option.app != nil {
                    WebView(controller: web)
                        .ignoresSafeArea(edges: .bottom)
                        .overlay {
                            if let loadError = web.loadError {
                                ContentUnavailableView("Couldn't load preview", systemImage: "wifi.exclamationmark", description: Text(loadError))
                                    .background(Color(.systemBackground))
                            }
                        }
                        .task { await loadWeb() }
                } else if let media = option.media, !media.isEmpty {
                    TabView(selection: $page) {
                        ForEach(media, id: \.self) { file in
                            Group {
                                if let backend, file.hasSuffix(".mp4") || file.hasSuffix(".mov") {
                                    VideoView(card: card, file: file, backend: backend)
                                } else if let image = images[file] {
                                    ZoomableImage(image: image)
                                } else if failed.contains(file) {
                                    Text("Image unavailable").foregroundStyle(.white)
                                } else {
                                    ProgressView().tint(.white)
                                }
                            }
                            .tag(file)
                            .ignoresSafeArea()
                        }
                    }
                    .tabViewStyle(.page(indexDisplayMode: media.count > 1 ? .always : .never))
                    .background(.black)
                    .task {
                        page = media.first ?? ""
                        guard let backend else { return }
                        for file in media where images[file] == nil {
                            if file.hasSuffix(".mp4") || file.hasSuffix(".mov") { continue }
                            if let data = try? await backend.fetch(backend.mediaURL(card, file)), let img = UIImage(data: data) {
                                images[file] = img
                            } else if !Task.isCancelled {
                                failed.insert(file)
                            }
                        }
                    }
                } else {
                    ContentUnavailableView(option.label, systemImage: "doc.text", description: Text(option.description ?? ""))
                }
            }
            .navigationTitle(option.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarColorScheme(option.media?.isEmpty == false ? .dark : nil, for: .navigationBar)
            .toolbarBackground(option.media?.isEmpty == false ? Color.black : Color.clear, for: .navigationBar)
            .toolbarBackground(option.media?.isEmpty == false ? .visible : .automatic, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
            .safeAreaInset(edge: .bottom) {
                ViewThatFits(in: .horizontal) {
                    HStack { actions }
                    VStack { actions }
                }
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal)
                .padding(.vertical, 10)
                .frame(maxWidth: 620)
                .frame(maxWidth: .infinity)
                .background(Harbor.canvas)
            }
        }
    }

    @ViewBuilder private var actions: some View {
        Button(action: onPickWithNote) {
            Label("Pick with note", systemImage: "waveform")
                .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.bordered)
        Button(action: onPick) {
            Text("Pick \(option.label)").frame(maxWidth: .infinity, minHeight: 34)
        }
        .harborAction()
    }

    private func loadWeb() async {
        if let app = option.app, let backend, let ticket = try? await backend.previewTicket(app), var comps = URLComponents(string: ticket) {
            var items = comps.queryItems ?? []
            items.append(URLQueryItem(name: "to", value: option.path ?? "/"))
            comps.queryItems = items
            if let url = comps.url {
                web.load(url, force: true)
                return
            }
        }
        if let raw = option.url, let url = URL(string: raw) {
            web.load(url, force: true)
        }
    }
}

private struct CardWebSheet: View {
    let card: YayNayCard
    let backend: Backend?
    let onVerdict: (YayNayVerdict) -> Void
    let onSpeak: () -> Void
    @Environment(\.dismiss) private var dismiss
    @StateObject private var web = WebController()

    var body: some View {
        NavigationStack {
            WebView(controller: web)
                .ignoresSafeArea(edges: .bottom)
                .overlay {
                    if let loadError = web.loadError {
                        ContentUnavailableView("Couldn't load preview", systemImage: "wifi.exclamationmark", description: Text(loadError))
                            .background(Color(.systemBackground))
                    }
                }
                .task { await loadWeb() }
                .navigationTitle(card.title ?? card.question)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                    }
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button { onVerdict(YayNayVerdict(verdict: "nay")) } label: { Label("Nay", systemImage: "xmark") }
                            .tint(Harbor.coral)
                            .buttonStyle(.bordered)
                        Spacer()
                        Button(action: onSpeak) { Label("Speak", systemImage: "mic.fill") }
                            .buttonStyle(.bordered)
                        Spacer()
                        Button { onVerdict(YayNayVerdict(verdict: "yay")) } label: { Label("Yay", systemImage: "checkmark") }
                            .tint(Harbor.mint)
                            .harborAction()
                    }
                }
        }
    }

    private func loadWeb() async {
        if let app = card.app, let backend, let ticket = try? await backend.previewTicket(app), var comps = URLComponents(string: ticket) {
            var items = comps.queryItems ?? []
            items.append(URLQueryItem(name: "to", value: card.path ?? "/"))
            comps.queryItems = items
            if let url = comps.url {
                web.load(url, force: true)
                return
            }
        }
        if let raw = card.url, let url = URL(string: raw) {
            web.load(url, force: true)
        }
    }
}

// MARK: Media & Image Viewer

private struct MediaView: View {
    let card: YayNayCard
    let files: [String]
    let backend: Backend
    let maxHeight: CGFloat
    var onVerdict: ((YayNayVerdict) -> Void)?
    @State private var images: [String: UIImage] = [:]
    @State private var failed: Set<String> = []
    @State private var page: String
    @State private var zoomed = false

    init(card: YayNayCard, files: [String], backend: Backend, maxHeight: CGFloat, onVerdict: ((YayNayVerdict) -> Void)? = nil) {
        self.card = card
        self.files = files
        self.backend = backend
        self.maxHeight = maxHeight
        self.onVerdict = onVerdict
        _page = State(initialValue: files.first ?? "")
    }

    var body: some View {
        if let file = files.first, file.hasSuffix(".mp4") || file.hasSuffix(".mov") {
            VideoView(card: card, file: file, backend: backend)
                .frame(height: maxHeight)
                .clipShape(RoundedRectangle(cornerRadius: 16))
        } else {
            Group {
                if files.count == 1 {
                    // Single images size to their contents. A page controller would also intercept the vote swipe.
                    photo(page)
                } else {
                    TabView(selection: $page) {
                        ForEach(files, id: \.self) { file in photo(file).tag(file) }
                    }
                    .tabViewStyle(.page(indexDisplayMode: .always))
                    .frame(height: maxHeight)
                    .background(Harbor.canvas, in: RoundedRectangle(cornerRadius: 16))
                }
            }
            .task { await load() }
            .fullScreenCover(isPresented: $zoomed) {
                ImageViewer(files: files, images: $images, page: $page, onVerdict: onVerdict).task { await load() }
            }
        }
    }

    @ViewBuilder private func photo(_ file: String) -> some View {
        if let image = images[file] {
            Button { zoomed = true } label: {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(alignment: .bottomTrailing) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.caption.weight(.semibold))
                            .padding(6)
                            .background(.black.opacity(0.5), in: Circle())
                            .foregroundStyle(.white)
                            .padding(files.count > 1 ? 24 : 8)
                    }
                    // Anchor the zoom affordance to the image even when a tall photo is height-limited.
                    .frame(maxWidth: maxHeight * image.size.width / max(image.size.height, 1), maxHeight: maxHeight)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Zoom in")
            .accessibilityIdentifier("zoomImage")
        } else if failed.contains(file) {
            Button("Retry image", systemImage: "arrow.clockwise") {
                failed.remove(file)
                Task { await load() }
            }
            .frame(height: 130)
        } else {
            ProgressView().frame(height: 130)
        }
    }

    private func load() async {
        for file in files where images[file] == nil {
            if let data = try? await backend.fetch(backend.mediaURL(card, file)), let image = UIImage(data: data) {
                images[file] = image
                failed.remove(file)
            } else if !Task.isCancelled {
                failed.insert(file)
            }
        }
    }
}

private struct ImageViewer: View {
    let files: [String]
    @Binding var images: [String: UIImage]
    @Binding var page: String
    var onVerdict: ((YayNayVerdict) -> Void)?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        TabView(selection: $page) {
            ForEach(files, id: \.self) { file in
                Group {
                    if let image = images[file] {
                        ZoomableImage(image: image)
                    } else {
                        ProgressView().tint(.white)
                    }
                }
                .tag(file)
                .ignoresSafeArea()
            }
        }
        .tabViewStyle(.page(indexDisplayMode: files.count > 1 ? .always : .never))
        .background(.black)
        .statusBarHidden()
        .ignoresSafeArea()
        .overlay(alignment: .topTrailing) {
            Button { dismiss() } label: {
                Image(systemName: "xmark")
                    .font(.body.weight(.semibold))
                    .frame(width: 36, height: 36)
                    .background(.black.opacity(0.5), in: Circle())
                    .foregroundStyle(.white)
            }
            .padding()
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel("Close")
            .accessibilityIdentifier("closeImage")
        }
        .overlay(alignment: .bottom) {
            if let onVerdict {
                HStack(spacing: 14) {
                    Button {
                        dismiss()
                        onVerdict(YayNayVerdict(verdict: "nay"))
                    } label: {
                        Label("Nay", systemImage: "xmark")
                            .fontWeight(.bold)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                    }
                    .harborAction()
                    .tint(Harbor.coral)
                    Button {
                        dismiss()
                        onVerdict(YayNayVerdict(verdict: "yay"))
                    } label: {
                        Label("Yay", systemImage: "checkmark")
                            .fontWeight(.bold)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                    }
                    .harborAction()
                    .tint(Harbor.mint)
                }
                .padding(.bottom, 32)
            }
        }
        .statusBarHidden()
    }
}

struct ZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context _: Context) -> ZoomView {
        let view = ZoomView()
        view.image = image
        return view
    }

    func updateUIView(_ view: ZoomView, context _: Context) {
        if view.image !== image { view.image = image }
    }

    final class ZoomView: UIScrollView, UIScrollViewDelegate {
        private let imageView = UIImageView()
        private var fitted = CGSize.zero

        var image: UIImage? {
            get { imageView.image }
            set {
                imageView.image = newValue
                fitted = .zero
                setNeedsLayout()
            }
        }

        override init(frame: CGRect) {
            super.init(frame: frame)
            delegate = self
            showsHorizontalScrollIndicator = false
            showsVerticalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            decelerationRate = .fast
            backgroundColor = .black
            addSubview(imageView)
            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
            doubleTap.numberOfTapsRequired = 2
            addGestureRecognizer(doubleTap)
            isAccessibilityElement = true
            accessibilityLabel = "Image"
            accessibilityIdentifier = "zoomedImage"
        }

        @available(*, unavailable)
        required init?(coder _: NSCoder) { fatalError("not used") }

        override func layoutSubviews() {
            super.layoutSubviews()
            let size = fittedSize()
            if size != fitted {
                fitted = size
                zoomScale = 1
                imageView.frame = CGRect(origin: .zero, size: size)
                contentSize = size
                let pixels = (image?.size.width ?? 0) * (image?.scale ?? 1)
                maximumZoomScale = max(4, pixels / max(size.width * traitCollection.displayScale, 1))
            }
            center()
        }

        func viewForZooming(in _: UIScrollView) -> UIView? { imageView }
        func scrollViewDidZoom(_: UIScrollView) { center() }

        private func fittedSize() -> CGSize {
            guard let size = image?.size, size.width > 0, size.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
            let scale = min(bounds.width / size.width, bounds.height / size.height)
            return CGSize(width: size.width * scale, height: size.height * scale)
        }

        private func center() {
            let x = max(0, (bounds.width - contentSize.width) / 2)
            let y = max(0, (bounds.height - contentSize.height) / 2)
            let inset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
            if contentInset != inset { contentInset = inset }
        }

        override var accessibilityValue: String? {
            get { "\(Int((zoomScale * 100).rounded()))%" }
            set {}
        }

        @objc private func doubleTapped(_ tap: UITapGestureRecognizer) {
            if zoomScale > minimumZoomScale {
                setZoomScale(minimumZoomScale, animated: true)
                return
            }
            let point = tap.location(in: imageView)
            let scale = min(3, maximumZoomScale)
            let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
            zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }
}

private struct VideoView: View {
    let card: YayNayCard
    let file: String
    let backend: Backend
    @State private var player: AVPlayer?
    @State private var ticks: Any?
    @State private var length = 0.0
    @State private var elapsed = 0.0
    @State private var playing = false
    @State private var failure: String?

    var body: some View {
        Group {
            if let failure {
                Label("Couldn't play the video: \(failure)", systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.white)
                    .padding()
            } else if let player {
                Button { toggle(player) } label: {
                    ZStack {
                        PlayerLayer(player: player)
                        if !playing {
                            Image(systemName: "play.circle.fill")
                                .font(.system(size: 56))
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(.black, .white.opacity(0.9))
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(playing ? "Pause" : "Play")
                .overlay(alignment: .topLeading) {
                    Text(playing || elapsed > 0 ? "\(clock(elapsed)) / \(clock(length))" : clock(length))
                        .font(.caption.monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.black.opacity(0.6), in: Capsule())
                        .foregroundStyle(.white)
                        .padding(8)
                        .accessibilityIdentifier("videoTime")
                }
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: file) {
            do {
                let asset = AVURLAsset(url: try await backend.mediaFile(card, file))
                let (playable, duration) = try await asset.load(.isPlayable, .duration)
                guard playable else { throw URLError(.cannotDecodeContentData) }
                length = duration.seconds
                let player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
                player.actionAtItemEnd = .pause
                ticks = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 4), queue: .main) { time in
                    elapsed = time.seconds
                    if playing, player.rate == 0 {
                        playing = false
                        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                    }
                }
                self.player = player
            } catch {
                await Trace.shared.add("video \(file): \(error)")
                failure = error.localizedDescription
            }
        }
        .onDisappear {
            player?.pause()
            if playing {
                playing = false
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
            if let ticks { player?.removeTimeObserver(ticks) }
            ticks = nil
        }
    }

    private func toggle(_ player: AVPlayer) {
        if playing {
            player.pause()
            playing = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            return
        }
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .moviePlayback)
        try? session.setActive(true)
        if elapsed >= length - 0.1 { player.seek(to: .zero) }
        player.play()
        playing = true
    }

    private func clock(_ seconds: Double) -> String {
        let s = seconds.isFinite ? Int(seconds.rounded(.down)) : 0
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

private struct PlayerLayer: UIViewRepresentable {
    let player: AVPlayer

    final class PlayerView: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    func makeUIView(context _: Context) -> PlayerView {
        let view = PlayerView()
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: PlayerView, context _: Context) {
        view.playerLayer.player = player
    }
}

// MARK: Replying / Pick + Speak

private struct ReplySheet: View {
    let card: YayNayCard
    let choice: YayNayCard.Option?
    let send: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var dictation = Dictation()
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let choice {
                        Label("Picking \(choice.label)", systemImage: "checkmark.circle.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.tint)
                    }
                    Text(card.question).font(.title2.bold()).foregroundStyle(Harbor.ink)
                    TextField("Type a reply or dictate below", text: $text, axis: .vertical)
                        .focused($focused)
                        .lineLimit(4...10)
                        .padding(14)
                        .paper(radius: 16)
                    Button {
                        if dictation.recording { dictation.stop() } else { focused = false; Task { await dictation.start(after: text) } }
                    } label: {
                        Label(dictation.recording ? "Stop" : "Dictate", systemImage: dictation.recording ? "stop.circle.fill" : "mic.fill")
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .harborAction()
                    .tint(dictation.recording ? Harbor.coral : .accentColor)
                    Text(dictation.error ?? "Check the transcript before sending.")
                        .font(.footnote)
                        .foregroundStyle(dictation.error == nil ? Color.secondary : Color.red)
                }
                .padding()
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Harbor.canvas)
            .onChange(of: dictation.transcript) { _, transcript in text = transcript }
            .navigationTitle(choice == nil ? "Reply" : "Pick & note")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dictation.stop()
                        dismiss()
                    }
                    .keyboardShortcut(.cancelAction)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") {
                        dictation.stop()
                        send(trimmed)
                        dismiss()
                    }
                    .disabled(trimmed.isEmpty)
                    .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onDisappear { dictation.stop() }
    }
}
