import MonoCore
import XCTest
@testable import MonoCode

nonisolated final class ProjectArchiveTests: XCTestCase {
    @MainActor func testArchiveOnlyRemovesAnIdleOnlineProject() throws
    {
        let model = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
        let projects = model.feed.value.projects
        let busy = try XCTUnwrap(projects.first { $0.project.name == "monocode" })
        let offline = try XCTUnwrap(projects.first { $0.offline })
        let quiet = try XCTUnwrap(projects.first { $0.project.name == "yap" })
        model.archiveProject(project: busy)
        XCTAssertEqual(model.notice.value as String?, "A chat is still running in this project")
        model.archiveProject(project: offline)
        XCTAssertEqual(model.notice.value as String?, "Open MonoCode on \(offline.machine) to archive this project")
        XCTAssertEqual(model.feed.value.projects, projects)
        model.archiveProject(project: quiet)
        model.archiveProject(project: quiet)
        XCTAssertEqual(model.feed.value.projects, projects.filter { $0.id != quiet.id })
        XCTAssertTrue(model.screen.value is ScreenProjects)
    }
}
