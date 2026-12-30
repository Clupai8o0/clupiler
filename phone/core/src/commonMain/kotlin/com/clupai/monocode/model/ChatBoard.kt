package com.clupai.monocode.model

import com.clupai.monocode.core.ChatChange
import com.clupai.monocode.core.ChatFeed
import com.clupai.monocode.core.ChatHit
import com.clupai.monocode.core.ChatRequest
import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.Decision
import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostProject
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.MachineChats
import com.clupai.monocode.core.PhoneRight
import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.core.pinsFirst
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** Every machine's chats in one list. */
data class Feed(
    val needsYou: List<FeedChat> = emptyList(),
    /** In the order they started showing up here, newest first: they keep their place while they write. */
    val working: List<FeedChat> = emptyList(),
    val earlier: List<FeedChat> = emptyList(),
    val projects: List<FeedProject> = emptyList(),
    val machines: List<FeedMachine> = emptyList(),
    val pinned: List<FeedChat> = emptyList(),
)

data class FeedMachine(
    val id: String,
    val name: String,
    val link: Link,
    /** Its Clupiler has to be updated before its chats show here. */
    val outdated: Boolean,
    /** False until its chats were read once, now or on an earlier day. */
    val loaded: Boolean,
    /** The phone may add projects there. */
    val full: Boolean = false,
    /** The phone may write in its chats. True until its chats were read. */
    val chat: Boolean = true,
)

data class FeedChat(
    val machineId: String,
    /** Where it runs. For a machine that is seen through another one, not the one the phone talks to. */
    val machine: String,
    val project: HostProject?,
    val row: ChatRow,
    /** The turn ended and wasn't opened on this phone since. */
    val finished: Boolean,
    /** Nothing the phone sends arrives now. */
    val offline: Boolean,
    /** The answer to [ChatRow.request] is on its way. */
    val answering: Boolean,
    val canChange: Boolean,
    val match: String? = null,
    /** Names of the added agents this machine remembered, so its rows can name them offline. */
    val agents: List<HostAgent> = emptyList(),
)
{
    // Keep the original initializer for Swift callers that only display a row.
    constructor(machineId: String, machine: String, project: HostProject?, row: ChatRow, finished: Boolean,
                offline: Boolean, answering: Boolean) :
        this(machineId, machine, project, row, finished, offline, answering, canChange = false)

    val id: String get() = "$machineId/${row.id}"
    val working: Boolean get() = (row.running || row.background > 0) && !offline
    val preview: String? get() = row.line.takeIf { it.isNotBlank() }
        ?: if (!offline && row.background > 0) "${row.background} running in background" else null
}

/** What the phone may do in a project, besides its chats. A machine seen through another one only shares those. */
data class ProjectRights(val files: Boolean = false, val edit: Boolean = false, val terminal: Boolean = false)

data class FeedProject(
    val machineId: String,
    val machine: String,
    val project: HostProject,
    val offline: Boolean,
    val needsYou: Int,
    val working: Int,
    val rights: ProjectRights = ProjectRights(),
    /** Names of the added agents this machine remembered, so its rows can name them offline. */
    val agents: List<HostAgent> = emptyList(),
)
{
    val id: String get() = "$machineId/${project.id}"
}

internal fun projectRights(project: HostProject, rights: Set<String>): ProjectRights
{
    if (project.id.startsWith("node:")) {
        return ProjectRights()
    }
    return ProjectRights(PhoneRight.FILES in rights, PhoneRight.EDIT in rights, PhoneRight.FULL in rights)
}

internal data class BoardMachine(
    val id: String,
    val name: String,
    val client: HostClient,
    val agents: List<HostAgent> = emptyList(),
)

/** One pending snapshot per file. Closing a page stops new offers but leaves its last save with the model. */
internal class LatestSaves(private val scope: CoroutineScope)
{
    private val pending = mutableMapOf<String, (suspend () -> Unit)?>()

    fun offer(key: String, write: suspend () -> Unit)
    {
        if (key in pending) {
            pending[key] = write
            return
        }
        pending[key] = write
        scope.launch {
            try {
                while (true) {
                    val latest = pending[key] ?: break
                    pending[key] = null
                    // Count time spent writing towards the interval, without ever overlapping writes.
                    coroutineScope {
                        launch { delay(1_000) }
                        latest()
                    }
                }
            } finally {
                pending.remove(key)
            }
        }
    }

