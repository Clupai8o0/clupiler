package com.clupai.monocode.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

/** One machine's chats as the phone last had them, in the machine's order. */
@Serializable
data class MachineChats(
    val projects: List<HostProject> = emptyList(),
    val chats: List<ChatRow> = emptyList(),
    /** Turns that ended and weren't opened since, even if background work continues. */
    val finished: Set<String> = emptySet(),
    /** What the phone may do there: [PhoneRight]. */
    val rights: Set<String> = emptySet(),
)

/**
 * Keeps one machine's list of chats current: `chats.list`, then `sessions.watch` with the chats that are working or
 * waiting, then the list again whenever something changed. A working chat changes with every word, so only its line
 * waits [LINE_PAUSE_MS]; anything else in the list arrives at once. Same retry and [link] rules as [LiveSession].
 */
class ChatFeed(
    private val client: HostClient,
    private val scope: CoroutineScope,
    saved: MachineChats? = null,
    /** Every live list, even one equal to the last. The flag marks the first list on a connection. */
    private val listed: (List<HostProject>, Boolean) -> Unit = { _, _ -> },
    /** The machine has codes of other machines for this phone. Told again with every list until they are used. */
    private val offered: () -> Unit = {},
)
{
    private val current = MutableStateFlow(saved)
    private val connection = MutableStateFlow<Link>(Link.Connecting)
    private val old = MutableStateFlow(false)
    private val refreshes = Channel<Unit>(Channel.CONFLATED)
    private var job: Job? = null
    private var archiveVersion = 0
    private var listedBoot: String? = null
    private var afterList: ((List<ChatRow>) -> Unit)? = null
    internal var listedRevision: Long? = null
        private set
    private val archiving = mutableSetOf<String>()
    private val changing = mutableMapOf<String, ChatRow>()
    internal var archivingChat: String? = null
        private set
    /** The chat on screen: whatever happens in it is seen. */
    private var open: String? = null

    /** Null until the first list ever arrives. */
    val state: StateFlow<MachineChats?> = current.asStateFlow()
    val link: StateFlow<Link> = connection.asStateFlow()
    /** The machine's Clupiler is too old to have this list. */
    val outdated: StateFlow<Boolean> = old.asStateFlow()

    internal fun restore(saved: MachineChats)
    {
        val seen = open
        current.compareAndSet(null, if (seen == null) saved else saved.copy(finished = saved.finished - seen))
    }

    fun start()
    {
        if (job?.isActive == true) {
            return
        }
        connection.value = Link.Connecting
        job = scope.launch {
            var bootId: String? = null
            var listRevision: Long? = null
            var needsList = true
            var paused = false
            var failures = 0
            while (isActive) {
                try {
                    if (needsList) {
                        val version = archiveVersion
                        val check = afterList
                        // A crashed host can restart at the same revision without its live work.
                        val known = current.value?.chats.orEmpty().filter { it.background == 0 }
                        val answer = client.chats(known.associate { it.id to it.revision })
                        if (version != archiveVersion) {
                            continue // An older reply must not undo a confirmed change.
                        }
                        val next = merge(current.value, answer)
                        listedBoot = answer.bootId
                        listedRevision = answer.listRevision
                        current.value = next
                        if (check != null && check === afterList) {
                            afterList = null
                            check(next.chats)
                        }
                        listed(next.projects, connection.value != Link.Online || answer.bootId != bootId)
                        bootId = answer.bootId
                        listRevision = answer.listRevision
                        needsList = false
                        paused = true
                        old.value = false
                        if (answer.offers) {
                            offered()
                        }
                    }
                    val moving = current.value?.chats.orEmpty().filter { it.running || it.background > 0 || it.needsInput }
                        .associate { it.id to it.revision }
                    val pausing = paused && moving.isNotEmpty()
                    connection.value = Link.Online
                    val result = watchOrRefresh(refreshes) {
                        if (pausing) {
                            client.watch(emptyMap(), listRevision, bootId, LINE_PAUSE_MS)
                        } else {
                            client.watch(moving, listRevision, bootId)
                        }
                    }
                    paused = false
                    // Not after the list alone: a watch that fails every time would ask for it without a pause.
                    failures = 0
                    needsList = result == null || result.listRevision != listRevision || result.bootId != bootId ||
                        result.changed.isNotEmpty()
                } catch (error: HostError) {
                    if (error is HostError.Unauthorized) {
                        connection.value = Link.Unauthorized
                        return@launch
                    }
                    if (needsList && error is HostError.Remote && error.message in UNKNOWN_METHOD) {
                        old.value = true
                        connection.value = Link.Online
                        return@launch
                    }
                    connection.value = Link.Offline(error.message ?: "Can't reach the host")
                    val wait = retryDelay(failures)
                    failures = (failures + 1).coerceAtMost(4)
                    withTimeoutOrNull(wait) { refreshes.receive() }
                    needsList = true
                }
            }
        }
    }

    /** Asks again now, also when it was waiting to try again. */
    fun refresh()
    {
        if (job?.isActive == true) {
            refreshes.trySend(Unit)
        } else if (job != null && connection.value !is Link.Unauthorized) {
            start()
        }
    }

    fun stop()
    {
        afterList = null
        job?.cancel()
        job = null
    }

    /** Only a list requested after seeing the delivered notifications can dismiss any of them. */
    internal fun whenFresh(check: (List<ChatRow>) -> Unit)
    {
        afterList = check
        refresh()
    }

    /** Never replay from the cache. A positive receipt updates the list only,
     * leaving transcripts and drafts intact. */
    internal suspend fun archive(projectId: String)
    {
        if (!archiving.add(projectId)) {
            return
        }
        try {
            client.archiveProject(projectId)
            archiveVersion++
            current.update { before ->
                before?.copy(
                    projects = before.projects.filterNot { it.id == projectId },
                    chats = before.chats.filterNot { it.projectId == projectId },
                    finished = before.finished - before.chats.filter { it.projectId == projectId }.map { it.id }.toSet(),
                )
            }
        } finally {
            archiving.remove(projectId)
            // A list may have omitted the row while we were waiting for the receipt.
            refresh()
        }
    }

    /** A project or a search can also supply a chat outside the newest hundred. */
    internal suspend fun change(row: ChatRow, change: ChatChange): Boolean
    {
        if (row.id in changing) {
            return false
        }
        changing[row.id] = row
        if (change == ChatChange.Archive) {
            archivingChat = row.id
        }
        try {
            // Before phone receipts, sessions.update was the desktop method. It could archive and
            // stop a running chat. A relay may have supplied an environment id without a description.
            val host = client.description?.takeIf { it.boot == null || it.boot.bootId == listedBoot } ?: client.describe()
            if ("sessions.update" !in host.capabilities && "chats.search" !in host.capabilities) {
                throw HostError.Remote("Unsupported host method")
            }
            if (job?.isActive != true || link.value != Link.Online) {
                throw HostError.Network("Can't reach the host")
            }
            client.updateChat(row, change)
            archiveVersion++
            current.update { before ->
                before ?: return@update null
                val rows = before.chats.mapNotNullTo(mutableListOf()) { if (it.id == row.id) change.apply(it) else it }
                // A pin can promote a search-only chat into the feed, even if the refresh fails.
                if (change is ChatChange.Pin && change.pinned && rows.none { it.id == row.id } &&
                    before.projects.any { it.id == row.projectId }) {
                    rows.add(row.copy(pinned = true))
                }
                before.copy(
                    chats = rows,
                    finished = if (change == ChatChange.Archive) before.finished - row.id else before.finished,
                )
            }
            return true
        } finally {
            changing.remove(row.id)
            if (archivingChat == row.id) {
                archivingChat = null
            }
            refresh()
        }
    }

    /** The chat on screen, or null when none of this machine's is. */
    fun show(chatId: String?)
    {
        open = chatId
        if (chatId != null) {
            current.update { it?.copy(finished = it.finished - chatId) }
        }
    }

    /** A window can publish before the phone has its receipt. Hold that chat in place on
     * every list, including a search or a project opened while the change is in flight. */
    internal fun <T : Any> holdPending(
        before: List<T>,
        next: List<T>,
        id: (T) -> String,
        firstSeen: (T, ChatRow) -> T? = { _, _ -> null },
    ): List<T>
    {
        if (changing.isEmpty()) {
            return next
        }
        val held = before.withIndex().filter { id(it.value) in changing }
        val rows = next.mapNotNullTo(mutableListOf()) { item ->
            val pending = changing[id(item)] ?: return@mapNotNullTo item
            if (held.any { id(it.value) == pending.id }) null else firstSeen(item, pending)
        }
        for ((index, item) in held) {
            rows.add(minOf(index, rows.size), item)
        }
        return rows
    }

    private fun merge(before: MachineChats?, answer: ChatsAnswer): MachineChats
    {
        val had = before?.chats.orEmpty().associateBy { it.id }
        val fresh = answer.chats.associateBy { it.id }
        val previous = if (changing.isEmpty()) emptyList() else before?.chats.orEmpty().filter { row ->
            answer.projects.any { it.id == row.projectId }
        }
        val chats = holdPending(previous, answer.ids.mapNotNull { fresh[it] ?: had[it] }, ChatRow::id)
        val finished = chats.filter {
            it.id != open && !it.running && (had[it.id]?.running == true || it.id in before?.finished.orEmpty())
        }
        // The window may publish the change before the receipt reaches this phone.
        val projects = if (archiving.isEmpty()) answer.projects else answer.projects + before?.projects.orEmpty().filter {
            it.id in archiving && answer.projects.none { fresh -> fresh.id == it.id }
        }
        return MachineChats(projects, chats, finished.mapTo(mutableSetOf()) { it.id }, answer.rights)
    }

    companion object
    {
        const val LINE_PAUSE_MS = 2_000L
        /** What a machine without this list answers. The second is for a phone, whose methods are all listed there. */
        internal val UNKNOWN_METHOD = setOf("Unsupported host method", "This can only be done on the computer")
    }
}
