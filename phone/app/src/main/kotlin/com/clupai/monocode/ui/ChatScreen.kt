package com.clupai.monocode.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.Block
import com.clupai.monocode.core.HostSession
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.model.FileLink
import com.clupai.monocode.model.FilesModel
import com.clupai.monocode.model.ItemKind
import com.clupai.monocode.model.PhoneModel
import com.clupai.monocode.model.ProjectRights
import com.clupai.monocode.model.ReplyKey
import com.clupai.monocode.model.Screen
import com.clupai.monocode.model.projectChat
import com.clupai.monocode.model.sessionDisplayTitle
import com.clupai.monocode.ui.Type.semibold
import kotlinx.coroutines.delay

/** Whether [chat] is on screen, and not only sliding away. */
internal fun PhoneModel.shows(chat: Screen.Chat): Boolean
{
    val now = screen.value as? Screen.Chat
    return now?.sessionId == chat.sessionId && now.projectId == chat.projectId
}

/** The chat's session. While its page slides away the last one stays, although the model has let go of it. */
@Composable
private fun rememberSession(model: PhoneModel, chat: Screen.Chat): HostSession?
{
    fun mine(session: HostSession?) = session?.meta?.id == chat.sessionId && session.projectId == chat.projectId
    var session by remember(chat.sessionId) { mutableStateOf(model.session.value?.takeIf(::mine)) }
    LaunchedEffect(model, chat.sessionId) {
        model.session.collect { next ->
            if (model.shows(chat) && (next == null || mine(next))) {
                session = next
            }
        }
    }
    return session
}

