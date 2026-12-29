import Combine
import CryptoKit
import MonoCore
import SwiftUI
import WebKit

/// One opening of a site. The next one starts afresh, even at the same address.
struct LiveSitePage: Identifiable {
    let page: Held<LivePage, LiveState>
    var id: ObjectIdentifier { ObjectIdentifier(page) }
}

/// A site that runs on the computer, carried here by the core and drawn by a normal web view.
struct LiveSiteScreen: View {
    @EnvironmentObject private var app: AppState
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var page: Held<LivePage, LiveState>
    @StateObject private var web: LiveWeb
    /// Nil when this phone can't ask the agent.
    let ask: ((String) -> Void)?
    let close: () -> Void

    init(page: LiveSitePage, ask: ((String) -> Void)?, close: @escaping () -> Void)
    {
        self.page = page.page
        self.ask = ask
        self.close = close
        _web = StateObject(wrappedValue: LiveWeb(page.page.model))
    }

    var body: some View {
        VStack(spacing: 0) {
            bar
            ZStack(alignment: .top) {
                if web.started {
                    LiveWebView(web: web)
                        .opacity(note == nil ? 1 : 0)
                        .accessibilityHidden(note != nil)
                        .ignoresSafeArea(edges: .bottom)
                }
                if let note {
                    ScrollView {
                        VStack(spacing: 10) {
                            PageNote(text: note.text)
                            if note.again {
                                Button("Try again") { again() }
                                    .buttonStyle(PrimaryButtonStyle())
                                    .accessibilityIdentifier("live-retry")
                            }
                            if let ask, let request = note.request {
                                Button { ask(request) } label: {
                                    Text("Ask for a preview")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Mono.link)
                                        .frame(minHeight: 44)
                                        .contentShape(Rectangle())
                                }
                                .accessibilityIdentifier("live-ask")
                            }
                        }
                        .padding(.horizontal, 32)
                        .padding(.bottom, 16)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                } else if !web.shown {
                    PageSpinner()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(Mono.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("live-page")
        .onChange(of: open.map(ObjectIdentifier.init), initial: true) {
            if let open { web.open(open) }
        }
        .onChange(of: phase) { _, now in
            if now == .active { page.model?.resume() }
        }
        .onAppear { app.covers += 1 }
        .onDisappear { app.covers -= 1 }
        .modifier(PhoneMessages(visible: true, coversChat: true))
    }

    private var open: LiveStateOpen? { page.value as? LiveStateOpen }

    private struct Note {
        let text: String
        var again = true
        var request: String?
    }

    /// Why there is no page to look at.
    private var note: Note? {
        if page.model == nil { return Note(text: "This computer is no longer on this phone.", again: false) }
        if let failed = page.value as? LiveStateFailed { return Note(text: failed.text, request: failed.request) }
        if page.value is LiveStateAway && !web.shown {
            return Note(text: "Your computer can't be reached. This page comes back when it can.", again: false)
        }
        return web.problem.map { Note(text: $0) }
    }

    private func again()
    {
        if page.value is LiveStateOpen {
            web.reload()
        } else {
            page.model?.retry()
        }
    }

    private var bar: some View {
        HStack(spacing: 0) {
            if web.canGoBack {
                button("chevron.left", "Back", "live-back") { web.view.goBack() }
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: web.title.nonBlank ?? web.place)
                    .font(.headline)
                    .foregroundStyle(Mono.text)
                if page.value is LiveStateAway && web.shown {
                    Text("Computer can't be reached").font(.footnote).foregroundStyle(Mono.needsYou)
                } else if web.title.nonBlank != nil {
                    Text(verbatim: web.place)
                        .font(.footnote)
                        .foregroundStyle(Mono.textMuted)
                        .truncationMode(.middle)
                }
            }
            .lineLimit(1)
            .padding(.leading, web.canGoBack ? 4 : 20)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            button("arrow.clockwise", "Reload", "live-reload") { again() }
                .disabled(!(page.value is LiveStateOpen))
            CloseButton(action: close).accessibilityIdentifier("live-close")
        }
        .padding(.trailing, 14)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .overlay(alignment: .bottomLeading) {
            // Only while it loads, so it is no divider.
            if let progress = web.progress {
                Mono.accent
                    .frame(height: 2)
                    .scaleEffect(x: progress, anchor: .leading)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: progress)
                    .accessibilityHidden(true)
            }
        }
    }

    private func button(_ symbol: String, _ label: String, _ id: String, act: @escaping () -> Void) -> some View
    {
        Button(action: act) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(Mono.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }
}

private struct LiveWebView: UIViewRepresentable {
    let web: LiveWeb

    func makeUIView(context: Context) -> WKWebView { web.view }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

/// The page and what the bar says about it.
final class LiveWeb: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    @Published private(set) var started = false
    /// Something of the page is on screen, so losing the computer must not hide it.
    @Published private(set) var shown = false
    @Published private(set) var title = ""
    @Published private(set) var place = ""
    @Published private(set) var canGoBack = false
    @Published private(set) var progress: Double?
    @Published private(set) var problem: String?
    private let page: LivePage?
    private var address: URL?
    private var opened: LiveStateOpen?
    private var watching: [NSKeyValueObservation] = []
    private var dialogs = 0
    private var quiet = false
    private var ended: ContinuousClock.Instant?

    init(_ page: LivePage?)
    {
        self.page = page
        super.init()
    }

    private(set) lazy var view: WKWebView = {
        let config = WKWebViewConfiguration()
        // The core only carries what says this, so another app on this phone can't use the ports.
        config.applicationNameForUserAgent = "Clupiler/\(page?.key ?? "")"
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: Self.storage(page?.machine ?? ""))
        config.allowsInlineMediaPlayback = true
        config.ignoresViewportScaleLimits = true
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        view.accessibilityIdentifier = "live-web"
        #if DEBUG
        view.isInspectable = true
        #endif
        watching = [
            view.observe(\.title) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.title = view.title ?? "" }
            },
            view.observe(\.url) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.show(view.url) }
            },
            view.observe(\.canGoBack) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoBack = view.canGoBack }
            },
            view.observe(\.estimatedProgress) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.progress = view.isLoading ? view.estimatedProgress : nil }
            },
            view.observe(\.isLoading) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.progress = view.isLoading ? view.estimatedProgress : nil }
            }
        ]
        return view
    }()

    /// Two computers can both have a localhost:3000. Neither may read what the other one stored.
    static func storage(_ machine: String) -> UUID
    {
        let bytes = Array(SHA256.hash(data: Data("live-site:\(machine)".utf8)).prefix(16))
        return NSUUID(uuidBytes: bytes) as UUID
    }

    /// The same object comes back when only the computer was away. The page goes on by itself then.
    func open(_ site: LiveStateOpen)
    {
        let again = opened === site
        opened = site
        if again && problem == nil { return }
        if started {
            reload()
            return
        }
        guard let url = URL(string: site.url) else {
            problem = "This address can't be opened."
            return
        }
        address = url
        show(url)
        started = true
        view.load(URLRequest(url: url))
    }

    func reload()
    {
        problem = nil
        if view.url == nil, let address {
            view.load(URLRequest(url: address))
        } else {
            view.reload()
        }
    }

    private func show(_ url: URL?)
    {
        guard let url, let host = url.host() else { return }
        let port = url.port.map { ":\($0)" } ?? ""
        let path = url.path()
        place = host + port + (path == "/" ? "" : path)
    }

    private func isHere(_ url: URL) -> Bool
    {
        page?.isHere(url: url.absoluteString) == true
    }

    private func openOutside(_ url: URL)
    {
        if ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased()) {
            UIApplication.shared.open(url)
        }
    }

    // MARK: - Where it goes

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy
    {
        guard let url = action.request.url else { return .cancel }
        // A new window has no frame yet. It opens in this one.
        guard let frame = action.targetFrame else { return .allow }
        if action.shouldPerformDownload {
            tell("Files from this page can't be saved here.")
            return .cancel
        }
        // The core may be opening its way to the computer again, so any local address stays here.
        let local = isHere(url) || ChatItemsKt.localSite(url: url.absoluteString)
        if !frame.isMainFrame || local || url.scheme == "about" || url.scheme == "blob" { return .allow }
        openOutside(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy
    {
        if response.canShowMIMEType { return .allow }
        if response.isForMainFrame { tell("Files from this page can't be saved here.") }
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView?
    {
        guard let url = action.request.url else { return nil }
        if isHere(url) || ChatItemsKt.localSite(url: url.absoluteString) {
            webView.load(action.request)
        } else {
            openOutside(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!)
    {
        problem = nil
        shown = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error)
    {
        let code = (error as NSError).code
        // Another address took over, or it opened outside.
        if code == NSURLErrorCancelled || (error as NSError).domain == "WebKitErrorDomain" { return }
        shown = false
        problem = "This page didn't answer. Is it still running on your computer?"
    }

    /// The system also ends a page's process while the app is in the background.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView)
    {
        let again = ended.map { $0.duration(to: .now) < .seconds(10) } ?? false
        ended = .now
        if again {
            shown = false
            problem = "This page keeps stopping."
        } else {
            webView.reload()
        }
    }

    // MARK: - What it asks

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision
    {
        .deny
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async
    {
        _ = await ask(message, cancel: false)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool
    {
        await ask(message, cancel: true) != nil
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String?
    {
        await ask(prompt, cancel: true, field: defaultText ?? "")
    }

    private func tell(_ text: String)
    {
        Task { _ = await ask(text, cancel: false) }
    }

    /// Nil when it was cancelled or couldn't be shown. The page waits, so this must always answer.
    private func ask(_ text: String, cancel: Bool, field: String? = nil) async -> String?
    {
        guard !quiet, var screen = view.window?.rootViewController else { return nil }
        while let next = screen.presentedViewController, !next.isBeingDismissed {
            screen = next
        }
        guard !(screen is UIAlertController) else { return nil }
        dialogs += 1
        return await withCheckedContinuation { answer in
            // The question can also leave the screen with the page, without an answer.
            let once = Once(answer)
            let alert = UIAlertController(title: place, message: text, preferredStyle: .alert)
            if let field {
                alert.addTextField { $0.text = field }
            }
            if cancel {
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in once.give(nil) })
            }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
                once.give(alert?.textFields?.first?.text ?? "")
            })
            // A page in a loop would keep the person in here.
            if dialogs > 2 {
                alert.addAction(UIAlertAction(title: "Stop these messages", style: .destructive) { [weak self] _ in
                    self?.quiet = true
                    once.give(nil)
                })
            }
            screen.present(alert, animated: true)
        }
    }
}

/// Only used on the main thread, but the last reference may go elsewhere.
private nonisolated final class Once: @unchecked Sendable {
    private var answer: CheckedContinuation<String?, Never>?

    init(_ answer: CheckedContinuation<String?, Never>)
    {
        self.answer = answer
    }

    func give(_ text: String?)
    {
        answer?.resume(returning: text)
        answer = nil
    }

    deinit {
        answer?.resume(returning: nil)
    }
}
