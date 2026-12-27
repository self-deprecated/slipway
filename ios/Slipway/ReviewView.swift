#if !targetEnvironment(simulator)
import ARKit
#endif
import Combine
import QuickLook
import SwiftUI
import WebKit

/// An app in a web view, where you tap what should change and send a note or save a draft.
struct ReviewView: View {
    let route: Route
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @StateObject private var web = WebController()
    @State private var notes: [Note] = []
    @State private var pick: Pick?
    @State private var showingNotes = false
    @State private var showingReleases = false
    @State private var error: String?
    @State private var loadingAR = false
    /// The release that was actually loaded when this view opened, so notes always tag the viewed revision.
    @State private var loadedReleaseId: String?
    @State private var lastTargetURL: URL?

    private var entry: InboxEntry? { model.entry(route.server, route.app) }
    private var safariURL: URL? { web.webView.url ?? lastTargetURL ?? entry.flatMap { URL(string: $0.url) } }
    private var isRegular: Bool { sizeClass == .regular && verticalSizeClass == .regular }
    private var openNotesCount: Int { notes.filter { $0.done == nil }.count }

    var body: some View {
        GeometryReader { bounds in
            VStack(spacing: 0) {
                if let scene = web.liveAR {
                    LiveARPanel(scene: scene) { web.stopAR() }
                        .frame(height: bounds.size.height * 0.62)
                }
                if web.markup { markupGuide }
                webContent
            }
        }
            .onDisappear { web.stopAR() }
            .overlay {
                if let loadError = web.loadError {
                    ContentUnavailableView {
                        Label("Couldn't load page", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(loadError)
                    } actions: {
                        Button("Try again") { Task { await reloadPage() } }
                            .harborAction()
                    }
                    .background(Color(.systemBackground))
                }
            }
            .navigationTitle(previewTitle(route.app))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isRegular {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button { web.webView.goBack() } label: { Image(systemName: "chevron.left") }
                            .disabled(!web.canGoBack)
                            .accessibilityLabel("Back")
                            .keyboardShortcut("[", modifiers: .command)
                        Button { web.webView.goForward() } label: { Image(systemName: "chevron.right") }
                            .disabled(!web.canGoForward)
                            .accessibilityLabel("Forward")
                            .keyboardShortcut("]", modifiers: .command)
                        Button { web.webView.reload() } label: { Image(systemName: "arrow.clockwise") }
                            .accessibilityLabel("Reload")
                            .keyboardShortcut("r", modifiers: .command)
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        markupButton
                            .keyboardShortcut("m", modifiers: .command)
                        notesButton
                            .keyboardShortcut("i", modifiers: [.command, .option])
                        Button { showingReleases = true } label: { Image(systemName: "clock.arrow.circlepath") }
                            .accessibilityLabel("Releases")
                            .keyboardShortcut("l", modifiers: .command)
                            .popover(isPresented: Binding(get: { isRegular && showingReleases }, set: { if isRegular { showingReleases = $0 } })) {
                                ReleasesView(server: route.server, app: route.app)
                            }
                        if let safariURL {
                            Button { openURL(safariURL) } label: { Image(systemName: "safari") }
                                .accessibilityLabel("Open in Safari")
                        }
                    }
                } else {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if let safariURL {
                            Button { openURL(safariURL) } label: { Image(systemName: "safari") }
                                .accessibilityLabel("Open in Safari")
                        }
                        Button { showingReleases = true } label: { Image(systemName: "clock.arrow.circlepath") }
                            .accessibilityLabel("Releases")
                    }
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button { web.webView.goBack() } label: { Image(systemName: "chevron.left") }
                            .disabled(!web.canGoBack)
                            .accessibilityLabel("Back")
                        Button { web.webView.goForward() } label: { Image(systemName: "chevron.right") }
                            .disabled(!web.canGoForward)
                            .accessibilityLabel("Forward")
                        Button { web.webView.reload() } label: { Image(systemName: "arrow.clockwise") }
                            .accessibilityLabel("Reload")
                        Spacer()
                        markupButton
                        notesButton
                    }
                }
            }
            .task(id: route) { await open() }
            .sheet(item: $pick, onDismiss: { Task { await web.clearHighlight() } }) { pick in
                PickSheet(pick: pick, otherDrafts: route.server == model.cloudURL ? 0 : notes.filter(\.isDraft).count, widen: widen, save: save)
            }
            .sheet(isPresented: Binding(get: { !isRegular && showingNotes }, set: { if !isRegular { showingNotes = $0 } })) {
                NotesView(server: route.server, app: route.app, notes: $notes, onClose: { showingNotes = false })
            }
            .sheet(isPresented: Binding(get: { !isRegular && showingReleases }, set: { if !isRegular { showingReleases = $0 } })) {
                ReleasesView(server: route.server, app: route.app)
            }
            .onChange(of: notes) { _, notes in model.noteCounts(route.server, route.app, notes) }
            .onChange(of: model.isMember) { _, member in if !member && web.markup { web.setMarkup(false) } }
            .sensoryFeedback(.selection, trigger: pick?.id)
    }

    @ViewBuilder private var webContent: some View {
        if isRegular {
            WebView(controller: web)
                .ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .top) { banner }
                .inspector(isPresented: $showingNotes) {
                    NotesView(server: route.server, app: route.app, notes: $notes, onClose: { showingNotes = false })
                        .inspectorColumnWidth(min: 300, ideal: 340, max: 420)
                }
        } else {
            WebView(controller: web)
                .ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .top) { banner }
        }
    }

    private var notesButton: some View {
        Button { showingNotes.toggle() } label: {
            HStack(spacing: 4) {
                Image(systemName: isRegular && showingNotes ? "sidebar.right" : "note.text")
                if openNotesCount > 0 { Text("\(openNotesCount)").font(.footnote.weight(.semibold)) }
            }
        }
        .accessibilityLabel("Notes")
    }

    /// Filled with the accent colour while Markup is on, so it's clear the page won't react to taps.
    @ViewBuilder private var markupButton: some View {
        let button = Button {
            // Marking up is the membership's (docs/adr/0001-free-server-paid-app.md); looking isn't.
            if web.markup || model.isMember { web.setMarkup(!web.markup) } else { model.showingPaywall = true }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "pencil.tip.crop.circle")
                if !isRegular && verticalSizeClass != .compact {
                    Text("Markup").font(.subheadline.weight(.semibold))
                }
            }
            .foregroundStyle(web.markup ? Color.white : Color.primary)
        }
        .accessibilityIdentifier("markup")
        .accessibilityLabel("Markup")
        .accessibilityValue(web.markup ? "On" : "Off")
        if web.markup { button.buttonStyle(.borderedProminent).tint(Harbor.toolbarFill) } else { button }
    }

    /// Keep the page's first row tappable, even under the guide.
    private var markupGuide: some View {
        HStack(spacing: 10) {
            Image(systemName: "scope").foregroundStyle(.tint).accessibilityHidden(true)
            Text("Tap what should change").foregroundStyle(Harbor.ink)
            Spacer(minLength: 0)
            Button("Whole page") { Task { await pickPage() } }
                .fontWeight(.semibold)
                .frame(minHeight: 44)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 16)
        .padding(.vertical, 3)
        .background(Harbor.canvas)
        .overlay(alignment: .bottom) { Divider() }
    }

    @ViewBuilder private var banner: some View {
        if let error {
            Text(error)
                .font(.footnote)
                .padding(10)
                .background(.red.opacity(0.9), in: RoundedRectangle(cornerRadius: 10))
                .foregroundStyle(.white)
                .padding()
        } else if loadingAR {
            HStack(spacing: 8) {
                ProgressView()
                Text("Opening AR Quick Look…").font(.subheadline.weight(.medium))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: Capsule())
            .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
            .padding(.top, 8)
        } else if let liveId = entry?.release.id, let loadedReleaseId, liveId != loadedReleaseId {
            HStack(spacing: 12) {
                Text("New release deployed").font(.subheadline.weight(.medium))
                Button("Reload") {
                    self.loadedReleaseId = liveId
                    web.webView.reload()
                    Task {
                        await model.markSeen(route.server, route.app)
                        await loadNotes()
                    }
                }
                .font(.subheadline.weight(.semibold))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(.regularMaterial, in: Capsule())
            .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
            .padding(.top, 8)
        }
    }

    private func open() async {
        if entry == nil { await model.refresh() } // opened from a notification before the inbox loaded
        guard let entry = entry else {
            error = "No app named \(route.app)."
            return
        }
        loadedReleaseId = entry.release.id
        var page = route.path ?? "/"
        if !page.hasPrefix("/") { page = "/" + page }
        let targetURL = await authenticatedURL(for: entry, page: page)
        lastTargetURL = targetURL
        if let targetURL { web.load(targetURL) }
        web.onPick = { picked in Task { await self.picked(picked) } }
        web.onQuickLook = { url in Task { await self.openQuickLook(url) } }
        await model.markSeen(route.server, route.app)
        await loadNotes()
    }

    private func openQuickLook(_ url: URL) async {
        loadingAR = true
        error = nil
        defer { loadingAR = false }
        do {
            var req = URLRequest(url: url)
            let cookies = await web.webView.configuration.websiteDataStore.httpCookieStore.allCookies()
            let matching = cookies.filter { cookie in
                guard let host = url.host?.lowercased() else { return false }
                let domain = cookie.domain.lowercased()
                return domain == host || (domain.hasPrefix(".") && host.hasSuffix(domain))
            }
            if !matching.isEmpty {
                for (k, v) in HTTPCookie.requestHeaderFields(with: matching) {
                    req.setValue(v, forHTTPHeaderField: k)
                }
            }
            let (data, response) = try await URLSession.shared.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200 ..< 300).contains(status), !data.isEmpty else {
                error = "Couldn't download 3D model (HTTP \(status))."
                return
            }
            let ext = url.pathExtension.isEmpty ? "usdz" : url.pathExtension
            let rawName = url.deletingPathExtension().lastPathComponent
            let safeName = rawName.isEmpty ? "model" : rawName.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
            let dest = FileManager.default.temporaryDirectory.appendingPathComponent("\(safeName)-\(UUID().uuidString.prefix(8)).\(ext)")
            try data.write(to: dest, options: .atomic)
            let allowsScaling = !(url.fragment ?? "").contains("allowsContentScaling=0")
            QuickLookPresenter.shared.present(
                QuickLookModel(fileURL: dest, allowsContentScaling: allowsScaling, canonicalURL: web.webView.url ?? url)
            )
        } catch {
            self.error = "Couldn't open AR model: \(error.localizedDescription)"
        }
    }

    private func reloadPage() async {
        web.loadError = nil
        if let entry {
            var page = route.path ?? "/"
            if !page.hasPrefix("/") { page = "/" + page }
            if let targetURL = await authenticatedURL(for: entry, page: page) {
                lastTargetURL = targetURL
                web.load(targetURL, force: true)
                return
            }
        }
        if let lastTargetURL { web.load(lastTargetURL, force: true) } else { web.webView.reload() }
    }

    /// For Slipway Cloud previews, exchanges a bearer token for a single-use preview ticket so the WebView receives a
    /// host-only cookie on `*.slipway.link`. Self-hosted Tailscale servers authenticate directly by tailnet identity.
    private func authenticatedURL(for entry: InboxEntry, page: String) async -> URL? {
        if route.server == model.cloudURL,
           let backend = model.backend(route.server),
           let ticketBase = try? await backend.previewTicket(route.app),
           var comps = URLComponents(string: ticketBase)
        {
            var items = comps.queryItems ?? []
            items.append(URLQueryItem(name: "to", value: page))
            comps.queryItems = items
            if let url = comps.url { return url }
        }
        return URL(string: entry.url + page)
    }

    private func loadNotes() async {
        guard let backend = model.backend(route.server) else { return }
        do {
            notes = try await backend.notes(route.app, state: "all")
        } catch {
            self.error = error.localizedDescription
        }
    }

    // MARK: Picking

    private func picked(_ picked: Picked) async {
        let image = await web.snapshot()
        pick = Pick(target: picked.target, path: picked.path, image: image)
    }

    private func pickPage() async {
        await web.clearHighlight()
        let image = await web.snapshot()
        pick = Pick(target: nil, path: web.currentPath, image: image)
    }

    /// The tapped element's parent instead, for when the tap landed on something too small.
    private func widen() async -> Pick? {
        guard let picked = await web.widen() else { return nil }
        return Pick(target: picked.target, path: picked.path, image: await web.snapshot())
    }

    private func save(_ text: String, _ pick: Pick, _ sendImmediately: Bool) async throws {
        guard model.isMember else { throw BackendError(message: "Notes need a Self Deprecated membership.") }
        guard let backend = model.backend(route.server) else { throw BackendError(message: "You're signed out.") }
        let note = try await backend.addNote(route.app, Backend.NewNote(
            release: loadedReleaseId ?? entry?.release.id,
            path: pick.path,
            text: text,
            target: pick.target,
            image: pick.jpeg?.base64EncodedString(),
            send: sendImmediately ? true : nil
        ))
        // Self-hosted servers ignore `send: true` on POST; trigger /feedback/send so one-tap send works everywhere.
        if sendImmediately, note.sent == nil {
            notes.insert(note, at: 0)
            do {
                _ = try await backend.send(route.app)
                await loadNotes()
            } catch {
                model.notice = "Saved as a draft. Open Notes to try sending again."
            }
            return
        }
        notes.insert(note, at: 0)
    }
}

