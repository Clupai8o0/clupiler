package com.clupai.monocode

import com.clupai.monocode.model.AlertLookup
import java.security.MessageDigest

internal data class AlertId(val machine: String, val chat: String, val run: String, val request: Long)
{
    val group get() = digest(machine, chat)
    val tag get() = digest(machine, chat, run, request.toString())
    val number get() = request.takeIf { it <= Int.MAX_VALUE }?.toInt()

    private fun digest(vararg parts: String): String =
        MessageDigest.getInstance("SHA-256").digest(parts.joinToString("\u0000").encodeToByteArray()).toHexString()

    companion object
    {
        private val name = Regex("[a-zA-Z0-9_.:-]{1,128}")
        private val session = Regex("[a-zA-Z0-9_.:-]{1,262}")
        private val number = Regex("[0-9]{1,16}")

        fun read(get: (String) -> String?): AlertId?
        {
            val machine = get("m")?.takeIf(name::matches) ?: return null
            val chat = get("s")?.takeIf(session::matches) ?: return null
            val run = get("r")?.takeIf(name::matches) ?: return null
            val request = get("q")?.takeIf(number::matches)?.toLongOrNull() ?: return null
            if (request > 9_007_199_254_740_991L) {
                return null
            }
            return AlertId(machine, chat, run, request)
        }
    }
}

internal const val GENERIC = "A chat needs you"
internal const val FAILED = "Your answer didn't get through. Open the chat."

internal fun outdated(sentAt: Long, endedAt: Long, shownAt: Long) =
    sentAt > 0 && (sentAt <= endedAt || sentAt < shownAt)

// A tap can remove the progress notification before the computer replies.
internal class AlertAnswers
{
    class Attempt(val sentAt: Long)

    private val pending = mutableMapOf<String, Attempt>()

    fun begin(tag: String, sentAt: Long): Attempt?
    {
        if (tag in pending) {
            return null
        }
        return Attempt(sentAt).also { pending[tag] = it }
    }

    // A provider retry can carry a later timestamp for the same question.
    fun pending(tag: String) = tag in pending

    fun finish(tag: String, attempt: Attempt) = pending.remove(tag, attempt)

    fun cancel(tag: String, sentAt: Long)
    {
        val attempt = pending[tag] ?: return
        if (sentAt == 0L || sentAt >= attempt.sentAt) {
            pending.remove(tag)
        }
    }

    fun clear() = pending.clear()
}

internal data class AlertContent(
    val body: String = GENERIC,
    val title: String = "",
    val buttons: Boolean = false,
    val ended: Boolean = false,
)

internal fun alertContent(lookup: AlertLookup?): AlertContent
{
    // A late high-priority delivery should still be visible, but needn't ring or linger.
    val text = lookup?.text ?: return AlertContent(ended = lookup != null)
    if (text.text.isEmpty()) {
        return AlertContent()
    }
    return AlertContent(text.text, text.title, text.canAnswer && text.kind == "approval")
}
