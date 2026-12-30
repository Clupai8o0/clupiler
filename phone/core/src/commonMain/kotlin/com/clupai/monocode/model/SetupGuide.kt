package com.clupai.monocode.model

import com.clupai.monocode.core.Link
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

/** A first run survives pairing. A replay survives old chats, but ends with the last pairing. */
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
            Mode.Active -> when {
                feed.needsYou.isNotEmpty() || feed.working.isNotEmpty() ||
                    feed.pinned.isNotEmpty() || feed.earlier.isNotEmpty() -> finish()
                feed.machines.isEmpty() -> current.value = SetupGuide()
                feed.machines.none { it.loaded } -> current.value = null
                // Another computer may be about to bring chats. A guide already on screen stays.
                current.value == null && feed.machines.any { !it.loaded && it.link == Link.Connecting } -> Unit
                else -> current.value = feed.connectedGuide()
            }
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
