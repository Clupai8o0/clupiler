import MonoCore
import SwiftUI
import WebKit

/// WebKit resolves ../ before calling the handler. Mirror the folder depth without exposing the Mac path.
nonisolated struct FileWebPath
{
    enum Resource: Equatable {
        case page
        case sibling(String)
    }

    static let scheme = "monofile"
    let page: URL
    private let marker = UUID().uuidString
    private let depth: Int

    init(_ path: String)
    {
        let parts = path.split(separator: "/")
        depth = parts.dropLast().count
        let folders = String(repeating: marker + "/", count: depth + 1)
        let base = URL(string: "\(Self.scheme)://local/\(folders)")!
        page = base.appending(component: parts.last.map(String.init) ?? "index.html")
    }

    func resource(_ url: URL) -> Resource?
    {
        guard url.scheme == Self.scheme, url.host == "local", url.user == nil, url.password == nil,
              url.port == nil else { return nil }
        let path = url.path(percentEncoded: true)
        if path == page.path(percentEncoded: true) {
            return .page
        }
        guard path.hasPrefix("/\(marker)/") else { return nil }
        var parts = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst(2)
        var up = depth
        while up > 0, let first = parts.first, first == marker {
            parts = parts.dropFirst()
            up -= 1
        }
        for (index, part) in parts.enumerated() {
            guard let name = part.removingPercentEncoding, !name.isEmpty, name != ".", name != "..",
                  !name.contains(where: { "/\\\0".contains($0) }) else { return nil }
            if index == 0 && (name == "~" || name.contains(":")) {
                return nil
            }
        }
        guard !parts.isEmpty else { return nil }
        // The core strips query/fragment and decodes once. Leave escaped #, ? and % intact.
        return .sibling(String(repeating: "../", count: up) + parts.joined(separator: "/"))
    }
}

struct FileWeb: View
{
    let asset: FileAsset
    let model: FilesModel
    let path: String
    let failed: () -> Void
    @LocalState private var rules: WKContentRuleList?

