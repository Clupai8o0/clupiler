import XCTest

final class LessonUITests: XCTestCase {
    @MainActor func testReadAnswerFinishAndUndo() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "true"]
        app.launch()
        func capture(_ name: String) {
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = name
            image.lifetime = .keepAlways
            add(image)
        }
        func tap(_ id: String) {
            let element = app.descendants(matching: .any)[id].firstMatch
            XCTAssertTrue(element.waitForExistence(timeout: 8), id)
            if !element.isHittable { app.swipeUp() }
            element.tap()
        }
        tap("tab-more")
        tap("recall")
        XCTAssertTrue(app.staticTexts["0 of 2 done"].waitForExistence(timeout: 5))
        capture("Today")
        tap("lesson-step-window")
        XCTAssertTrue(app.staticTexts["Worked example"].waitForExistence(timeout: 5))
        capture("Lesson")
        XCTAssertFalse(app.staticTexts["lesson-solution"].exists)
        tap("lesson-answer")
        app.typeText("12")
        tap("lesson-reveal")
        XCTAssertTrue(app.staticTexts["lesson-solution"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["lesson-solution"].label.hasPrefix("12."))
        capture("Answer")
        tap("lesson-done")
        XCTAssertTrue(app.buttons["Undo completion"].waitForExistence(timeout: 5))
        tap("lesson-close")
        XCTAssertTrue(app.staticTexts["1 of 2 done"].waitForExistence(timeout: 5))
        tap("lesson-step-window")
        tap("lesson-done")
        tap("lesson-close")
        XCTAssertTrue(app.staticTexts["0 of 2 done"].waitForExistence(timeout: 5))
        tap("Review")
        XCTAssertTrue(app.buttons["recall-show"].waitForExistence(timeout: 5))
    }
}
