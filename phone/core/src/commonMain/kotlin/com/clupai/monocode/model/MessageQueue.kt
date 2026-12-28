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
)
{
    val sendLabel: String get() = if (sendNext) "Send next" else "Send now"
}

fun queueTitle(count: Int, status: String?): String =
    if (status == "paused") "Paused · $count waiting" else "$count waiting"

fun queuedRows(messages: List<QueuedMessage>, harness: String, working: Boolean): List<QueuedRow>
{
    val waits = harness == "grok" || harness == "devin" || harness == "fx" || harness == "antigravity"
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
        QueuedRow(message.id, label, message.error?.takeIf { it.isNotBlank() }, index > 0, send, next)
    }
}

internal class QueueChange(val message: QueuedMessage, val move: Boolean, val index: Int, val target: Int?)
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
        val error = messages[position].error
        if (!move && !error.isNullOrBlank() && error != message.error) {
            return true
        }
        return position == target && receipt != null
    }
}

/** Resolve again at tap time: another phone may have moved this message since the row was drawn. */
internal fun HostSession.queueChange(messageId: String, move: Boolean): QueueChange?
{
    val rows = queuedRows(meta.queuedMessages, meta.harness, status == "running" || meta.busy)
    val index = rows.indexOfFirst { it.id == messageId }
    val row = rows.getOrNull(index) ?: return null
    if (move && !row.moveUp || !move && !row.send) {
        return null
    }
    return QueueChange(meta.queuedMessages[index], move, index, when {
        move -> index - 1
        row.sendNext -> 0
        else -> null
    })
}
