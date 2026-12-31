import MonoCore
import XCTest
@testable import MonoCode

nonisolated final class SetupGuideTests: XCTestCase {
    @MainActor func testReplayStaysOnChatsAfterAddingAProjectAndEndsOnStart() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
        let app = AppState(model: model, launch: Speed("test"))
        XCTAssertNil(app.setupGuide)
        app.select(.more)
        app.showSetup()
        XCTAssertEqual(app.tab, .chats)
        XCTAssertNotNil(app.setupGuide?.projects)
        app.addingProject = true
        app.added(try XCTUnwrap(model.feed.value.projects.first))
        app.openAdded()
        XCTAssertFalse(app.addingProject)
        XCTAssertTrue(model.screen.value is ScreenChats)
        XCTAssertTrue(app.path.isEmpty)
        let project = try XCTUnwrap(model.feed.value.projects.last)
        let starter = SetupGuideKt.SETUP_STARTERS[1]
        model.openStarter(starter: starter, project: project)
        let sheet = try XCTUnwrap(model.newSession.value)
        XCTAssertEqual(sheet.project?.id, project.id)
        XCTAssertEqual(model.draft(sessionId: sheet.draftKey), starter.message)
        XCTAssertFalse(sheet.starting)
        XCTAssertNotNil(model.setupGuide.value)
        XCTAssertTrue(model.screen.value is ScreenChats)
        model.startNewSession(firstMessage: starter.message)
        let deadline = ContinuousClock.now + .seconds(2)
        while (app.setupGuide != nil || !(app.screen is ScreenChat)) && ContinuousClock.now < deadline {
            await Task.yield()
        }
        XCTAssertNil(app.setupGuide)
        XCTAssertTrue(app.screen is ScreenChat)
    }
}
