package com.clupai.monocode.model

import com.clupai.monocode.core.ChatChange
import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.Decision
import com.clupai.monocode.core.DiskCache
import com.clupai.monocode.core.FileCache
import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostDescriptor
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.HostProject
import com.clupai.monocode.core.HostSession
import com.clupai.monocode.core.IconCache
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.LiveSession
import com.clupai.monocode.core.LiveSessionList
import com.clupai.monocode.core.ModelCatalog
import com.clupai.monocode.core.NewSessionPick
import com.clupai.monocode.core.NewSessionPicker
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.core.WorkFolder
import com.clupai.monocode.core.changed
import com.clupai.monocode.core.deleteContents
import com.clupai.monocode.core.learn.CardResult
import com.clupai.monocode.core.learn.LearnStore
import com.clupai.monocode.core.learn.LearnSync
import com.clupai.monocode.core.learn.LessonItem
import com.clupai.monocode.core.learn.ReviewItem
import com.clupai.monocode.core.relay.ConnectCode
import com.clupai.monocode.core.relay.RelayPairing
import com.clupai.monocode.core.relay.join
import com.clupai.monocode.core.relay.newPhoneKey
import kotlin.concurrent.Volatile
import kotlin.uuid.Uuid
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.withContext
import kotlinx.io.files.Path
import kotlinx.serialization.Serializable

internal typealias SavedPairing = Pair<Pairing, HostDescriptor>

/** More machines than one person has. */
private const val MAX_CODES = 32

/** [id] is also the name of its cache folder. */
@Serializable
internal data class SavedMachine(val id: String, val pairing: Pairing, val host: HostDescriptor? = null)
{
    /** What a hub calls itself beats the name this phone gave the pairing. */
    val label: String get() = host?.name?.ifBlank { null } ?: pairing.name.ifBlank { "Machine" }
}

/**
 * The app's one [PhoneModel]. It owns the machines, the disk cache and at most one live loop: the open project's
 * session list or the open chat. One machine is on screen; the others hold no connection, unless [chatsFirst]: then the
 * first screen lists every machine's chats and each keeps its list current. Loops run only while the app is in front
 * ([resume] / [pause]), so a closed app holds none at all.
 */
