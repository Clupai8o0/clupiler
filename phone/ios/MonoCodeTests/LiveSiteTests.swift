import MonoCore
import WebKit
import XCTest
@testable import MonoCode

nonisolated final class LiveSiteTests: XCTestCase {
    @MainActor private func wait(until ready: () -> Bool) async
    {
        let deadline = ContinuousClock.now + .seconds(20)
        while !ready() && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(ready())
    }

    @MainActor private func open(_ url: String) throws -> LiveSitePage
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        return LiveSitePage(page: Held(try XCTUnwrap(model.openSite(projectId: "mono", sessionId: nil, url: url))))
    }

    /// The page of the test before may still be letting go of the port.
    @MainActor private func opened(_ live: LiveSitePage) async throws -> LiveStateOpen
    {
        await wait {
            if live.page.value is LiveStateFailed { live.page.model?.retry() }
            return live.page.value is LiveStateOpen
        }
        return try XCTUnwrap(live.page.value as? LiveStateOpen)
    }

    @MainActor func testTheComputersPageLoadsThroughThePhone() async throws
    {
        let live = try open("http://localhost:5173/")
        defer { live.page.model?.close() }
        let web = LiveWeb(live.page.model)
        let site = try await opened(live)
        web.open(site)
        await wait { web.shown && web.title == "The garden" }
        XCTAssertEqual(web.place, "localhost:5173")
        XCTAssertNil(web.problem)
        let words = try await web.view.evaluateJavaScript("document.body.innerText") as? String
        XCTAssertEqual(words?.contains("The first peas are up."), true)
    }

    @MainActor func testASiteKeepsItsOwnLocalName() async throws
    {
        let live = try open("http://shop.localhost:5173/")
        defer { live.page.model?.close() }
        let web = LiveWeb(live.page.model)
        web.open(try await opened(live))
        await wait { web.shown && web.title == "The garden" }
        XCTAssertEqual(web.place, "shop.localhost:5173")
        XCTAssertNil(web.problem)
    }

    @MainActor func testOnlyANewOpeningLoadsThePageAgain() async throws
    {
        let live = try open("http://localhost:5173/")
        defer { live.page.model?.close() }
        let web = LiveWeb(live.page.model)
        let site = try await opened(live)
        web.open(site)
        await wait { web.title == "The garden" && !web.view.isLoading }
        _ = try await web.view.evaluateJavaScript("document.title = 'Changed'; true")
        await wait { web.title == "Changed" }
        // The computer was away for a moment. What the person did on the page has to survive that.
        web.open(site)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(web.title, "Changed")
        web.open(LiveStateOpen(url: site.url))
        await wait { web.title == "The garden" }
    }

    @MainActor func testAPortThatIsNotOursStaysClosed() async throws
    {
        let live = try open("http://localhost:4999/")
        await wait { live.page.value is LiveStateFailed }
        let failed = try XCTUnwrap(live.page.value as? LiveStateFailed)
        XCTAssertFalse(failed.text.isEmpty)
        XCTAssertTrue(failed.request.contains("localhost:4999"))
    }

    @MainActor func testComputersDoNotShareWhatAPageStored()
    {
        XCTAssertEqual(LiveWeb.storage("one"), LiveWeb.storage("one"))
        XCTAssertNotEqual(LiveWeb.storage("one"), LiveWeb.storage("two"))
    }

    @MainActor func testTheListFollowsWhatRuns() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        let shelf = ChatShelf()
        XCTAssertFalse(shelf.live)
        let watching = Task { await shelf.watchSites(model.sites(projectId: "mono", sessionId: nil)) }
        await wait { shelf.sites?.isEmpty == false }
        XCTAssertTrue(shelf.live)
        XCTAssertEqual(shelf.sites?.first?.port, 5173)
        XCTAssertEqual(shelf.sites?.first?.detail, "node in web")
        XCTAssertEqual(shelf.sites?.first?.url, "http://localhost:5173/")
        watching.cancel()
        await shelf.watchSites(nil)
        XCTAssertFalse(shelf.live)
        XCTAssertNil(shelf.sites)
    }
}
