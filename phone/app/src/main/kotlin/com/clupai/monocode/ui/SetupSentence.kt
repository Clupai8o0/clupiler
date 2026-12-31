package com.clupai.monocode.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import com.clupai.monocode.AlertSettings
import com.clupai.monocode.MainActivity
import com.clupai.monocode.MonoApp
import com.clupai.monocode.core.Link
import com.clupai.monocode.model.POSTER_WALL
import com.clupai.monocode.model.RealPhoneModel
import com.clupai.monocode.model.SETUP_STARTERS
import com.clupai.monocode.model.SetupGuide
import com.clupai.monocode.ui.SetupPart.*
import kotlinx.coroutines.delay
import kotlin.math.hypot
import kotlin.math.roundToInt

internal val SetupInk = Color(0xff171717)
private val cream = Color(0xfff4f1e6)
internal enum class SetupPart(val label: String, val color: Color, val lead: String = "", val tail: String = "")
{
    Computer("Computer", Color(0xffe8c547), "Reach", "from here"),
    Ring("Alerts", Color(0xff4ade80), tail = "when it needs me"),
    Project("Project", Color(0xff7dd3fc), "Open"),
    Job("First job", Color(0xffb9a7f0), "First,"),
    Wall("Setup", SetupInk),
}

private val jobNames = listOf("explain it", "find a bug", "run it")
private val jobLines = listOf(
    "A tour of the project. It changes nothing.",
    "It looks for one small thing to fix and tells you before touching it.",
    "It works out how to start the project and tells you the commands.",
)
private val body = Type.Body.copy(fontSize = 14.sp, lineHeight = 18.9.sp, fontWeight = FontWeight.Medium)
private val heading by lazy {
    TextStyle(fontFamily = FontFamily(posterFace), fontWeight = FontWeight.ExtraBold, fontSize = 22.sp, lineHeight = 24.2.sp)
}
private data class Word(val part: SetupPart, val names: List<String>, val index: Int = 0, val fill: Float = 1f)
{
    val name get() = names[index]
    val change get() = "Change ${part.label.lowercase()}: $name"
}