    /** A patch needs the pending snapshot and any earlier patches, even when they haven't reached disk. */
    fun patch(key: String, apply: suspend () -> Unit)
    {
        val before = pending[key]
        offer(key) {
            before?.invoke()
            apply()
        }
    }

    /** Writes what is still waiting, without the pause between saves: the app may be closed next. */
    suspend fun flush()
    {
        for (key in pending.keys.toList()) {
            val latest = pending[key] ?: continue
            pending[key] = null
            latest()
        }
    }
}

/** Runs one [ChatFeed] per machine, joins them into a [Feed], and sends the answers given on its cards. Main thread only. */
internal class ChatBoard(
    private val scope: CoroutineScope,
    private val read: suspend (String) -> MachineChats?,
    private val save: suspend (String, MachineChats) -> Unit,
    private val failed: (String) -> Unit,
    /** This machine has codes of other machines. */
    private val offered: (String) -> Unit = {},
    /** This machine doesn't know the phone any more. */
    private val refused: (String) -> Unit = {},
    private val listed: (BoardMachine, List<HostProject>, Boolean) -> Unit = { _, _, _ -> },
)
{
    private class Entry(val machine: BoardMachine, val feed: ChatFeed, val jobs: Job)

    private data class Answer(val chat: String, val key: ReplyKey)

    private val current = MutableStateFlow(Feed())
    private val saves = LatestSaves(scope)
    val state: StateFlow<Feed> = current.asStateFlow()
    private val results = MutableStateFlow(ChatSearch())
    val search = results.asStateFlow()
    private var debounce: Job? = null
    private val requests = mutableMapOf<ChatFeed, Job>()
    /** Changed while its search was on the way. A busy chat must not keep cancelling the answer. */
    private val again = mutableSetOf<ChatFeed>()
    private val searchedAt = mutableMapOf<ChatFeed, Long?>()
    private val hits = mutableMapOf<ChatFeed, List<ChatHit>>()
    /** Only for the active search. A null row means an archive that won over an in-flight hit. */
    private val changed = mutableMapOf<String, ChatRow?>()

    private var entries = emptyList<Entry>()
    /** Start each watch with its saved revisions, even if the app resumed during the read. */
    private val ready = mutableSetOf<ChatFeed>()
    private var running = false
    /** Answers from cards, true once the machine has them. They count until the chat stops asking. */
    private val answers = mutableMapOf<Answer, Boolean>()
    private var workingOrder = emptyList<String>()

    fun show(machines: List<BoardMachine>)
    {
        entries = machines.map { machine ->
            val before = entries.firstOrNull { it.machine.id == machine.id }
            if (before != null && before.machine.client === machine.client) {
                Entry(machine, before.feed, before.jobs)
            } else {
                open(machine, before?.feed?.state?.value)
            }
        }.also { next ->
            for (left in entries) {
                if (next.none { it.feed === left.feed }) {
                    ready.remove(left.feed)
                    requests.remove(left.feed)?.cancel()
                    again.remove(left.feed)
                    searchedAt.remove(left.feed)
                    hits.remove(left.feed)
                    left.jobs.cancel()
                    left.feed.stop()
                }
            }
        }
        if (entries.isEmpty()) {
            searchChats("")
        }
        join()
    }

    private fun open(machine: BoardMachine, saved: MachineChats?): Entry
    {
        val feed = ChatFeed(machine.client, scope, saved, listed = { rows, reconnected ->
            listed(machine, rows, reconnected)
            // A change outside the newest hundred can advance the revision with identical feed rows.
            if (search.value.query.isNotEmpty()) {
                join()
            }
        }) { offered(machine.id) }
        val jobs = scope.launch {
            if (saved == null) {
                read(machine.id)?.let(feed::restore)
            }
            ready += feed
            if (running) {
                feed.start()
            }
            launch {
                feed.state.collect { chats ->
                    join()
                    if (chats != null) {
                        saves.offer(machine.id) { save(machine.id, chats) }
                    }
                }
            }
            launch {
                feed.link.collect {
                    join()
                    if (it is Link.Unauthorized) {
                        refused(machine.id)
                    }
                }
            }
            launch { feed.outdated.collect { join() } }
        }
        return Entry(machine, feed, jobs)
    }

    fun start()
    {
        running = true
        ready.forEach { it.start() }
        if (search.value.query.isNotEmpty()) {
            searchChats(search.value.query)
        }
    }

    fun stop()
    {
        running = false
        cancelSearch()
        results.value = search.value.copy(searching = false)
        entries.forEach { it.feed.stop() }
    }

    suspend fun flush() = saves.flush()

    fun whenFresh(id: String, check: (List<ChatRow>) -> Unit)
    {
        entries.firstOrNull { it.machine.id == id }?.feed?.whenFresh(check)
    }

    fun refresh()
    {
        entries.forEach { it.feed.refresh() }
    }

    /** Which chat is on screen, so it doesn't count as one the person has yet to see. */
    fun looking(machineId: String, chatId: String?)
    {
        entries.forEach { it.feed.show(chatId.takeIf { _ -> it.machine.id == machineId }) }
    }

    /** Null until they were read once. */
    fun projects(machineId: String): List<HostProject>? =
        entries.firstOrNull { it.machine.id == machineId }?.feed?.state?.value?.projects

    fun projectRows(machineId: String, before: List<SessionSummary>?, next: List<SessionSummary>): List<SessionSummary>
    {
        val feed = entries.firstOrNull { it.machine.id == machineId }?.feed ?: return next
        val rows = feed.holdPending(before.orEmpty(), next, SessionSummary::id) { item, pending ->
            item.copy(title = pending.title, pinned = pending.pinned)
        }
        return if (rows === next) rows else rows.pinsFirst()
    }

    fun archive(project: FeedProject)
    {
        val entry = entries.firstOrNull { it.machine.id == project.machineId } ?: return
        val row = entry.feed.state.value?.projects?.find { it.id == project.project.id } ?: return
        if (!running || entry.feed.link.value != Link.Online || row.machine?.online == false) {
            failed("Open Clupiler on ${project.machine} to archive this project")
            return
        }
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                entry.feed.archive(row.id)
            } catch (error: HostError) {
                if (entries.any { it.feed === entry.feed }) {
                    failed(if (error is HostError.Remote && error.message in ChatFeed.UNKNOWN_METHOD) {
                        "Update Clupiler on ${project.machine} to archive from the phone"
                    } else {
                        error.message ?: "Could not archive this project"
                    })
                }
            }
        }
    }

    fun change(chat: FeedChat, change: ChatChange, confirmed: () -> Unit)
    {
        val entry = entries.firstOrNull { it.machine.id == chat.machineId } ?: return
        val list = entry.feed.state.value ?: return
        val project = list.projects.find { it.id == chat.row.projectId }
        if (!running || entry.feed.link.value != Link.Online || project?.machine?.online == false) {
            failed("Open Clupiler on ${chat.machine} to change this chat")
            return
        }
        if (!chat.canChange || PhoneRight.CHAT !in list.rights) {
            failed("This phone is not allowed to change chats")
            return
        }
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                if (!entry.feed.change(chat.row, change) || entries.none { it.feed === entry.feed }) {
                    return@launch
                }
                if (search.value.query.isNotEmpty()) {
                    changed[chat.id] = change.apply(changed[chat.id] ?: chat.row)
                    if (change is ChatChange.Rename && running && debounce == null) {
                        // Only the machine can tell whether the transcript still supplies all the
                        // words that used to be in the title.
                        hits[entry.feed] = hits[entry.feed].orEmpty().map {
                            if (it.row.id == chat.row.id) it.copy(match = null) else it
                        }
                        ask(entry)
                    }
                }
                join()
                confirmed()
            } catch (error: HostError) {
                if (entries.any { it.feed === entry.feed }) {
                    failed(if (error is HostError.Remote && error.message in ChatFeed.UNKNOWN_METHOD) {
                        "Update Clupiler on ${chat.machine} to do this from the phone"
                    } else {
                        error.message ?: "Could not change this chat"
                    })
                }
            }
        }
    }

    fun searchChats(query: String)
    {
        cancelSearch()
        hits.clear()
        changed.clear()
        val text = searchText(query)
        if (text.isEmpty()) {
            results.value = ChatSearch()
            return
        }
        results.value = ChatSearch(text, matchingChats(text, state.value.chats), searching = running)
        if (!running) {
            return
        }
        debounce = scope.launch {
            delay(250)
            debounce = null
            entries.forEach(::ask)
            showResults()
        }
    }

    private fun cancelSearch()
    {
        debounce?.cancel()
        debounce = null
        requests.values.forEach { it.cancel() }
        requests.clear()
        again.clear()
        searchedAt.clear()
    }

    private fun ask(entry: Entry)
    {
        val feed = entry.feed
        if (feed.link.value != Link.Online || feed.outdated.value) {
            return
        }
        searchedAt[feed] = feed.listedRevision
        if (feed in requests) {
            again.add(feed)
            return
        }
        val query = search.value.query.trim()
        val known = changed.filterKeys { it.startsWith("${entry.machine.id}/") }
        val request = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val answer = entry.machine.client.searchChats(query)
                if (isActive) {
                    // The machine can rename or unpin again after our receipt. Protect only
                    // changes made since this request began, and keep archives out of the query.
                    for ((key, row) in known) {
                        if (row != null && changed[key] === row) {
                            changed.remove(key)
                        }
                    }
                    hits[feed] = feed.holdPending(hits[feed].orEmpty(), answer, { it.row.id }) { hit, pending ->
                        hit.copy(row = pending)
                    }
                }
            } catch (_: HostError) {
                // Older machines and lost connections leave local matches intact.
            } finally {
                if (isActive) {
                    requests.remove(feed)
                    if (again.remove(feed)) {
                        ask(entry)
                    }
                    showResults()
                }
            }
        }
        requests[feed] = request
        request.start()
    }

    private fun showResults(previous: Feed? = null)
    {
        val query = search.value.query
        if (query.isEmpty()) {
            return
        }
        // A disappeared row may be archived, or just outside the newest hundred. Recheck that
        // machine only. A machine that came online after the debounce gets its own turn too.
        if (previous != null && running && debounce == null) {
            val live = state.value.chats.mapTo(mutableSetOf()) { it.id }
            val lost = previous.chats.filter { it.id !in live && (it.id !in changed || changed[it.id] != null) }
                .groupBy { it.machineId }
            for (entry in entries) {
                val id = entry.machine.id
                val removed = lost[id].orEmpty()
                if (removed.isNotEmpty()) {
                    hits[entry.feed] = hits[entry.feed].orEmpty().filterNot { hit -> removed.any { it.row.id == hit.row.id } }
                }
                val revised = searchedAt[entry.feed] != entry.feed.listedRevision &&
                    (entry.feed in requests || hits[entry.feed]?.isNotEmpty() == true)
                if (removed.isNotEmpty() || revised || previous.machines.none { it.id == id && it.link == Link.Online }) {
                    ask(entry)
                }
            }
        }
        val remote = entries.flatMap { entry ->
            val list = entry.feed.state.value ?: return@flatMap emptyList()
            val projects = list.projects.associateBy { it.id }
            hits[entry.feed].orEmpty().mapNotNull { hit ->
                val project = projects[hit.row.projectId] ?: return@mapNotNull null
                val key = "${entry.machine.id}/${hit.row.id}"
                val row = if (key in changed) changed[key] ?: return@mapNotNull null else hit.row
                entry.chat(list, project, row, hit.match)
            }
        }
        results.value = ChatSearch(query, matchingChats(query, state.value.chats, remote),
            searching = debounce != null || requests.keys.any { it !in hits })
    }

    fun approve(chat: FeedChat, decision: Decision)
    {
        reply(chat, "Couldn't answer the approval") { host, request ->
            host.approve(chat.row.id, request.runId, request.requestId, decision)
        }
    }

    fun answer(chat: FeedChat, chosen: Map<String, List<String>>, custom: Map<String, String>)
    {
        reply(chat, "Couldn't send the answer") { host, request ->
            host.answer(chat.row.id, request.runId, request.requestId, chosen, custom)
        }
    }

    private fun reply(chat: FeedChat, failure: String, send: suspend (HostClient, ChatRequest) -> Unit)
    {
        val entry = entries.firstOrNull { it.machine.id == chat.machineId } ?: return
        val request = chat.row.request ?: return
        val answer = Answer(chat.id, request.key)
        if (answer in answers) {
            return
        }
        answers[answer] = false
        join()
        scope.launch {
            try {
                send(entry.machine.client, request)
                answers[answer] = true
            } catch (error: HostError) {
                answers.remove(answer)
                failed("$failure: ${error.message}")
            }
            join()
            entry.feed.refresh()
        }
    }

    /** Between a tap on Archive and the machine's answer. */
    fun archiving(machineId: String, chatId: String): Boolean =
        entries.find { it.machine.id == machineId }?.feed?.archivingChat == chatId

    fun canChange(machineId: String): Boolean =
        PhoneRight.CHAT in entries.find { it.machine.id == machineId }?.feed?.state?.value?.rights.orEmpty()

    private fun Entry.chat(list: MachineChats, project: HostProject?, row: ChatRow, match: String? = null) =
        FeedChat(
            machineId = machine.id,
            machine = project?.machine?.name ?: machine.name,
            project = project,
            row = row,
            finished = row.id in list.finished,
            offline = offline || project?.machine?.online == false,
            answering = row.request?.let { Answer("${machine.id}/${row.id}", it.key) in answers } == true,
            canChange = PhoneRight.CHAT in list.rights,
            match = match,
            agents = machine.agents,
        )

    private fun join()
    {
        val chats = entries.flatMap { entry ->
            val list = entry.feed.state.value ?: return@flatMap emptyList()
            val projects = list.projects.associateBy { it.id }
            list.chats.map { row -> entry.chat(list, projects[row.projectId], row) }
        }
        answers.entries.removeAll { (answer, arrived) ->
            arrived && chats.none { it.id == answer.chat && it.row.request?.key == answer.key }
        }
        val (needsYou, others) = chats.sortedByDescending { it.row.updatedAt }.partition { it.row.needsInput }
        val (working, quiet) = others.partition { it.working }
        val (pinned, earlier) = quiet.partition { it.row.pinned }
        val place = workingOrder.withIndex().associate { (at, id) -> id to at }
        val inPlace = working.sortedBy { place[it.id] ?: -1 }
        workingOrder = inPlace.map { it.id }
        val byProject = chats.groupBy { it.machineId to it.row.projectId }
        val previous = current.value
        current.value = Feed(
            needsYou = needsYou,
            working = inPlace,
            pinned = pinned,
            earlier = earlier,
            projects = entries.flatMap { entry ->
                val rights = entry.feed.state.value?.rights.orEmpty()
                entry.feed.state.value?.projects.orEmpty().map { project ->
                    val own = byProject[entry.machine.id to project.id].orEmpty()
                    FeedProject(
                        machineId = entry.machine.id,
                        machine = project.machine?.name ?: entry.machine.name,
                        project = project,
                        offline = entry.offline || project.machine?.online == false,
                        needsYou = own.count { it.row.needsInput },
                        working = own.count { it.working && !it.row.needsInput },
                        rights = projectRights(project, rights),
                        agents = entry.machine.agents,
                    ) to (own.maxOfOrNull { it.row.updatedAt } ?: 0L)
                }
            }.sortedByDescending { it.second }.map { it.first },
            machines = entries.map {
                val rights = it.feed.state.value?.rights
                FeedMachine(it.machine.id, it.machine.name, it.feed.link.value, it.feed.outdated.value,
                    loaded = rights != null, full = PhoneRight.FULL in rights.orEmpty(),
                    chat = rights == null || PhoneRight.CHAT in rights)
            },
        )
        showResults(previous)
    }

    private val Entry.offline: Boolean get() = feed.link.value.let { it is Link.Offline || it is Link.Unauthorized }

    private val ChatRequest.key: ReplyKey get() = ReplyKey(runId, requestId, kind == "question")
}
