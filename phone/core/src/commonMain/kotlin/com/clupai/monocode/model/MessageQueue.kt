package com.clupai.monocode.model

import com.clupai.monocode.core.HostSession
import com.clupai.monocode.core.QueuedMessage

// Like needsOwnTurn on the host: a path such as /tmp/log is not a slash command.
private val slashCommand = Regex("""^/[^\s/\\]+(?=\s|$)""")

data class QueuedRow(
    val id: String,
    val label: String,
    val error: String?,
    val moveUp: Boolean,
    val send: Boolean,
    val sendNext: Boolean,
    val edit: Boolean,
    val remove: Boolean,
    val text: String,
    /** Files or a card go along, so it needs no text. */
    val canBeBlank: Boolean,
)
{
    val sendLabel: String get() = if (sendNext) "Send next" else "Send now"
}

fun queueTitle(count: Int, status: String?): String =
    if (status == "paused") "Paused · $count waiting" else "$count waiting"

fun queuedRows(messages: List<QueuedMessage>, harness: String, working: Boolean, editable: Boolean): List<QueuedRow>
{
    val waits = harness == "grok" || harness == "devin" || harness == "fx" || harness == "antigravity" ||
        harness == "deepseek" || harness.startsWith("acp-")
    return messages.mapIndexed { index, message ->
        val completion = message.monoSessionCompletion
        val text = message.text.trim()
        val count = message.attachments.size
        val label = when {
            completion == null -> text.ifEmpty { message.noteCard?.title.orEmpty().trim() }
                .ifEmpty { message.handoffCard?.brief.orEmpty().trim() }
                .ifEmpty { if (count == 1) "1 attachment" else "$count attachments" }
            completion.sessionCount > 0 -> "${completion.sessionCount} sessions finished"
            else -> "Session ${completion.status}: ${completion.title}"
        }
        val changesMode = !message.intent.isNullOrEmpty() && message.intent != "default"
        val next = working && (waits || changesMode || slashCommand.containsMatchIn(text))
        val send = completion == null && (!next || index > 0)
        val card = message.noteCard != null || message.handoffCard != null
        QueuedRow(message.id, label, message.error?.takeIf { it.isNotBlank() }, index > 0, send, next,
            edit = editable && completion == null && !(card && text.isEmpty() && count == 0), remove = editable,
            text = message.text, canBeBlank = count > 0 || card)
    }
}

internal sealed class QueueOp(val failure: String)
{
    data object Send : QueueOp("Couldn't send it now")
    data object Up : QueueOp("Couldn't move it up")
    data object Remove : QueueOp("Couldn't delete it")
    class Edit(val text: String) : QueueOp("Couldn't save the change")
}

internal class QueueChange(val message: QueuedMessage, val op: QueueOp, val index: Int, val target: Int?)
{
    // Another client can produce the same order. Only trust a reorder at or past our receipt.
    fun shown(chat: HostSession, receipt: Long?): Boolean
    {
        // A reopened chat can still show an older cache entry from before the message was queued.
        if (receipt != null && chat.revision < receipt) {
            return false
        }
        val messages = chat.meta.queuedMessages
        val position = messages.indexOfFirst { it.id == message.id }
        if (position < 0) {
            return true
        }
        val row = messages[position]
        return when (op) {
            QueueOp.Remove -> false
            is QueueOp.Edit -> receipt != null && row.text == op.text
            QueueOp.Up -> receipt != null && position == target
            QueueOp.Send -> (!row.error.isNullOrBlank() && row.error != message.error) ||
                (receipt != null && position == target)
        }
    }
}

/** Resolve again at tap time: another phone may have moved this message since the row was drawn. */
internal fun HostSession.queueChange(messageId: String, op: QueueOp, editable: Boolean): QueueChange?
{
    val rows = queuedRows(meta.queuedMessages, meta.harness, status == "running" || meta.busy, editable)
    val index = rows.indexOfFirst { it.id == messageId }
    val row = rows.getOrNull(index) ?: return null
    val allowed = when (op) {
        QueueOp.Send -> row.send
        QueueOp.Up -> row.moveUp
        QueueOp.Remove -> row.remove
        is QueueOp.Edit -> row.edit && op.text != row.text
    }
    if (!allowed) {
        return null
    }
    return QueueChange(meta.queuedMessages[index], op, index, when {
        op == QueueOp.Up -> index - 1
        op == QueueOp.Send && row.sendNext -> 0
        else -> null
    })
}