@Composable
fun ChatScreen(ui: PhoneUi, chat: Screen.Chat)
{
    val model = ui.model
    val session = rememberSession(model, chat)
    val link by model.link.collectAsState()
    val host by model.host.collectAsState()
    val agents = host?.agents.orEmpty()
    val projects by model.projects.collectAsState()
    val machines by model.machines.collectAsState()
    val feed by model.feed.collectAsState()
    val results by model.search.collectAsState()
    val summaries by model.sessions.collectAsState()
    val pending by model.pendingReplies.collectAsState()
    val haptics = LocalHapticFeedback.current
    val machine = machines.firstOrNull { it.current }
    val field = key(machine?.id, chat.sessionId) {
        // A refused edit can bring a very large message back to the composer.
        rememberSaveable(stateSaver = Saver<String, String>(
            save = { it.takeIf { text -> text.length <= 20_000 } }, restore = { it },
        )) { mutableStateOf(model.draft(chat.sessionId)) }
    }
    val draft = remember(model, chat, field) { ChatDraft(model, chat, field) }

    val hostName = machine?.name.nonBlank() ?: "This machine"
    val project = projects?.firstOrNull { it.id == chat.projectId }
    val away = when {
        link is Link.Offline -> hostName
        project?.machine?.online == false -> project.machine?.name
        else -> null
    }
    val working = session?.status == "running" || session?.meta?.busy == true
    val meta = session?.meta
    val online = link == Link.Online && away == null
    val jobs = if (online) meta?.running.orEmpty() else emptyList()
    val editable by model.queueEdits.collectAsState()
    val queue = remember(meta?.queuedMessages, meta?.queueStatus, meta?.harness, meta?.pendingQuestion, working, editable) {
        MessageQueue(meta, working, editable)
    }
    val blocks = remember(session?.blocks) {
        session?.blocks?.filter { !it.internal && it.visible }?.distinctBy { it.id }.orEmpty()
    }
    // Captured per composition: taps act on the run that was on screen.
    val run = session?.runId
    fun canReply(request: Int, question: Boolean) =
        away == null && run != null && ReplyKey(run, request, question) !in pending

    // What came in while the person reads further up must not move the text under their eyes.
    var follow by rememberSaveable(chat.sessionId) { mutableStateOf(true) }

    // The transcript stays at the bottom, so a new request's buttons can land where the last one's were.
    val guard = remember(chat.sessionId) { CardGuard(opening = true) }
    val everything = remember(session) { session?.let { it.meta.earlier + it.blocks } }
    val standing = standingRequests(blocks, run, session?.meta?.pendingQuestion?.requestId, follow)
    SideEffect { guard.seen(standing) }

    val folder = session?.let { open -> project?.let(open.meta::folder) }
    val place = workPlace(feed.projects, machine?.id, chat.projectId, folder)
    val row = remember(feed, results, summaries, machine, chat, meta?.title, meta?.harness) {
        val here = feed.projects.find { it.machineId == machine?.id && it.project.id == chat.projectId }
        (feed.rows() + results.chats).firstOrNull {
            it.machineId == machine?.id && it.row.id == chat.sessionId && it.row.projectId == chat.projectId
        } ?: here?.let {
            val summary = summaries?.find { it.id == chat.sessionId && it.projectId == chat.projectId }
                ?: SessionSummary(chat.sessionId, chat.projectId, meta?.title ?: chat.title, meta?.harness.orEmpty())
            model.projectChat(it, summary)
        }
    }
    val sent = { follow = true }
    val readOnly = feed.machines.any { it.id == machine?.id && !it.chat }
    ChatPage(ui, chat, machine?.id, place, queue, jobs.isNotEmpty(), draft, everything, online, readOnly,
        sent) { composer, showFiles ->
        PageBar(
            title = sessionDisplayTitle(session?.meta?.title ?: chat.title, session?.meta?.harness.orEmpty(), agents),
            onBack = ui::back,
            subtitle = listOfNotNull(project?.displayName, project?.machine?.name ?: hostName).joinToString(" · "),
            running = working && away == null,
        ) {
            IconTap(R.drawable.ic_paperclip, "Files and links", "chat-files", showFiles)
            if (place != null || row?.canChange == true) {
                ChatMenu(model, row, folderItems = { dismiss ->
                    if (place != null) {
                        FolderItems(place.rights, dismiss, terminal = {
                            if (model.shows(chat)) {
                                ui.openTerminal(place)
                            }
                        }) { part -> ui.openFolder(chat, place, part) }
                    }
                }) { show, _ ->
                    IconTap(R.drawable.ic_more, "More", "chat-more", checkNotNull(show))
                }
            }
        }
        if (link == Link.Unauthorized) {
            Unpaired(hostName, last = machines.size <= 1, model::unpair)
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val room = maxHeight - minOf(80.dp, maxHeight * 0.3f)
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    if (session == null) {
                        Box(Modifier.align(Alignment.Center)) { Spinner(24.dp) }
                    } else {
                        Transcript(blocks, follow, { follow = it }) { block ->
                            TranscriptRow(block, draft, { canReply(it, question = false) }) { request, decision ->
                                if (run != null && model.shows(chat) && guard.settled) {
                                    haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                                    model.approve(run, request, decision)
                                }
                            }
                        }
                    }
                    Box(
                        Modifier.fillMaxWidth().height(14.dp)
                            .background(Brush.verticalGradient(listOf(Mono.Background, Color.Transparent))),
                    )
                    NoticeBubble(model, Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp))
                }
                val prompt = session?.meta?.pendingQuestion
                if (prompt != null) {
                    // A new question gets a new card: fresh buttons, scrolled to the top.
                    key(run, prompt.requestId) {
                        QuestionCard(
                            run = run,
                            prompt = prompt,
                            enabled = canReply(prompt.requestId, question = true),
                            compact = room < 180.dp * LocalDensity.current.fontScale,
                            modifier = Modifier.padding(horizontal = 12.dp).heightIn(max = minOf(340.dp, room)),
                            skip = {
                                if (run != null && model.shows(chat) && guard.settled) {
                                    model.skipQuestion(run, prompt.requestId)
                                }
                            },
                            send = { answers, custom ->
                                if (run != null && model.shows(chat) && guard.settled) {
                                    haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                                    model.answer(run, prompt.requestId, answers, custom)
                                }
                            },
                        )
                    }
                }
            }
        }
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val limit = queueHeight(maxHeight, queue.asking)
            Column(
                Modifier.fillMaxWidth().padding(start = 12.dp, top = ComposerTop, end = 12.dp, bottom = ComposerBottom)
                    .panel(Mono.ComposerShape),
            ) {
                key(machine?.id, chat.sessionId) {
                    WaitingTray(ui, queue, jobs, draft, online, limit, agents)
                }
                Composer(
                    model = model,
                    chat = chat,
                    session = session,
                    closed = away?.let { "$it can't be reached. You can read this chat, but not write in it." },
                    draft = draft,
                    modifier = composer,
                    sent = sent,
                    agents = agents,
                )
            }
        }
    }
}

