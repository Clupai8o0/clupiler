import MonoCore
import UIKit
import XCTest
@testable import MonoCode

nonisolated final class ChatActionsTests: XCTestCase {
    @MainActor private func wait(until ready: () -> Bool) async
    {
        let deadline = ContinuousClock.now + .seconds(2)
        while !ready() && ContinuousClock.now < deadline {
            await Task.yield()
        }
        XCTAssertTrue(ready())
    }

    @MainActor private func demo() throws -> (FakePhoneModel, ChatMenuItems)
    {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        let chat = try XCTUnwrap(model.feed.value.earlier.first { !$0.offline })
        return (model, try XCTUnwrap(ChatMenuItems(chat, edits: ChatEdits(model: model))))
    }

    @MainActor func testRenameRejectsBlankAndUnchangedTitlesAndKeepsItsTarget() throws
    {
        let (model, menu) = try demo()
        let edits = menu.edits
        menu.rename()
        let chat = try XCTUnwrap(edits.renaming)
        XCTAssertEqual(edits.title, chat.title)
        for name in [" \n", chat.title, "  \(chat.title) "] {
            edits.title = name
            XCTAssertNil(edits.newTitle(for: chat))
        }
        edits.title = "  Heading fixes  "
        menu.pin()
        XCTAssertEqual(edits.renaming?.id, chat.id)
        edits.save(chat)
        XCTAssertEqual(model.feed.value.pinned.first { $0.id == chat.id }?.row.title, "Heading fixes")
    }

    @MainActor func testRenamingAnOpenChatKeepsItsPageAndComposer() async throws
    {
        let (model, menu) = try demo()
        model.openChat(chat: menu.chat)
        let state = AppState(model: model, launch: Speed("test"))
        let path = state.path
        let chat = try XCTUnwrap(model.screen.value as? ScreenChat)
        let composer = ComposerState(model: model, chat: chat, feed: TranscriptFeed(tap: nil))
        menu.rename()
        menu.edits.title = "New title"
        menu.edits.save(menu.chat)
        await wait { (state.screen as? ScreenChat)?.title == "New title" }
        XCTAssertEqual(state.path, path)
        let field = UITextView()
        field.text = "Still here"
        composer.textViewDidChange(field)
        XCTAssertEqual(model.draft(sessionId: chat.sessionId), "Still here")
    }

    @MainActor func testOlderSearchHitKeepsItsMenuAfterRenameTakesItOutOfResults() async throws
    {
        let (model, menu) = try demo()
        menu.pin()
        let state = AppState(model: model, launch: Speed("test"))
        state.searchChats(menu.chat.title)
        let hit = try XCTUnwrap(state.search.value.chats.first)
        state.open(hit)
        await wait { state.screen is ScreenChat && state.machines.contains { $0.id == hit.machineId && $0.current } }
        let chat = try XCTUnwrap(state.screen as? ScreenChat)
        let feed = model.feed.value
        let outsideFeed = Feed(needsYou: [], working: [], earlier: [], projects: feed.projects,
                               machines: feed.machines, pinned: [])
        menu.rename()
        menu.edits.title = "Different name"
        menu.edits.save(hit)
        await wait { (state.screen as? ScreenChat)?.title == "Different name" && state.search.value.chats.isEmpty }
        let row = try XCTUnwrap(chat.menuRow(in: state, feed: outsideFeed, session: model.session.value?.meta))
        XCTAssertEqual(row.id, hit.id)
        XCTAssertEqual(row.title, "Different name")
        let actions = try XCTUnwrap(ChatMenuItems(row, edits: menu.edits))
        XCTAssertEqual(actions.pinLabel, "Unpin")
        actions.pin()
        await wait { state.openedRow?.row.pinned == false }
        let updated = chat.menuRow(in: state, feed: outsideFeed, session: model.session.value?.meta)
        XCTAssertEqual(ChatMenuItems(updated, edits: menu.edits)?.pinLabel, "Pin")
    }

    @MainActor func testPinMovesFromEarlierToPinnedAndBack() throws
    {
        let (model, menu) = try demo()
        XCTAssertEqual(menu.pinLabel, "Pin")
        menu.pin()
        XCTAssertFalse(model.feed.value.earlier.contains { $0.id == menu.chat.id })
        let pinned = try XCTUnwrap(model.feed.value.pinned.first { $0.id == menu.chat.id })
        let next = try XCTUnwrap(ChatMenuItems(pinned, edits: menu.edits))
        XCTAssertEqual(next.pinLabel, "Unpin")
        next.pin()
        XCTAssertTrue(model.feed.value.earlier.contains { $0.id == pinned.id })
        XCTAssertFalse(model.feed.value.pinned.contains { $0.id == pinned.id })
    }

    @MainActor func testArchiveWaitsForConfirmationThenRemovesTheChatAndClosesIt() throws
    {
        let (model, menu) = try demo()
        let chat = menu.chat
        model.searchChats(query: chat.title)
        model.openChat(chat: chat)
        menu.archive()
        XCTAssertEqual(menu.edits.archiving?.id, chat.id)
        XCTAssertTrue(model.feed.value.chatRows.contains { $0.id == chat.id })
        XCTAssertTrue(model.search.value.chats.contains { $0.id == chat.id })
        menu.edits.archiving = nil
        XCTAssertTrue(model.screen.value is ScreenChat)
        menu.archive()
        menu.edits.confirmArchive(try XCTUnwrap(menu.edits.archiving))
        XCTAssertFalse(model.feed.value.chatRows.contains { $0.id == chat.id })
        XCTAssertFalse(model.search.value.chats.contains { $0.id == chat.id })
        XCTAssertTrue(model.screen.value is ScreenChats)
    }

    @MainActor func testSearchFindsAChatAndPrefersATranscriptMatch() throws
    {
        let (model, menu) = try demo()
        model.searchChats(query: menu.chat.title)
        let hit = try XCTUnwrap(model.search.value.chats.first)
        XCTAssertEqual(hit.id, menu.chat.id)
        let snippet = "A line from the transcript"
        let result = FeedChat(machineId: hit.machineId, machine: hit.machine, project: hit.project, row: hit.row,
                              finished: hit.finished, offline: hit.offline, answering: false,
                              canChange: hit.canChange, match: snippet, agents: hit.agents)
        XCTAssertEqual(FeedChatRow(chat: result, now: .now, showsProject: true, open: {}).line, snippet)
        model.searchChats(query: "nothing like this in the demo")
        XCTAssertTrue(model.search.value.chats.isEmpty)
        model.searchChats(query: "")
        XCTAssertTrue(model.search.value.query.isEmpty)
    }

    @MainActor func testReadOnlyChatHasNoMenuActions() throws
    {
        let (_, menu) = try demo()
        let chat = menu.chat
        let readOnly = FeedChat(machineId: chat.machineId, machine: chat.machine, project: chat.project,
                                row: chat.row, finished: false, offline: false, answering: false,
                                canChange: false, match: nil, agents: [])
        XCTAssertNil(ChatMenuItems(readOnly, edits: menu.edits))
    }
}
