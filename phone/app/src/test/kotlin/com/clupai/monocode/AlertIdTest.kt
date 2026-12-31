package com.clupai.monocode

import com.clupai.monocode.core.ChatRequest
import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.model.AlertLookup
import com.clupai.monocode.model.AlertText
import com.clupai.monocode.model.FakePhoneModel
import com.clupai.monocode.model.Screen
import com.clupai.monocode.model.stillWaiting
import com.clupai.monocode.ui.HomeTab
import com.clupai.monocode.ui.PhoneUi
import org.junit.Assert.*
import org.junit.Test

class AlertIdTest
{
    private val fields = mapOf("m" to "machine", "s" to "node:a:b", "r" to "turn-1", "q" to "0")
    private val id = AlertId.read(fields::get)!!

    @Test fun acceptsOnlyCompleteIdsAndSafeIntegers()
    {
        fun read(number: String) = AlertId.read((fields + ("q" to number))::get)
        for (field in fields.keys) {
            assertNull(AlertId.read((fields - field)::get))
            assertNull(AlertId.read((fields + (field to ""))::get))
            assertNull(AlertId.read((fields + (field to "a/b"))::get))
        }
        for (number in listOf("true", "-1", "+1", " 1", "1\n", "1.0", "1e2", "9007199254740992", "9".repeat(20))) {
            assertNull(read(number))
        }
        assertEquals(0, id.number)
        assertEquals(Int.MAX_VALUE, read(Int.MAX_VALUE.toString())?.number)
        val largest = read("9007199254740991")!!
        assertEquals(9_007_199_254_740_991L, largest.request)
        assertNull(largest.number)
    }

    @Test fun tagsReplaceOnlyTheSameRequestAndGroupingIgnoresTheRun()
    {
        assertEquals(id.tag, AlertId.read(fields::get)?.tag)
        assertEquals(64, id.tag.length)
        val other = listOf(id.copy(machine = "other"), id.copy(chat = "other"), id.copy(run = "other"),
            id.copy(request = 1), id.copy(request = 1L shl 32))
        assertEquals(6, (other + id).map { it.tag }.distinct().size)
        assertEquals(3, (other + id).map { it.group }.distinct().size)
        assertNotEquals(id.copy(chat = "a:b", run = "c").tag, id.copy(chat = "a", run = "b:c").tag)
    }

    @Test fun aWithdrawalCanArriveFirstButDoesNotHideALaterOccurrence()
    {
        assertTrue(outdated(10, 11, 0))
        assertTrue(outdated(10, 10, 0))
        assertTrue(outdated(10, 0, 30))
        assertFalse(outdated(30, 20, 30))
        assertFalse(outdated(12, 11, 0))
        assertFalse(outdated(10, 0, 0))
        assertFalse(outdated(0, 0, 0))
    }

    @Test fun oneAnswerAtATimeAndOnlyItsOwnCompletionCounts()
    {
        val answers = AlertAnswers()
        val first = answers.begin(id.tag, 10)!!
        assertNull(answers.begin(id.tag, 10))
        assertTrue(answers.pending(id.tag))
        assertNull(answers.begin(id.tag, 12))
        assertTrue(answers.finish(id.tag, first))
        assertFalse(answers.finish(id.tag, first))

        val second = answers.begin(id.tag, 20)!!
        answers.cancel(id.tag, 25)
        assertFalse(answers.pending(id.tag))
        val third = answers.begin(id.tag, 30)!!
        assertFalse(answers.finish(id.tag, second))
        answers.cancel(id.tag, 25)
        assertTrue(answers.finish(id.tag, third))

        val fourth = answers.begin(id.tag, 40)!!
        answers.cancel(id.tag, 41)
        assertFalse(answers.finish(id.tag, fourth))
    }

    @Test fun onlyTheFetchedApprovalGetsButtons()
    {
        fun content(kind: String, allowed: Boolean, body: String = "  first\nsecond") =
            alertContent(AlertLookup(AlertText("title", body, kind, allowed)))
        assertEquals(AlertContent("  first\nsecond", "title", true), content("approval", true))
        assertFalse(content("question", true).buttons)
        assertFalse(content("approval", false).buttons)
        assertEquals(AlertContent(), content("approval", true, ""))
        assertEquals(AlertContent(), alertContent(null))
        assertTrue(alertContent(AlertLookup(null)).ended)
    }

    @Test fun aFullListMayOmitAWaitingChat()
    {
        val request = ChatRequest("approval", id.run, 0)
        val row = ChatRow(id.chat, "p", needsInput = true, request = request)
        fun waiting(vararg rows: ChatRow) = stillWaiting(rows.toList(), id.chat, id.run, id.request)
        assertTrue(waiting(row))
        assertTrue(waiting(row.copy(request = null)))
        assertFalse(waiting(row.copy(needsInput = false)))
        assertFalse(waiting(row.copy(request = request.copy(requestId = 1))))
        assertFalse(waiting(row.copy(request = request.copy(runId = "later"))))
        assertFalse(waiting())
        assertTrue(waiting(*Array(100) { row.copy(id = it.toString()) }))
    }

    @Test fun permissionDependsOnACapableMachineAndAnUndecidedPerson()
    {
        assertTrue(shouldAsk(true, true, true, null))
        assertFalse(shouldAsk(false, true, true, null))
        assertFalse(shouldAsk(true, false, true, null))
        assertFalse(shouldAsk(true, true, false, null))
        assertFalse(shouldAsk(true, true, true, true))
        assertEquals("Not set up in this build", AlertSettings().detail)
        assertEquals("Set up on your computer first", AlertSettings(configured = true).detail)
        assertEquals("Off in Android settings", AlertSettings(configured = true, denied = true).detail)
        assertNull(AlertSettings(configured = true, enabled = true).detail)
    }

    @Test fun setupWaitsForAllowAndRemembersStayQuiet()
    {
        assertFalse(shouldAsk(true, true, true, null, automatic = false))
        assertTrue(shouldAsk(true, true, true, null, automatic = false, allow = true))
        assertFalse(shouldAsk(true, true, true, false))
        assertTrue(shouldAsk(true, true, true, false, allow = true))
        assertFalse(shouldAsk(true, true, true, true, allow = true))
        assertFalse(shouldAsk(true, false, true, null, allow = true))
    }

    @Test fun aTapClosesExtraPagesAndSheets()
    {
        val ui = PhoneUi(FakePhoneModel(Screen.Chats), HomeTab.More, machinesOpen = true, coursesOpen = true,
            addingMachine = true, addingProject = true)
        var covered = true
        ui.closeCover = { covered = false }
        ui.prepareForAlert()
        assertFalse(covered)
        assertEquals(HomeTab.Chats, ui.tab)
        assertFalse(ui.machinesOpen || ui.coursesOpen || ui.addingProject || ui.addingMachine)
    }
}
