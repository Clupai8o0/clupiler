import MonoCore
import WebKit
import XCTest
@testable import MonoCode

nonisolated final class GamesTests: XCTestCase {
    @MainActor func testGamesOpenOfflineAndBackReturnsToMore()
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOffline(message: "Away"))
        let app = AppState(model: model, launch: Speed("test"))
        let first = GamesKt.GAMES[0]
        app.select(.more)
        app.open(.game(first))
        XCTAssertEqual(app.path, [])
        app.open(.games)
        app.open(.games)
        app.open(.game(first))
        XCTAssertEqual(app.path, [.games])
        for game in GamesKt.GAMES {
            app.appeared(depth: 1)
            app.open(.game(game))
            app.open(.game(first))
            app.open(.games)
            XCTAssertEqual(app.path, [.games, .game(game)])
            app.appeared(depth: 2)
            app.back(from: 2)
            app.back(from: 2)
            XCTAssertEqual(app.path, [.games])
        }
        app.appeared(depth: 1)
        app.back(from: 1)
        XCTAssertTrue(app.path.isEmpty)
        XCTAssertEqual(app.tab, .more)
        app.appeared(depth: 0)
        app.open(.games)
        app.appeared(depth: 1)
        app.open(.game(first))
        app.prepareForAlert()
        XCTAssertTrue(app.extra.isEmpty)
        XCTAssertEqual(app.tab, .chats)
    }

    @MainActor func testOnlyTheChosenGameCanLoad() throws
    {
        let page = "clupiler-games://local/games.html"
        for game in GamesKt.GAMES {
            let address = GameAddress(game: game, bottom: 34)
            XCTAssertEqual(address.url.absoluteString, "\(page)#\(game.id)&bottom=34")
            var request = URLRequest(url: address.url)
            XCTAssertTrue(address.serves(request))
            XCTAssertTrue(address.serves(URLRequest(url: try XCTUnwrap(URL(string: page)))))
            XCTAssertTrue(address.permits(request, mainFrame: true, download: false))
            XCTAssertFalse(address.permits(request, mainFrame: false, download: false))
            XCTAssertFalse(address.permits(request, mainFrame: true, download: true))
            request.httpMethod = "POST"
            XCTAssertFalse(address.serves(request))
            for other in [
                page + "?", page + "#other", page + "/more", "clupiler-games://local/",
                "clupiler-games://user@local/games.html", "clupiler-games://local:80/games.html",
                "clupiler-games://local/%67ames.html", "https://local/games.html", "file:///games.html"
            ] {
                let foreign = URLRequest(url: try XCTUnwrap(URL(string: other)))
                XCTAssertFalse(address.serves(foreign), other)
                XCTAssertFalse(address.permits(foreign, mainFrame: true, download: false), other)
            }
        }
    }

    @MainActor func testBundledPageKeepsSavesAndReloadsOnlyOnce() async throws
    {
        let address = GameAddress(game: GamesKt.GAMES[0], bottom: 0)
        var failures = 0
        let handler = GameHandler(address: address) { failures += 1 }
        let rules = try await FileWeb.networkBlocker()
        let web = handler.makeWebView(rules: rules)
        XCTAssertTrue(web.configuration.websiteDataStore.isPersistent)
        XCTAssertNotEqual(web.configuration.websiteDataStore, WKWebsiteDataStore.default())
        XCTAssertFalse(web.scrollView.isScrollEnabled)
        XCTAssertFalse(web.configuration.preferences.isTextInteractionEnabled)
        try await waitForPage(web, address.url)
        let background = try await web.evaluateJavaScript("getComputedStyle(document.body).backgroundColor")
        XCTAssertEqual(background as? String, "rgb(16, 16, 18)")
        let key = "game-test-\(UUID().uuidString)"
        _ = try await web.evaluateJavaScript("localStorage.setItem('\(key)', 'saved')")
        let peers = try await web.evaluateJavaScript("typeof RTCPeerConnection")
        XCTAssertEqual(peers as? String, "undefined")
        handler.update(web, covered: true, bottom: 34)
        let hidden = try await web.evaluateJavaScript("document.hidden")
        XCTAssertEqual(hidden as? Bool, true)
        let inset = try await web.evaluateJavaScript("document.querySelector('main').style.paddingBottom")
        XCTAssertEqual(inset as? String, "34px")
        handler.update(web, covered: false, bottom: 0)

        let other = GameHandler(address: address) { failures += 1 }.makeWebView(rules: rules)
        try await waitForPage(other, address.url)
        let value = try await other.evaluateJavaScript("localStorage.getItem('\(key)')")
        XCTAssertEqual(value as? String, "saved")
        _ = try await other.evaluateJavaScript("localStorage.removeItem('\(key)')")
        _ = try await web.evaluateJavaScript("window.oldPage = true")
        handler.update(web, covered: true, bottom: 0)
        handler.webViewWebContentProcessDidTerminate(web)
        try await waitForPage(web, address.url)
        let old = try await web.evaluateJavaScript("typeof window.oldPage")
        XCTAssertEqual(old as? String, "undefined")
        let covered = try await web.evaluateJavaScript("Object.hasOwn(document, 'hidden') && document.hidden")
        XCTAssertEqual(covered as? Bool, true)
        XCTAssertEqual(failures, 0)
        handler.webViewWebContentProcessDidTerminate(web)
        XCTAssertEqual(failures, 1)
    }

    @MainActor private func waitForPage(_ web: WKWebView, _ url: URL) async throws
    {
        let deadline = ContinuousClock.now + .seconds(10)
        while (web.url != url || web.isLoading) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(web.url, url)
        XCTAssertFalse(web.isLoading)
        let loaded = try await web.evaluateJavaScript("typeof window.setGameCovered")
        XCTAssertEqual(loaded as? String, "function")
    }
}
