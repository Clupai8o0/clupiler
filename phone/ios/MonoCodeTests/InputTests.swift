import MonoCore
import SwiftUI
import XCTest
import UIKit
@testable import MonoCode

nonisolated final class InputTests: XCTestCase {
    private func messages() -> [QueuedMessage]
    {
        ["first", " second "].map {
            QueuedMessage(id: $0, text: $0, attachments: [], error: nil, intent: nil,
                          monoSessionCompletion: nil, noteCard: nil, handoffCard: nil)
        }
    }

    @MainActor func testQueueIgnoresStreamingAndKeepsTheSharedButtonRules() throws
    {
        let state = QueueState()
        state.update(messages: messages(), status: "paused", harness: "grok", working: true)
        let first = try XCTUnwrap(state.rows.first)
        XCTAssertEqual(state.heading, "Paused · 2 waiting")
        XCTAssertTrue(state.paused)
        XCTAssertFalse(first.send)
        XCTAssertFalse(first.moveUp)
        let second = try XCTUnwrap(state.rows.last)
        XCTAssertTrue(second.moveUp)
        XCTAssertEqual(second.label, "second")
        XCTAssertEqual(second.sendLabel, "Send next")
        var publications = 0
        let watch = state.objectWillChange.sink { publications += 1 }
        state.update(messages: messages(), status: "paused", harness: "grok", working: true)
        XCTAssertEqual(publications, 0)
        XCTAssertTrue(first === state.rows.first)
        watch.cancel()
        state.update(messages: messages(), status: "active", harness: "grok", working: false)
        XCTAssertEqual(state.heading, "2 waiting")
        XCTAssertFalse(state.paused)
        XCTAssertEqual(state.rows.first?.sendLabel, "Send now")
        XCTAssertEqual(state.rows.first?.send, true)
        state.update(messages: [], status: nil, harness: "grok", working: false)
        XCTAssertTrue(state.rows.isEmpty)
    }

    @MainActor func testWaitingActionsUseTheOpenChatAndLeaveItsDraftAlone() throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        model.openChat(chat: try XCTUnwrap(model.feed.value.working.first))
        let chat = try XCTUnwrap(model.screen.value as? ScreenChat)
        let state = ComposerState(model: model, chat: chat, feed: TranscriptFeed(tap: nil))
        model.saveDraft(sessionId: chat.sessionId, text: "still typing")
        model.send(text: "second")
        model.send(text: "third")
        let third = try XCTUnwrap(model.session.value?.meta.queuedMessages.last)
        state.actOnQueue(third.id, .moveUp)
        XCTAssertEqual(model.session.value?.meta.queuedMessages.first?.text, "third")
        state.actOnQueue(third.id, .send)
        XCTAssertEqual(model.session.value?.meta.queuedMessages.map(\.text), ["second"])
        XCTAssertEqual(model.session.value?.blocks.last?.text, "third")
        let second = try XCTUnwrap(model.session.value?.meta.queuedMessages.first)
        state.actOnQueue(second.id, .edit("second, better"))
        XCTAssertEqual(model.session.value?.meta.queuedMessages.map(\.text), ["second, better"])
        XCTAssertEqual(model.session.value?.meta.queuedMessages.first?.id, second.id)
        state.actOnQueue(second.id, .remove)
        XCTAssertEqual(model.session.value?.meta.queuedMessages.count, 0)
        XCTAssertEqual(model.draft(sessionId: chat.sessionId), "still typing")
        // Sent while its editor was open: the text comes back to the message box.
        state.actOnQueue(second.id, .edit("too late"))
        XCTAssertEqual(model.takeUnsent(sessionId: chat.sessionId), "too late")
        state.actOnQueue(third.id, .keep("half an edit"))
        XCTAssertEqual(model.takeUnsent(sessionId: chat.sessionId), "half an edit")
    }

    @MainActor func testOnlyAComputerThatKnowsEditingOffersIt()
    {
        let state = QueueState()
        state.update(messages: messages(), status: nil, harness: "claude", working: true)
        XCTAssertFalse(state.rows.contains { $0.edit || $0.remove })
        state.editable = true
        XCTAssertTrue(state.rows.allSatisfy { $0.edit && $0.remove })
        XCTAssertEqual(state.rows.last?.text, " second ")
        state.editable = false
        XCTAssertFalse(state.rows.contains { $0.edit || $0.remove })
    }

    @MainActor func testTerminalRepliesUseSevenBitControlsAndKeepUTF8()
    {
        XCTAssertEqual(shellInput([0x9B, 0x36, 0x6E]), "\u{1B}[6n")
        let word = "ě😀"
        let bytes = [0, 0x9D] + Array(word.utf8) + [0x9C]
        XCTAssertEqual(shellInput(bytes.dropFirst()), "\u{1B}]\(word)\u{1B}\\")
        XCTAssertEqual(shellInput(Array(word.utf8)[...]), word)
    }

    @MainActor func testOtherFieldKeepsLiteralAnswerAcrossRecreation()
    {
        var answer = ""
        let other = OtherField(text: Binding(get: { answer }, set: { answer = $0 }))
        let field = other.makeField()
        XCTAssertEqual(field.accessibilityLabel, "Other")
        XCTAssertEqual(field.smartDashesType, .no)
        XCTAssertEqual(field.smartQuotesType, .no)
        XCTAssertEqual(field.smartInsertDeleteType, .no)
        XCTAssertEqual(field.autocapitalizationType, .none)
        field.text = "--force \"hello\""
        field.sendActions(for: .editingChanged)
        XCTAssertEqual(answer, "--force \"hello\"")
        XCTAssertEqual(other.makeField().text, answer)
    }

    @MainActor func testLiteralCommandAndKeyboardTraits()
    {
        let field = UITextView()
        ComposerText.configure(field)
        XCTAssertEqual(field.smartDashesType, .no)
        XCTAssertEqual(field.smartQuotesType, .no)
        XCTAssertEqual(field.autocorrectionType, .default)
        XCTAssertEqual(field.returnKeyType, .default)
        field.insertText("--flag \"x\"")
        XCTAssertEqual(ComposerText.message(field.text), "--flag \"x\"")
        ComposerText.set("", in: field)
        XCTAssertEqual(field.text, "")
        ComposerText.set("keep me", in: field)
        XCTAssertEqual(field.accessibilityValue, "keep me")
        XCTAssertEqual(ComposerText.message("  first\nsecond \n"), "first\nsecond")
    }

    @MainActor func testTokenEditsKeepOnlyBulletsInHiddenField()
    {
        var value = ""
        let text = Binding(get: { value }, set: { value = $0 })
        let hidden = TokenField(text: text, secure: true, focused: true, editing: { _ in }, next: {})
        let coordinator = hidden.makeCoordinator()
        let field = UITextField()
        let insert = NSRange(location: 0, length: 0)
        XCTAssertFalse(coordinator.textField(field, shouldChangeCharactersIn: insert, replacementString: "a_b"))
        XCTAssertEqual(field.text, "•••")
        let edit = NSRange(location: 1, length: 1)
        XCTAssertFalse(coordinator.textField(field, shouldChangeCharactersIn: edit, replacementString: "-"))
        XCTAssertEqual(value, "a-b")
        XCTAssertEqual(field.text, "•••")
    }

    @MainActor func testRefusalNeverReplacesNewTyping()
    {
        XCTAssertEqual(ComposerText.restoring("old", before: " \n"), "old")
        XCTAssertEqual(ComposerText.restoring("old", before: " new "), "old\n\n new ")
    }

    @MainActor func testPickUsesTheLiveFieldAndDoesNotSendOrFocus() throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        model.openChat(chat: try XCTUnwrap(model.feed.value.earlier.first))
        let chat = try XCTUnwrap(model.screen.value as? ScreenChat)
        let state = ComposerState(model: model, chat: chat, feed: TranscriptFeed(tap: nil))
        let field = UITextView()
        state.field = field
        field.text = "Typed"
        state.textViewDidChange(field)
        field.text = "Typed more"
        field.setMarkedText("かな", selectedRange: NSRange(location: 2, length: 0))
        let live = try XCTUnwrap(field.text)
        let before = model.session.value?.blocks.count
        state.pick(key: "one", text: "Ship? Today", ticked: true)
        XCTAssertEqual(state.text, live + "\nShip? Today")
        XCTAssertEqual(field.text, state.text)
        XCTAssertEqual(model.draft(sessionId: chat.sessionId), state.text)
        XCTAssertEqual(model.session.value?.blocks.count, before)
        XCTAssertFalse(field.isFirstResponder)
        state.pick(key: "one", text: "Ship? Today", ticked: false)
        XCTAssertEqual(field.text, live)

        state.pick(key: "one", text: "Ship? Today", ticked: true)
        state.send()
        XCTAssertEqual(state.text, "")
        XCTAssertEqual(state.picks.ticked.value["one"]?.boolValue, true)
        field.text = "Ship? Today"
        state.textViewDidChange(field)
        state.pick(key: "one", text: "Ship? Today", ticked: false)
        XCTAssertEqual(state.text, "Ship? Today")
        _ = model.back()
        state.pick(key: "two", text: "Wait", ticked: true)
        XCTAssertNil(state.picks.ticked.value["two"])
        XCTAssertEqual(state.text, "Ship? Today")
    }

    @MainActor func testPicksAndCustomAnswers()
    {
        var answers = QuestionAnswers()
        answers.pick("red", for: "a", multiple: false)
        answers.pick("blue", for: "a", multiple: false)
        answers.pick("blue", for: "a", multiple: false)
        answers.pick("x", for: "b", multiple: true)
        answers.pick("y", for: "b", multiple: true)
        XCTAssertEqual(answers.picks, ["a": ["blue"], "b": ["x", "y"]])
        answers.pick("x", for: "b", multiple: true)
        answers.pick("y", for: "b", multiple: true)
        answers.typed = ["a": "  ", "b": "  custom \n"]
        XCTAssertEqual(answers.picks, ["a": ["blue"]])
        XCTAssertEqual(answers.custom, ["b": "custom"])
    }

    @MainActor func testDismissalAndButtonRaceAnswersOnce() async
    {
        var answers: [Bool] = []
        func prompt() -> PhonePrompt
        {
            PhonePrompt(discarding: { value in
                answers.append(value.boolValue)
                return KotlinUnit.shared
            })
        }
        let accepted = prompt()
        let dismissal = accepted.dismissed()
        accepted.answer(true)
        let cancelled = prompt()
        await cancelled.dismissed().value
        await cancelled.dismissed().value
        await dismissal.value
        XCTAssertEqual(answers, [true, false])
    }

    @MainActor func testBackWaitsForDestinationRegardlessOfSwipeCallbackOrder() async throws
    {
        for earlyAppearance in [true, false] {
            let model = FakePhoneModel(initialScreen: ScreenProjects.shared, initialLink: LinkOnline.shared)
            let state = AppState(model: model, launch: Speed("test"))
            let project = try XCTUnwrap(model.feed.value.projects.first { $0.project.name == "monocode" })
            state.open(project)
            try await wait { state.path.count == 1 }
            let summary = try XCTUnwrap(model.sessions.value?.first)
            state.open(summary)
            try await wait { state.path.count == 2 }
            state.appeared(depth: 2)
            if earlyAppearance { state.appeared(depth: 1) }
            state.back(from: 2)
            state.back(from: 2)
            try await wait { state.path.count == 1 }
            state.back(from: 2)
            if !earlyAppearance {
                state.back(from: 1)
                state.appeared(depth: 1)
            }
            XCTAssertTrue(model.screen.value is ScreenSessions)
            state.open(summary)
            XCTAssertTrue(model.screen.value is ScreenChat)
        }
    }

    @MainActor func testChatFromATabGoesStraightBackToIt() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        let state = AppState(model: model, launch: Speed("test"))
        state.select(.more)
        XCTAssertEqual(state.tab, .more)
        let chat = try XCTUnwrap(model.feed.value.needsYou.first)
        state.open(chat)
        state.open(chat)
        try await wait { state.path.count == 1 }
        XCTAssertEqual(state.chatDepth, 1)
        state.appeared(depth: 1)
        state.back(from: 1)
        try await wait { state.path.isEmpty }
        XCTAssertEqual(state.tab, .more, "Opening a chat doesn't change the tab under it")
    }

    @MainActor func testMachinesPageOpensOverATabAndLeavesItAlone() async throws
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        let state = AppState(model: model, launch: Speed("test"))
        state.openMachines()
        XCTAssertEqual(state.path, [.machines])
        state.appeared(depth: 1)
        state.back(from: 1)
        XCTAssertEqual(state.path, [])
        XCTAssertTrue(model.screen.value is ScreenChats)
        XCTAssertEqual(state.tab, .chats)
    }

    @MainActor private func wait(until done: () -> Bool) async throws
    {
        let deadline = ContinuousClock.now + .seconds(2)
        while !done() && ContinuousClock.now < deadline {
            await Task.yield()
        }
        XCTAssertTrue(done())
    }
}