/** Something lies over the chat. Its alerts show again then, and opening one calls [close]. */
@Composable
internal fun ChatCover(ui: PhoneUi, key: Any, close: () -> Unit)
{
    DisposableEffect(key) {
        ui.closeCover = close
        onDispose {
            if (ui.closeCover === close) {
                ui.closeCover = null
            }
        }
    }
}

@Composable
private fun ChatPage(
    ui: PhoneUi,
    chat: Screen.Chat,
    machineId: String?,
    place: WorkPlace?,
    queue: MessageQueue,
    running: Boolean,
    draft: ChatDraft,
    blocks: List<Block>?,
    online: Boolean,
    readOnly: Boolean,
    sent: () -> Unit,
    content: @Composable ColumnScope.(Modifier, () -> Unit) -> Unit,
)
{
    val model = ui.model
    val mayRead = place?.rights?.files == true
    // What was sent in the chat opens without a folder.
    val cwd = if (mayRead) place?.cwd else null
    val host by model.host.collectAsState()
    var files by remember(model, machineId, chat.projectId, chat.sessionId, mayRead, cwd) {
        mutableStateOf<FilesModel?>(null)
    }
    DisposableEffect(model, machineId, chat.projectId, chat.sessionId, mayRead, cwd) {
        onDispose { files?.close() }
    }
    val focus = LocalFocusManager.current
    val haptics = LocalHapticFeedback.current
    var listOpen by remember(draft) { mutableStateOf(false) }
    val siteList = remember(model, machineId, host, place?.rights, chat.projectId, chat.sessionId, listOpen) {
        if (listOpen) model.sites(chat.projectId, chat.sessionId) else null
    }
    var site by remember(draft) { mutableStateOf<String?>(null) }
    var live by remember(draft) { mutableStateOf<OpenLive?>(null) }
    DisposableEffect(draft) {
        onDispose { live?.page?.close() }
    }
    var picture by remember(draft) { mutableStateOf<PicturePreview?>(null) }
    val browser = LocalUriHandler.current
    val context = LocalContext.current

    fun openLocal(url: String, fromList: Boolean)
    {
        if (!draft.current) {
            return
        }
        focus.clearFocus()
        val opened = model.openSite(chat.projectId, chat.sessionId, url)
        if (opened != null) {
            live?.page?.close()
            live = OpenLive(opened, url, fromList)
        } else {
            site = url
        }
    }

    val links = remember(browser, context, draft, model, chat, focus) {
        ChatLinks(browser, failed = {
            Toast.makeText(context, "Couldn't open this link", Toast.LENGTH_SHORT).show()
        }) { openLocal(it, fromList = false) }
    }

    fun reader(): FilesModel?
    {
        if (machineId == null || !draft.current) {
            return null
        }
        focus.clearFocus()
        if (files == null) {
            files = model.files(machineId, chat.projectId, cwd, chat.sessionId)
        }
        return files
    }

    val open: ((FileLink) -> Unit)? = if (!mayRead) null else { link -> reader()?.openLink(link) }
    val attach: (RemoteAttachment) -> Unit = { file -> reader()?.openAttachment(file) }
    // The answer comes as a file in the project's folder.
    val cantAsk = when {
        readOnly -> "This phone can only read chats."
        !online -> "Your computer can't be reached."
        !mayRead -> "This phone can't open this project's files."
        else -> null
    }
    val ask: ((String) -> Unit)? = if (cantAsk != null) null else { text ->
        if (draft.current) {
            files?.closeFile()
            live?.page?.close()
            live = null
            site = null
            listOpen = false
            model.ask(text)
            sent()
            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
        }
    }
    LaunchedEffect(listOpen, live == null, siteList) {
        if (!listOpen || live != null || siteList == null) {
            return@LaunchedEffect
        }
        while (true) {
            siteList.refresh()
            delay(5_000)
        }
    }
    val runningSites = siteList?.sites?.collectAsState()?.value
    val file = files?.state?.collectAsState()?.value?.file
    if (listOpen || picture != null || file != null || site != null || live != null) {
        ChatCover(ui, draft) {
            files?.closeFile()
            live?.page?.close()
            live = null
            listOpen = false
            picture = null
            site = null
        }
    }
    Box(Modifier.fillMaxSize()) {
        CompositionLocalProvider(
            LocalOpenFile provides open,
            LocalOpenAttachment provides attach,
            LocalOpenPicture provides { picture = it },
            LocalUriHandler provides links,
        ) {
            ChatLayout(queue, running, if (file == null && live == null) Modifier else Modifier.clearAndSetSemantics {}) { composer ->
                content(composer) {
                    focus.clearFocus()
                    listOpen = true
                }
            }
            val items = key(draft) { rememberChatItems(if (listOpen) blocks else null, mayRead) }
            if (listOpen) {
                val hint = cantAsk ?: "The agent sends a picture or a page that opens here."
                ChatFilesSheet(
                    items = items,
                    sites = runningSites,
                    canOpenLive = siteList != null,
                    pictures = draft.files,
                    hint = hint,
                    ask = ask,
                    close = { listOpen = false },
                ) { item ->
                    val attachment = item.attachment
                    val link = item.file
                    when {
                        attachment != null -> attach(attachment)
                        link != null -> open?.invoke(link)
                        item.kind == ItemKind.Local -> item.url?.let { openLocal(it, fromList = true) }
                        else -> item.url?.let(links::openUri)
                    }
                }
            }
        }
        FileOverlay(files, file, ask, onList = listOpen)
        LiveSiteOverlay(live, ask) {
            live?.page?.close()
            live = null
        }
        picture?.let { FullPicture(it, draft.files) { picture = null } }
        site?.let { SiteQuestion(it, ask) { site = null } }
    }
}

