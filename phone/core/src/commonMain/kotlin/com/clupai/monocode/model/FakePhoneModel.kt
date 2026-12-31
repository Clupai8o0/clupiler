package com.clupai.monocode.model

import com.clupai.monocode.core.Approval
import com.clupai.monocode.core.Block
import com.clupai.monocode.core.ChatChange
import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.Decision
import com.clupai.monocode.core.FileCache
import com.clupai.monocode.core.HostDescriptor
import com.clupai.monocode.core.HostProject
import com.clupai.monocode.core.HostSession
import com.clupai.monocode.core.HostModel
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.ModelCatalog
import com.clupai.monocode.core.ModelProvider
import com.clupai.monocode.core.ModelSetting
import com.clupai.monocode.core.NewSessionPick
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.ProjectMachine
import com.clupai.monocode.core.QueuedMessage
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.SettingChoice
import com.clupai.monocode.core.Question
import com.clupai.monocode.core.QuestionOption
import com.clupai.monocode.core.QuestionPrompt
import com.clupai.monocode.core.RunningJob
import com.clupai.monocode.core.SessionMeta
import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.core.ToolInfo
import com.clupai.monocode.core.WorkFolder
import com.clupai.monocode.core.changed
import com.clupai.monocode.core.deleteContents
import com.clupai.monocode.core.learn.Card
import com.clupai.monocode.core.learn.CardResult
import com.clupai.monocode.core.learn.CourseOutline
import com.clupai.monocode.core.learn.DeckLink
import com.clupai.monocode.core.learn.Lesson
import com.clupai.monocode.core.learn.LessonItem
import com.clupai.monocode.core.learn.ReviewItem
import com.clupai.monocode.core.learn.ReviewQueue
import com.clupai.monocode.core.learn.StepOutline
import com.clupai.monocode.core.learn.UnitOutline
import kotlin.time.Clock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.io.files.Path
import kotlinx.io.files.SystemTemporaryDirectory

