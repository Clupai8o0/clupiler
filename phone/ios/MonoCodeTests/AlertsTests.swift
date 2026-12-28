import MonoCore
import UserNotifications
import XCTest
@testable import MonoCode

nonisolated final class AlertsTests: XCTestCase {
    private var info: [AnyHashable: Any] { ["m": "mac", "s": "chat", "r": "run", "q": 7] }

    private func original() -> UNMutableNotificationContent
    {
        let message = UNMutableNotificationContent()
        message.body = "A chat needs you"
        message.userInfo = info
        message.threadIdentifier = "thread"
        return message
    }

    func testOnlyACompleteAnswerableApprovalGetsActions()
    {
        let message = original()
        for (kind, answer, category) in [("approval", true, "approval"), ("approval", false, "question"),
                                        ("question", false, "question"), ("question", true, "question")] {
            let fetched = AlertText(title: "Build", text: "Run tests?\nnpm test", kind: kind, canAnswer: answer)
            let shown = AlertPayload.content(message, fetched: fetched)
            XCTAssertEqual(shown.categoryIdentifier, category)
            XCTAssertEqual(shown.title, "Build")
            XCTAssertEqual(shown.body, "Run tests?\nnpm test")
            XCTAssertEqual(shown.threadIdentifier, message.threadIdentifier)
            XCTAssertEqual(AlertID(shown.userInfo), AlertID(info))
        }
        XCTAssertEqual(message.body, "A chat needs you")
        XCTAssertTrue(message.categoryIdentifier.isEmpty)
    }

    func testFailureTimeoutAndEndedRequestKeepOnlyThePlainAlert()
    {
        let message = original()
        message.categoryIdentifier = "approval"
        for result in [nil, AlertText(title: "Build", text: "", kind: "approval", canAnswer: true)] {
            let shown = AlertPayload.content(message, fetched: result)
            XCTAssertTrue(shown.categoryIdentifier.isEmpty)
            XCTAssertTrue(shown.title.isEmpty)
            XCTAssertEqual(shown.body, "A chat needs you")
        }
    }

    @MainActor func testBothButtonsRequireAuthenticationInTheBackground() throws
    {
        let category = try XCTUnwrap(Alerts.categories.first { $0.identifier == "approval" })
        XCTAssertEqual(category.actions.map(\.title), ["Allow", "Deny"])
        XCTAssertEqual(category.actions.first?.options, [.authenticationRequired])
        XCTAssertEqual(category.actions.last?.options, [.authenticationRequired, .destructive])
        let question = try XCTUnwrap(Alerts.categories.first { $0.identifier == "question" })
        XCTAssertTrue(question.actions.isEmpty)
    }

    func testDoneMatchesAllFourIDsAndOnlyAnIntegerRequest() throws
    {
        var done = info
        XCTAssertNil(AlertID.done(done))
        done["done"] = true
        let id = try XCTUnwrap(AlertID.done(done))
        XCTAssertTrue(id.matches(original()))
        for key in ["m", "s", "r", "q"] {
            let other = original()
            var fields = info
            if key == "q" { fields[key] = 8 } else { fields[key] = "another" }
            other.userInfo = fields
            XCTAssertFalse(id.matches(other))
            fields.removeValue(forKey: key)
            XCTAssertNil(AlertID(fields))
        }
        done["q"] = Int64(Int32.max) + 1
        let large = try XCTUnwrap(AlertID.done(done))
        XCTAssertNil(Int32(exactly: large.request))
        XCTAssertFalse(large.matches(original()))
        for value: Any in [true, -1, "7", 7.5, Int64.max] {
            done["q"] = value
            XCTAssertNil(AlertID.done(done))
        }
    }

    @MainActor func testOnlyFreshMatchingRequestsStayDelivered() throws
    {
        let id = try XCTUnwrap(AlertID(info))
        func row(_ number: Int32) -> MonoCore.ChatRow
        {
            let request = ChatRequest(kind: "approval", runId: "run", requestId: number, title: "Build",
                                      detail: nil, cut: false, question: nil, count: 1)
            return MonoCore.ChatRow(id: "chat", projectId: "p", title: "", harness: "", model: nil,
                                    status: "running", revision: 1, runId: "run", updatedAt: 0, pinned: false,
                                    needsInput: true, draft: false, runtimeMode: nil, line: "", request: request)
        }
        XCTAssertTrue(id.stillWaiting(in: [row(7)]))
        XCTAssertFalse(id.stillWaiting(in: [row(8)]))
        XCTAssertFalse(id.stillWaiting(in: []))
    }

    @MainActor func testEnvironmentComesFromProfileEntitlements() throws
    {
        for value in ["development", "production"] {
            let plist = try PropertyListSerialization.data(fromPropertyList: [
                "Name": "development", "Entitlements": ["aps-environment": value]
            ], format: .xml, options: 0)
            let wrapped = Data([0x30, 0xff, 0x00]) + plist + Data([0xfe, 0xf1])
            XCTAssertEqual(PushEnvironment.read(wrapped), value)
        }
        XCTAssertEqual(PushEnvironment.read(nil), "production")
        XCTAssertEqual(PushEnvironment.read(Data("<plist>development</plist>".utf8)), "production")
    }

    @MainActor func testFailedAnswerOpensTheOriginalChatWithoutRepeatingActions() throws
    {
        let id = try XCTUnwrap(AlertID(info))
        let failure = id.failure()
        XCTAssertNil(failure.trigger)
        XCTAssertEqual(failure.content.body, "Your answer didn't get through. Open the chat.")
        XCTAssertTrue(failure.content.categoryIdentifier.isEmpty)
        XCTAssertTrue(id.matches(failure.content))
    }
}