/** With a very tall keyboard the controls alone can exceed the window. Keep the field in view and let
 * the whole page scroll back to the question, with a finite viewport for each list. */
@Composable
private fun ChatLayout(queue: MessageQueue, running: Boolean, modifier: Modifier, content: @Composable ColumnScope.(Modifier) -> Unit)
{
    var composerHeight by remember { mutableStateOf(48.dp) }
    val density = LocalDensity.current
    BoxWithConstraints(
        modifier.fillMaxSize().background(Mono.Background)
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
    ) {
        val waiting = queue.rows.isNotEmpty()
        val height = queuePageHeight(composerHeight, queue.asking, density.fontScale, waiting)
        val page = if ((waiting || running) && maxHeight < height) {
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState(), reverseScrolling = true).height(height)
        } else {
            Modifier.fillMaxSize()
        }
        Column(page) {
            content(Modifier.onSizeChanged { composerHeight = with(density) { it.height.toDp() } })
        }
    }
}

/** What the chat works on. */
@Composable
private fun FolderItems(rights: ProjectRights, dismiss: () -> Unit, terminal: () -> Unit, open: (FolderPart) -> Unit)
{
    val rows = buildList {
        if (rights.files) {
            add(Triple("Changes", R.drawable.ic_changes, { open(FolderPart.Changes) }))
            add(Triple("Files", R.drawable.ic_folder, { open(FolderPart.Files) }))
        }
        if (rights.terminal) {
            add(Triple("Terminal", R.drawable.ic_terminal, terminal))
        }
    }
    for ((name, icon, go) in rows) {
        DropdownMenuItem(
            text = { Text(name, style = Type.Subheadline) },
            onClick = {
                dismiss()
                go()
            },
            leadingIcon = { MonoIcon(icon, 20.dp) },
        )
    }
}

