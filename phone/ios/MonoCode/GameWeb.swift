import MonoCore
import SwiftUI
import WebKit

struct GameAddress {
    static let scheme = "clupiler-games"
    private static let page = "\(scheme)://local/games.html"
    let url: URL
    let bottom: Int

    init(game: Game, bottom: Int)
    {
        self.bottom = max(0, bottom)
        url = URL(string: "\(Self.page)#\(game.id)&bottom=\(self.bottom)")!
    }

    func serves(_ request: URLRequest) -> Bool
    {
        guard request.httpMethod == "GET", let address = request.url?.absoluteString else { return false }
        // The fragment belongs to the document and may be absent on the resource request.
        return address == Self.page || address == url.absoluteString
    }

    func permits(_ request: URLRequest, mainFrame: Bool, download: Bool) -> Bool
    {
        mainFrame && !download && serves(request) && request.url == url
    }
}

struct GameScreen: View {
    @EnvironmentObject private var state: AppState
    @Environment(\.scenePhase) private var phase
    @LocalState private var rules: WKContentRuleList?
    @LocalState private var failed = false
    let game: Game

    private var covered: Bool {
        phase != .active || state.extra.last != .game(game) || state.addingMachine || state.addingProject ||
            state.newSession != nil || state.reading || state.confirmation != nil || state.discardRecall != nil
    }

    var body: some View {
        Group {
            if failed {
                VStack(spacing: 12) {
                    Text("Couldn't open this game").font(.headline)
                    Button("Try again") { failed = false }
                        .buttonStyle(PrimaryButtonStyle())
                }
                .padding(32)
            } else if let rules {
                GeometryReader { geometry in
                    let bottom = Int(geometry.safeAreaInsets.bottom.rounded())
                    GameWeb(address: GameAddress(game: game, bottom: bottom), rules: rules, covered: covered) {
                        failed = true
                    }
                    .frame(width: geometry.size.width, height: geometry.size.height + geometry.safeAreaInsets.bottom)
                }
            } else {
                PageSpinner().task {
                    do {
                        rules = try await FileWeb.networkBlocker()
                    } catch {
                        if !Task.isCancelled { failed = true }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Mono.background)
        .pageBar(title: game.name, depth: 2, edgeOnly: true)
    }
}

private struct GameWeb: UIViewRepresentable {
    let address: GameAddress
    let rules: WKContentRuleList
    let covered: Bool
    let failed: () -> Void

    func makeCoordinator() -> GameHandler
    {
        GameHandler(address: address, covered: covered, failed: failed)
    }

    func makeUIView(context: Context) -> WKWebView
    {
        context.coordinator.makeWebView(rules: rules)
    }

    func updateUIView(_ view: WKWebView, context: Context)
    {
        context.coordinator.update(view, covered: covered, bottom: address.bottom)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: GameHandler)
    {
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.stopLoading()
    }
}

final class GameHandler: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate {
    private static let store = WKWebsiteDataStore(forIdentifier: UUID(uuidString: "15329B9B-E936-4AAB-8410-9D9938202F7A")!)
    private let address: GameAddress
    private let failed: () -> Void
    private var loading = false
    private var reloaded = false
    private var covered: Bool
    private var bottom: Int
    private var active: Set<ObjectIdentifier> = []

    init(address: GameAddress, covered: Bool = false, failed: @escaping () -> Void)
    {
        self.address = address
        self.covered = covered
        bottom = address.bottom
        self.failed = failed
    }

    func makeWebView(rules: WKContentRuleList) -> WKWebView
    {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = Self.store
        config.userContentController.add(rules)
        config.setURLSchemeHandler(self, forURLScheme: GameAddress.scheme)
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.isTextInteractionEnabled = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isOpaque = false
        web.backgroundColor = UIColor(Mono.background)
        web.underPageBackgroundColor = web.backgroundColor
        web.scrollView.backgroundColor = web.backgroundColor
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.allowsLinkPreview = false
        web.accessibilityIdentifier = "game-web"
        #if DEBUG
        web.isInspectable = true
        #endif
        load(web)
        return web
    }

    private func load(_ web: WKWebView)
    {
        loading = true
        web.load(URLRequest(url: address.url))
    }

    func update(_ web: WKWebView, covered: Bool, bottom: Int)
    {
        guard self.covered != covered || self.bottom != bottom else { return }
        self.covered = covered
        self.bottom = bottom
        applySettings(web)
    }

    private func applySettings(_ web: WKWebView)
    {
        web.evaluateJavaScript("window.setGameCovered?.(\(covered)); window.setGameInset?.(\(bottom))")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!)
    {
        applySettings(webView)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy
    {
        guard loading, action.navigationType == .other,
              address.permits(action.request, mainFrame: action.targetFrame?.isMainFrame == true,
                              download: action.shouldPerformDownload) else { return .cancel }
        loading = false
        return .allow
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask)
    {
        guard address.serves(task.request), let url = task.request.url else {
            task.didFailWithError(URLError(.unsupportedURL))
            return
        }
        guard let file = Bundle.main.url(forResource: "games", withExtension: "html"),
              let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let start = Data(GamePageKt.gamePageStart(covered: covered).utf8)
        var headers = GamePageKt.GAME_HEADERS
        headers["Content-Type"] = "text/html; charset=utf-8"
        headers["Content-Length"] = String(start.count + data.count)
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        // WebKit can stop the task synchronously in any callback.
        let id = ObjectIdentifier(task)
        active.insert(id)
        task.didReceive(response)
        guard active.contains(id) else { return }
        task.didReceive(start)
        guard active.contains(id) else { return }
        task.didReceive(data)
        guard active.remove(id) != nil else { return }
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask)
    {
        active.remove(ObjectIdentifier(task))
    }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision
    {
        .deny
    }

    @available(iOS 18.4, *)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo) async -> [URL]?
    {
        nil
    }

    func webView(_ webView: WKWebView, contextMenuConfigurationFor elementInfo: WKContextMenuElementInfo) async -> UIContextMenuConfiguration?
    {
        nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView)
    {
        guard !reloaded else { return failed() }
        reloaded = true
        load(webView)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error)
    {
        reportFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error)
    {
        reportFailure(error)
    }

    private func reportFailure(_ error: Error)
    {
        if (error as? URLError)?.code != .cancelled && (error as? WKError)?.code != .webContentProcessTerminated {
            failed()
        }
    }
}