/// What a tap picked: the element (nil for the whole page), the page, and what the screen looked like.
struct Pick: Identifiable {
    let id = UUID()
    let target: Target?
    let path: String
    let image: UIImage?
    let jpeg: Data?

    init(target: Target?, path: String, image: UIImage?) {
        self.target = target
        self.path = path
        self.image = image
        jpeg = image.flatMap(Pick.jpeg)
    }

    /// At most 1800 pixels wide, as a JPEG: sharp enough for wide iPad web apps while staying well under the server's 4 MB cap.
    static func jpeg(_ image: UIImage) -> Data? {
        let width = image.size.width * image.scale
        let height = image.size.height * image.scale
        let factor = min(1, 1800 / max(width, 1))
        let size = CGSize(width: (width * factor).rounded(), height: (height * factor).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let scaled = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        return scaled.jpegData(compressionQuality: 0.72)
    }
}

/// The note on a pick: the screen with the element outlined, and what should change (typed or spoken).
private struct PickSheet: View {
    @State private var current: Pick
    @State private var text = ""
    @State private var saving = false
    @State private var error: String?
    @State private var dictation = Dictation()
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    let otherDrafts: Int
    let widen: () async -> Pick?
    let save: (String, Pick, Bool) async throws -> Void

    init(pick: Pick, otherDrafts: Int, widen: @escaping () async -> Pick?, save: @escaping (String, Pick, Bool) async throws -> Void) {
        _current = State(initialValue: pick)
        self.otherDrafts = otherDrafts
        self.widen = widen
        self.save = save
    }

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var compactHeight: CGFloat {
        guard let target = current.target, target.rect.width > target.viewport.width * 0.55,
              target.rect.width > target.rect.height * 4, typeSize <= .large else { return 472 }
        return 375
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    selection
                    VStack(alignment: .leading, spacing: 10) {
                        TextField("What should change?", text: $text, axis: .vertical)
                            .lineLimit(2...8)
                            .focused($focused)
                            .accessibilityLabel("What should change?")
                            .accessibilityIdentifier("noteText")
                        Divider()
                        ViewThatFits(in: .horizontal) {
                            HStack { voiceButton; Spacer(); sendButton }
                            VStack(alignment: .leading) { voiceButton; sendButton }
                        }
                    }
                    .padding(16)
                    .paper()
                    if let micError = dictation.error {
                        Text(micError).font(.footnote).foregroundStyle(Harbor.coral)
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(Harbor.coral) }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 8)
            }
            .background(Harbor.canvas)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: dictation.transcript) { _, transcript in text = transcript }
            .onDisappear { dictation.stop() }
            .navigationTitle("Note")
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
                    Button("Save draft") { Task { await submit(sendNow: false) } }
                        .disabled(saving || trimmed.isEmpty)
                        .keyboardShortcut(.return, modifiers: .command)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { focused = false }
                }
            }
        }
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(compactHeight), .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(saving || !trimmed.isEmpty || dictation.recording)
    }

    private var selection: some View {
        VStack(spacing: 12) {
            if let image = current.image {
                Image(uiImage: current.target.map { image.around($0) } ?? image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .frame(maxWidth: .infinity, maxHeight: sizeClass == .regular ? 235 : (focused ? 106 : 144))
                    .accessibilityLabel("Screenshot of the selected area")
            }
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    if let target = current.target {
                        Text(target.selector)
                            .font(.footnote.monospaced().weight(.semibold)).foregroundStyle(.tint)
                            .lineLimit(2).truncationMode(.middle)
                        let description = [target.text, current.path == "/" ? nil : current.path]
                            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                        if !description.isEmpty {
                            Text(description).font(.caption).lineLimit(1).truncationMode(.middle).foregroundStyle(Harbor.muted)
                        }
                    } else {
                        Text("Whole page").font(.subheadline.weight(.semibold))
                        Text(current.path).font(.caption.monospaced()).lineLimit(1).foregroundStyle(Harbor.muted)
                    }
                }
                Spacer(minLength: 0)
                if current.target != nil {
                    Button {
                        Task { if let wider = await widen() { current = wider } }
                    } label: {
                        Label("Bigger area", systemImage: "arrow.up.left.and.arrow.down.right")
                            .font(.footnote.weight(.semibold))
                            .frame(minHeight: 44)
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 8)
        .paper()
    }

    private var voiceButton: some View {
        Button {
            if dictation.recording {
                dictation.stop()
            } else {
                focused = false
                Task { await dictation.start(after: text) }
            }
        } label: {
            Label(dictation.recording ? "Stop dictating" : "Speak note",
                  systemImage: dictation.recording ? "stop.circle.fill" : "waveform")
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: 44)
        }
        .tint(dictation.recording ? Harbor.coral : .accentColor)
    }

    private var sendButton: some View {
        Button { Task { await submit(sendNow: true) } } label: {
            Label(otherDrafts > 0 ? "Send all (\(otherDrafts + 1))" : "Send now", systemImage: "arrow.up")
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: 30)
        }
        .harborAction()
        .buttonBorderShape(.capsule)
        .disabled(saving || trimmed.isEmpty)
    }

    private func submit(sendNow: Bool) async {
        dictation.stop()
        saving = true
        defer { saving = false }
        do {
            try await save(trimmed, current, sendNow)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

extension UIImage {
    /// The part of a screenshot of the page around a picked element (its outline included), so it reads at a glance.
    /// The screenshot may be scaled from the page's CSS pixels (saved images are at most 1800 px wide).
    func around(_ target: Target) -> UIImage {
        guard let cgImage, target.viewport.width > 0 else { return self }
        let scale = size.width / target.viewport.width
        let wide = target.rect.width > target.viewport.width * 0.55
        let padding: CGFloat = wide ? 9 : 26
        var rect = CGRect(x: target.rect.x, y: target.rect.y, width: target.rect.width, height: target.rect.height)
            .applying(CGAffineTransform(scaleX: scale, y: scale))
            .insetBy(dx: -padding * scale, dy: -padding * scale)
        // Keep context around icons, but let a wide button fill the width of the note.
        let minWidth = size.width / 3
        if rect.width < minWidth { rect = rect.insetBy(dx: (rect.width - minWidth) / 2, dy: 0) }
        if !wide, rect.height < rect.width / 2 { rect = rect.insetBy(dx: 0, dy: (rect.height - rect.width / 2) / 2) }
        // Shift back inside the frame before clipping so elements near a wide screen's edge keep their context.
        if rect.width < size.width {
            rect.origin.x = min(max(rect.origin.x, 0), size.width - rect.width)
        }
        if rect.height < size.height {
            rect.origin.y = min(max(rect.origin.y, 0), size.height - rect.height)
        }
        rect = rect.intersection(CGRect(origin: .zero, size: size))
        guard !rect.isNull, rect.width >= 1, rect.height >= 1 else { return self }
        let pixels = rect.applying(CGAffineTransform(scaleX: self.scale, y: self.scale)).integral
        guard let cropped = cgImage.cropping(to: pixels) else { return self }
        return UIImage(cgImage: cropped, scale: self.scale, orientation: imageOrientation)
    }
}

// MARK: Web view

/// What the page's picker script reports about a tapped element.
struct Picked: Decodable {
    let selector: String
    let text: String?
    let html: String?
    let rect: Target.Rect
    let viewport: Target.Size
    let path: String

    var target: Target { Target(selector: selector, text: text, html: html, rect: rect, viewport: viewport) }
}

/// Owns the web view and talks to the picker script in the page.
@MainActor
final class WebController: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    @Published var liveAR: TableScene?

    func stopAR() {
        guard liveAR != nil else { return }
        ARDiagnostics.shared.monitor(nil)
        liveAR?.camera.session.pause()
        liveAR = nil
        webView.evaluateJavaScript("dispatchEvent(new Event('slipwayARClosed'))")
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        stopAR()
    }

    let webView: WKWebView
    @Published var canGoBack = false
    @Published var canGoForward = false
    @Published private(set) var markup = false
    @Published var loadError: String?
    var onPick: ((Picked) -> Void)?
    var onQuickLook: ((URL) -> Void)?

    override init() {
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(WKUserScript(source: pickerScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        // Pinch to zoom in on any page, even one whose viewport says it can't be (`user-scalable=no`).
        config.ignoresViewportScaleLimits = true
        config.allowsInlineMediaPlayback = true
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        // The content controller keeps its handlers: a weak hop keeps it from keeping this controller (and the web
        // view) alive.
        config.userContentController.add(WeakHandler(self), name: "slipwayPick")
        if TableScene.supported {
            config.userContentController.add(WeakHandler(self), name: "slipwayAR")
        }
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.publisher(for: \.canGoBack).assign(to: &$canGoBack)
        webView.publisher(for: \.canGoForward).assign(to: &$canGoForward)
    }

    func load(_ url: URL, force: Bool = false) {
        guard force || webView.url == nil else { return } // reopening the screen keeps where you were
        loadError = nil
        webView.load(URLRequest(url: url))
    }

    var currentPath: String {
        guard let url = webView.url else { return "/" }
        let path = url.path.isEmpty ? "/" : url.path
        return url.query.map { "\(path)?\($0)" } ?? path
    }

    func setMarkup(_ on: Bool) {
        markup = on
        webView.evaluateJavaScript("window.__slipwayPick && window.__slipwayPick(\(on))", completionHandler: nil)
    }

    func clearHighlight() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            webView.evaluateJavaScript("window.__slipwayClear && window.__slipwayClear()") { _, _ in done.resume() }
        }
    }

    /// Moves the pick to the element's parent; nil when there's nothing picked.
    func widen() async -> Picked? {
        let json: String? = await withCheckedContinuation { done in
            webView.evaluateJavaScript("window.__slipwayParent ? window.__slipwayParent() : null") { result, _ in
                done.resume(returning: result as? String)
            }
        }
        guard let data = json?.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(Picked.self, from: data)
    }

    /// The visible part of the page, with the highlight the script draws around the pick.
    func snapshot() async -> UIImage? {
        await withCheckedContinuation { done in
            webView.takeSnapshot(with: nil) { image, _ in done.resume(returning: image) }
        }
    }

    private static func isARModelURL(_ url: URL) -> Bool {
        let ext = url.pathExtension.lowercased()
        return ext == "usdz" || ext == "reality"
    }

    private static func isARMimeType(_ mime: String?) -> Bool {
        guard let mime = mime?.lowercased() else { return false }
        return mime == "model/vnd.usdz+zip" || mime == "model/vnd.reality"
    }

    private func triggerQuickLook(_ url: URL) {
        if let onQuickLook {
            onQuickLook(url)
        } else {
            UIApplication.shared.open(url)
        }
    }

    func webView(_: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url, Self.isARModelURL(url) {
            triggerQuickLook(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if Self.isARMimeType(navigationResponse.response.mimeType), let url = navigationResponse.response.url {
            triggerQuickLook(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // Handle target="_blank" (including <model-viewer> / external links) instead of silently dropping them.
    func webView(_ webView: WKWebView, createWebViewWith _: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures _: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if Self.isARModelURL(url) {
                triggerQuickLook(url)
            } else {
                webView.load(navigationAction.request)
            }
        }
        return nil
    }

    // A new page starts with the picker off: turn it on again if markup is on.
    func webView(_ webView: WKWebView, didFinish _: WKNavigation!) {
        loadError = nil
        if markup { setMarkup(true) }
    }

    private static func shouldIgnoreError(_ error: Error) -> Bool {
        let err = error as NSError
        if err.domain == NSURLErrorDomain, err.code == NSURLErrorCancelled { return true }
        // WebKitErrorFrameLoadInterruptedByPolicyChange (102): expected when we cancel a navigation for AR Quick Look.
        if err.domain == "WebKitErrorDomain", err.code == 102 { return true }
        return false
    }

    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: Error) {
        if Self.shouldIgnoreError(error) { return }
        loadError = error.localizedDescription
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
        if Self.shouldIgnoreError(error) { return }
        loadError = error.localizedDescription
    }

    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "slipwayAR" {
            guard message.frameInfo.isMainFrame, !markup,
                  let body = message.body as? [String: Any] else { return }
            if let width = body["widthMM"] as? Double, (100...10000).contains(width), liveAR == nil {
                liveAR = TableScene(width: Float(width))
                webView.evaluateJavaScript("dispatchEvent(new Event('slipwayAROpened'))")
            } else if let boxes = body["boxes"] as? [[Double]] {
                liveAR?.update(boxes)
            }
            return
        }
        guard message.name == "slipwayPick",
              let body = message.body as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: body),
              let picked = try? JSONDecoder().decode(Picked.self, from: data)
        else { return }
        onPick?(picked)
    }
}

private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

struct WebView: UIViewRepresentable {
    let controller: WebController

    func makeUIView(context _: Context) -> WKWebView { controller.webView }
    func updateUIView(_: WKWebView, context _: Context) {}
}

/// A downloaded USDZ / Reality model presented in Apple's native AR Quick Look viewer.
struct QuickLookModel: Identifiable {
    let id = UUID()
    let fileURL: URL
    let allowsContentScaling: Bool
    let canonicalURL: URL?
}

/// Presents `QLPreviewController` directly from UIKit rather than wrapping it in SwiftUI's `fullScreenCover`:
/// SwiftUI embeds representables as child view controllers, which causes `QLPreviewController` to hide its Done/X
/// close button. Direct modal presentation keeps Apple's native AR/Object switcher, Share button, and X close button.
@MainActor
private final class QuickLookPresenter: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    static let shared = QuickLookPresenter()
    private var current: QuickLookModel?

    func present(_ model: QuickLookModel) {
        guard let root = topViewController() else { return }
        if let prev = current { try? FileManager.default.removeItem(at: prev.fileURL) }
        current = model
        let controller = QLPreviewController()
        controller.dataSource = self
        controller.delegate = self
        controller.modalPresentationStyle = .fullScreen
        root.present(controller, animated: true)
    }

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.first(where: { $0.activationState == .foregroundActive })?.windows.first(where: \.isKeyWindow)
            ?? scenes.flatMap(\.windows).first(where: \.isKeyWindow)
        var top = window?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }

    func numberOfPreviewItems(in _: QLPreviewController) -> Int { 1 }

    func previewController(_: QLPreviewController, previewItemAt _: Int) -> QLPreviewItem {
        guard let model = current else { return URL(fileURLWithPath: "/dev/null") as NSURL }
        #if targetEnvironment(simulator)
        return model.fileURL as NSURL
        #else
        let item = ARQuickLookPreviewItem(fileAt: model.fileURL)
        item.allowsContentScaling = model.allowsContentScaling
        item.canonicalWebPageURL = model.canonicalURL
        return item
        #endif
    }

    func previewControllerDidDismiss(_: QLPreviewController) {
        if let prev = current {
            try? FileManager.default.removeItem(at: prev.fileURL)
            current = nil
        }
    }
}