/** A line of a narrow phone with the largest text holds about this much: less does not move a card. */
private const val LINE_CHARS = 20

/**
 * The requests waiting for an answer in a chat, as [CardGuard] sees them. [following] says the page keeps to its
 * end; a page held further up does not move when text arrives, so there a card can be answered while a reply is
 * still being written.
 */
internal fun standingRequests(blocks: List<Block>, run: String?, question: Int?, following: Boolean = true): List<String>
{
    val waits = { block: Block -> block.approval?.let { it.decided == null } == true }
    val first = blocks.indexOfFirst(waits)
    // What arrives under a waiting card pushes its buttons up the page: a new block, or another line of one still
    // being written.
    val below = if (first < 0 || !following) {
        emptyList()
    } else {
        val under = blocks.subList(first + 1, blocks.size)
        listOf("below ${under.size}/${under.sumOf { it.text.length } / LINE_CHARS}")
    }
    return blocks.filter(waits).map { "$run/${it.approval?.requestId}" } + below +
        listOfNotNull(question?.let { "question $run/$it" })
}

@Composable
private fun Unpaired(host: String, last: Boolean, unpair: () -> Unit)
{
    var asking by remember { mutableStateOf(false) }
    if (asking) {
        AskDialog(
            title = "Remove $host?",
            text = "Its chats stay on it. To use it here again you need a new code from it.",
            yes = "Remove",
            no = "Cancel",
            danger = true,
        ) { sure ->
            asking = false
            if (sure) {
                unpair()
            }
        }
    }
    Row(
        Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Hint("$host no longer lets this phone in.", Modifier.weight(1f), Mono.Error)
        TextTap(if (last) "Pair again" else "Remove", { asking = true })
    }
}

@Composable
private fun Transcript(
    blocks: List<Block>,
    follow: Boolean,
    onFollow: (Boolean) -> Unit,
    row: @Composable (Block) -> Unit,
)
{
    val list = rememberLazyListState()
    val following by rememberUpdatedState(follow)
    val count by rememberUpdatedState(blocks.size)
    val change by rememberUpdatedState(onFollow)
    val drags = remember(list) {
        object : NestedScrollConnection
        {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset
            {
                if (source == NestedScrollSource.UserInput && available.y > 0f && list.canScrollBackward) {
                    change(false)
                }
                return Offset.Zero
            }
        }
    }
    LaunchedEffect(list) {
        // TalkBack scrolls without a drag.
        snapshotFlow { list.isScrollInProgress && list.lastScrolledBackward && list.canScrollForward }.collect { up ->
            if (up) {
                change(false)
            }
        }
    }
    LaunchedEffect(list) {
        snapshotFlow { !list.isScrollInProgress && !list.canScrollForward }.collect { atEnd ->
            if (atEnd) {
                change(true)
            }
        }
    }
    LaunchedEffect(list) {
        // Also true again when the text grows, and when the keyboard or a question takes room away.
        snapshotFlow { following && !list.isScrollInProgress && list.canScrollForward }.collect { behind ->
            if (behind && count > 0) {
                list.scrollToItem(count - 1, Int.MAX_VALUE)
            }
        }
    }
    LazyColumn(
        Modifier.fillMaxSize().nestedScroll(drags).testTag("transcript"),
        state = list,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(blocks, key = { it.id }, contentType = { it.role }) { row(it) }
    }
}

/** A line of text to tap, with room for a finger. */
@Composable
fun TextTap(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, color: Color = Mono.Link, enabled: Boolean = true)
{
    Box(
        modifier.tap(enabled = enabled, onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = color, style = Type.Subheadline.semibold)
    }
}