    static func networkBlocker() async throws -> WKContentRuleList
    {
        let json = #"""
        [
          {"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},
          {"trigger":{"url-filter":"^wss?:"},"action":{"type":"block"}}
        ]
        """#
        guard let rules = try await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "monofile-offline", encodedContentRuleList: json
        ) else { throw URLError(.cannotLoadFromNetwork) }
        return rules
    }

    var body: some View {
        if let rules {
            LocalPage(asset: asset, model: model, path: path, rules: rules, failed: failed)
                .accessibilityIdentifier("file-web")
        } else {
            PageSpinner().task {
                do {
                    rules = try await Self.networkBlocker()
                } catch {
                    failed()
                }
            }
        }
    }
}

private struct LocalPage: UIViewRepresentable
{
    let asset: FileAsset
    let model: FilesModel
    let path: String
    let rules: WKContentRuleList
    let failed: () -> Void

    func makeCoordinator() -> FileHandler
    {
        FileHandler(asset: asset, model: model, path: path, failed: failed)
    }

    func makeUIView(context: Context) -> WKWebView
    {
        context.coordinator.makeWebView(rules: rules)
    }

    func updateUIView(_ view: WKWebView, context: Context)
    {
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: FileHandler)
    {
        view.navigationDelegate = nil
        view.stopLoading()
        coordinator.cancelAll()
    }
}

final class FileHandler: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate
{
    let paths: FileWebPath
    private let asset: FileAsset
    private let model: FilesModel
    private let failed: () -> Void
    private var active: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var loaded = false
    private var reloaded = false
    private var touched: ContinuousClock.Instant?

    private static let policy = """
    default-src monofile: data: blob:; connect-src monofile: data: blob:; \
    script-src monofile: data: blob: 'unsafe-inline'; style-src monofile: data: blob: 'unsafe-inline'; \
    base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; webrtc 'block'
    """

    init(asset: FileAsset, model: FilesModel, path: String, failed: @escaping () -> Void)
    {
        self.asset = asset
        self.model = model
        paths = FileWebPath(path)
        self.failed = failed
    }

    func makeWebView(rules: WKContentRuleList) -> WKWebView
    {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(rules)
        // Peer connections don't use the HTTP loader.
        let noPeers = """
        for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
            Object.defineProperty(globalThis, key, { value: undefined, configurable: false, writable: false });
        }
        """
        config.userContentController.addUserScript(WKUserScript(source: noPeers, injectionTime: .atDocumentStart,
                                                              forMainFrameOnly: false))
        config.setURLSchemeHandler(self, forURLScheme: FileWebPath.scheme)
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.ignoresViewportScaleLimits = true
        config.mediaTypesRequiringUserActionForPlayback = .all
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.cancelsTouchesInView = false
        tap.delegate = self
        web.addGestureRecognizer(tap)
        web.load(URLRequest(url: paths.page))
        return web
    }

    @objc private func tapped()
    {
        touched = .now
    }

    func gestureRecognizer(_ gesture: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool
    {
        true
    }

    /// WebKit also calls a script's click() on a link an activated link. One tap opens one address at most.
    func takeTap() -> Bool
    {
        defer { touched = nil }
        return touched.map { $0.duration(to: .now) < .seconds(1) } ?? false
    }

    /// A script can hide an address behind any button, with what it read from the page inside. Show it first.
    static func question(_ url: URL, open: @escaping () -> Void) -> UIAlertController
    {
        // The whole address, since the end can hold the page's words. A long message scrolls.
        let alert = UIAlertController(title: "Open \(url.host() ?? "this link")?", message: url.absoluteString,
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Open", style: .default) { _ in open() })
        return alert
    }

    private func askToOpen(_ url: URL, over view: UIView)
    {
        // Nobody reads an address this long, so it can't be agreed to.
        guard url.absoluteString.count <= 2000, var screen = view.window?.rootViewController else { return }
        while let next = screen.presentedViewController {
            screen = next
        }
        if !(screen is UIAlertController) {
            screen.present(Self.question(url) { UIApplication.shared.open(url) }, animated: true)
        }
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask)
    {
        guard task.request.httpMethod == "GET", let url = task.request.url, let resource = paths.resource(url) else {
            task.didFailWithError(URLError(.unsupportedURL))
            return
        }
        let id = ObjectIdentifier(task)
        active[id] = Task {
            defer { active[id] = nil }
            let file: FileAsset?
            switch resource {
            case .page:
                file = asset
            case .sibling(let reference):
                // SKIE doesn't expose actor isolation. The core accepts sibling requests on any thread.
                nonisolated(unsafe) let reader = model
                file = try? await reader.sibling(reference: reference)
            }
            guard active[id] != nil else { return }
            guard let file, let data = try? await Self.read(file.path),
                  let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: [
                    "Content-Type": file.mime,
                    "Content-Length": String(data.count),
                    "Content-Security-Policy": Self.policy,
                    "X-DNS-Prefetch-Control": "off",
                    "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
                  ]) else {
                if active[id] != nil {
                    task.didFailWithError(URLError(.fileDoesNotExist))
                }
                return
            }
            // WebKit may stop a task even during a callback. Any further answer would crash.
            guard active[id] != nil else { return }
            task.didReceive(response)
            guard active[id] != nil else { return }
            task.didReceive(data)
            guard active[id] != nil else { return }
            task.didFinish()
        }
    }

    @concurrent private static func read(_ path: String) async throws -> Data
    {
        try Data(contentsOf: URL(filePath: path), options: .mappedIfSafe)
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask)
    {
        active.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    func cancelAll()
    {
        for request in active.values {
            request.cancel()
        }
        active.removeAll()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy
    {
        guard let url = action.request.url, !action.shouldPerformDownload else { return .cancel }
        if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased()), takeTap() {
            askToOpen(url, over: webView)
        }
        guard action.targetFrame?.isMainFrame == true, paths.resource(url) == .page,
              url.query == nil, action.request.httpMethod == "GET" else {
            return .cancel
        }
        return .allow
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

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!)
    {
        loaded = true
    }

    /// The system also ends a page's process while the app is in the background, so load the page once more.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView)
    {
        guard !reloaded else { return failed() }
        reloaded = true
        loaded = false
        webView.load(URLRequest(url: paths.page))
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
        if !loaded && (error as? URLError)?.code != .cancelled {
            failed()
        }
    }
}
