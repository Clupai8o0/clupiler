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
        val next = chat(queue).queueChange("c", move = false)!!
        val move = chat(queue).queueChange("c", move = true)!!
        val reordered = chat(listOf(queue[0], queue[2], queue[1]))
        assertFalse(move.shown(reordered, null))
        assertFalse(move.shown(reordered, 6))
        assertTrue(move.shown(reordered, 5))
        assertFalse(next.shown(reordered, 5))
        assertTrue(next.shown(chat(queue.reversed()), 5))
        assertFalse(next.shown(chat(messages), 6))
        assertTrue(next.shown(chat(messages), null))
        val retry = chat(messages).queueChange("b", move = false)!!
        assertFalse(retry.shown(chat(messages), null))
        assertTrue(retry.shown(chat(listOf(messages[0], messages[1].copy(error = "Refused"))), null))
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
        ), "claude", working = true)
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
        for (agent in listOf("grok", "devin", "fx", "antigravity")) {
            val rows = queuedRows(messages, agent, working = true)
            assertFalse(rows.first().send)
            assertTrue(rows.last().send)
            assertEquals("Send next", rows.last().sendLabel)
            assertTrue(queuedRows(messages, agent, working = false).all { it.send && it.sendLabel == "Send now" })
        }
        for (message in listOf(QueuedMessage("c", " /test"), QueuedMessage("c", intent = "plan"),
            QueuedMessage("c", intent = "build"), QueuedMessage("c", intent = "orchestrate"))) {
            assertFalse(queuedRows(listOf(message), "codex", working = true).single().send)
            assertEquals("Send next", queuedRows(messages + message, "codex", working = true).last().sendLabel)
        }
        assertTrue(queuedRows(listOf(QueuedMessage("c", "/tmp/log")), "codex", working = true).single().send)
    }
}
