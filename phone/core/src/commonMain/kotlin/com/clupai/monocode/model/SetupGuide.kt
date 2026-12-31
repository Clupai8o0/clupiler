package com.clupai.monocode.model

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** What the guide shows. Null in PhoneModel.setupGuide when it isn't on screen. */
data class SetupGuide(
    val connected: String? = null,
    val projects: String? = null,
    val mayAddProject: Boolean = false,
)

data class SetupStarter(val title: String, val message: String)

val SETUP_STARTERS: List<SetupStarter> = listOf(
    SetupStarter("Explain this project", "Explain what this project does and how it is laid out. Don't change anything."),
    SetupStarter("Find something to fix",
        "Look for one small bug or rough edge worth fixing. Tell me what you found before you change anything."),
    SetupStarter("How do I run it?",
        "Work out how to run this project and its tests, and tell me the commands. Don't change anything."),
)

/** Letters that fit one line of a whole-screen word, and of a word on the last page, before they get too thin to read. */
const val POSTER_PAGE = 9
const val POSTER_WALL = 18

/** Breaks a long name where it already has a break, into as few lines of about [width] letters as it takes. */
fun posterLines(name: String, width: Int): List<String>
{
    if (name.length <= width) {
        return listOf(name)
    }
    val pieces = Regex("[^\\s._-]*[._-]+|[^\\s._-]+|\\s+").findAll(name).map { it.value }.toList()

    fun pack(most: Int): List<String>
    {
        val lines = mutableListOf<String>()
        for (piece in pieces) {
            if (lines.isNotEmpty() && (lines.last() + piece).trim().length <= most) {
                lines += lines.removeAt(lines.lastIndex) + piece
            } else {
                lines += piece
            }
        }
        return lines.map(String::trim).filter(String::isNotEmpty)
    }

    val most = (width..name.length).first { pack(it).size <= 4 }
    val count = pack(most).size
    // The same number of lines, but as even as they go.
    return pack((1..most).first { pack(it).size == count }).ifEmpty { listOf(name) }
}

/** The first message belongs to the sheet, even when it moves between projects. */
internal const val NEW_CHAT = "new-chat"

internal fun PhoneModel.fillStarter(starter: SetupStarter, project: FeedProject?)
{
    if (newSession.value != null || feed.value.projects.isEmpty()) {
        return
    }
    val text = draft(NEW_CHAT)
    if (text.isBlank() || SETUP_STARTERS.any { it.message == text }) {
        saveDraft(NEW_CHAT, starter.message)
    }
    openNewChat(project)
}

internal fun Feed.connectedGuide(): SetupGuide?
{
    if (machines.isEmpty()) {
        return null
    }
    return SetupGuide(
        connected = if (machines.size == 1) "Connected to ${machines.first().name}" else "Connected to ${machines.size} machines",
        projects = when (projects.size) {
            0 -> null
            1 -> "1 project ready"
            else -> "${projects.size} projects ready"
        },
        mayAddProject = machines.any { it.full },
    )
}

/**
 * Both stay until the person skips or starts a chat, even when a computer already has chats: alerts and the project still
 * need choosing on this phone. A replay also ends with the last pairing.
 */
internal class SetupProgress(private val store: PhoneStore, paired: Boolean)
{
    private enum class Mode { Active, Again, Done }

    private val current = MutableStateFlow<SetupGuide?>(null)
    val guide = current.asStateFlow()
    private var mode: Mode

    init {
        val saved = store.get("setupGuide")
        mode = when (saved) {
            null -> if (paired) Mode.Done else Mode.Active
            "active" -> Mode.Active
            "again" -> Mode.Again
            else -> Mode.Done
        }
        if (saved == null && mode == Mode.Active) {
            save()
        }
    }

    fun read(feed: Feed)
    {
        when (mode) {
            Mode.Done -> return
            Mode.Again -> current.value = feed.connectedGuide()
            // Shown before the first list arrives too, so the normal app never flashes by after pairing.
            Mode.Active -> current.value = feed.connectedGuide() ?: SetupGuide()
        }
    }

    fun show(feed: Feed)
    {
        if (feed.machines.isNotEmpty() && mode != Mode.Again) {
            mode = Mode.Again
            save()
        }
        read(feed)
    }

    fun finish()
    {
        if (mode != Mode.Done) {
            mode = Mode.Done
            current.value = null
            save()
        }
    }

    fun afterClear()
    {
        if (mode == Mode.Again) {
            mode = Mode.Done
        }
        current.value = if (mode == Mode.Active) SetupGuide() else null
        save()
    }

    private fun save()
    {
        // A locked store needn't interrupt setup. The choice still holds in memory.
        runCatching { store.put(mapOf("setupGuide" to mode.name.lowercase())) }
    }
}
