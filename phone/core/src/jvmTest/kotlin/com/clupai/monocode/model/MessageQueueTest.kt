package com.clupai.monocode.model

import com.clupai.monocode.core.MonoSessionCompletion
import com.clupai.monocode.core.QueuedAttachment
import com.clupai.monocode.core.QueuedCard
import com.clupai.monocode.core.QueuedMessage
import com.clupai.monocode.core.SessionMeta
import com.clupai.monocode.core.session
import org.junit.Assert.*
import org.junit.Test

class MessageQueueTest
{
    private val messages = listOf(QueuedMessage("a", " first "), QueuedMessage("b", "second", error = "Try again"))

    @Test fun aReorderNeedsOurReceiptButADeliveryOrNewErrorCanArriveFirst()
    {
        val queue = messages + QueuedMessage("c", "third")
        fun chat(order: List<QueuedMessage>) = session(5).copy(meta = SessionMeta("s", harness = "grok", queuedMessages = order))
        val next = chat(queue).queueChange("c", QueueOp.Send, false)!!
        val move = chat(queue).queueChange("c", QueueOp.Up, false)!!
        val reordered = chat(listOf(queue[0], queue[2], queue[1]))
        assertFalse(move.shown(reordered, null))
        assertFalse(move.shown(reordered, 6))
        assertTrue(move.shown(reordered, 5))
        assertFalse(next.shown(reordered, 5))
        assertTrue(next.shown(chat(queue.reversed()), 5))
        assertFalse(next.shown(chat(messages), 6))
        assertTrue(next.shown(chat(messages), null))
        val retry = chat(messages).queueChange("b", QueueOp.Send, false)!!
        assertFalse(retry.shown(chat(messages), null))
        assertTrue(retry.shown(chat(listOf(messages[0], messages[1].copy(error = "Refused"))), null))
    }

    @Test fun editsNeedMatchingTextAtTheReceiptAndBothActionsFinishWhenTheRowLeaves()
    {
        val chat = session(5).copy(meta = SessionMeta("s", queuedMessages = messages))
        val edited = chat.copy(meta = chat.meta.copy(queuedMessages = listOf(messages.first().copy(text = "new"))))
        val gone = chat.copy(meta = SessionMeta("s"))
        val edit = chat.queueChange("a", QueueOp.Edit("new"), true)!!
        val remove = chat.queueChange("a", QueueOp.Remove, true)!!
        assertFalse(edit.shown(chat, 5))
        assertFalse(edit.shown(edited, null))
        assertFalse(edit.shown(edited, 6))
        assertTrue(edit.shown(edited, 5))
        assertFalse(remove.shown(edited, 5))
        assertTrue(remove.shown(gone, null))
        assertTrue(edit.shown(gone, null))
        assertNull(chat.queueChange("a", QueueOp.Edit(" first "), true))
        assertNull(chat.queueChange("a", QueueOp.Edit("new"), false))
        assertNull(chat.queueChange("a", QueueOp.Remove, false))
        assertTrue(queuedRows(messages, "codex", false, false).none { it.edit || it.remove })
    }

    @Test fun aMessageWithACardOrFilesCanLoseItsText()
    {
        val card = QueuedCard("Plan")
        val files = listOf(QueuedAttachment("a.png"))
        val rows = queuedRows(listOf(QueuedMessage("plain", "hi"), QueuedMessage("card", "hi", noteCard = card),
            QueuedMessage("files", "hi", attachments = files), QueuedMessage("only", noteCard = card)), "codex", false, true)
        assertEquals(listOf(false, true, true, true), rows.map { it.canBeBlank })
        assertEquals(listOf(true, true, true, false), rows.map { it.edit })
    }

    @Test fun theTitleCountsWhatWaitsAndSaysWhenItIsPaused()
    {
        assertEquals("1 waiting", queueTitle(1, null))
        assertEquals("3 waiting", queueTitle(3, "resuming"))
        assertEquals("Paused · 2 waiting", queueTitle(2, "paused"))
    }

    @Test fun labelsKeepUserTextAndHideInternalReports()
    {
        val file = QueuedAttachment("a.png")
        val rows = queuedRows(messages + listOf(
            QueuedMessage("1", " ", listOf(file)),
            QueuedMessage("2", attachments = listOf(file, file)),
            QueuedMessage("3", noteCard = QueuedCard(title = "A note")),
            QueuedMessage("4", handoffCard = QueuedCard(brief = "For later")),
            QueuedMessage("5", "internal", monoSessionCompletion = MonoSessionCompletion("Index", "failed")),
            QueuedMessage("6", "internal", monoSessionCompletion = MonoSessionCompletion(sessionCount = 3)),
        ), "claude", working = true, editable = true)
        assertTrue(rows.all { it.remove })
        assertEquals(" first ", rows.first().text)
        assertTrue(rows.take(4).all { it.edit })
        assertTrue(rows.drop(4).none { it.edit })
        assertEquals(listOf("first", "second", "1 attachment", "2 attachments", "A note", "For later",
            "Session failed: Index", "3 sessions finished"), rows.map { it.label })
        assertEquals("Try again", rows[1].error)
        assertFalse(rows.first().moveUp)
        assertTrue(rows.drop(1).all { it.moveUp })
        assertTrue(rows.take(6).all { it.send && it.sendLabel == "Send now" })
        assertTrue(rows.takeLast(2).none { it.send })
    }

    @Test fun onlyAnAgentThatCanTakeItNowOffersToSendTheFirstWhileWorking()
    {
        for (agent in listOf("grok", "devin", "fx", "antigravity", "deepseek", "acp-kimi-code")) {
            val rows = queuedRows(messages, agent, working = true, editable = false)
            assertFalse(rows.first().send)
            assertTrue(rows.last().send)
            assertEquals("Send next", rows.last().sendLabel)
            assertTrue(queuedRows(messages, agent, false, false).all { it.send && it.sendLabel == "Send now" })
        }
        for (message in listOf(QueuedMessage("c", " /test"), QueuedMessage("c", intent = "plan"),
            QueuedMessage("c", intent = "build"), QueuedMessage("c", intent = "orchestrate"))) {
            assertFalse(queuedRows(listOf(message), "codex", true, false).single().send)
            assertEquals("Send next", queuedRows(messages + message, "codex", true, false).last().sendLabel)
        }
        assertTrue(queuedRows(listOf(QueuedMessage("c", "/tmp/log")), "codex", true, false).single().send)
    }
}
