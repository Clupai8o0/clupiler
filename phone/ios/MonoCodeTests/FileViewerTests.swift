import MonoCore
import SwiftUI
import WebKit
import XCTest
@testable import MonoCode

nonisolated final class FileViewerTests: XCTestCase
{
    func testChatReferencesSurviveThePrivateURL() throws
    {
        for (source, path, line) in [
            ("Docs/50%25%20off+%23%3F.md#L7-L11", "Docs/50% off+#?.md", 7),
            ("file://localhost/Users/me/a & b.swift:26:2", "/Users/me/a & b.swift", 26),
            ("./café/🌱.png?width=40&height=50", "./café/🌱.png", nil),
            ("C:\\work\\src\\main.kt:15", "C:/work/src/main.kt", 15),
            ("a%2520%23L2.pdf", "a%20#L2.pdf", nil)
        ] {
            let url = try XCTUnwrap(ChatFileURL.make(source))
            XCTAssertEqual(url.scheme, "monofile-open")
            let link = try XCTUnwrap(ChatFileURL.link(url))
            XCTAssertEqual(link.path, path)
            XCTAssertEqual(link.line?.intValue, line)
        }
        XCTAssertNil(ChatFileURL.link(try XCTUnwrap(URL(string: "https://example.com/?ref=file.md"))))
        XCTAssertNil(ChatFileURL.link(try XCTUnwrap(ChatFileURL.make("https://example.com/a.md"))))
        XCTAssertNil(ChatFileURL.link(try XCTUnwrap(ChatFileURL.make("//host/file.png"))))
    }

    @MainActor func testTaskHasFileImageCodeAndWebActions() async throws
    {
        let source = "- [ ] [Read](<My Guide.pdf>) ![Plot](images/a.png) `src/a.kt:9` `a.b()` [Site](https://example.com)"
        let fonts = RowFonts(category: .large)
        let pieces = await Task.detached { MarkdownPiece.parse(source, fonts: fonts) }.value
        let piece = try XCTUnwrap(pieces.first)
        let links = piece.text.runs.compactMap(\.link)
        XCTAssertEqual(links.compactMap(ChatFileURL.link).map(\.path), ["My Guide.pdf", "images/a.png", "src/a.kt"])
        XCTAssertEqual(links.compactMap(ChatFileURL.link).last?.line?.intValue, 9)
        XCTAssertEqual(links.last?.absoluteString, "https://example.com")
        XCTAssertEqual(links.count, 4)
        XCTAssertTrue(piece.text.runs.contains {
            $0.link != nil && $0.backgroundColor == Mono.surfaceRaised && $0.foregroundColor == Mono.link
        })
    }

    @MainActor func testStandalonePathsInEitherSideOfTheChat() throws
    {
        let fonts = RowFonts(category: .large)
        let path = "Sources/Preview.swift:15"
        let reply = try XCTUnwrap(MarkdownPiece.parse(path, fonts: fonts).first)
        for text in [reply.text, MarkdownPiece.userText(path, fonts: fonts)] {
            let link = try XCTUnwrap(text.link.flatMap(ChatFileURL.link))
            XCTAssertEqual(link.path, "Sources/Preview.swift")
            XCTAssertEqual(link.line?.intValue, 15)
        }
        XCTAssertNil(MarkdownPiece.userText("cat README.md", fonts: fonts).link)
        XCTAssertNotNil(MarkdownPiece.userText("file:///Users/me/preview.pdf", fonts: fonts).link)
    }

    func testWebPathsStayRelativeAndEncoded() throws
    {
        let paths = FileWebPath("site/guide/page #1.html")
        XCTAssertEqual(paths.resource(paths.page), .page)
        let fragment = try XCTUnwrap(URL(string: "#details", relativeTo: paths.page)?.absoluteURL)
        XCTAssertEqual(paths.resource(fragment), .page)
        XCTAssertFalse(paths.page.absoluteString.contains("guide"))
        for (reference, expected) in [
            ("./logo%201.png?v=2#here", "logo%201.png"),
            ("icons/a+%23%25%3F.svg", "icons/a+%23%25%3F.svg"),
            ("../base.css", "../base.css"),
            ("../../scripts/main.js", "../../scripts/main.js")
        ] {
            let url = try XCTUnwrap(URL(string: reference, relativeTo: paths.page)?.absoluteURL)
            XCTAssertEqual(paths.resource(url), .sibling(expected))
        }
    }

    func testWebPathsRejectUnrelatedURLsAndAbsolutePaths() throws
    {
        let paths = FileWebPath("site/index.html")
        XCTAssertNil(paths.resource(FileWebPath("site/index.html").page))
        for reference in [
            "https://example.com", "ws://local/x", "file:///etc/hosts", "//other/x", "/logo.png",
            "monofile://local/logo.png", "../../outside", "%2Ftmp.png", "%5Cserver", "file%3Asecret",
            "bad%00name", "a//b", "a/%2E%2E/b", "~/secret", "%2F%2Fhost/a.png", "a%FF.png"
        ] {
            let url = try XCTUnwrap(URL(string: reference, relativeTo: paths.page)?.absoluteURL)
            XCTAssertNil(paths.resource(url), reference)
        }
    }

    @MainActor func testOpeningALinkShowsItsWholeSiteAndAddressFirst() throws
    {
        let short = FileHandler.question(try XCTUnwrap(URL(string: "https://example.com/a?b=1"))) {}
        XCTAssertEqual(short.title, "Open example.com?")
        XCTAssertEqual(short.message, "https://example.com/a?b=1")
        XCTAssertEqual(short.actions.map(\.title), ["Cancel", "Open"])
        let long = "https://example.com/?" + String(repeating: "x", count: 900) + "secret"
        XCTAssertEqual(FileHandler.question(try XCTUnwrap(URL(string: long))) {}.message, long)
    }

    @MainActor func testWebKitLoadsPageAndItsSiblingFromTheDemo() async throws
    {
        let phone = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
        let files = try XCTUnwrap(phone.files(machineId: "demo", projectId: "demo", cwd: nil, sessionId: nil))
        defer { files.close() }
        files.openLink(link: try XCTUnwrap(FileLinksKt.fileLink(url: "sample.html")))
        let deadline = ContinuousClock.now + .seconds(10)
        while files.state.value.file?.asset == nil && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        let page = try XCTUnwrap(files.state.value.file)
        var failures = 0
        let handler = FileHandler(asset: try XCTUnwrap(page.asset), model: files, path: page.path) { failures += 1 }
        let web = handler.makeWebView(rules: try await FileWeb.networkBlocker())
        XCTAssertFalse(web.configuration.websiteDataStore.isPersistent)
        // The title can arrive just after the load is reported as finished.
        while (web.isLoading || web.title?.isEmpty != false) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(web.title, "Clupiler")
        let loaded = try await web.evaluateJavaScript("document.images[0].naturalWidth > 0")
        XCTAssertEqual(loaded as? Bool, true)
        let peers = try await web.evaluateJavaScript("typeof RTCPeerConnection")
        XCTAssertEqual(peers as? String, "undefined")
        XCTAssertFalse(handler.takeTap(), "A script's own click may not open the browser")
        XCTAssertEqual(failures, 0)

        // iOS ends the page's process in the background. It loads again, but only once.
        _ = try await web.evaluateJavaScript("document.title = 'Old'")
        handler.webViewWebContentProcessDidTerminate(web)
        while web.title != "Clupiler" && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(web.title, "Clupiler")
        XCTAssertEqual(failures, 0)
        handler.webViewWebContentProcessDidTerminate(web)
        XCTAssertEqual(failures, 1)

        // Stop synchronously in the first callback, as WebKit can when a sheet closes.
        let request = StoppingRequest(url: handler.paths.page)
        request.stop = { [weak request] in
            if let request {
                handler.webView(web, stop: request)
            }
        }
        handler.webView(web, start: request)
        while !request.received && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(request.received)
    }
}

@MainActor private final class StoppingRequest: NSObject, @preconcurrency WKURLSchemeTask
{
    let request: URLRequest
    var received = false
    var stop: (() -> Void)?

    init(url: URL)
    {
        request = URLRequest(url: url)
    }

    func didReceive(_ response: URLResponse)
    {
        let headers = response as? HTTPURLResponse
        let policy = headers?.value(forHTTPHeaderField: "Content-Security-Policy") ?? ""
        XCTAssertTrue(policy.contains("connect-src monofile: data: blob:"))
        received = true
        stop?()
    }

    func didReceive(_ data: Data)
    {
        XCTFail("Sent bytes after stop")
    }

    func didFinish()
    {
        XCTFail("Finished after stop")
    }

    func didFailWithError(_ error: any Error)
    {
        XCTFail("Unexpected failure \(error)")
    }
}