@Composable
internal fun SetupSentence(ui: PhoneUi, guide: SetupGuide, modifier: Modifier, covered: Boolean)
{
    val model = ui.model
    val feed by model.feed.collectAsState()
    val busy by model.pairingBusy.collectAsState()
    val context = LocalContext.current
    val activity = LocalActivity.current as? MainActivity
    val alerts = (context.applicationContext as MonoApp).alerts
    val state = if (model is RealPhoneModel) alerts.settings else AlertSettings()
    val connected = feed.machines.isNotEmpty()
    val loading = connected && feed.machines.none { it.loaded || it.outdated || it.link is Link.Offline || it.link == Link.Unauthorized }
    // A computer that took this phone off its list needs a new code, like no computer at all. Next to another one it can wait.
    val mustPair = feed.machines.all { it.link == Link.Unauthorized }
    val machines = if (mustPair) feed.machines else feed.machines.filter { it.link != Link.Unauthorized }
    val offline = connected && machines.all { it.link is Link.Offline }
    val asking = (model as? RealPhoneModel)?.askingAlerts?.collectAsState()?.value == true ||
        machines.any { it.link == Link.Connecting && !it.outdated }
    var form by rememberSaveable { mutableStateOf<String?>(null) }
    OnPaired(model) { form = null }
    // The same computer let in again looks like the old pairing, but it answers.
    val online = feed.machines.any { it.link == Link.Online }
    LaunchedEffect(online) {
        if (online) {
            form = null
        }
    }
    var part by rememberSaveable { mutableStateOf(Computer) }
    var far by rememberSaveable { mutableStateOf(Computer) }
    var quiet by rememberSaveable { mutableStateOf(false) }
    var projectId by rememberSaveable { mutableStateOf<String?>(null) }
    var job by rememberSaveable { mutableIntStateOf(0) }
    val projects = feed.projects.filter { project -> machines.any { it.id == project.machineId } }
    // A project that goes away must never be swapped for another one behind the first message.
    val project = projects.find { it.id == projectId } ?: if (projectId == null || part == Project) {
        projects.firstOrNull { !it.offline } ?: projects.firstOrNull()
    } else {
        null
    }
    LaunchedEffect(project?.id) {
        // One computer's list may arrive before the one that has the chosen project.
        if (projectId == null) {
            projectId = project?.id
        }
    }
    val machine = project?.machine ?: machines.firstOrNull()?.name
    // The lines speak about the computer the sentence names.
    val named = machines.filter { it.id == project?.machineId }.ifEmpty { machines }
    val note = machineNotes(named).firstOrNull()
    val words = listOf(
        Word(Computer, listOf(machine ?: "my computer"), fill = if (mustPair) .36f else 1f),
        Word(Ring, listOf("Ring me", "Stay quiet"), if (quiet) 1 else 0, if (state.enabled != quiet) 1f else .36f),
        Word(Project, if (project == null) listOf("one project") else projects.map { it.project.displayName },
            projects.indexOf(project).coerceAtLeast(0), if (project == null) .24f else 1f),
        Word(Job, jobNames, job),
    )
    val canRequest = state.configured && state.capable && !state.denied
    val reason = when {
        mustPair -> "Connect your computer first."
        project == null -> "Open a project first."
        else -> null
    }
    val line = when (part) {
        Computer -> when {
            busy -> "Connecting to your computer…"
            note != null -> note
            connected && named.none { it.link == Link.Online } -> "Connecting to your computer…"
            connected -> "Connected. This phone starts work there, shows it and lets you answer."
            else -> "Clupiler runs the coding agents on your computer. There, open Settings, Devices, Connect a phone, and " +
                "scan the code. No Clupiler there yet? Get it at clupiler.clupai.com."
        }
        Ring -> when {
            quiet -> "No alerts. You will see it when you look."
            state.enabled -> "Alerts are on."
            state.denied -> "Alerts are off in Android settings."
            state.registering -> "Turning alerts on…"
            !state.configured -> "This copy of the app can't get alerts."
            !canRequest && asking -> "Asking your computer about alerts…"
            !canRequest && offline -> "Your computer can't be reached. Turn alerts on later in More."
            !canRequest -> "Alerts need setting up on your computer first."
            state.failed -> "Couldn't turn alerts on. Try again."
            else -> "It rings when a chat needs you. Your phone may ask if that is OK."
        }
        Project -> when {
            project != null -> "It works inside this folder on ${project.machine}."
            loading -> "Looking for your projects…"
            note != null -> note
            !guide.mayAddProject -> "Open a folder in Clupiler on your computer. It shows up here by itself."
            else -> ""
        }
        Job -> jobLines[job]
        Wall -> when {
            reason != null -> reason
            named.all { it.link is Link.Offline } -> "Your computer can't be reached right now. You can start once it is back."
            words.any { it.fill < 1f } -> "Nearly all set. Striped words can wait, and you can finish them in More."
            else -> "All set. This is your whole setup. Press a word to change it."
        }
    }
    val action = when {
        part == Computer && mustPair -> "Scan"
        part == Ring && !quiet && !state.enabled && canRequest -> "Allow"
        part == Project && project == null -> "Add"
        part == Wall -> "Start"
        far == Wall -> "Done"
        else -> "Next"
    }
    val enabled = when (part) {
        Computer -> !busy
        Ring -> action != "Allow" || !state.registering
        Project -> project != null || guide.mayAddProject
        Job -> true
        Wall -> reason == null
    }
    val calm = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor == 0f
    val next = if (far == Wall || part == Wall) Wall else SetupPart.entries[part.ordinal + 1]
    var destination by remember { mutableStateOf<SetupPart?>(null) }
    val sweep = remember { Animatable(0f) }
    var dot by remember { mutableStateOf(Rect.Zero) }
    var origin by remember { mutableStateOf(Rect.Zero) }
    // However the person leaves the page: the sentence says it from now on, so it has to be so.
    fun keep()
    {
        if (part == Ring && quiet && model is RealPhoneModel) {
            alerts.setEnabled(false)
        }
        if (part == Project && project != null) {
            projectId = project.id
        }
    }
    fun go(to: SetupPart, from: Rect = dot)
    {
        if (destination == null) {
            keep()
            origin = from
            destination = to
        }
    }
    LaunchedEffect(destination) {
        val to = destination ?: return@LaunchedEffect
        if (!calm) {
            sweep.animateTo(1f, tween(620, easing = CubicBezierEasing(.7f, 0f, .2f, 1f)))
            delay(20)
        }
        part = to
        far = maxOf(far, part)
        destination = null
        sweep.snapTo(0f)
    }
    fun press()
    {
        if (!enabled || destination != null) {
            return
        }
        when (action) {
            "Scan" -> scan(context, model)
            "Allow" -> activity?.checkAlerts(allow = true)
            "Add" -> ui.addSetupProject()
            "Start" -> if (project != null) {
                model.openStarter(SETUP_STARTERS[job], project)
            }
            else -> go(next)
        }
    }

    val light = part != Wall && !covered && form == null
    DisposableEffect(activity, light) {
        val bars = activity?.window?.let { WindowCompat.getInsetsController(it, it.decorView) }
        bars?.isAppearanceLightStatusBars = light
        bars?.isAppearanceLightNavigationBars = light
        onDispose {
            bars?.isAppearanceLightStatusBars = false
            bars?.isAppearanceLightNavigationBars = false
        }
    }
    Box(modifier.fillMaxSize().background(part.color).testTag("setup-guide")) {
        val under = if (form == null) Modifier else Modifier.clearAndSetSemantics {}
        BoxWithConstraints(under.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
            val diameter = minOf(maxWidth.value * .23f, maxHeight.value * .27f).coerceIn(88f, 190f).roundToInt().dp
            val margin = if (maxWidth < 760.dp) 14.dp else 20.dp
            val height = maxHeight
            val split = maxWidth < 640.dp && (part == Ring || part == Job || part == Computer && !connected ||
                part == Project && project == null)
            key(part) {
                Box(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                    val minimum = if (part == Wall) (diameter + 8.dp) * words.size + 18.dp else 96.dp
                    PosterLayout(height, minimum) {
                        Column {
                            Row(Modifier.padding(start = margin, top = 8.dp, end = 4.dp, bottom = 10.dp)) {
                                Box(Modifier.weight(1f).padding(top = 4.dp)) {
                                    if (part == Wall) {
                                        Text(line, color = cream, style = body.copy(lineHeight = 23.8.sp))
                                    } else {
                                        Sentence(words, part, far, ::go)
                                    }
                                }
                                if (connected) {
                                    SetupLink("Skip setup", Modifier.testTag("setup-skip").widthIn(min = 100.dp),
                                        if (part == Wall) cream else SetupInk) {
                                        keep()
                                        model.skipSetup()
                                    }
                                } else {
                                    Spacer(Modifier.width(100.dp))
                                }
                            }
                            if (part.lead.isNotEmpty()) {
                                Text(part.lead, Modifier.padding(start = margin)
                                    .then(if (part == Computer) Modifier.testTag("pair-needed") else Modifier),
                                    color = SetupInk, style = heading)
                            }
                        }
                        if (part == Wall) {
                            SetupWall(words, diameter, margin) { go(it) }
                        } else {
                            val word = words[part.ordinal]
                            SetupReel(part, word.names, word.index, word.fill, split, calm,
                                Modifier.fillMaxWidth().padding(top = 6.dp, start = margin, end = margin),
                                pick = {
                                    when (part) {
                                        Ring -> quiet = it == 1
                                        Project -> projectId = projects[it].id
                                        Job -> job = it
                                        else -> Unit
                                    }
                                }, press = ::press)
                            Column(
                                Modifier.fillMaxWidth().heightIn(min = diameter + 28.dp)
                                    .padding(start = margin, end = diameter + 30.dp, top = 12.dp, bottom = 18.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.Bottom),
                            ) {
                                if (part.tail.isNotEmpty()) {
                                    Text(part.tail, color = SetupInk, style = heading)
                                }
                                if (line.isNotEmpty()) {
                                    Text(line, color = SetupInk, style = body)
                                }
                                if (part == Computer && mustPair && !busy) {
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        SetupLink("Paste a link", Modifier.testTag("setup-paste")) { form = "paste" }
                                        SetupLink("Use an address", Modifier.testTag("pair-manual")) { form = "address" }
                                    }
                                }
                                if (part == Ring) {
                                    if (!quiet && state.denied) {
                                        SetupLink("Open settings", click = context::openAlertSettings)
                                    }
                                    SetupLink("Do this later") {
                                        quiet = false
                                        go(next)
                                    }
                                }
                            }
                        }
                    }
                    val color = when (action) {
                        "Start" -> Computer.color
                        "Next", "Done" -> next.color
                        else -> SetupInk
                    }
                    SetupDot(action, enabled, diameter, color, part.color,
                        Modifier.align(Alignment.BottomEnd).padding(16.dp).onGloballyPositioned { dot = it.boundsInRoot() },
                        ::press)
                }
            }
        }
        destination?.let { to ->
            if (!calm) {
                Canvas(Modifier.fillMaxSize().clickable(enabled = false) {}) {
                    val r = maxOf(24.dp.toPx(), origin.size.minDimension) / 2
                    drawCircle(to.color, r + (hypot(size.width, size.height) * 1.075f - r) * sweep.value, origin.center)
                }
            }
        }
        BackHandler(form != null) {
            if (!busy) {
                form = null
            }
        }
        Over(form != null, Mono.Background) {
            val manual = remember { form == "address" }
            SetupPairSheet(model, manual, busy) { form = null }
        }
    }
}