class RealPhoneModel(
    store: PhoneStore,
    cacheRoot: String,
    private val phoneName: String = "Phone",
    chatsFirst: Boolean = false,
    alertKind: String,
) : PhoneModel
{
    constructor(
        store: PhoneStore,
        cacheRoot: String,
        phoneName: String = "Phone",
        chatsFirst: Boolean = false,
    ) : this(store, cacheRoot, phoneName, chatsFirst, AlertRegistration.APPLE)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val prefs = store
    /**
     * One cache folder per pairing: a write from the old pairing's loops that is still running when the pairing
     * changes lands in the old folder, never the new one. Loops capture the cache they started with.
     */
    private val cacheRoot = Path(cacheRoot)
    @Volatile private var cacheId = prefs.get("cacheId") ?: NO_CACHE
    @Volatile private var cache = DiskCache(cachePath(cacheId))

    /**
     * Every cache write and prune runs here, one at a time. A write for a forgotten machine is dropped, and
     * a folder only appears through a write, so a prune can never race a write or delete the current folder.
     */
    private val cacheThread = Dispatchers.IO.limitedParallelism(1)
    private val oldFilesRemoved: Job
    private val saves = LatestSaves(scope)
    private val listEdits = mutableMapOf<String, List<Pair<ChatRow, ChatChange>>>()
    private val titleEdits = mutableMapOf<String, ChatChange.Rename>()
    internal val projectIcons = ProjectIcons(scope, cacheThread, IconCache(Path(this.cacheRoot, ICONS)))
    override val icons = projectIcons.icons

    private fun cachePath(id: String): String = Path(cacheRoot, id).toString()

    /** Swaps to a cache folder; call on the main thread. Old loops' writes are dropped from then on. */
    private fun useCache(id: String)
    {
        live.close()
        recallModel?.close()
        recallModel = null
        recallJob?.cancel()
        recall.value = RecallState()
        projectActivity = ProjectActivity()
        sending.clear()
        pendingReplies.value = emptySet()
        // Pairing the same host again keeps its folder, and its model names.
        if (id != cacheId) {
            catalogMemory.clear()
        }
        cacheId = id
        cache = DiskCache(cachePath(id))
    }

    private val alerts = AlertRegistration(store, scope, alertKind)
    private val board = if (chatsFirst) {
        ChatBoard(
            scope,
            read = { id ->
                val saved = withContext(cacheThread) { DiskCache(cachePath(id)).chats() }
                projectIcons.listed(id, saved?.projects.orEmpty())
                saved
            },
            save = { id, chats ->
                withContext(cacheThread) {
                    if (id in kept) {
                        runCatching { DiskCache(cachePath(id)).putChats(chats) }
                    }
                }
            },
            failed = { notice.value = it },
            offered = ::takeMachines,
            // Another machine may have a new code of it, passed over while this one still seemed to work.
            refused = { id -> clients.keys.filter { it != id }.forEach(::takeMachines) },
            listed = { machine, rows, reconnected ->
                projectIcons.listed(machine.id, rows, machine.client, reconnected)
                if (reconnected) {
                    scope.launch {
                        try {
                            val fresh = machine.client.describe()
                            if (machine.client === client) {
                                host.value = fresh
                            }
                        } catch (_: HostError) {
                            // Keep the last capabilities until the next connection.
                        }
                    }
                    val saved = savedMachines().find { it.id == machine.id }
                    alerts.connected(machine, saved?.environment, saved?.pairing)
                }
            },
        )
    } else {
        null
    }
    override val feed: StateFlow<Feed> = board?.state ?: MutableStateFlow(Feed())
    private val setup: SetupProgress?
    override val setupGuide: StateFlow<SetupGuide?>

    override fun skipSetup()
    {
        setup?.finish()
    }

    override fun showSetup()
    {
        setup?.show(feed.value)
    }

    override fun openStarter(starter: SetupStarter, project: FeedProject?) = fillStarter(starter, project)

    val canSendAlerts = alerts.canSend
    val askingAlerts = alerts.asking
    val alertsEnabled: Boolean get() = alerts.enabled
    fun watchAlerts() = alerts.watch()
    fun setAlerts(token: String, environment: String): Boolean = alerts.set(token, environment)
    fun alertsOff(): Boolean = alerts.off()

    @Throws(Exception::class)
    suspend fun renewAlerts() = alerts.renew(savedMachines())

    private fun savedMachines() = others + listOfNotNull(current())
    private fun machineId(environment: String) = savedMachines().singleOrNull { it.environment == environment }?.id

    fun hasAlertMachine(machine: String) = machineId(machine) != null

    fun showingAlert(machine: String, chatId: String): Boolean =
        cacheId == machineId(machine) && openSessionId() == chatId

    fun refreshAlerts(machine: String, check: (List<ChatRow>) -> Unit)
    {
        machineId(machine)?.let { board?.whenFresh(it, check) }
    }

    private var openingAlert: Job? = null

    fun cancelAlert()
    {
        openingAlert?.cancel()
        openingAlert = null
    }

    fun openAlert(machine: String, chatId: String)
    {
        cancelAlert()
        val starting = startJob?.takeIf { newSession.value?.starting == true }
        if (starting == null) {
            openTab(Screen.Chats)
        }
        val id = machineId(machine) ?: return
        openingAlert = scope.launch {
            if (starting != null) {
                // Leaving now would cut the new chat off before its first message, and its page would cover the alert's.
                starting.join()
                openTab(Screen.Chats)
            }
            val chat = awaitAlert(id, chatId) {
                // An older chat may have fallen out of a full list.
                val lookup = ChatAlerts(prefs)
                try {
                    lookup.row(machine, chatId)
                } finally {
                    lookup.close()
                }
            } ?: return@launch
            if (machineId(machine) == id && switchTo(id, screen.value)) {
                openChat(chat.projectId, chat.id, chat.title)
            }
        }
    }
    override val search: StateFlow<ChatSearch> = board?.search ?: MutableStateFlow(ChatSearch())
    private val home: Screen = if (chatsFirst) Screen.Chats else Screen.Projects
    /** Where back leads from an open chat or Recall. */
    private var under = home
    /** One per machine, so its list and its open chat share a connection. */
    private val clients = mutableMapOf<String, HostClient>()
    private val fileJobs = mutableMapOf<String, Job>()

    /** The machines that aren't on screen. The one that is lives in [pairing], [host] and [cacheId]. */
    private var others = emptyList<SavedMachine>()
    /** Cache folders a prune must leave alone. */
    @Volatile private var kept = setOf(cacheId)
    private var client: HostClient? = null
    private var recallModel: RecallModel? = null
    // Keep observers attached when the per-pairing RecallModel changes.
    private var recallJob: Job? = null
    override val recall = MutableStateFlow(RecallState())
    override val discardRecall = MutableStateFlow<((Boolean) -> Unit)?>(null)
    private var liveList: LiveSessionList? = null
    private var liveChat: LiveSession? = null
    private var mirror: Job? = null
    private var projectsJob: Job? = null
    private var projectActivity = ProjectActivity()
    private var pairJob: Job? = null
    private val links = PairingLinks(::pair)
    override val pairingConfirmation: StateFlow<PairingConfirmation?> = links.confirmation
    private var catalogJob: Job? = null
    private val catalogMemory = mutableMapOf<String, ModelCatalog>()
    private var startJob: Job? = null

    /** The machine and project the New session sheet is for. */
    private class SheetTarget(
        val machineId: String,
        val client: HostClient,
        val cache: DiskCache,
        val project: HostProject,
        var providers: List<String>,
        var agents: List<HostAgent> = emptyList(),
        /** What the person picked on this sheet, also before it moved here from another project. Never a default. */
        var picked: NewSessionPick? = null,
    )

    private var sheet: SheetTarget? = null
    /** The first message typed for no project in particular. It belongs to no machine, so it has a folder of its own. */
    /** Those on a page or with a step under way, by machine and folder. */
    private val openChanges = mutableMapOf<Pair<String, WorkFolder>, ChangesModel>()
    /** What isn't about one chat: a new one's first message, and what is written for commits. */
    private val newChatDraft = lazy { Drafts(scope, cacheThread, Path(cacheRoot, NEW_CHAT)) {} }
    /**
     * Creates on the open sheet that got no answer -> their command id, keyed by host, project and pick, so a retry is
     * answered once. Cleared when the sheet closes.
     */
    private val unanswered = mutableMapOf<Triple<HostClient, String, NewSessionPick>, String>()
    /** Bumped by every pair attempt and by unpair, so a slow older attempt can't commit. */
    private var pairAttempt = 0
    /** The last code tried, and the key made for it. */
    private var codeKey: Pair<ConnectCode, String>? = null
    /** The app is in front. */
    private val awake = MutableStateFlow(false)
    private val live = LiveSites(scope, awake = awake)
    /** Machines whose codes for other machines are being used now, true when they said so again meanwhile. */
    private val bringing = mutableMapOf<String, Boolean>()
    /** The key made for each code passed on, kept until it works: the answer to the first try may have been lost. */
    private val passedKeys = LinkedHashMap<ConnectCode, String>()
    /** Replaced in tests. */
    internal var codeRetryMs = 20_000L
    internal var enter: suspend (ConnectCode, String) -> Pairing = { code, key ->
        val joined = retrying { join(code, phoneName, key) }
        Pairing(joined.pairing.relay, "", joined.name, joined.pairing)
    }
    internal var meet: suspend (ConnectCode, String) -> SavedPairing = { code, key ->
        val pairing = enter(code, key)
        pairing to retrying { HostClient(pairing).describe() }
    }
    /** Whether a machine no longer knows this phone: removed there, or along with the one that passes its code on. */
    internal var refuses: (String) -> Boolean = { id ->
        board?.state?.value?.machines?.any { it.id == id && it.link is Link.Unauthorized } == true
    }

    override val screen = MutableStateFlow<Screen>(Screen.Pair)
    override val pairing = MutableStateFlow<Pairing?>(null)
    override val host = MutableStateFlow<HostDescriptor?>(null)
    override val machines = MutableStateFlow<List<PhoneMachine>>(emptyList())
    override val link = MutableStateFlow<Link>(Link.Connecting)
    override val projects = MutableStateFlow<List<HostProject>?>(null)
    override val sessions = MutableStateFlow<List<SessionSummary>?>(null)
    override val session = MutableStateFlow<HostSession?>(null)
    override val notice = MutableStateFlow<String?>(null)
    override val pairingBusy = MutableStateFlow(false)
    override val unsent = MutableStateFlow<Map<String, Unsent>>(emptyMap())
    /** One per machine used since the app opened: a message still on its way to one outlives a switch to another. */
    private val draftsOf = mutableMapOf<String, Drafts>()
    private val fileDrafts = mutableMapOf<Pair<String, String>, AttachmentDraft>()

    override fun attachments(sessionId: String): AttachmentDraft
    {
        val machine = if (sessionId == NEW_CHAT) NEW_CHAT else cacheId
        return fileDrafts.getOrPut(machine to sessionId) {
            AttachmentDraft(Path(cacheRoot, machine), sessionId) { clients[machine] }
        }
    }
    private val drafts: Drafts get() = draftsFor(cacheId)
    override val newSession = MutableStateFlow<NewSessionState?>(null)
    override val pendingReplies = MutableStateFlow<Set<ReplyKey>>(emptySet())
    private val sending = mutableSetOf<ReplyKey>()
    private val asking = mutableSetOf<Triple<String, String, String>>()
    override val queueEdits = combine(screen, host, feed) { page, descriptor, feed ->
        page is Screen.Chat && descriptor?.capabilities?.contains("sessions.queueEdit") == true &&
            feed.machines.none { it.id == cacheId && !it.chat }
    }.stateIn(scope, SharingStarted.Eagerly, false)
    override val pendingQueued = MutableStateFlow<Set<String>>(emptySet())
    private class QueueAction(
        val machine: String,
        val machineName: String,
        val chat: String,
        val change: QueueChange,
    )
    {
        var receipt: Long? = null
    }
    private val queueActions = mutableSetOf<QueueAction>()

    init {
        val saved = prefs.get("pairing")?.let {
            runCatching { HostJson.decodeFromString(Pairing.serializer(), it) }.getOrNull()
        }
        if (saved != null) {
            if (prefs.get("cacheId") == null) {
                // Paired by an older build: give this pairing its own folder.
                val id = Uuid.random().toString()
                save(mapOf("cacheId" to id))
                useCache(id)
            }
            others = prefs.get("others")?.let {
                runCatching { HostJson.decodeFromString<List<SavedMachine>>(it) }.getOrNull()
            }.orEmpty()
            pairing.value = saved
            unsent.value = drafts.unsent
            client = HostClient(saved)
            host.value = prefs.get("host")?.let {
                runCatching { HostJson.decodeFromString(HostDescriptor.serializer(), it) }.getOrNull()
            }
            if (board == null) {
                projects.value = cache.projects()
            }
            screen.value = home
        }
        showMachines()
        setup = if (board == null) null else SetupProgress(prefs, saved != null)
        setup?.read(feed.value)
        setupGuide = setup?.guide ?: MutableStateFlow(null)
        val savedIds = kept
        oldFilesRemoved = scope.launch(cacheThread) {
            for (id in savedIds) {
                runCatching { deleteContents(Path(this@RealPhoneModel.cacheRoot, id, "files")) }
            }
        }
        if (board != null) {
            scope.launch {
                board.state.collect {
                    setup?.read(it)
                    alerts.keep(it.machines)
                    val first = projects.value == null
                    projects.value = board.projects(cacheId)
                    if (first && projects.value != null) {
                        warmCatalogMemory()
                    }
                }
            }
            scope.launch { screen.collect { board.looking(cacheId, (it as? Screen.Chat)?.sessionId) } }
        } else {
            if (saved != null) {
                projectIcons.listed(cacheId, projects.value.orEmpty())
                for (machine in others) {
                    scope.launch {
                        val rows = withContext(cacheThread) { DiskCache(cachePath(machine.id)).projects() }
                        projectIcons.listed(machine.id, rows.orEmpty())
                    }
                }
            }
            warmCatalogMemory()
        }
        pruneCaches()
    }

    private fun draftsFor(id: String): Drafts
    {
        return draftsOf.getOrPut(id) {
            Drafts(scope, cacheThread, Path(cacheRoot, id).takeIf { id != NO_CACHE }) { changed ->
                if (draftsOf[cacheId] === changed) {
                    unsent.value = changed.unsent
                }
            }
        }
    }

    /** The machine on screen, as it is saved while another one is. */
    private fun current(): SavedMachine? = pairing.value?.let { SavedMachine(cacheId, it, host.value) }

    private fun clientFor(machine: SavedMachine): HostClient
    {
        return clients[machine.id]?.takeIf { it.pairing == machine.pairing }
            ?: HostClient(machine.pairing).also { made -> clients.put(machine.id, made)?.rest() }
    }

    /** Call after any change to [client], [pairing], [host] or [others]. */
    private fun showMachines()
    {
        val shown = current()
        kept = (others.map { it.id } + cacheId).toSet()
        queueActions.removeAll { it.machine !in kept }
        projectIcons.keep(kept - NO_CACHE)
        client?.let { now -> clients.put(cacheId, now)?.takeIf { it !== now }?.rest() }
        (clients.keys - kept).forEach { clients.remove(it)?.rest() }
        for (key in fileDrafts.keys.filter { it.first !in kept && it.first != NEW_CHAT }) {
            fileDrafts.remove(key)?.forget()
        }
        board?.show((others + listOfNotNull(shown)).map {
            BoardMachine(it.id, it.label, clientFor(it), it.host?.agents.orEmpty())
        })
        machines.value = (others + listOfNotNull(shown))
            .map { PhoneMachine(it.id, it.label, it.pairing.baseUrl.substringAfter("://"), it === shown) }
            .sortedWith(compareBy({ it.name.lowercase() }, { it.id }))
    }

    private fun warmCatalogMemory()
    {
        val ids = (projects.value ?: return).map { it.id }
        val store = cache
        val folder = cacheId
        scope.launch {
            val loaded = withContext(cacheThread) {
                ids.mapNotNull { id ->
                    runCatching { store.catalog(id) }.getOrNull()?.let { id to it }
                }
            }
            if (folder != cacheId) {
                return@launch
            }
            for ((id, catalog) in loaded) {
                // The host may have answered while the disk was read.
                if (id !in catalogMemory) {
                    catalogMemory[id] = catalog
                }
            }
        }
    }

    override fun modelDisplayName(projectId: String, harness: String, modelId: String?): String
    {
        // Projects on one host share their models, so any catalog beats a guess from the id.
        val known = (listOfNotNull(catalogMemory[projectId]) + catalogMemory.values)
            .firstOrNull { catalog -> catalog.models[harness]?.any { it.id == modelId } == true }
        return modelDisplayName(known, harness, modelId)
    }

    private fun rememberCatalog(projectId: String, catalog: ModelCatalog)
    {
        catalogMemory[projectId] = catalog
    }

    /** Deletes every cache folder (and any file from older builds) that belongs to no machine. */
    private fun pruneCaches()
    {
        val forgotten = (fileJobs.keys - kept).mapNotNull { fileJobs.remove(it) }
        forgotten.forEach { it.cancel() }
        scope.launch {
            forgotten.joinAll()
            withContext(cacheThread) {
                runCatching {
                    val folders = kept + NEW_CHAT
                    deleteContents(cacheRoot, keep = if (NO_CACHE in folders) folders else folders + ICONS)
                }
            }
        }
    }

    private fun save(values: Map<String, String?>): Boolean
    {
        return try {
            prefs.put(values)
            true
        } catch (_: Exception) {
            notice.value = "Couldn't save the pairing."
            false
        }
    }

    /** The activity came to the front. */
    fun resume()
    {
        awake.value = true
        projectIcons.resume()
        projectActivity = ProjectActivity()
        if (screen.value != Screen.Recall) {
            client?.let { recallFor(it).resume() }
        }
        board?.start()
        alerts.tellLeft()
        startLoops()
    }

    /** The activity left the front. Every connection closes. */
    fun pause() = pause(null)

    fun pause(onPaused: (() -> Unit)?)
    {
        awake.value = false
        projectIcons.pause()
        recallModel?.pause()
        stopLoops(leaving = false)
        board?.stop()
        alerts.keep(emptyList())
        clients.values.forEach { it.rest() }
        if (newChatDraft.isInitialized()) {
            newChatDraft.value.flush()
        }
        val saved = scope.launch {
            saves.flush()
            board?.flush()
            // Also wait for a save that was already being written.
            withContext(cacheThread) {}
        }
        drafts.flush(onPaused?.let { done ->
            {
                scope.launch {
                    saved.join()
                    done()
                }
            }
        })
    }

    /** `monocode://pair?url=...&token=...&name=...` */
    fun pairFromLink(url: String?, token: String?, name: String?)
    {
        if (url.isNullOrBlank() || token.isNullOrBlank()) {
            notice.value = "That pairing link is missing the address or token."
            return
        }
        if (!links.receive(Pairing(url, token, name ?: "Phone"))) {
            notice.value = "That pairing link has an invalid host address."
        }
    }

    /** `monocode://connect?v=1&r=...&i=...&m=...&s=...&n=...` (relay/PROTOCOL.md section 2), percent-decoded. */
    fun connectFromLink(
        version: String?,
        relay: String?,
        room: String?,
        machineKey: String?,
        secret: String?,
        name: String?,
    )
    {
        val code = ConnectCode.of(version, relay, room, machineKey, secret, name)
        if (code == null) {
            notice.value = "That code isn't complete. Scan it again, or show a new one on the machine."
            return
        }
        links.receive(code, ::connect)
    }

    private fun connect(code: ConnectCode)
    {
        // One key for every try of a code: the machine then knows a retry by it, and doesn't call the code used.
        // And one key per machine: the others know this phone there by it, and remove it there too.
        val key = codeKey?.takeIf { it.first == code }?.second ?: saved(code)?.pairing?.relay?.phoneKey ?: newPhoneKey()
        codeKey = code to key
        attempt({ it }) { enter(code, key) }
    }

    /**
     * One scan is enough for all of the person's machines: the scanned one passes on the codes of the others, sealed, and
     * the phone connects to each without leaving the screen it is on. A code that fails is left to run out; the computer
     * that made it makes another.
     */
    private fun takeMachines(from: String)
    {
        if (from in bringing) {
            bringing[from] = true
            return
        }
        bringing[from] = false
        scope.launch {
            try {
                do {
                    bringing[from] = false
                    val failed = takeCodes(from)
                    if (failed) {
                        delay(codeRetryMs)
                    }
                    // The next list after coming back says again that there are codes.
                } while (awake.value && (failed || bringing[from] == true))
            } catch (_: HostError) {
                // Its next list says again that there are codes.
            } finally {
                bringing.remove(from)
            }
        }
    }

    /** Whether a code that still counts didn't work. */
    private suspend fun takeCodes(from: String): Boolean
    {
        val host = clients[from] ?: return false
        val codes = host.machineCodes().mapNotNull(ConnectCode::parse).take(MAX_CODES)
        val have = mutableListOf<RelayPairing>()
        val added = mutableListOf<String>()
        var failed = false
        for (code in codes) {
            val known = saved(code)
            if (known != null && !refuses(known.id)) {
                have += listOfNotNull(known.pairing.relay).filter { it.device.isNotEmpty() }
                continue
            }
            while (passedKeys.size >= MAX_CODES) {
                passedKeys.remove(passedKeys.keys.first())
            }
            val (pairing, described) = try {
                meet(code, passedKeys.getOrPut(code) { newPhoneKey() })
            } catch (_: HostError) {
                failed = true
                continue
            }
            // Removed or scanned by hand while this one was under way.
            if (clients[from] !== host) {
                break
            }
            val now = saved(code)
            if (now != null && !refuses(now.id)) {
                have += listOfNotNull(now.pairing.relay)
            } else {
                val machine = SavedMachine(now?.id ?: Uuid.random().toString(), pairing, described)
                if (!keep(machine)) {
                    break
                }
                added += machine.label
                have += listOfNotNull(pairing.relay)
            }
            // Only now: the same key gets in again when saving failed.
            passedKeys.remove(code)
        }
        if (added.isNotEmpty()) {
            notice.value = "${added.joinToString(" and ")} ${if (added.size == 1) "is" else "are"} connected too."
        }
        if (have.isNotEmpty()) {
            host.machineCodes(have)
        }
        return failed
    }

    /** The machine a code leads to, when this phone has it. */
    private fun saved(code: ConnectCode): SavedMachine?
    {
        return (others + listOfNotNull(current())).firstOrNull { it.pairing.relay?.machineKey == code.machineKey }
    }

    /** Adds a machine beside the one on screen, or gives one the phone has its new pairing. False when it isn't saved. */
    private fun keep(machine: SavedMachine): Boolean
    {
        if (machine.id == cacheId) {
            return show(machine, others, clientFor(machine), screen.value)
        }
        val known = others.any { it.id == machine.id }
        val rest = if (known) others.map { if (it.id == machine.id) machine else it } else others + machine
        if (!save(mapOf("others" to HostJson.encodeToString(rest)))) {
            return false
        }
        others = rest
        showMachines()
        return true
    }

    /** A lost connection during the first contact is worth another try before bothering the person. */
    private suspend fun <T> retrying(run: suspend () -> T): T
    {
        for (wait in listOf(1_000L, 3_000L)) {
            try {
                return run()
            } catch (_: HostError.Network) {
                delay(wait)
            }
        }
        return run()
    }

    override fun pair(baseUrl: String, token: String, name: String)
    {
        links.confirmation.value = null
        val url = baseUrl.trim().trimEnd('/')
        val candidate = Pairing(url, token.trim(), name.trim().ifEmpty { "Phone" })
        if (!Pairing.TOKEN.matches(candidate.token)) {
            notice.value = "That token isn't 43 characters of letters, digits, - or _."
            return
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            notice.value = "The host address must start with https:// or http://."
            return
        }
        attempt({ "Can't reach $url. Is it on, and can this phone reach it?" }) { candidate }
    }

    /** Makes contact, then puts the machine on screen: a new one beside the others, or in place of its older pairing. */
    private fun attempt(unreachable: (String) -> String, prepare: suspend () -> Pairing)
    {
        pairJob?.cancel()
        val attempt = ++pairAttempt
        pairingBusy.value = true
        pairJob = scope.launch {
            try {
                val candidate = prepare()
                val next = HostClient(candidate)
                val described = if (candidate.relay == null) next.describe() else retrying { next.describe() }
                if (attempt != pairAttempt) {
                    return@launch
                }
                val again = others.firstOrNull { sameRecallHost(it.pairing, it.host, candidate, described) }
                if (again != null || pairing.value?.let { sameAddress(it, candidate) } == false) {
                    val machine = SavedMachine(again?.id ?: Uuid.random().toString(), candidate, described)
                    show(machine, others.filter { it !== again } + listOfNotNull(current()), next)
                    return@launch
                }
                val renew = sameRecallHost(pairing.value, host.value, candidate, described)
                if (!canChangePairing(renew)) {
                    // Said out loud, or the page would close as if it had worked.
                    notice.value = "Nothing changed. Your answers are still here."
                    return@launch
                }
                // Commit before switching caches. If the Keychain is locked, keep the old pairing intact.
                val newCacheId = if (renew) cacheId else Uuid.random().toString()
                val values = mapOf(
                    "pairing" to HostJson.encodeToString(Pairing.serializer(), candidate),
                    "host" to HostJson.encodeToString(HostDescriptor.serializer(), described),
                    "cacheId" to newCacheId,
                )
                if (!save(values)) {
                    return@launch
                }
                stopLoops()
                dropNewSession()
                unanswered.clear()
                val own = drafts
                own.reset(Path(cacheRoot, newCacheId))
                draftsOf.remove(cacheId)
                draftsOf[newCacheId] = own
                useCache(newCacheId)
                unsent.value = emptyMap()
                client = next
                pairing.value = candidate
                host.value = described
                showMachines()
                projects.value = board?.projects(newCacheId)
                if (board == null && !renew) {
                    projectIcons.listed(newCacheId, emptyList())
                }
                screen.value = home
                if (awake.value && renew) {
                    recallFor(next).resume()
                }
                startLoops()
                pruneCaches()
            } catch (error: HostError) {
                if (attempt != pairAttempt) {
                    return@launch
                }
                notice.value = when (error) {
                    is HostError.Unauthorized -> "The host refused that token. Pair again on the host."
                    is HostError.Network -> unreachable(error.message.orEmpty())
                    is HostError.Remote -> "The host said: ${error.message}"
                }
            } finally {
                if (attempt == pairAttempt) {
                    pairingBusy.value = false
                }
            }
        }
    }

    override fun openMachine(id: String)
    {
        switchTo(id, home)
    }

    /** False when it isn't one of the phone's machines, or couldn't be saved. */
    private fun switchTo(id: String, at: Screen): Boolean
    {
        if (id == cacheId && client != null) {
            return true
        }
        val next = others.firstOrNull { it.id == id } ?: return false
        // A pairing attempt that ends later would pull the screen away again.
        pairJob?.cancel()
        pairAttempt++
        pairingBusy.value = false
        return show(next, others.filter { it !== next } + listOfNotNull(current()), clientFor(next), at)
    }

    /** Puts [machine] on screen and keeps [rest] beside it. Nothing changes when that can't be saved. */
    private fun show(
        machine: SavedMachine,
        rest: List<SavedMachine>,
        next: HostClient,
        at: Screen = home,
    ): Boolean
    {
        val saved = save(mapOf(
            "pairing" to HostJson.encodeToString(Pairing.serializer(), machine.pairing),
            "host" to machine.host?.let { HostJson.encodeToString(HostDescriptor.serializer(), it) },
            "cacheId" to machine.id,
            "others" to HostJson.encodeToString(rest).takeIf { rest.isNotEmpty() },
        ))
        if (!saved) {
            return false
        }
        dropNewSession()
        stopLoops()
        if (board == null) {
            projectIcons.disconnect(cacheId)
            client?.rest()
        }
        others = rest
        useCache(machine.id)
        unsent.value = drafts.unsent
        client = next
        pairing.value = machine.pairing
        host.value = machine.host
        showMachines()
        link.value = Link.Connecting
        projects.value = if (board == null) cache.projects() else board.projects(cacheId)
        if (board == null) {
            projectIcons.listed(cacheId, projects.value.orEmpty())
        }
        sessions.value = null
        session.value = null
        screen.value = at
        warmCatalogMemory()
        if (awake.value) {
            recallFor(next).resume()
        }
        startLoops()
        pruneCaches()
        return true
    }

    private suspend fun canChangePairing(renew: Boolean): Boolean
    {
        val current = client ?: return true
        if (!recallFor(current).needsDiscardConfirmation(renew)) {
            return true
        }
        val decision = CompletableDeferred<Boolean>()
        val respond: (Boolean) -> Unit = { decision.complete(it) }
        discardRecall.value = respond
        return try {
            decision.await()
        } finally {
            discardRecall.compareAndSet(respond, null)
        }
    }

    override fun unpair()
    {
        links.confirmation.value = null
        pairJob?.cancel()
        val attempt = ++pairAttempt
        pairingBusy.value = true
        pairJob = scope.launch {
            try {
                if (canChangePairing(renew = false)) {
                    clearPairing()
                }
            } finally {
                if (attempt == pairAttempt) {
                    pairingBusy.value = false
                }
            }
        }
    }

    private fun clearPairing()
    {
        val left = draftsOf[cacheId]
        val gone = current()
        val next = machines.value.firstOrNull { !it.current }?.let { shown -> others.first { it.id == shown.id } }
        if (next != null) {
            if (show(next, others.filter { it !== next }, clientFor(next))) {
                left?.reset(null)
                draftsOf.values.remove(left)
                gone?.let { alerts.leave(it.id, it.pairing) }
            }
            return
        }
        try {
            prefs.clear()
        } catch (_: Exception) {
            notice.value = "Couldn't remove the pairing."
            return
        }
        setup?.afterClear()
        gone?.let { alerts.leave(it.id, it.pairing) }
        dropNewSession()
        unanswered.clear()
        stopLoops()
        left?.reset(null)
        draftsOf.clear()
        newChatDraft.value.reset(Path(cacheRoot, NEW_CHAT))
        attachments(NEW_CHAT).forget()
        useCache(NO_CACHE)
        unsent.value = emptyMap()
        client = null
        pairing.value = null
        host.value = null
        showMachines()
        pruneCaches()
        projects.value = null
        sessions.value = null
        session.value = null
        screen.value = Screen.Pair
    }

    private fun recallFor(current: HostClient): RecallModel
    {
        recallModel?.let { return it }
        val store = LearnStore(cachePath(cacheId))
        val sync = LearnSync(current, store)
        return RecallModel(cacheThread, store, sync::sync) { message ->
            scope.launch {
                if (client === current) {
                    notice.value = message
                }
            }
        }.also { model ->
            recallModel = model
            recallJob = scope.launch { model.state.collect { recall.value = it } }
        }
    }

    override fun openRecall()
    {
        val from = screen.value
        if (from != Screen.Projects && from != Screen.Chats || client == null) {
            return
        }
        under = from
        dropNewSession()
        stopLoops()
        screen.value = Screen.Recall
        startLoops()
    }

    override fun setLessonDone(item: LessonItem, done: Boolean)
    {
        if (screen.value == Screen.Recall && !pairingBusy.value) {
            recallModel?.setDone(item, done)
        }
    }

    override fun answerRecall(item: ReviewItem, result: CardResult)
    {
        if (screen.value == Screen.Recall && !pairingBusy.value) {
            recallModel?.answer(item, result)
        }
    }

    override fun openTab(tab: Screen)
    {
        val from = screen.value
        if (board == null || tab != Screen.Chats && tab != Screen.Projects || from == tab || from == Screen.Pair) {
            return
        }
        dropNewSession()
        stopLoops()
        sessions.value = null
        session.value = null
        screen.value = tab
        startLoops()
    }

    override fun openChat(chat: FeedChat)
    {
        if (switchTo(chat.machineId, screen.value)) {
            openChat(chat.row.projectId, chat.row.id, chat.row.title)
        }
    }

    override fun searchChats(query: String)
    {
        board?.searchChats(query)
    }

    internal fun canChange(machineId: String): Boolean = board?.canChange(machineId) == true

    override fun renameChat(chat: FeedChat, title: String) = changeChat(chat, ChatChange.Rename(title.trim()))

    override fun pinChat(chat: FeedChat, pinned: Boolean) = changeChat(chat, ChatChange.Pin(pinned))

    override fun archiveChat(chat: FeedChat) = changeChat(chat, ChatChange.Archive)

    private fun changeChat(chat: FeedChat, change: ChatChange)
    {
        if (change is ChatChange.Rename && change.title.length !in 1..200) {
            showNotice("Use a title between 1 and 200 characters")
            return
        }
        board?.change(chat, change) {
            val id = chat.machineId
            val projectId = chat.row.projectId
            val currentRows = sessions.value?.takeIf { rows ->
                id == cacheId && rows.any { it.projectId == projectId && it.id == chat.row.id }
            }?.changed(chat.row, change)
            cacheChange(id, chat.row, change, currentRows)
            if (cacheId != chat.machineId) {
                return@change
            }
            val open = screen.value as? Screen.Chat
            if (open?.sessionId == chat.row.id && open.projectId == chat.row.projectId) {
                when (change) {
                    ChatChange.Archive -> leaveChat(open)
                    is ChatChange.Rename -> {
                        screen.value = open.copy(title = change.title)
                        session.update { it?.copy(meta = it.meta.copy(title = change.title)) }
                        liveChat?.renamed(change.title)
                    }
                    is ChatChange.Pin -> Unit
                }
            }
            // The project also lists older chats, including ones outside the feed. Cancel a list
            // already on the wire before it can replace the receipt with an older summary.
            val project = (screen.value as? Screen.Sessions)?.project
            if (project?.id == projectId) {
                stopLoops()
                sessions.update { currentRows ?: it?.changed(chat.row, change) }
                startLoops()
            } else if (currentRows != null) {
                sessions.value = currentRows
            }
        }
    }

    /** Keep receipts visible if the project or transcript opens before its queued save reaches disk. */
    private fun cacheChange(id: String, row: ChatRow, change: ChatChange, currentRows: List<SessionSummary>?)
    {
        val store = if (id == cacheId) cache else DiskCache(cachePath(id))
        val listKey = "$id/list/${row.projectId}"
        val edits = listEdits[listKey].orEmpty() + (row to change)
        listEdits[listKey] = edits
        saves.patch(listKey) {
            saveQuietly(store, id) {
                val rows = currentRows ?: it.sessions(row.projectId)?.changed(row, change)
                if (rows != null) {
                    it.putSessions(row.projectId, rows)
                }
            }
            if (listEdits[listKey] === edits) {
                listEdits.remove(listKey)
            }
        }
        if (change is ChatChange.Rename) {
            val chatKey = "$id/chat/${row.id}"
            titleEdits[chatKey] = change
            saves.patch(chatKey) {
                saveQuietly(store, id) {
                    val cached = it.session(row.id) ?: return@saveQuietly
                    it.putSession(cached.copy(meta = cached.meta.copy(title = change.title)))
                }
                if (titleEdits[chatKey] === change) {
                    titleEdits.remove(chatKey)
                }
            }
        }
    }

    override fun archiveProject(project: FeedProject)
    {
        board?.archive(project)
    }

    override fun openProject(project: FeedProject)
    {
        if (switchTo(project.machineId, screen.value)) {
            openProject(project.project)
        }
    }

    override fun approve(chat: FeedChat, decision: Decision)
    {
        board?.approve(chat, decision)
    }

    override fun answer(chat: FeedChat, answers: Map<String, List<String>>, custom: Map<String, String>)
    {
        board?.answer(chat, answers, custom)
    }

    override fun openProject(project: HostProject)
    {
        dropNewSession()
        showProject(project)
    }

    private fun showProject(project: HostProject)
    {
        stopLoops()
        val edits = listEdits["$cacheId/list/${project.id}"].orEmpty()
        sessions.value = cache.sessions(project.id)?.let { cached ->
            val rows = edits.fold(cached) { list, (row, change) -> list.changed(row, change) }
            board?.projectRows(cacheId, null, rows) ?: rows
        }
        screen.value = Screen.Sessions(project)
        startLoops()
    }

    override fun openSession(summary: SessionSummary) = openChat(summary.projectId, summary.id, summary.title)

    private fun openChat(projectId: String, id: String, title: String)
    {
        if (screen.value !is Screen.Chat) {
            under = screen.value
        }
        dropNewSession()
        stopLoops()
        val edit = titleEdits["$cacheId/chat/$id"]
        session.value = cache.session(id)?.let {
            if (edit == null) it else it.copy(meta = it.meta.copy(title = edit.title))
        }
        screen.value = Screen.Chat(projectId, id, title)
        showPendingQueue()
        startLoops()
    }

    override fun back(): Boolean
    {
        if (newSession.value != null) {
            closeNewSession()
            return true
        }
        when (val current = screen.value) {
            is Screen.Chat -> {
                leaveChat(current)
                return true
            }
            is Screen.Sessions, Screen.Recall -> {
                stopLoops()
                sessions.value = null
                screen.value = if (current == Screen.Recall) under else Screen.Projects
                startLoops()
                return true
            }
            else -> return false
        }
    }

    private fun leaveChat(current: Screen.Chat)
    {
        val from = under
        val project = when {
            board == null -> projects.value?.firstOrNull { it.id == current.projectId }
            else -> (from as? Screen.Sessions)?.project
        }
        if (project == null) {
            stopLoops()
            screen.value = if (from is Screen.Sessions) Screen.Projects else from
            startLoops()
        } else {
            // A new chat may be starting on top of this one.
            showProject(project)
        }
        session.value = null
    }

    override fun refresh()
    {
        when (screen.value) {
            Screen.Chats -> board?.refresh()
            is Screen.Projects -> {
                if (board != null) {
                    board.refresh()
                } else {
                    projectActivity = ProjectActivity()
                    loadProjects()
                }
            }
            Screen.Recall -> recallModel?.refresh()
            is Screen.Chat -> liveChat?.refresh()
            is Screen.Sessions -> {
                stopLoops()
                startLoops()
            }
            Screen.Pair -> Unit
        }
    }

    override fun ask(text: String)
    {
        val chat = screen.value as? Screen.Chat ?: return
        val host = client ?: return
        val project = projects.value?.find { it.id == chat.projectId }
        if (text.isBlank() || link.value != Link.Online || project?.machine?.online == false) {
            return
        }
        val key = Triple(cacheId, chat.sessionId, text)
        if (!asking.add(key)) {
            return
        }
        command("Couldn't send", host) {
            try {
                it.send(chat.sessionId, text, keepDraft = true)
            } finally {
                asking.remove(key)
            }
        }
    }

    override fun send(text: String)
    {
        val id = openSessionId() ?: return
        val files = attachments(id)
        if (files.state.value.busy) {
            return
        }
        if (files.state.value.files.isNotEmpty()) {
            val host = client ?: return
            val own = drafts
            own.save(id, text)
            own.flush()
            files.send(scope, host, text) {
                if (own.draft(id) == text) {
                    own.save(id, "")
                    own.flush()
                }
                if (host === client && id == openSessionId()) {
                    liveChat?.refresh()
                }
            }
            return
        }
        if (text.isBlank()) {
            return
        }
        val current = client ?: return
        val commandId = HostClient.newCommandId()
        val own = drafts
        // On disk first, so an ended app can bring it back. A full disk must not stop the send, nor does a switch to
        // another machine.
        own.sending(commandId, id, text) {
            command("Couldn't send", current, onFailed = { own.finish(commandId, refused = true) }) { host ->
                host.send(id, text, commandId)
                own.finish(commandId, refused = false)
            }
        }
    }

    override fun sendQueued(messageId: String) = actOnQueue(messageId, QueueOp.Send)

    override fun moveQueuedUp(messageId: String) = actOnQueue(messageId, QueueOp.Up)

    override fun removeQueued(messageId: String) = actOnQueue(messageId, QueueOp.Remove)

    override fun editQueued(messageId: String, text: String) = actOnQueue(messageId, QueueOp.Edit(text))

    override fun keepEdit(text: String)
    {
        openSessionId()?.let { drafts.refusedEdit(it, text) }
    }

    private fun QueueAction.here() = machine == cacheId && chat == openSessionId()

    private fun showPendingQueue()
    {
        pendingQueued.value = queueActions.filter { it.here() }.mapTo(mutableSetOf()) { it.change.message.id }
    }

    private fun finish(action: QueueAction)
    {
        if (queueActions.remove(action) && action.here()) {
            showPendingQueue()
        }
    }

    private fun actOnQueue(messageId: String, op: QueueOp)
    {
        val id = openSessionId() ?: return
        if (messageId in pendingQueued.value) {
            return
        }
        val chat = session.value?.takeIf { it.meta.id == id }
        if (op is QueueOp.Edit && chat?.meta?.queuedMessages?.find { it.id == messageId }?.text == op.text) {
            return
        }
        val project = projects.value?.find { it.id == chat?.projectId }
        val change = chat?.queueChange(messageId, op, queueEdits.value)
        if (change == null || link.value != Link.Online || project?.machine?.online == false) {
            // The message can leave the queue while its editor is still open.
            if (op is QueueOp.Edit) {
                drafts.refusedEdit(id, op.text)
            }
            return
        }
        val machine = project?.machine?.name ?: current()?.label ?: "this machine"
        val action = QueueAction(cacheId, machine, id, change)
        queueActions.add(action)
        showPendingQueue()
        val current = client
        val own = if (op is QueueOp.Edit) drafts else null
        val commandId = HostClient.newCommandId()
        fun dispatch()
        {
            command(op.failure, current, onFailed = { own?.finish(commandId, refused = true) }, queued = action) { host ->
                val receipt = when (op) {
                    QueueOp.Send -> host.sendQueued(id, messageId, commandId)
                    QueueOp.Up -> host.moveQueued(id, messageId, commandId)
                    QueueOp.Remove -> host.removeQueued(id, messageId, commandId)
                    is QueueOp.Edit -> host.editQueued(id, messageId, op.text, commandId)
                }
                own?.finish(commandId, refused = false)
                action.receipt = receipt.revision
                if (action in queueActions && action.here()) {
                    if (session.value?.let { change.shown(it, receipt.revision) } == true) {
                        finish(action)
                    } else {
                        liveChat?.afterNextSync { finish(action) }
                    }
                }
            }
        }
        if (op is QueueOp.Edit && own != null) {
            own.sending(commandId, id, op.text, edit = true, ready = ::dispatch)
        } else {
            dispatch()
        }
    }

    // A watch can show delivery or rejection before the request answers.
    private fun reconcileQueue(chat: HostSession?)
    {
        if (pendingQueued.value.isEmpty()) {
            return
        }
        val changed = queueActions.removeAll { action ->
            action.here() && (chat == null || action.change.shown(chat, action.receipt))
        }
        if (changed) {
            showPendingQueue()
        }
    }

    private fun composerDrafts(sessionId: String): Drafts = if (sessionId == NEW_CHAT) newChatDraft.value else drafts

    override fun draft(sessionId: String): String = composerDrafts(sessionId).draft(sessionId)

    override fun picks(sessionId: String): DraftPicks = composerDrafts(sessionId).picks(sessionId)

    override fun saveDraft(sessionId: String, text: String)
    {
        composerDrafts(sessionId).save(sessionId, text)
    }

    override fun takeUnsent(sessionId: String): String?
    {
        return drafts.take(sessionId)
    }

    override fun stop(runId: String)
    {
        val id = openSessionId() ?: return
        command("Couldn't stop") { it.cancel(id, runId) }
    }

    override fun approve(runId: String, requestId: Int, decision: Decision)
    {
        reply(ReplyKey(runId, requestId, question = false), "Couldn't answer the approval") { host, id ->
            host.approve(id, runId, requestId, decision)
        }
    }

    override fun answer(runId: String, requestId: Int, answers: Map<String, List<String>>, custom: Map<String, String>)
    {
        reply(ReplyKey(runId, requestId, question = true), "Couldn't send the answer") { host, id ->
            host.answer(id, runId, requestId, answers, custom)
        }
    }

    override fun skipQuestion(runId: String, requestId: Int)
    {
        reply(ReplyKey(runId, requestId, question = true), "Couldn't skip the question") { host, id ->
            host.skipQuestion(id, runId, requestId)
        }
    }

    private fun reply(key: ReplyKey, failure: String, send: suspend (HostClient, String) -> Unit)
    {
        val id = openSessionId() ?: return
        if (key in pendingReplies.value) {
            return
        }
        sending.add(key)
        pendingReplies.value += key
        command(failure, onFailed = {
            sending.remove(key)
            pendingReplies.value -= key
        }) { host ->
            send(host, id)
            if (client === host) {
                sending.remove(key)
                reconcileReplies(session.value)
            }
        }
    }

    // A receipt can arrive before the watch removes the card, or vice versa.
    private fun reconcileReplies(chat: HostSession?)
    {
        if (pendingReplies.value.isEmpty()) {
            return
        }
        pendingReplies.value = pendingReplies.value.filterTo(mutableSetOf()) { key ->
            key in sending || (chat != null && chat.runId == key.runId &&
                if (key.question) {
                    chat.meta.pendingQuestion?.requestId == key.requestId
                } else {
                    chat.blocks.any { it.approval?.requestId == key.requestId && it.approval.decided == null }
                })
        }
    }

    override fun showNotice(message: String)
    {
        notice.value = message
    }

    override fun dismissNotice()
    {
        notice.value = null
    }

    /** Session labels can use the last catalog without opening a sheet or contacting the host. */
    suspend fun cachedCatalog(projectId: String): ModelCatalog?
    {
        val store = cache
        val catalog = withContext(cacheThread) { runCatching { store.catalog(projectId) }.getOrNull() }
        if (store === cache && catalog != null) {
            rememberCatalog(projectId, catalog)
        }
        return if (store === cache) catalog else null
    }

    override fun openNewSession()
    {
        val open = sheet
        if (newSession.value != null && open != null) {
            loadSheet(open)
            return
        }
        val current = client ?: return
        val project = (screen.value as? Screen.Sessions)?.project ?: return
        val target = SheetTarget(cacheId, current, cache, project, host.value?.providers.orEmpty(),
            host.value?.agents.orEmpty())
        newSession.value = NewSessionState(loading = true, draftKey = "new-session:${project.id}")
        loadSheet(target)
    }

    override fun openNewChat(project: FeedProject?)
    {
        if (board == null || newSession.value?.starting == true) {
            return
        }
        // Setup offers starters as soon as one machine has a project.
        if (project == null && setupGuide.value?.projects == null &&
            feed.value.machines.any { !it.loaded && it.link == Link.Connecting }) {
            notice.value = "Projects are still loading."
            return
        }
        val all = feed.value.projects
        val wanted = project ?: all.firstOrNull { !it.offline } ?: all.firstOrNull()
        if (wanted == null) {
            notice.value = "Add a project on your computer first."
            return
        }
        val open = sheet
        if (newSession.value != null && open?.machineId == wanted.machineId &&
            open.project.id == wanted.project.id) {
            return
        }
        val here = wanted.machineId == cacheId
        val away = others.firstOrNull { it.id == wanted.machineId }
        val current = if (here) client else away?.let { clientFor(it) }
        if (current == null) {
            return
        }
        val picked = open?.picked
        dropNewSession()
        newSession.value = NewSessionState(loading = true, draftKey = NEW_CHAT, project = wanted)
        val saved = if (here) host.value else away?.host
        loadSheet(SheetTarget(
            wanted.machineId,
            current,
            if (here) cache else DiskCache(cachePath(wanted.machineId)),
            wanted.project,
            saved?.providers.orEmpty(),
            saved?.agents.orEmpty(),
            picked,
        ))
    }

    /** What is shown and picked stays while a fresh list is on its way. */
    private fun loadSheet(target: SheetTarget)
    {
        sheet = target
        catalogJob?.cancel()
        newSession.update { it?.copy(loading = true, loadError = null) }
        catalogJob = scope.launch {
            val (cached, last) = withContext(cacheThread) {
                runCatching { target.cache.catalog(target.project.id) }.getOrNull() to
                    (target.picked ?: runCatching { target.cache.lastPick() }.getOrNull())
            }
            if (sheet !== target) {
                return@launch
            }
            if (cached != null && newSession.value?.catalog == null) {
                showCatalog(target, cached, last)
            }
            try {
                // A pairing made by an older build listed only Claude and Codex; ask again so every harness shows.
                val described = target.client.describe()
                val fresh = target.client.models(target.project.id)
                if (!isActive || sheet !== target) {
                    return@launch
                }
                target.providers = described.providers
                target.agents = described.agents
                keepHost(target, described)
                // Keep what the user already picked on the cached list when the fresh list still allows it.
                showCatalog(target, fresh, newSession.value?.pick ?: last)
                newSession.update { it?.copy(loading = false, loadError = null) }
                saveSheet(target) { it.putCatalog(target.project.id, fresh) }
            } catch (error: HostError) {
                if (!isActive || sheet !== target) {
                    return@launch
                }
                if (error is HostError.Unauthorized && client === target.client) {
                    link.value = Link.Unauthorized
                }
                newSession.update { it?.copy(loading = false, loadError = "Couldn't load models: ${error.message}") }
            }
        }
    }

    private fun keepHost(target: SheetTarget, described: HostDescriptor)
    {
        if (target.machineId == cacheId) {
            host.value = described
            runCatching {
                prefs.put(mapOf("host" to HostJson.encodeToString(HostDescriptor.serializer(), described)))
            }
        } else {
            others = others.map { if (it.id == target.machineId) it.copy(host = described) else it }
            runCatching { prefs.put(mapOf("others" to HostJson.encodeToString(others))) }
        }
        showMachines()
    }

    /** Like [saveQuietly], for a machine that may not be on screen. */
    private suspend fun saveSheet(target: SheetTarget, write: (DiskCache) -> Unit)
    {
        withContext(cacheThread) {
            if (target.machineId in kept) {
                runCatching { write(target.cache) }
            }
        }
    }

    private fun isUnanswered(target: SheetTarget, pick: NewSessionPick?): Boolean =
        pick != null && Triple(target.client, target.project.id, pick) in unanswered

    /** Shows [catalog]. While a start runs the pick stays as sent; a failed start reconciles it with the catalog. */
    private fun showCatalog(target: SheetTarget, catalog: ModelCatalog, last: NewSessionPick?)
    {
        if (target.machineId == cacheId) {
            rememberCatalog(target.project.id, catalog)
        }
        newSession.update {
            it?.copy(
                catalog = catalog,
                agents = target.agents,
                harnesses = NewSessionPicker.harnesses(target.providers, catalog, target.agents),
                // While a start runs, or one got no answer, the pick stays exactly as sent so a retry matches it.
                pick = if (it.starting || isUnanswered(target, it.pick)) {
                    it.pick
                } else {
                    NewSessionPicker.initial(target.providers, catalog, last, target.agents)
                },
            )
        }
    }

    override fun pickNewSession(pick: NewSessionPick)
    {
        newSession.update {
            // A click built from a list that has since refreshed may name a model or value that is gone. A valid pick
            // is one the rules would keep unchanged.
            val catalog = it?.catalog
            val providers = sheet?.providers.orEmpty()
            val agents = sheet?.agents.orEmpty()
            if (it == null || it.starting || catalog == null ||
                NewSessionPicker.initial(providers, catalog, pick, agents) != pick) {
                it
            } else {
                sheet?.picked = pick
                it.copy(pick = pick)
            }
        }
    }

    /** Ignored while a start runs: the sheet stays up until the host answers, so its result has somewhere to go. */
    override fun closeNewSession()
    {
        if (newSession.value?.starting == true) {
            return
        }
        dropNewSession()
    }

    /** Closes the sheet whatever it is doing; for pairing changes and navigation. */
    private fun dropNewSession()
    {
        catalogJob?.cancel()
        catalogJob = null
        startJob?.cancel()
        startJob = null
        // A retry means tapping Start again on the same open sheet; a closed sheet's next Start is a new session.
        unanswered.clear()
        sheet = null
        newSession.value = null
    }

    override fun startNewSession(firstMessage: String)
    {
        val target = sheet ?: return
        val project = target.project
        val state = newSession.value ?: return
        val pick = state.pick ?: return
        val firstFiles = attachments(state.draftKey)
        if (state.starting || firstFiles.state.value.busy) {
            return
        }
        newSession.value = state.copy(starting = true, error = null)
        // Same project and pick as an earlier tap that got no answer: same command id, so the host answers it once.
        val key = Triple(target.client, project.id, pick)
        val commandId = unanswered.getOrPut(key) { HostClient.newCommandId() }
        startJob = scope.launch {
            val receipt = try {
                target.client.create(project.id, pick, commandId)
            } catch (error: HostError) {
                // A cancelled start (navigation, pairing) may still see its failure; the sheet is no longer its own.
                if (!isActive || sheet !== target) {
                    return@launch
                }
                if (error is HostError.Unauthorized && client === target.client) {
                    link.value = Link.Unauthorized
                }
                val refused = error is HostError.Remote && !error.unsure
                if (refused) {
                    // A refusal is final: nothing was created, so the next try is a new command.
                    unanswered.remove(key)
                }
                newSession.update {
                    it?.copy(
                        starting = false,
                        error = "Couldn't start: ${error.message}",
                        // Only a refusal re-fits the pick to the fresh list (null when nothing is offered any more).
                        // After a lost answer the pick stays, so a retry sends the same command id.
                        pick = it.catalog.let { catalog ->
                            if (!refused || catalog == null) {
                                it.pick
                            } else {
                                NewSessionPicker.initial(target.providers, catalog, it.pick, target.agents)
                            }
                        },
                    )
                }
                return@launch
            }
            if (!isActive || sheet !== target) {
                return@launch
            }
            // The chat exists now, whatever happens to its files below.
            setup?.finish()
            // Back leads to the project it was started from, or to the tab.
            val from = screen.value
            val elsewhere = target.client !== client || (from as? Screen.Sessions)?.project?.id != project.id
            under = if (from is Screen.Sessions && elsewhere) Screen.Projects else from
            dropNewSession()
            if (!switchTo(target.machineId, under)) {
                return@launch
            }
            val hasFiles = firstFiles.state.value.files.isNotEmpty()
            if (hasFiles && !firstFiles.transferTo(attachments(receipt.sessionId))) {
                notice.value = "Couldn't move the files. They're still in the new chat draft."
                return@launch
            }
            saveDraft(state.draftKey, "")
            // Both composers trim on retry. Keep the draft and command identity identical.
            val message = firstMessage.trim()
            if (hasFiles) {
                saveDraft(receipt.sessionId, message)
            }
            stopLoops()
            session.value = null
            screen.value = Screen.Chat(project.id, receipt.sessionId, "New session")
            startLoops()
            if (message.isNotEmpty() || hasFiles) {
                send(message)
            }
            // Its own job, so leaving the new chat at once can't cancel the save.
            scope.launch { saveSheet(target) { it.putLastPick(pick) } }
        }
    }

    private fun openSessionId(): String? = (screen.value as? Screen.Chat)?.sessionId

    private fun command(
        failure: String,
        current: HostClient? = client,
        onFailed: () -> Unit = {},
        queued: QueueAction? = null,
        run: suspend (HostClient) -> Unit,
    )
    {
        if (current == null) {
            queued?.let(::finish)
            onFailed()
            return
        }
        scope.launch {
            try {
                run(current)
                if (queued?.here() ?: (client === current)) {
                    liveChat?.refresh()
                }
            } catch (error: HostError) {
                // A vanished row ends its spinner but does not confirm an edit.
                onFailed()
                if (queued != null) {
                    // A late timeout mustn't suggest resending a message the watch already showed as delivered.
                    if (queued !in queueActions && queued.change.op !is QueueOp.Edit) {
                        return@launch
                    }
                    finish(queued)
                }
                if (client !== current) {
                    return@launch
                }
                if (error is HostError.Unauthorized) {
                    link.value = Link.Unauthorized
                }
                if (queued != null && !queued.here()) {
                    return@launch
                }
                notice.value = if (queued != null &&
                    (error.message == "Unsupported command" || error.message == "Open it on the Mac")) {
                    "Update Clupiler on ${queued.machineName} to do this from the phone"
                } else {
                    "$failure: ${error.message}"
                }
                if (error is HostError.Remote && screen.value is Screen.Chat) {
                    refreshMachines()
                }
            }
        }
    }

    override fun changes(machineId: String, projectId: String, cwd: String?): ChangesModel?
    {
        val client = clients[machineId] ?: return null
        val folder = WorkFolder(projectId, cwd)
        openChanges[machineId to folder]?.takeIf { it.host === client }?.let {
            it.open()
            return it
        }
        return ChangesModel(client, scope, folder, ChangesKept(machineId, folder))
            .also { openChanges[machineId to folder] = it }
    }

    private inner class ChangesKept(private val machineId: String, private val folder: WorkFolder) : ChangesKeeper
    {
        private val draft = "commit:$machineId:${folder.projectId}:${folder.cwd.orEmpty()}"

        override var message: String
            get() = newChatDraft.value.draft(draft)
            set(text) = newChatDraft.value.save(draft, text)

        override fun over(model: ChangesModel)
        {
            // The machine may have been connected anew since, with another one in this place.
            if (openChanges[machineId to folder] === model) {
                openChanges.remove(machineId to folder)
            }
        }

        override fun failed(said: String)
        {
            notice.value = said
        }
    }

    override fun files(machineId: String, projectId: String, cwd: String?, sessionId: String?): FilesModel?
    {
        val client = clients[machineId] ?: return null
        val files = FileCache(Path(cacheRoot, machineId), oldFilesRemoved)
        val job = fileJobs.getOrPut(machineId) { SupervisorJob(scope.coroutineContext[Job]) }
        return FilesModel(client, scope + job, WorkFolder(projectId, cwd), sessionId, files)
    }

    private fun siteHost(projectId: String): HostClient?
    {
        val here = client ?: return null
        val machine = feed.value.machines.find { it.id == cacheId }
        if (projectId.startsWith("node:") || machine?.full == false ||
            "sites" !in (here.description ?: host.value)?.capabilities.orEmpty()) {
            return null
        }
        return here
    }

    override fun sites(projectId: String, sessionId: String?): SiteList? =
        siteHost(projectId)?.let { SiteList(it, scope, projectId, sessionId, awake) }

    override fun openSite(projectId: String, sessionId: String?, url: String): LivePage? =
        siteHost(projectId)?.let { live.open(it, cacheId, projectId, sessionId, url) }

    override fun terminal(machineId: String, projectId: String, cwd: String?): TerminalModel? =
        clients[machineId]?.let { TerminalModel(it, scope, WorkFolder(projectId, cwd), awake) { said -> notice.value = said } }

    override fun newProject(machineId: String): NewProjectModel?
    {
        return clients[machineId]?.let { client ->
            NewProjectModel(client, scope, awake) { project ->
                val machine = feed.value.machines.find { it.id == machineId }
                FeedProject(machineId, machine?.name.orEmpty(), project, offline = false, needsYou = 0, working = 0,
                    rights = ProjectRights(files = true, edit = true, terminal = true))
            }
        }
    }

    /** A full disk or a vanished folder must not crash the app; the cache is only a head start. */
    private suspend fun saveQuietly(store: DiskCache, id: String, write: (DiskCache) -> Unit)
    {
        withContext(cacheThread) {
            // A queued snapshot still belongs to its machine after switching, but never after forgetting it.
            if (id in kept) {
                runCatching { write(store) }
            }
        }
    }

    /** Reuse the open screen's watch. Only the live session owns the link and command errors here. */
    private fun refreshMachines()
    {
        if (!awake.value || board != null || projectsJob?.isActive == true ||
            projects.value.orEmpty().none { it.machine != null }) {
            return
        }
        loadProjects()
    }

    /** Without a board, a chat can be the only watch to see a disconnect before the next project list. */
    private fun showLink(next: Link)
    {
        if (board == null && next is Link.Offline) {
            projectIcons.disconnect(cacheId)
        }
        link.value = next
    }

    private fun loadProjects()
    {
        val current = client ?: return
        val store = cache
        val id = cacheId
        val activity = projectActivity
        val onProjects = screen.value == Screen.Projects
        projectsJob?.cancel()
        projectsJob = scope.launch {
            if (onProjects) {
                link.value = Link.Connecting
            }
            fun listed(rows: List<HostProject>)
            {
                if (isActive && client === current) {
                    projectIcons.listed(id, rows, current)
                }
            }
            suspend fun publish(rows: List<HostProject>)
            {
                if (!isActive || client !== current) {
                    return
                }
                if (onProjects) {
                    link.value = Link.Online
                }
                if (projects.value != rows) {
                    projects.value = rows
                    saveQuietly(store, id) { it.putProjects(rows) }
                }
            }
            if (onProjects) {
                val watchEmpty = host.value?.capabilities?.contains("sessions.watch") == true
                watchProjects(failed = { error ->
                    if (isActive && client === current) {
                        showLink(when (error) {
                            is HostError.Unauthorized -> Link.Unauthorized
                            else -> Link.Offline(error.message ?: "Can't reach the host")
                        })
                    }
                }) { onHealthy ->
                    activity.watch(current, watchEmpty, onHealthy, ::listed, ::publish)
                }
            } else {
                try {
                    publish(activity.sorted(current.projects().also(::listed)))
                } catch (error: HostError) {
                    println("Could not refresh project machines")
                }
            }
        }
    }

    private fun startLoops()
    {
        val current = client ?: return
        val store = cache
        val id = cacheId
        if (!awake.value) {
            return
        }
        when (val now = screen.value) {
            Screen.Pair, Screen.Chats -> Unit
            Screen.Projects -> if (board == null) loadProjects()
            Screen.Recall -> recallFor(current).open()
            is Screen.Sessions -> {
                val live = LiveSessionList(current, now.project.id, scope, ::refreshMachines)
                liveList = live
                live.start(sessions.value)
                mirror = scope.launch {
                    launch { live.link.collect(::showLink) }
                    launch {
                        live.state.collect { answer ->
                            val rows = answer?.let { board?.projectRows(id, sessions.value, it) ?: it }
                            if (rows != null && rows != sessions.value) {
                                val key = "$id/list/${now.project.id}"
                                val edits = listEdits[key]
                                saves.offer(key) {
                                    saveQuietly(store, id) { it.putSessions(now.project.id, rows) }
                                    if (listEdits[key] === edits) {
                                        listEdits.remove(key)
                                    }
                                }
                            }
                            sessions.value = rows
                            if (rows != null) {
                                projectActivity.record(now.project.id, rows)
                            }
                        }
                    }
                }
            }
            is Screen.Chat -> {
                val live = LiveSession(current, now.sessionId, scope, ::refreshMachines)
                liveChat = live
                queueActions.filter { it.here() && it.receipt != null }.forEach { action ->
                    live.afterNextSync { finish(action) }
                }
                live.start(session.value)
                mirror = scope.launch {
                    launch { live.link.collect(::showLink) }
                    launch {
                        // A restored relay pairing can sync with just its environment ID.
                        live.link.first { it == Link.Online }
                        val descriptor = current.description ?: try {
                            current.describe()
                        } catch (_: HostError) {
                            return@launch
                        }
                        if (isActive && client === current) {
                            host.value = descriptor
                        }
                    }
                    launch {
                        // Archived or deleted there, or no longer shared, such as an old chat that was unpinned.
                        live.gone.first { it }
                        if (board?.archiving(id, now.sessionId) != true) {
                            showNotice("This chat is no longer shared with your phone")
                        }
                        leaveChat(now)
                    }
                    launch {
                        live.state.collect { chat ->
                            if (chat != null && chat !== session.value) {
                                val key = "$id/chat/${now.sessionId}"
                                val edit = titleEdits[key]
                                saves.offer(key) {
                                    saveQuietly(store, id) { it.putSession(chat) }
                                    if (titleEdits[key] === edit) {
                                        titleEdits.remove(key)
                                    }
                                }
                            }
                            if (chat !== session.value) {
                                reconcileQueue(chat)
                            }
                            session.value = chat
                            reconcileReplies(chat)
                        }
                    }
                }
            }
        }
    }

    private fun stopLoops(leaving: Boolean = true)
    {
        if (leaving) {
            pendingQueued.value = emptySet()
        }
        if (screen.value == Screen.Recall) {
            recallModel?.hide()
        }
        projectsJob?.cancel()
        projectsJob = null
        mirror?.cancel()
        mirror = null
        liveList?.stop()
        liveList = null
        liveChat?.stop()
        liveChat = null
    }

    private companion object
    {
        /** Folder name used while unpaired; nothing is written there. */
        const val NO_CACHE = "none"
        const val ICONS = "icons"
    }
}