/// Injected into every page. While markup is on, a tap or pointer click picks the element instead of using it: the
/// page doesn't see it, the element gets an outline, and the app hears what it is. A drag still scrolls, and hovering
/// with a trackpad, mouse, or Apple Pencil previews the target.
private let pickerScript = #"""
(() => {
  if (window.__slipwayPick) return;
  let on = false, current = null, box = null, hoverBox = null, touch = null, pointer = null, savedCursor = '';

  const overlay = () => {
    if (!box) {
      box = document.createElement('div');
      box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;' +
        'border:3px solid #087fc1;background:rgba(20,176,235,0.12);border-radius:8px;' +
        'box-shadow:0 0 0 2px #fff,0 0 0 5px rgba(0,93,164,0.25);display:none';
      document.documentElement.appendChild(box);
    }
    return box;
  };

  const hoverOverlay = () => {
    if (!hoverBox) {
      hoverBox = document.createElement('div');
      hoverBox.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;' +
        'border:2px dashed rgba(31,111,235,0.75);background:rgba(31,111,235,0.07);border-radius:6px;display:none';
      document.documentElement.appendChild(hoverBox);
    }
    return hoverBox;
  };

  const hideHover = () => { if (hoverBox) hoverBox.style.display = 'none'; };

  const showHover = (el) => {
    if (!on || current || !el || el === box || el === hoverBox || el === document.documentElement || el === document.body) {
      hideHover();
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) { hideHover(); return; }
    const h = hoverOverlay();
    h.style.left = (r.left - 2) + 'px';
    h.style.top = (r.top - 2) + 'px';
    h.style.width = (r.width + 4) + 'px';
    h.style.height = (r.height + 4) + 'px';
    h.style.display = 'block';
  };

  const show = () => {
    if (!current || !current.isConnected) { if (box) box.style.display = 'none'; return; }
    hideHover();
    const r = current.getBoundingClientRect();
    const b = overlay();
    b.style.left = (r.left - 3) + 'px';
    b.style.top = (r.top - 3) + 'px';
    b.style.width = (r.width + 6) + 'px';
    b.style.height = (r.height + 6) + 'px';
    b.style.display = 'block';
  };

  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/[^\w-]/g, '\\$&');
  const unique = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } };

  // #id, [data-testid], or a short nth-of-type chain from the nearest ancestor with an id (or body).
  const selector = (el) => {
    if (el === document.documentElement) return 'html';
    if (el.id && unique('#' + esc(el.id))) return '#' + esc(el.id);
    const testId = el.getAttribute && el.getAttribute('data-testid');
    if (testId) {
      const sel = '[data-testid="' + testId.replace(/["\\]/g, '\\$&') + '"]';
      if (unique(sel)) return sel;
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (node !== el && node.id && unique('#' + esc(node.id))) { parts.unshift('#' + esc(node.id)); return parts.join(' > '); }
      if (parts.length === 6) return parts.join(' > ');
      let n = 1;
      for (let s = node.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === node.localName) n++;
      parts.unshift(node.localName + ':nth-of-type(' + n + ')');
      node = node.parentElement;
    }
    parts.unshift('body');
    return parts.join(' > ');
  };

  // Where it is on screen, as the screenshot shows it: pinch-zoomed, that's the visual viewport, not the layout one.
  const info = (el) => {
    const r = el.getBoundingClientRect();
    const v = window.visualViewport || { offsetLeft: 0, offsetTop: 0, width: window.innerWidth, height: window.innerHeight };
    return {
      selector: selector(el),
      text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200),
      html: (el.outerHTML || '').slice(0, 500),
      rect: { x: r.left - v.offsetLeft, y: r.top - v.offsetTop, width: r.width, height: r.height },
      viewport: { width: v.width, height: v.height },
      path: location.pathname + location.search,
    };
  };

  const pick = (el) => {
    if (!el || el === box || el === hoverBox) return;
    current = el;
    show();
    window.webkit.messageHandlers.slipwayPick.postMessage(info(el));
  };

  // Capture on window runs before the page's own handlers, so the page never sees a tap or click meant for a note.
  const swallow = (e) => { if (on) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); } };
  window.addEventListener('touchstart', (e) => {
    if (!on) return;
    if (e.touches.length > 1) { touch = null; return; }
    const t = e.touches[0];
    touch = { x: t.clientX, y: t.clientY, moved: false };
    e.stopPropagation();
  }, { capture: true, passive: true });
  window.addEventListener('touchmove', (e) => {
    if (!on || !touch) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - touch.x, t.clientY - touch.y) > 10) touch.moved = true; // a scroll, not a pick
    e.stopPropagation();
  }, { capture: true, passive: true });
  window.addEventListener('touchend', (e) => {
    if (!on || !touch) return;
    const moved = touch.moved;
    touch = null;
    e.stopPropagation();
    if (moved) return;
    if (e.cancelable) e.preventDefault(); // no click follows
    const t = e.changedTouches[0];
    pick(document.elementFromPoint(t.clientX, t.clientY));
  }, { capture: true, passive: false });
  window.addEventListener('touchcancel', () => { touch = null; }, { capture: true, passive: true });

  // Trackpad/mouse clicks (no touch events fire on iPadOS) and live hover for mouse or Apple Pencil Hover.
  window.addEventListener('pointerdown', (e) => {
    if (!on) return;
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
    if (e.pointerType === 'mouse' && e.button === 0) {
      pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    }
  }, { capture: true, passive: false });
  window.addEventListener('pointermove', (e) => {
    if (!on) return;
    if (pointer && e.pointerId === pointer.id) {
      if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) > 10) pointer.moved = true;
      e.stopPropagation();
      return;
    }
    if (e.pointerType !== 'touch' && e.buttons === 0) {
      showHover(document.elementFromPoint(e.clientX, e.clientY));
    }
  }, { capture: true, passive: true });
  window.addEventListener('pointerup', (e) => {
    if (!on) return;
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
    if (e.pointerType === 'mouse' && pointer && e.pointerId === pointer.id) {
      const moved = pointer.moved;
      pointer = null;
      if (!moved) pick(document.elementFromPoint(e.clientX, e.clientY));
    }
  }, { capture: true, passive: false });
  window.addEventListener('pointercancel', () => { pointer = null; hideHover(); }, { capture: true, passive: true });
  document.documentElement.addEventListener('pointerleave', hideHover, { passive: true });

  for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'contextmenu']) {
    window.addEventListener(type, swallow, { capture: true, passive: false });
  }
  window.addEventListener('scroll', () => { show(); hideHover(); }, true);
  window.addEventListener('resize', show);

  window.__slipwayPick = (value) => {
    on = !!value;
    if (on) {
      savedCursor = document.documentElement.style.cursor;
      document.documentElement.style.cursor = 'crosshair';
    } else {
      document.documentElement.style.cursor = savedCursor;
      current = null;
      touch = null;
      pointer = null;
      hideHover();
      show();
    }
  };
  window.__slipwayClear = () => { current = null; hideHover(); show(); };
  window.__slipwayParent = () => {
    if (current && current.parentElement && current !== document.body) { current = current.parentElement; show(); }
    return current ? JSON.stringify(info(current)) : null;
  };
})();
"""#
