package com.clupai.monocode.ui

import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import com.clupai.monocode.core.QueuedMessage
import com.clupai.monocode.core.SessionMeta
import org.junit.Assert.*
import org.junit.Test

class MessageQueueTest
{
    @Test fun aPausedQueueShowsTheErrorAndResumesWithTheSameRows()
    {
        assertTrue(MessageQueue(null, false, false).rows.isEmpty())
        val meta = SessionMeta("s", harness = "devin", queueStatus = "paused",
            queuedMessages = listOf(QueuedMessage("a", "hello", error = "Refused"), QueuedMessage("b", "again")))
        val paused = MessageQueue(meta, false, editable = false)
        assertTrue(paused.rows.none { it.edit || it.remove })
        assertEquals("Paused · 2 waiting", paused.heading)
        assertEquals("Refused", paused.rows.first().error)
        assertEquals("Send now", paused.rows.first().sendLabel)
        val active = MessageQueue(meta.copy(queueStatus = "resuming"), true, editable = true)
        assertTrue(active.rows.all { it.edit && it.remove })
        assertEquals("2 waiting", active.heading)
        assertFalse(active.rows.first().send)
        assertEquals("Send next", active.rows.last().sendLabel)
    }

    @Test fun saveNeedsAChangeAndBigTextsStayOutOfTheBundle()
    {
        val editor = QueueEditor("m", " hello ", false, " hello ")
        assertEquals(7, editor.field.selection.start)
        assertFalse(editor.canSave(true))
        editor.field = TextFieldValue("  ")
        assertFalse(editor.canSave(true))
        assertTrue(QueueEditor("m", "hello", true, "").canSave(true))
        editor.field = TextFieldValue("x".repeat(20_000))
        assertFalse(editor.canSave(false))
        assertTrue(editor.canSave(true))
        assertEquals(editor.field.text, editor.saved().last())
        val big = "x".repeat(20_001)
        editor.field = TextFieldValue(big)
        assertTrue(editor.saved().isEmpty())
        assertFalse(QueueEditor("m", big, false, "fixed").saved().contains(big))
    }

    @Test fun theKeyboardLeavesRoomForATapAndTheFourthRowPeeksOut()
    {
        assertEquals(48.dp, queueHeight(110.dp))
        assertEquals(100.dp, queueHeight(250.dp))
        assertEquals(48.dp, queueHeight(320.dp, question = true))
        assertEquals(164.dp, queueHeight(600.dp))
    }

    @Test fun aSixLineDraftDoesNotConsumeTheTranscript()
    {
        val height = queuePageHeight(180.dp, question = false, fontScale = 1f, hasRows = true)
        assertEquals(88.dp + 80.dp + 8.dp + 48.dp + 164.dp + 6.dp + 180.dp + 6.dp, height)
        assertTrue(queuePageHeight(180.dp, question = true, fontScale = 1.4f, hasRows = true) > height)
    }

    @Test fun runningAloneReservesOneStatusLineWithoutAList()
    {
        val height = queuePageHeight(48.dp, question = false, fontScale = 1f, hasRows = false)
        assertEquals(88.dp + 80.dp + 8.dp + 48.dp + 48.dp + 6.dp, height)
    }
}
