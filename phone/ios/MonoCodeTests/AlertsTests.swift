import MonoCore
import UIKit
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
            XCTAssertEqual(shown.userInfo["shown"] as? String, "Run tests?\nnpm test")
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
                                    needsInput: true, draft: false, runtimeMode: nil, line: "", request: request, background: 0)
        }
        XCTAssertTrue(id.stillWaiting(in: [row(7)]))
        XCTAssertFalse(id.stillWaiting(in: [row(8)]))
        XCTAssertFalse(id.stillWaiting(in: []))
        let other = try XCTUnwrap(AlertID(["m": "mac", "s": "another", "r": "run", "q": 7]))
        XCTAssertFalse(other.stillWaiting(in: Array(repeating: row(7), count: 99)))
        XCTAssertTrue(other.stillWaiting(in: Array(repeating: row(7), count: 100)))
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
        XCTAssertEqual(failure.content.userInfo["failed"] as? Bool, true)
    }

    @MainActor func testDoneRemovesOnlyItsOwnDeliveredAlert() async throws
    {
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .authorized else {
            throw XCTSkip("Alerts aren't allowed on this phone")
        }
        let name = UUID().uuidString
        func ids() async -> [String]
        {
            await center.deliveredNotifications().map(\.request.identifier).filter { $0.hasPrefix(name) }.sorted()
        }
        for number in [7, 8] {
            let message = original()
            message.userInfo = ["m": name, "s": "chat", "r": "run", "q": number]
            try await center.add(UNNotificationRequest(identifier: name + "\(number)", content: message, trigger: nil))
        }
        for _ in 0..<50 where await ids().count < 2 { try await Task.sleep(for: .milliseconds(100)) }
        let result = await withCheckedContinuation { (done: CheckedContinuation<UIBackgroundFetchResult, Never>) in
            Alerts().application(.shared, didReceiveRemoteNotification:
                ["m": name, "s": "chat", "r": "run", "q": 7, "done": true]) { done.resume(returning: $0) }
        }
        XCTAssertEqual(result, .newData)
        for _ in 0..<50 where await ids().count > 1 { try await Task.sleep(for: .milliseconds(100)) }
        let left = await ids()
        XCTAssertEqual(left, [name + "8"])
        center.removeDeliveredNotifications(withIdentifiers: left)
    }
}