/** Measure the wrapped text first. At large font scales the whole page can grow past the viewport. */
@Composable
private fun PosterLayout(height: Dp, minimum: Dp, content: @Composable () -> Unit)
{
    Layout(content, Modifier.fillMaxWidth()) { children, constraints ->
        val top = children.first().measure(constraints)
        val bottom = children.getOrNull(2)?.measure(constraints)
        val text = top.height + (bottom?.height ?: 0)
        val room = maxOf(minimum.roundToPx(), height.roundToPx() - text)
        val poster = children[1].measure(constraints.copy(minHeight = room, maxHeight = room))
        layout(constraints.maxWidth, text + room) {
            top.place(0, 0)
            poster.place(0, top.height)
            bottom?.place(0, top.height + room)
        }
    }
}

@Composable
private fun SetupLink(text: String, modifier: Modifier = Modifier, color: Color = SetupInk, click: () -> Unit)
{
    Box(modifier.heightIn(min = 48.dp).tap(onClick = click), contentAlignment = Alignment.Center) {
        Text(text, color = color, style = body.copy(fontWeight = FontWeight.SemiBold))
    }
}

@Composable
private fun Sentence(words: List<Word>, part: SetupPart, far: SetupPart, change: (SetupPart, Rect) -> Unit)
{
    val style = body.copy(lineHeight = 23.8.sp)
    val spoken = words.joinToString(". ", postfix = ".") {
        listOf(it.part.lead, if (it.part <= far) it.name else "${it.part.label}, still to do", it.part.tail)
            .filter(String::isNotEmpty).joinToString(" ")
    }
    val gap = with(LocalDensity.current) { 14.sp.toDp() }
    FlowRow(
        Modifier.semantics(mergeDescendants = true) { contentDescription = spoken },
        horizontalArrangement = Arrangement.spacedBy(gap * .25f),
    ) {
        for (word in words) {
            val step = word.part
            if (step.lead.isNotEmpty()) {
                Text(step.lead, Modifier.clearAndSetSemantics {}, color = SetupInk, style = style)
            }
            Row(Modifier.align(Alignment.CenterVertically), verticalAlignment = Alignment.CenterVertically) {
                when {
                    step > far -> Canvas(Modifier.size(gap * 4.2f, gap * .72f)) {
                        var y = 0f
                        while (y < size.height) {
                            drawRect(SetupInk.copy(alpha = .55f), Offset(0f, y), Size(size.width, 2.dp.toPx()))
                            y += 5.dp.toPx()
                        }
                    }
                    step == part -> Text(word.name, Modifier.clearAndSetSemantics {}
                        .background(SetupInk, RoundedCornerShape(3.dp)).padding(horizontal = 6.dp), color = part.color,
                        style = style.copy(fontWeight = FontWeight.ExtraBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    else -> {
                        var bounds by remember { mutableStateOf(Rect.Zero) }
                        Box(Modifier.onGloballyPositioned { bounds = it.boundsInRoot() }
                            .tap { change(step, bounds) }.semantics { contentDescription = word.change }) {
                            Text(word.name, Modifier.clearAndSetSemantics {}, color = SetupInk,
                                style = style.copy(fontWeight = FontWeight.ExtraBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                if (step.tail.isEmpty()) {
                    Text(".", Modifier.clearAndSetSemantics {}, color = SetupInk, style = style)
                }
            }
            if (step.tail.isNotEmpty()) {
                Text("${step.tail}.", Modifier.clearAndSetSemantics {}, color = SetupInk, style = style)
            }
        }
    }
}

@Composable
private fun SetupWall(words: List<Word>, diameter: Dp, margin: Dp, change: (SetupPart) -> Unit)
{
    Column(Modifier.testTag("setup-wall").padding(start = margin, end = margin, top = 4.dp, bottom = 14.dp)) {
        words.forEach { word ->
            val end = if (word.part == Job) diameter + 10.dp else 0.dp
            SetupPoster(listOf(word.name), word.fill, word.part.color, SetupInk,
                Modifier.weight(1f).fillMaxWidth().padding(end = end)
                    .tap { change(word.part) }.semantics { contentDescription = word.change }, width = POSTER_WALL)
        }
    }
}

@Composable
private fun SetupDot(
    action: String, enabled: Boolean, diameter: Dp, color: Color, paper: Color, modifier: Modifier, press: () -> Unit,
)
{
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (!enabled) .88f else if (pressed) .95f else 1f,
        tween(200, easing = CubicBezierEasing(.2f, .8f, .2f, 1f)), label = "press")
    val bg by animateColorAsState(color, tween(300), label = "button")
    val fg by animateColorAsState(if (color == SetupInk) paper else SetupInk, tween(300), label = "label")
    val add = action == "Add"
    Box(modifier.size(diameter).then(if (add) Modifier.testTag("setup-go") else Modifier)) {
        Box(Modifier.fillMaxSize().testTag(if (add) "setup-add-project" else "setup-go")
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
            }.background(bg, CircleShape)
            .clickable(source, indication = null, enabled = enabled, role = Role.Button, onClick = press),
            contentAlignment = Alignment.Center) {
            CappedText(1.35f) {
                Text(action, color = fg, style = heading.copy(fontSize = 21.sp, lineHeight = 21.sp))
            }
        }
    }
}
