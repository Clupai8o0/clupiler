package com.clupai.monocode.ui

import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.model.ChatSearch
import com.clupai.monocode.model.FakePhoneModel
import com.clupai.monocode.model.Screen
import com.clupai.monocode.model.projectChat
import org.junit.Assert.*
import org.junit.Test

class ChatActionsTest
{
    @Test
    fun renameNeedsANewTitleAndSearchPrefersTheSnippet()
    {
        assertFalse(canSaveTitle("Plan", "  "))
        assertFalse(canSaveTitle("Plan", " Plan "))
        assertFalse(canSaveTitle("Plan", "x".repeat(201)))
        assertTrue(canSaveTitle("Plan", "Plans"))
        val waiting = chat(row(needsInput = true, line = "old")).copy(match = "A line in the conversation")
        assertEquals("A line in the conversation", rowLine(waiting, showsProject = true))
    }

    @Test
    fun searchPinRenameAndArchiveShareOneChatBetweenScreens()
    {
        val model = FakePhoneModel(Screen.Chats)
        val ui = PhoneUi(model)
        model.searchChats("MONOCODE kept")
        val found = model.search.value.chats.single()
        assertEquals("sess-3", found.row.id)
        assertTrue(found.canChange)
        model.pinChat(found, true)
        assertTrue(model.search.value.chats.single().row.pinned)
        assertEquals(found.id, model.feed.value.pinned.single().id)
        assertFalse(model.feed.value.earlier.any { it.id == found.id })
        ui.openChat(model.feed.value.pinned.single())
        model.renameChat(found, "  Flight notes ")
        assertEquals("Flight notes", (model.screen.value as Screen.Chat).title)
        assertEquals("Flight notes", model.session.value!!.meta.title)
        ui.back()
        model.searchChats("flight")
        val renamed = model.search.value.chats.single()
        assertEquals("Flight notes", renamed.title)
        ui.select(HomeTab.Projects)
        val project = model.feed.value.projects.first { it.project.id == renamed.row.projectId }
        ui.open(project)
        model.pinChat(renamed, false)
        assertTrue(model.feed.value.pinned.isEmpty())
        val summary = model.sessions.value!!.single { it.id == found.row.id }
        assertFalse(summary.pinned)
        assertEquals("Flight notes", summary.title)
        ui.openChat(model.projectChat(project, summary))
        model.archiveChat(renamed)
        assertEquals(Screen.Sessions(project.project), model.screen.value)
        assertTrue(model.sessions.value!!.none { it.id == summary.id })
        assertTrue(model.feed.value.rows().none { it.id == found.id })
        assertEquals(ChatSearch("flight"), model.search.value)
        model.searchChats("")
        assertEquals(ChatSearch(), model.search.value)
    }

    @Test
    fun offlineAndRunningChatsStayPutAndOlderRowsUseTheProjectMachine()
    {
        val model = FakePhoneModel(Screen.Chats)
        val feed = model.feed.value
        val offline = feed.earlier.first { it.offline }
        model.renameChat(offline, "Not sent")
        assertEquals("Open Clupiler on ${offline.machine} to change this chat", model.notice.value)
        model.archiveChat(feed.working.first())
        assertEquals("This chat is still running. Stop it first", model.notice.value)
        assertEquals(feed, model.feed.value)
        val busy = feed.working.first()
        model.openChat(busy)
        model.stop(busy.row.runId!!)
        assertEquals(0, model.feed.value.projects.single { it.project.id == busy.row.projectId }.working)
        model.archiveChat(busy)
        assertEquals(Screen.Chats, model.screen.value)
        assertFalse(model.feed.value.rows().any { it.id == busy.id })
        val project = feed.projects.first()
        val old = model.projectChat(project, SessionSummary("old", project.project.id, "Old", pinned = true))
        assertTrue(old.canChange && old.row.pinned)
        assertEquals(project.machineId, old.machineId)
    }
}
