import MonoCore
import SwiftUI
import XCTest
@testable import MonoCode

nonisolated final class RecallTests: XCTestCase {
    @MainActor func testLessonOnDevice() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        model.openRecall()
        let app = AppState(model: model, launch: Speed("lesson"))
        let first = try XCTUnwrap(app.recall.today.first)
        XCTAssertEqual(first.step.lesson?.question, "The next number is 6. What is the new sum?")
        let selection = LessonSelection(pack: first.pack, step: first.step.id)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let reader = UIHostingController(rootView: LessonReader(selection: selection)
            .environmentObject(app).preferredColorScheme(.dark))
        window.rootViewController = reader
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(500))
        let view = try XCTUnwrap(reader.view)
        XCTAssertGreaterThan(view.bounds.height, 0)
        let image = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
            XCTAssertTrue(view.drawHierarchy(in: view.bounds, afterScreenUpdates: true))
        }
        let snapshot = XCTAttachment(image: image)
        snapshot.name = "Lesson reader"
        snapshot.lifetime = .keepAlways
        add(snapshot)
        model.setLessonDone(item: first, done: true)
        for _ in 0..<50 where app.recall.today.first?.step.done != true {
            try await Task.sleep(for: .milliseconds(20))
        }
        let updated = try XCTUnwrap(app.recall.today.first)
        XCTAssertTrue(updated.step.done)
        XCTAssertEqual(app.recall.courses.first?.done, 2)
        model.setLessonDone(item: updated, done: false)
        XCTAssertEqual(model.recall.value.today.first?.step.done, false)
        XCTAssertEqual(model.recall.value.queue?.items.count, 2)
    }

    @MainActor func testLabels()
    {
        XCTAssertEqual(RecallText.count(total: 3, fresh: 0), "3 due")
        XCTAssertEqual(RecallText.count(total: 5, fresh: 2), "3 due · 2 new")
        XCTAssertEqual(RecallText.count(total: 1, fresh: 1), "0 due · 1 new")
        XCTAssertEqual(RecallText.offline(1), "Offline. 1 change will sync later.")
        XCTAssertEqual(RecallText.offline(0), "Offline. Showing saved lessons and reviews.")
        XCTAssertEqual(RecallText.kind("watch"), "Watch it")
        XCTAssertEqual(RecallText.kind("pattern"), "Which pattern?")
        XCTAssertEqual(RecallText.kind("custom"), "custom")
        XCTAssertEqual(RecallText.schedule(nil), "No more reviews scheduled")
        let formatted = DateFormatter.localizedString(from: Date(timeIntervalSince1970: 60),
                                                       dateStyle: .medium, timeStyle: .short)
        XCTAssertEqual(RecallText.schedule(60_000), "Next card due " + formatted)
    }

    @MainActor func testWatchRevealsOneLineIncludingInteriorBlanks()
    {
        let watch = RecallAnswer(kind: "watch", answer: "Read 3\r\n\rAdd 5\n\n")
        XCTAssertEqual(watch.lines.count, 3)
        XCTAssertEqual(watch.visible(0), "")
        XCTAssertEqual(watch.visible(1), "Read 3")
        XCTAssertEqual(watch.visible(2), "Read 3\n")
        XCTAssertEqual(watch.visible(3), "Read 3\n\nAdd 5")
        XCTAssertEqual(RecallAnswer(kind: "watch", answer: "\n").lines, [""])
        let pattern = RecallAnswer(kind: "pattern", answer: "one\ntwo\n")
        XCTAssertEqual(pattern.lines.count, 1)
        XCTAssertEqual(pattern.visible(1), "one\ntwo\n")
    }

    @MainActor func testCoursesPopKeepsRecallAndIgnoresDuplicateBack()
    {
        let model = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
        model.openRecall()
        let app = AppState(model: model, launch: Speed("test"))
        app.appeared(depth: 1)
        app.openCourses()
        XCTAssertEqual(app.path, [.recall, .courses])
        app.appeared(depth: 2)
        app.back(from: 2)
        app.back(from: 2)
        XCTAssertEqual(app.path, [.recall])
        XCTAssertTrue(model.screen.value is ScreenRecall)
        app.appeared(depth: 1)
        app.back(from: 1)
        XCTAssertTrue(model.screen.value is ScreenProjects)
    }

    @MainActor func testNewChatWaitsForDismissalAndKeepsProject() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
        let project = try XCTUnwrap(model.projects.value?.first)
        model.openProject(project: project)
        let app = AppState(model: model, launch: Speed("test"))
        app.appeared(depth: 1)
        model.openNewSession()
        app.sheetAppeared()
        let message = "hello from the phone"
        model.startNewSession(firstMessage: message)
        let chat = try XCTUnwrap(model.screen.value as? ScreenChat)
        await Task.yield()
        let page = try XCTUnwrap(app.project)
        XCTAssertEqual(page.project, project)
        XCTAssertEqual(app.path, [.project(page)])
        app.sheetDismissed()
        app.back(from: 1)
        app.appeared(depth: 2)
        XCTAssertEqual(app.path, [.project(page), .chat(chat)])
        XCTAssertEqual(model.session.value?.blocks.first?.text, message)
        app.back(from: 2)
        XCTAssertTrue(model.screen.value is ScreenSessions)
    }
}