class FakePhoneModel(
    initialScreen: Screen = Screen.Projects,
    initialLink: Link = Link.Online,
) : PhoneModel
{
    private val now = Clock.System.now().toEpochMilliseconds()

    private val sampleProjects = listOf(
        HostProject(
            id = "proj-monocode",
            cwd = "/home/sam/projects/monocode",
            name = "monocode",
            look = monocodeLook,
        ),
        HostProject(
            id = "node:mac:proj-curio",
            cwd = "/Users/test/Documents/projects/curio",
            name = "curio",
            look = curioLook,
            machine = ProjectMachine("mac", "Mac", lastSeenAt = now),
        ),
        HostProject(
            id = "node:mac-old:proj-tempo",
            cwd = "/Users/test/Documents/projects/tempo",
            name = "tempo",
            look = tempoLook,
            machine = ProjectMachine("mac-old", "Mac", online = false, lastSeenAt = now - 15 * 60_000L),
        ),
    )

    private val sampleSessions = listOf(
        SessionSummary(
            id = "sess-1",
            projectId = "proj-monocode",
            title = "Build native Android phone screens",
            harness = "claude",
            model = "opus-5.5",
            status = "running",
            revision = 18,
            updatedAt = now - 25_000L,
            pinned = true,
            needsInput = true,
            branch = "phone-ui",
        ),
        SessionSummary(
            id = "sess-2",
            projectId = "proj-monocode",
            title = "Implement session delta sync loop",
            harness = "codex",
            model = "gpt-6.1-sol",
            status = "running",
            revision = 9,
            updatedAt = now - 5 * 60_000L,
            branch = "phone-core",
        ),
        SessionSummary(
            id = "sess-3",
            projectId = "proj-monocode",
            title = "Audit RPC watch reconnect backoff",
            harness = "agy",
            model = "gemini-4-neon",
            status = "interrupted",
            revision = 14,
            updatedAt = now - 3 * 3_600_000L,
            branch = "main",
        ),
        SessionSummary(
            id = "sess-4",
            projectId = "proj-monocode",
            title = "Tidy dark theme contrast tokens",
            harness = "claude",
            model = "sonnet-5.5",
            status = "idle",
            revision = 4,
            updatedAt = now - 2 * 86_400_000L,
            branch = "theme-polish",
        ),
        SessionSummary(MOCKUP_CHAT, "proj-monocode", MOCKUP_TITLE, "claude", "claude:opus-5.5",
            revision = 3, updatedAt = now - 27 * 3_600_000L),
    )

    private val sampleSession = HostSession(
        meta = SessionMeta(
            id = "sess-1",
            title = "Build native Android phone screens",
            harness = "claude",
            model = "opus-5.5",
            busy = true,
            running = listOf(
                RunningJob("job-tests", "Run the phone tests", "shell", now - 134_000L),
                RunningJob("job-review", "GPT-6.3 Astra", "agent", now - 48_000L, "codex", "review"),
                RunningJob("job-build", "Claude Opus 5.5", "agent", now - 92_000L, "claude", "build"),
                RunningJob("job-ask", "Grok 4.7", "agent", now - 12_000L, "grok", "ask"),
            ),
            pendingQuestion = QuestionPrompt(
                requestId = 42,
                title = "Quick check before finishing",
                questions = listOf(
                    Question(
                        id = "q-target",
                        header = "Target",
                        prompt = "Which screens should open first after pairing?",
                        multiSelect = false,
                        allowCustom = true,
                        options = listOf(
                            QuestionOption(id = "projects", label = "Projects list"),
                            QuestionOption(id = "last", label = "Last open chat"),
                        ),
                    ),
                    Question(
                        id = "q-extras",
                        header = "Details",
                        prompt = "Which metadata chips do you want on session rows?",
                        multiSelect = true,
                        allowCustom = false,
                        options = listOf(
                            QuestionOption(id = "harness", label = "Harness"),
                            QuestionOption(id = "branch", label = "Git branch"),
                            QuestionOption(id = "time", label = "Relative time"),
                        ),
                    ),
                ),
            ),
        ),
        blocks = listOf(
            Block(
                id = "b-internal",
                role = "system",
                text = "Hidden bootstrap prompt",
                internal = true,
            ),
            Block(
                id = "b-user-1",
                role = "user",
                text = "Set up the phone app screens using MonoTheme and check the build.",
            ),
            Block(
                id = "b-reason-1",
                role = "reasoning",
                text = "Reviewing PhoneModel.kt and Theme.kt so every screen reads only StateFlows and uses Mono.* colours.",
            ),
            Block(
                id = "b-tool-1",
                role = "tool",
                tool = ToolInfo(
                    callId = "tc-1",
                    title = "read phone/app/src/main/kotlin/com/clupai/monocode/ui/Theme.kt",
                    status = "completed",
                    detail = "object Mono {\n    val Background = Color(0xFF171717)\n    val Accent = Color(0xFF7DD3FC)\n}",
                ),
            ),
            Block(
                id = "b-tool-decided",
                role = "tool",
                tool = ToolInfo(
                    callId = "tc-2",
                    title = "./gradlew :app:testDebugUnitTest",
                    status = "completed",
                    detail = "> Task :app:testDebugUnitTest\nBUILD SUCCESSFUL in 4s",
                ),
                approval = Approval(requestId = 10, decided = "allow"),
            ),
            Block(
                id = "b-assistant-1",
                role = "assistant",
                text = """
                    ## Screens wired up

                    I implemented the **Compose screens** with *dark surfaces*, inline `MonoTheme` tokens, and [protocol docs](https://monocode.dev/docs).

                    ![App icon](sample.png)

                    - Pair screen validates the 43-char token
                    - Projects and sessions keep 64dp+ touch targets
                      - Pinned sessions stay marked clearly

                    1. Parses markdown blocks cleanly
                    2. Keeps transcripts pinned to the bottom

                    > Separate sections with space and type rather than lines.

                    | Screen | State | Time |
                    |---|:---:|---:|
                    | Pairing | **Done** | 12 min |
                    | Projects and sessions, with search and pinned chats | In progress | 1 h 5 min |
                    | `Theme.kt` | Done | 4 min |

                    | Phone | System | Screen | Chat opens in | Notes |
                    |---|---|---|---|---|
                    | iPhone 17 Pro | iOS 27.3 | 6.3 inch | 80 ms | Smooth while a long answer is still being written |
                    | Nothing Phone | Android 17 | 6.7 inch | 95 ms | See [the notes](https://monocode.dev/docs) |

                    ```kotlin
                    fun greet(host: String): String
                    {
                        return "Connected to " + host
                    }
                    ```
                """.trimIndent(),
            ),
            Block(
                id = "b-tool-pending",
                role = "tool",
                tool = ToolInfo(
                    callId = "tc-3",
                    title = "adb install -r phone/app/build/outputs/apk/debug/app-debug.apk",
                    status = "pending",
                    detail = "Installs com.clupai.monocode debug APK onto Pixel 9 over USB.",
                ),
                approval = Approval(requestId = 11, decided = null),
            ),
            Block(
                id = "b-plan-1",
                role = "plan",
                text = "Plan: run unit tests, assemble debug APK, then verify previews.",
            ),
            Block(
                id = "b-sys-1",
                role = "system",
                text = "Reconnected to vivobook",
            ),
            Block(
                id = "b-sys-err",
                role = "system",
                text = "Host watch timed out once before recovering.",
                notice = "error",
            ),
            Block(
                id = "b-user-draft",
                role = "user",
                text = "Also check how long tool output wraps on narrow phones.",
                draft = true,
            ),
            Block(
                id = "b-assistant-stream",
                role = "assistant",
                text = "Checking narrow layout behavior for horizontal code blocks",
                streaming = true,
            ),
        ),
        projectId = "proj-monocode",
        revision = 18,
        runId = "run-9",
        status = "running",
        updatedAt = now - 10_000L,
    )

    private val _screen = MutableStateFlow(initialScreen)
    private val _pairing = MutableStateFlow<Pairing?>(
        Pairing(
            baseUrl = "https://vivobook.tailnet.ts.net",
            token = "a".repeat(43),
            name = "Phone",
        ),
    )
    private val _host = MutableStateFlow<HostDescriptor?>(
        HostDescriptor(
            protocolVersion = 1,
            environmentId = "env-vivo",
            name = "vivobook",
            capabilities = listOf("files.asset", "attachments.read", "attachments.files", "sites"),
        ),
    )
    private val _link = MutableStateFlow(initialLink)
    private val _projects = MutableStateFlow<List<HostProject>?>(sampleProjects)
    private val _sessions = MutableStateFlow<List<SessionSummary>?>(sampleSessions)
    private val _session = MutableStateFlow<HostSession?>(sampleSession)
    private val _notice = MutableStateFlow<String?>(null)
    private val _pairingBusy = MutableStateFlow(false)
    private val _newSession = MutableStateFlow<NewSessionState?>(null)

    private val effortOptions = listOf(
        SettingChoice("low", "Low"),
        SettingChoice("medium", "Medium"),
        SettingChoice("high", "High"),
        SettingChoice("xhigh", "Extra high"),
        SettingChoice("max", "Max"),
    )

    private val reasoningEffortOptions = listOf(
        SettingChoice("low", "Low"),
        SettingChoice("medium", "Medium"),
        SettingChoice("high", "High"),
    )

    private val sampleCatalog = ModelCatalog(
        models = mapOf(
            "claude" to listOf(
                HostModel(
                    id = "claude:opus-5.5",
                    harness = "claude",
                    name = "Opus 5.5",
                    settings = listOf(
                        ModelSetting(
                            id = "effort",
                            label = "Effort",
                            kind = "select",
                            value = "high",
                            options = effortOptions,
                        ),
                    ),
                ),
                HostModel(
                    id = "claude:sonnet-5.5",
                    harness = "claude",
                    name = "Sonnet 5.5",
                    settings = listOf(
                        ModelSetting(
                            id = "effort",
                            label = "Effort",
                            kind = "select",
                            value = "high",
                            options = effortOptions,
                        ),
                    ),
                ),
            ),
            "codex" to listOf(
                HostModel(
                    id = "codex:gpt-6.1-sol",
                    harness = "codex",
                    name = "GPT 6.1 Sol",
                    settings = listOf(
                        ModelSetting(
                            id = "reasoningEffort",
                            label = "Reasoning",
                            kind = "select",
                            value = "medium",
                            options = reasoningEffortOptions,
                        ),
                    ),
                ),
            ),
            "opencode" to listOf(
                HostModel(
                    id = "opencode:glm-5",
                    harness = "opencode",
                    name = "GLM 5",
                    provider = ModelProvider(id = "zai", name = "Z.ai"),
                ),
                HostModel(
                    id = "opencode:minimax-2.5",
                    harness = "opencode",
                    name = "MiniMax 2.5",
                    provider = ModelProvider(id = "minimax", name = "MiniMax"),
                ),
            ),
        ),
    )

    override val screen: StateFlow<Screen> = _screen.asStateFlow()
    override val pairing: StateFlow<Pairing?> = _pairing.asStateFlow()
    override val host: StateFlow<HostDescriptor?> = _host.asStateFlow()
    override val link: StateFlow<Link> = _link.asStateFlow()
    override val projects: StateFlow<List<HostProject>?> = _projects.asStateFlow()
    override val icons = MutableStateFlow(mapOf(checkNotNull(monocodeLook.icon) to demoIcon)).asStateFlow()
    override val sessions: StateFlow<List<SessionSummary>?> = _sessions.asStateFlow()
    override val session: StateFlow<HostSession?> = _session.asStateFlow()
    override val notice: StateFlow<String?> = _notice.asStateFlow()
    override val pairingBusy: StateFlow<Boolean> = _pairingBusy.asStateFlow()

    override val discardRecall = MutableStateFlow<((Boolean) -> Unit)?>(null)
    override val pairingConfirmation = MutableStateFlow<PairingConfirmation?>(null)
    private val windowLinks = listOf(
        DeckLink("https://example.com/sliding-window", "Sliding window guide"),
        DeckLink("https://www.example.org/arrays"),
    )
    private val lessonSteps = listOf(
        StepOutline("window", "Fixed-size windows", false, true, windowLinks,
            Lesson("A window is a group of neighbours. Slide it one place to the right. Only two numbers change: one leaves and one joins.",
                "2   3   5   1\n\nStart with 2 + 3 + 5 = 10.\nDrop 2, add 1. The new sum is 9.",
                "The next number is 6. What is the new sum?", "12. Subtract 3 from 9, then add 6."),
            5.0, "Try it again with a window of two numbers."),
        StepOutline("prefix", "Prefix sums", false, false, emptyList(),
            Lesson("Keep a running total at each position. Subtract two totals to find the sum between them.",
                "For 2, 3, 5 the running totals are 2, 5, 10.",
                "What is the sum of the last two numbers?", "8. Subtract the first total, 2, from 10."), 4.0),
    )
    override val recall = MutableStateFlow(RecallState(
        today = lessonSteps.map { LessonItem("arrays", "Working with arrays", it) },
        queue = ReviewQueue(listOf(
            ReviewItem(
                "arrays",
                Card("window", "pattern", "Find the largest sum of three adjacent numbers.",
                    "Sliding window", "[2, 3, 5, 1]  →  10", "Add the next number and subtract the one leaving the window."),
                "Fixed-size windows", true, links = windowLinks,
            ),
            ReviewItem(
                "arrays",
                Card("sum", "watch", "How does the running sum change?", "Read 3\nAdd 5 to reach 8", "[3, 5]"),
                "Running totals", false, "Sum a list",
            ),
        )),
        courses = listOf(CourseOutline(
            slug = "arrays",
            title = "Working with arrays",
            links = emptyList(),
            units = listOf(UnitOutline("sums", "Array sums", listOf(
                StepOutline("totals", "Running totals", done = true, current = false, links = emptyList()),
            ) + lessonSteps)),
            done = 1,
            total = 3,
        )),
        offline = initialLink is Link.Offline,
    ))

    override fun openRecall()
    {
        _screen.value = Screen.Recall
    }

    override fun setLessonDone(item: LessonItem, done: Boolean)
    {
        val state = recall.value
        val course = state.courses.single()
        val unit = course.units.single()
        val updated = unit.steps.map { if (it == item.step) it.copy(done = done) else it }
        val current = updated.firstOrNull { !it.done }
        val steps = updated.map { it.copy(current = it == current) }
        recall.value = state.copy(
            courses = listOf(course.copy(units = listOf(unit.copy(steps = steps)), done = steps.count { it.done })),
            today = steps.drop(1).map { LessonItem(course.slug, course.title, it) },
        )
    }

    override fun answerRecall(item: ReviewItem, result: CardResult)
    {
        val state = recall.value
        val queue = state.queue ?: return
        if (queue.items.firstOrNull() == item) {
            val due = now + if (result == CardResult.Had) 3 * 86_400_000L else 86_400_000L
            recall.value = state.copy(
                queue = ReviewQueue(queue.items.drop(1), minOf(queue.nextDue ?: due, due)),
                pending = if (state.offline) state.pending + 1 else 0,
            )
        }
    }

    override fun pair(baseUrl: String, token: String, name: String)
    {
        _pairing.value = Pairing(baseUrl = baseUrl, token = token, name = name)
        _screen.value = Screen.Projects
    }

    override fun unpair()
    {
        skipSetup()
        picks.clear()
        drafts.clear()
        deleteContents(demoImages)
        _pairing.value = null
        _screen.value = Screen.Pair
    }

    override val machines = MutableStateFlow(listOf(
        PhoneMachine("vivo", "vivobook", "vivobook.tailnet.ts.net", current = true),
        PhoneMachine("mac", "MacBook Pro", "relay.example", current = false),
    ))

    override fun openMachine(id: String)
    {
        machines.value = machines.value.map { it.copy(current = it.id == id) }
        _host.value = _host.value?.copy(name = machines.value.first { it.current }.name)
        _screen.value = Screen.Projects
    }

    private var bigChat: SessionSummary? = null

    fun enableBigChat()
    {
        val summary = sampleSessions.first().copy(
            id = "bigchat", title = "2,000 blocks", pinned = false, needsInput = false,
        )
        bigChat = summary
        _sessions.value = listOf(summary) + sampleSessions
    }

    private fun bigSession(summary: SessionSummary): HostSession
    {
        val blocks = List(2_000) { i ->
            val id = "demo-$i"
            when {
                i == 1_999 -> Block(id, "assistant", "Reviewing changes", streaming = true)
                i == 1_980 -> {
                    val code = (1..300).joinToString("\n") { "let value$it = transform(input: sample$it, index: $it)" }
                    Block(id, "assistant", "```swift\n$code\n```")
                }
                i % 5 == 0 -> Block(id, "user", "Check the changes in file $i and run its tests.")
                i % 5 == 1 -> Block(id, "reasoning", "Looking for the test target and build settings.")
                i % 5 == 2 -> Block(id, "tool", tool = ToolInfo(
                    callId = id, title = "swift test --filter Case$i", status = "completed", detail = "Tests passed",
                ))
                i % 5 == 3 -> Block(id, "assistant", "## File $i\n\n**Verified** the changes.\n- Build passed\n- Tests passed")
                else -> Block(id, "system", "Run completed")
            }
        }
        return sampleSession.copy(
            meta = sampleSession.meta.copy(id = summary.id, title = summary.title, pendingQuestion = null, running = emptyList()),
            blocks = blocks, runId = "demo-run", revision = summary.revision,
        )
    }

    private val replyWords by lazy {
        ("in the chat view. I’ll start with the first screen of messages, then scroll back through the history " +
            "while the reply is still arriving. The heading should stay in place as the text wraps onto more " +
            "lines. When I return to the bottom, the last line should stay just above the keyboard. " +
            "Next I’ll run the same check with a longer block of Swift code, adding each result as it comes in.").split(' ')
    }

    fun advanceBigChat()
    {
        val summary = bigChat ?: return
        val current = _session.value ?: return
        if (current.meta.id != summary.id || current.status != "running" || _screen.value !is Screen.Chat) {
            return
        }
        val revision = current.revision + 1
        val blocks = current.blocks.toMutableList()
        val i = blocks.indexOfLast { it.streaming }
        if (i >= 0) {
            val step = ((revision - summary.revision) % (replyWords.size + 301)).toInt()
            val line = step - replyWords.size
            val previous = blocks[i].text
            val text = when {
                step == 0 -> "Reviewing changes"
                line <= 0 -> "$previous ${replyWords[step - 1]}"
                else -> {
                    val prefix = if (line == 1) "$previous\n\n```swift" else previous
                    val suffix = if (line == 300) "\n```" else ""
                    "$prefix\nlet value$line = transform(input: sample$line, index: $line)$suffix"
                }
            }
            blocks[i] = blocks[i].copy(text = text)
            _session.value = current.copy(blocks = blocks, revision = revision)
        }
    }

    override fun openProject(project: HostProject)
    {
        if (_sessions.value?.firstOrNull()?.projectId != project.id) {
            val prefix = project.machine?.let { "node:${it.id}:" }.orEmpty()
            _sessions.value = listOfNotNull(bigChat?.takeIf { it.projectId == project.id }) +
                sampleSessions.filter { it.id != MOCKUP_CHAT || it.projectId == project.id }
                    .map { it.copy(id = prefix + it.id, projectId = project.id) }
        }
        _screen.value = Screen.Sessions(project)
    }

    override fun openSession(summary: SessionSummary)
    {
        if (_session.value?.meta?.id != summary.id || _session.value?.projectId != summary.projectId) {
            deleteContents(demoImages)
            _session.value = if (summary.id == bigChat?.id) {
                bigSession(summary)
            } else if (summary.id == MOCKUP_CHAT) {
                HostSession(
                    meta = SessionMeta(summary.id, summary.title, summary.harness, summary.model.orEmpty(),
                        cwd = folder(summary.projectId)),
                    blocks = mockupBlocks(demoImages),
                    projectId = summary.projectId,
                    revision = 3,
                    status = "idle",
                    updatedAt = now - 27 * 3_600_000L,
                )
            } else {
                val session = sampleSession.copy(
                    projectId = summary.projectId,
                    meta = sampleSession.meta.copy(id = summary.id, title = summary.title, cwd = folder(summary.projectId)),
                )
                if (summary.id == "sess-3") {
                    session.copy(
                        meta = session.meta.copy(pendingQuestion = null, busy = false),
                        blocks = session.blocks + Block("b-decisions", "assistant", """
                            - **Decisions for you:**
                              - Ship the phone cards now?
                                - [ ] Ship now (recommended): goes out today
                                - [ ] Wait: after the [review](https://example.com/review)
                              - Which view opens first?
                                - [ ] Chats (recommended): see who needs you
                                - [ ] Projects: start with a folder
                        """.trimIndent()),
                        runId = null,
                        status = "idle",
                    )
                } else {
                    session
                }
            }
        }
        if (_screen.value !is Screen.Chat) {
            under = _screen.value
        }
        _screen.value = Screen.Chat(
            projectId = summary.projectId,
            sessionId = summary.id,
            title = summary.title,
        )
    }

    private fun folder(projectId: String): String = _projects.value?.find { it.id == projectId }?.cwd.orEmpty()

    private var under: Screen? = null

    override val feed = MutableStateFlow(demoFeed(now))
    override val setupGuide = MutableStateFlow<SetupGuide?>(null)

    override fun showSetup()
    {
        setupGuide.value = feed.value.connectedGuide()
    }

    override fun skipSetup()
    {
        setupGuide.value = null
    }

    override fun openStarter(starter: SetupStarter, project: FeedProject?) = fillStarter(starter, project)

    private val _search = MutableStateFlow(ChatSearch())
    override val search = _search.asStateFlow()

    override fun searchChats(query: String)
    {
        val text = searchText(query)
        _search.value = ChatSearch(text, matchingChats(text, feed.value.chats))
    }

    override fun renameChat(chat: FeedChat, title: String) = changeChat(chat, ChatChange.Rename(title.trim()))

    override fun pinChat(chat: FeedChat, pinned: Boolean) = changeChat(chat, ChatChange.Pin(pinned))

    override fun archiveChat(chat: FeedChat) = changeChat(chat, ChatChange.Archive)

    private fun changeChat(chat: FeedChat, change: ChatChange)
    {
        val before = feed.value
        val current = before.chats.firstOrNull { it.id == chat.id } ?: chat
        when {
            !current.canChange -> return showNotice("This phone is not allowed to change chats")
            current.offline -> return showNotice("Open Clupiler on ${current.machine} to change this chat")
            change == ChatChange.Archive && current.row.running ->
                return showNotice("This chat is still running. Stop it first")
            change is ChatChange.Rename && change.title.length !in 1..200 ->
                return showNotice("Use a title between 1 and 200 characters")
        }
        fun edit(item: FeedChat): FeedChat? =
            if (item.id == current.id) change.apply(item.row)?.let { item.copy(row = it) } else item
        val (pinned, earlier) = (before.pinned + before.earlier).mapNotNull(::edit)
            .sortedByDescending { it.row.updatedAt }.partition { it.row.pinned }
        feed.value = before.copy(needsYou = before.needsYou.mapNotNull(::edit), working = before.working.mapNotNull(::edit),
            pinned = pinned, earlier = earlier)
        searchChats(search.value.query)
        if (machines.value.none { it.current && it.id == current.machineId }) {
            return
        }
        _sessions.value = _sessions.value?.changed(current.row, change)
        val open = _screen.value as? Screen.Chat
        if (open?.sessionId == current.row.id && open.projectId == current.row.projectId) {
            if (change == ChatChange.Archive) {
                back()
                _session.value = null
            } else if (change is ChatChange.Rename) {
                _screen.value = open.copy(title = change.title)
                _session.value = _session.value?.let { it.copy(meta = it.meta.copy(title = change.title)) }
            }
        }
    }

    override fun openTab(tab: Screen)
    {
        _screen.value = tab
    }

    override fun openChat(chat: FeedChat)
    {
        reach(chat.machineId, chat.machine, chat.offline)
        openSession(SessionSummary(chat.row.id, chat.row.projectId, chat.row.title, chat.row.harness, chat.row.model))
        _session.value = _session.value?.let {
            it.copy(status = chat.row.status, meta = it.meta.copy(title = chat.row.title, busy = chat.row.running,
                pendingQuestion = it.meta.pendingQuestion.takeIf { chat.row.running }))
        }
    }

    override fun archiveProject(project: FeedProject)
    {
        val before = feed.value
        fun belongs(chat: FeedChat) = chat.machineId == project.machineId && chat.row.projectId == project.project.id
        when {
            project.offline -> showNotice("Open Clupiler on ${project.machine} to archive this project")
            (before.working + before.needsYou).any { belongs(it) && it.row.running } ->
                showNotice("A chat is still running in this project")
            else -> feed.value = before.copy(
                projects = before.projects.filterNot { it.id == project.id },
                needsYou = before.needsYou.filterNot(::belongs),
                working = before.working.filterNot(::belongs),
                pinned = before.pinned.filterNot(::belongs),
                earlier = before.earlier.filterNot(::belongs),
            )
        }
        if (setupGuide.value != null) {
            showSetup()
        }
        searchChats(search.value.query)
    }

    override fun openProject(project: FeedProject)
    {
        reach(project.machineId, project.machine, project.offline)
        _sessions.value = listOfNotNull(bigChat?.takeIf { it.projectId == project.project.id }) +
            feed.value.chats.filter { it.machineId == project.machineId && it.row.projectId == project.project.id }
                .map { chat ->
                    val row = chat.row
                    SessionSummary(row.id, row.projectId, row.title, row.harness, row.model, row.status, row.revision,
                        row.runId, row.updatedAt, pinned = row.pinned, needsInput = row.needsInput)
                }
        _screen.value = Screen.Sessions(project.project)
    }

    private fun reach(id: String, machine: String, offline: Boolean)
    {
        machines.value = NAMES.map { (key, name) -> PhoneMachine(key, name, "", current = key == id) }
        _projects.value = feed.value.projects.filter { it.machineId == id }.map { it.project }
        _host.value = _host.value?.copy(name = machine)
        _link.value = if (offline) Link.Offline("Can't reach $machine") else Link.Online
    }

    override fun approve(chat: FeedChat, decision: Decision) = answered(chat)

    override fun answer(chat: FeedChat, answers: Map<String, List<String>>, custom: Map<String, String>) = answered(chat)

    private fun answered(chat: FeedChat)
    {
        val now = feed.value
        feed.value = now.copy(
            needsYou = now.needsYou.filter { it.id != chat.id },
            working = listOf(chat.copy(row = chat.row.copy(needsInput = false, request = null, line = "Going on")))
                + now.working,
        ).withActivity()
        searchChats(search.value.query)
    }

    private fun Feed.withActivity(): Feed = copy(projects = projects.map { place ->
        fun here(chat: FeedChat) = chat.machineId == place.machineId && chat.row.projectId == place.project.id
        place.copy(needsYou = needsYou.count(::here), working = working.count(::here))
    })

    override fun back(): Boolean
    {
        return when (val current = _screen.value) {
            is Screen.Chat -> {
                _screen.value = under
                    ?: Screen.Sessions(sampleProjects.firstOrNull { it.id == current.projectId } ?: sampleProjects.first())
                true
            }

            is Screen.Sessions, Screen.Recall -> {
                _screen.value = Screen.Projects
                true
            }

            Screen.Projects, Screen.Chats, Screen.Pair -> false
        }
    }

    override fun refresh()
    {
        if (_screen.value == Screen.Recall) {
            recall.value = recall.value.copy(offline = false, pending = 0)
            return
        }
        _notice.value = "Refreshed"
    }

    override val newSession: StateFlow<NewSessionState?> = _newSession.asStateFlow()

    override fun openNewSession()
    {
        if (_screen.value is Screen.Sessions) {
            openSheet(null)
        }
    }

    override fun openNewChat(project: FeedProject?)
    {
        openSheet(project ?: feed.value.projects.first())
    }

    private fun openSheet(project: FeedProject?)
    {
        val firstClaudeId = sampleCatalog.models["claude"]!!.first().id
        _newSession.value = NewSessionState(
            draftKey = NEW_CHAT,
            project = project,
            catalog = sampleCatalog,
            harnesses = listOf("claude", "codex", "opencode"),
            pick = NewSessionPick(
                harness = "claude",
                model = firstClaudeId,
                modelSettings = mapOf("effort" to "high"),
            ),
            loading = false,
        )
    }

    override fun pickNewSession(pick: NewSessionPick)
    {
        _newSession.value = _newSession.value?.copy(pick = pick)
    }

    override fun closeNewSession()
    {
        _newSession.value = null
    }

    override fun startNewSession(firstMessage: String)
    {
        val state = _newSession.value ?: return
        val project = state.project?.project ?: (_screen.value as? Screen.Sessions)?.project ?: return
        val pick = state.pick ?: return
        val draft = attachments(state.draftKey)
        val files = draft.state.value.files
        if (state.starting || draft.state.value.busy) {
            return
        }
        _newSession.value = state.copy(starting = true, error = null)
        val newId = "sess-${Clock.System.now().toEpochMilliseconds()}"
        val title = firstMessage.lineSequence().firstOrNull()?.trim()?.take(80)?.takeIf { it.isNotEmpty() }
            ?: "New session"
        val summary = SessionSummary(
            id = newId,
            projectId = project.id,
            title = title,
            harness = pick.harness,
            model = pick.model,
            status = "idle",
            revision = 0,
            updatedAt = Clock.System.now().toEpochMilliseconds(),
        )
        val currentList = _sessions.value.orEmpty()
        state.project?.let { place ->
            reach(place.machineId, place.machine, place.offline)
            val row = ChatRow(newId, project.id, title, pick.harness, pick.model, updatedAt = summary.updatedAt,
                line = firstMessage)
            val chat = FeedChat(place.machineId, place.machine, project, row, finished = false,
                offline = place.offline, answering = false, canChange = true)
            feed.value = feed.value.copy(earlier = listOf(chat) + feed.value.earlier)
            searchChats(search.value.query)
        }
        _sessions.value = listOf(summary) + currentList
        drafts.remove(state.draftKey)
        deleteContents(demoImages)
        if (files.isNotEmpty()) {
            draft.complete()
        }
        _newSession.value = null
        skipSetup()
        under = _screen.value
        _screen.value = Screen.Chat(
            projectId = summary.projectId,
            sessionId = summary.id,
            title = summary.title,
        )
        _session.value = HostSession(
            meta = SessionMeta(
                id = newId,
                title = title,
                harness = pick.harness,
                model = pick.model,
                cwd = folder(summary.projectId),
            ),
            blocks = if (firstMessage.isNotBlank() || files.isNotEmpty()) {
                listOf(
                    Block(
                        id = "b-user-1",
                        role = "user",
                        text = firstMessage,
                        attachments = files,
                    ),
                )
            } else {
                emptyList()
            },
            projectId = project.id,
            revision = 0,
            runId = null,
            status = "idle",
            updatedAt = Clock.System.now().toEpochMilliseconds(),
        )
    }

    override val unsent = MutableStateFlow<Map<String, Unsent>>(emptyMap())
    override val queueEdits = MutableStateFlow(true)
    override val pendingReplies: StateFlow<Set<ReplyKey>> = MutableStateFlow(emptySet())
    override val pendingQueued: StateFlow<Set<String>> = MutableStateFlow(emptySet())

    override fun takeUnsent(sessionId: String): String?
    {
        val text = unsent.value[sessionId]?.text ?: return null
        unsent.value -= sessionId
        return text
    }

    private val picks = mutableMapOf<String, DraftPicks>()
    private val drafts = mutableMapOf<String, String>()
    private val fileDrafts = mutableMapOf<String, AttachmentDraft>()
    private val demoRoot = Path(SystemTemporaryDirectory, "demo-$now")
    private val demoImages = Path(demoRoot, "sent")
    override fun attachments(sessionId: String) = fileDrafts.getOrPut(sessionId) {
        AttachmentDraft(demoRoot, sessionId, demoImages) { null }
    }

    override fun picks(sessionId: String): DraftPicks = picks.getOrPut(sessionId, ::DraftPicks)

    override fun draft(sessionId: String): String = drafts[sessionId].orEmpty()

    override fun saveDraft(sessionId: String, text: String)
    {
        drafts[sessionId] = text
    }

    override fun ask(text: String)
    {
        val current = _session.value ?: return
        if (_screen.value !is Screen.Chat || text.isBlank() || _link.value != Link.Online ||
            _projects.value?.find { it.id == current.projectId }?.machine?.online == false) {
            return
        }
        send(current, text, emptyList())
    }

    override fun send(text: String)
    {
        val current = _session.value ?: return
        val draft = attachments(current.meta.id)
        val files = draft.state.value.files
        if (files.isNotEmpty()) {
            draft.complete()
            drafts.remove(current.meta.id)
        }
        send(current, text, files)
    }

    private fun send(current: HostSession, text: String, files: List<RemoteAttachment>)
    {
        if (current.meta.busy || current.status == "running") {
            val messages = current.meta.queuedMessages + QueuedMessage("q-${current.revision}", text,
                files.map { com.clupai.monocode.core.QueuedAttachment(it.name) })
            _session.value = current.copy(meta = current.meta.copy(queuedMessages = messages), revision = current.revision + 1)
            return
        }
        val nextBlock = Block(
            id = "b-user-${current.blocks.size + 1}",
            role = "user",
            text = text,
            attachments = files,
        )
        _session.value = current.copy(blocks = current.blocks + nextBlock)
    }

    override fun sendQueued(messageId: String) = actOnQueue(messageId, QueueOp.Send)

    override fun moveQueuedUp(messageId: String) = actOnQueue(messageId, QueueOp.Up)

    override fun removeQueued(messageId: String) = actOnQueue(messageId, QueueOp.Remove)

    override fun editQueued(messageId: String, text: String) = actOnQueue(messageId, QueueOp.Edit(text))

    override fun keepEdit(text: String)
    {
        val current = _session.value ?: return
        unsent.value += current.meta.id to Unsent(text, current.revision)
    }

    private fun actOnQueue(messageId: String, op: QueueOp)
    {
        val current = _session.value ?: return
        val meta = current.meta
        val change = current.queueChange(messageId, op, queueEdits.value)
        if (change == null || _link.value != Link.Online || _projects.value?.find { it.id == current.projectId }?.machine?.online == false) {
            if (op is QueueOp.Edit && meta.queuedMessages.find { it.id == messageId }?.text != op.text) {
                unsent.value += meta.id to Unsent(op.text, current.revision)
            }
            return
        }
        val messages = meta.queuedMessages.toMutableList()
        val message = messages.removeAt(change.index)
        var blocks = current.blocks
        when (op) {
            QueueOp.Remove -> Unit
            is QueueOp.Edit -> messages.add(change.index, message.copy(text = op.text, error = null))
            QueueOp.Up -> messages.add(change.index - 1, message)
            QueueOp.Send -> if (change.target != null) {
                messages.add(change.target, message.copy(error = null))
            } else {
                blocks = blocks + Block(message.id, "user", message.text)
            }
        }
        val status = when {
            messages.isEmpty() -> null
            messages.all { !it.error.isNullOrBlank() } -> "paused"
            op is QueueOp.Edit && meta.queuedMessages.all { !it.error.isNullOrBlank() } -> "active"
            else -> meta.queueStatus
        }
        _session.value = current.copy(meta = meta.copy(queuedMessages = messages, queueStatus = status), blocks = blocks,
            revision = current.revision + 1)
    }

    override fun stop(runId: String)
    {
        val current = _session.value ?: return
        _session.value = current.copy(
            status = "interrupted",
            meta = current.meta.copy(busy = false),
        )
        val before = feed.value
        val machine = machines.value.firstOrNull { it.current } ?: return
        val chat = (before.working + before.needsYou).find {
            it.machineId == machine.id && it.row.id == current.meta.id && it.row.projectId == current.projectId
        } ?: return
        val stopped = chat.copy(row = chat.row.copy(status = "interrupted", needsInput = false, request = null))
        feed.value = before.copy(
            needsYou = before.needsYou - chat,
            working = before.working - chat,
            pinned = if (stopped.row.pinned) listOf(stopped) + before.pinned else before.pinned,
            earlier = if (stopped.row.pinned) before.earlier else listOf(stopped) + before.earlier,
        ).withActivity()
        searchChats(search.value.query)
    }

    override fun approve(runId: String, requestId: Int, decision: Decision)
    {
        val current = _session.value ?: return
        val decided = if (decision == Decision.Allow) "allow" else "deny"
        val updated = current.blocks.map { block ->
            if (block.approval?.requestId == requestId) {
                block.copy(approval = block.approval.copy(decided = decided))
            } else {
                block
            }
        }
        _session.value = current.copy(blocks = updated)
    }

    override fun answer(runId: String, requestId: Int, answers: Map<String, List<String>>, custom: Map<String, String>)
    {
        val current = _session.value ?: return
        if (current.meta.pendingQuestion?.requestId == requestId) {
            _session.value = current.copy(meta = current.meta.copy(pendingQuestion = null))
            _notice.value = "Answer sent"
        }
    }

    override fun skipQuestion(runId: String, requestId: Int)
    {
        val current = _session.value ?: return
        if (current.meta.pendingQuestion?.requestId == requestId) {
            _session.value = current.copy(meta = current.meta.copy(pendingQuestion = null))
        }
    }

    override fun showNotice(message: String)
    {
        _notice.value = message
    }

    override fun dismissNotice()
    {
        _notice.value = null
    }

    private val demoScope by lazy { CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate) }
    private val demoMachine by lazy { demoMachine() }
    private val awake = MutableStateFlow(true)
    private val demoChanges = object : ChangesKeeper
    {
        override var message = ""

        override fun over(model: ChangesModel) = Unit

        override fun failed(said: String) = showNotice(said)
    }

    override fun changes(machineId: String, projectId: String, cwd: String?): ChangesModel? =
        ChangesModel(demoMachine, demoScope, WorkFolder(projectId, cwd), demoChanges)

    override fun files(machineId: String, projectId: String, cwd: String?, sessionId: String?): FilesModel? =
        FilesModel(demoMachine, demoScope, WorkFolder(projectId, cwd), sessionId, FileCache(demoRoot))

    private val live by lazy { LiveSites(demoScope) }

    override fun sites(projectId: String, sessionId: String?): SiteList? =
        if (projectId.startsWith("node:")) null else SiteList(demoMachine, demoScope, projectId, sessionId)

    override fun openSite(projectId: String, sessionId: String?, url: String): LivePage? =
        if (projectId.startsWith("node:")) null else live.open(demoMachine, "demo", projectId, sessionId, url)

    override fun terminal(machineId: String, projectId: String, cwd: String?): TerminalModel? =
        TerminalModel(demoMachine, demoScope, WorkFolder(projectId, cwd), awake, ::showNotice)

    override fun newProject(machineId: String): NewProjectModel? =
        NewProjectModel(demoMachine, demoScope, awake) { project ->
            FeedProject(machineId, NAMES[machineId].orEmpty(), project, offline = false, needsYou = 0, working = 0,
                rights = ProjectRights(files = true, edit = true, terminal = true))
        }

    override fun modelDisplayName(projectId: String, harness: String, modelId: String?): String
    {
        val catalog = _newSession.value?.catalog ?: sampleCatalog
        return modelDisplayName(catalog, harness, modelId)
    }
}
