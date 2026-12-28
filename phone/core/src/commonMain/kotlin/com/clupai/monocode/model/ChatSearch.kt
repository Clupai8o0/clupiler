package com.clupai.monocode.model

data class ChatSearch(
    val query: String = "",
    val chats: List<FeedChat> = emptyList(),
    val searching: Boolean = false,
)

internal val Feed.chats: List<FeedChat> get() = needsYou + working + pinned + earlier

/** Keep a trailing space in the field while the person types the next word. */
internal fun searchText(query: String): String = query.take(200).dropLastWhile { it.isHighSurrogate() }.ifBlank { "" }

private val spaces = Regex("\\s+")

internal fun matchingChats(query: String, local: List<FeedChat>, remote: List<FeedChat> = emptyList()): List<FeedChat>
{
    if (query.isBlank()) {
        return emptyList()
    }
    val words = query.trim().split(spaces)
    fun matchesRow(chat: FeedChat) = words.all { word ->
        chat.row.title.contains(word, ignoreCase = true) || chat.project?.name?.contains(word, ignoreCase = true) == true ||
            chat.row.line.contains(word, ignoreCase = true)
    }
    val live = local.associateBy { it.id }
    val matches = linkedMapOf<String, FeedChat>()
    for (chat in local) {
        if (matchesRow(chat)) {
            matches[chat.id] = chat
        }
    }
    for (hit in remote) {
        val chat = live[hit.id] ?: hit
        // A title-only hit can stop matching after a rename. Transcript hits retain their snippet.
        if (hit.match != null) {
            matches[hit.id] = chat.copy(match = hit.match)
        } else if (matchesRow(chat)) {
            matches[hit.id] = chat
        }
    }
    return matches.values.sortedWith(compareByDescending<FeedChat> { chat ->
        words.all { chat.row.title.contains(it, ignoreCase = true) }
    }.thenByDescending { it.row.updatedAt })
}
