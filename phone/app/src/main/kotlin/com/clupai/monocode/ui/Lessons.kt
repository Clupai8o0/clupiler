package com.clupai.monocode.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.clupai.monocode.core.learn.CourseOutline
import com.clupai.monocode.core.learn.LessonItem
import com.clupai.monocode.core.learn.StepOutline
import com.clupai.monocode.model.PhoneModel
import com.clupai.monocode.ui.Type.medium
import com.clupai.monocode.ui.Type.mono
import com.clupai.monocode.ui.Type.semibold
import kotlin.math.roundToInt

/** "5 min" or "2.5 min"; null when the step gives no time. */
internal fun lessonMinutes(minutes: Double?): String?
{
    val value = minutes?.takeIf { it > 0 } ?: return null
    val tenths = (value * 10).roundToInt()
    return when {
        tenths == 0 -> "<1 min"
        tenths % 10 == 0 -> "${tenths / 10} min"
        else -> "${tenths / 10}.${tenths % 10} min"
    }
}

/** The live course title and step, so a sync or a completion updates the open lesson. */
private fun liveStep(courses: List<CourseOutline>, item: LessonItem): LessonItem?
{
    val course = courses.firstOrNull { it.slug == item.pack } ?: return null
    val step = course.units.firstNotNullOfOrNull { unit -> unit.steps.find { it.id == item.step.id } } ?: return null
    return LessonItem(course.slug, course.title, step)
}

/** One step's lesson: plain notes, a self-test the person grades themselves, and an explicit completion. */
@Composable
internal fun LessonSheet(model: PhoneModel, item: LessonItem, close: () -> Unit)
{
    val state by model.recall.collectAsState()
    val busy by model.pairingBusy.collectAsState()
    val live = liveStep(state.courses, item)
    if (live == null) {
        LaunchedEffect(Unit) { close() }
        return
    }
    val step = live.step
    val haptics = LocalHapticFeedback.current
    val openLink = linkOpener(model)
    var typed by remember(step.lesson, step.cards.firstOrNull()) { mutableStateOf("") }
    var revealed by remember(step.lesson, step.cards.firstOrNull()) { mutableStateOf(false) }

    Dialog(
        onDismissRequest = close,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Surface(
            Modifier.fillMaxSize().semantics { testTagsAsResourceId = true },
            color = Mono.Background,
            contentColor = Mono.Text,
        ) {
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.ime))) {
                LessonHeader(live.course, step, close)
                Column(
                    Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp).padding(top = 8.dp, bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                ) {
                    LessonBody(step, typed, { typed = it }, revealed, { revealed = !revealed }, openLink)
                }
                Box(Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(top = 4.dp, bottom = 10.dp)) {
                    RecallButton(
                        if (step.done) "Undo completion" else "Mark done",
                        Modifier.fillMaxWidth().testTag("lesson-done"),
                        main = !step.done,
                        enabled = !busy,
                    ) {
                        haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                        model.setLessonDone(live, !step.done)
                    }
                }
            }
        }
    }
}

@Composable
private fun LessonHeader(courseTitle: String, step: StepOutline, close: () -> Unit)
{
    Row(
        Modifier.fillMaxWidth().padding(start = 8.dp, end = 20.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        CloseButton(close, tag = "lesson-close")
        Column(
            Modifier.weight(1f).semantics(mergeDescendants = true) { heading() },
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(courseTitle, color = Mono.TextMuted, style = Type.Footnote.medium, maxLines = 1,
                overflow = TextOverflow.Ellipsis)
            Text(step.title, style = Type.Headline, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        lessonMinutes(step.minutes)?.let {
            Text(it, Modifier.padding(start = 8.dp), color = Mono.TextMuted, style = Type.Footnote)
        }
    }
}

@Composable
private fun LessonBody(
    step: StepOutline,
    typed: String,
    onTyped: (String) -> Unit,
    revealed: Boolean,
    onReveal: () -> Unit,
    openLink: (String) -> Unit,
)
{
    val lesson = step.lesson
    val card = step.cards.firstOrNull()
    val explanation = lesson?.explanation?.nonBlank()
    val example = lesson?.example.nonBlank()
    val ownQuestion = lesson?.question.nonBlank()
    val question = ownQuestion ?: card?.prompt.nonBlank()
    // Without a question of its own, the step falls back to its first card for both sides of the self-test.
    val answer = if (ownQuestion != null) {
        lesson?.answer.nonBlank()
    } else {
        card?.answer.nonBlank()
    }
    val exercise = step.exerciseTitle.nonBlank()
    if (explanation == null && example == null && question == null && exercise == null && step.links.isEmpty()) {
        Hint("No lesson notes for this step yet.")
        return
    }
    if (explanation != null) {
        Text(explanation, Modifier.fillMaxWidth().testTag("lesson-explanation"), style = Type.Body)
    }
    if (example != null) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SectionLabel("Worked example")
            Text(
                example,
                Modifier.fillMaxWidth().background(Mono.Surface, Mono.RowShape).padding(14.dp),
                style = Type.Subheadline.mono,
            )
        }
    }
    if (question != null) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SectionLabel("Your turn")
            step.practiceExample.nonBlank()?.let {
                Text(it, Modifier.fillMaxWidth(), style = Type.Subheadline.mono)
            }
            Text(question, Modifier.fillMaxWidth().testTag("lesson-question"), style = Type.Title3)
            LessonAnswerField(typed, onTyped)
            if (answer != null) {
                Box(
                    Modifier.testTag("lesson-reveal").tap(onClick = onReveal)
                        .background(Mono.FillStrong, RoundedCornerShape(12.dp))
                        .heightIn(min = 44.dp).padding(horizontal = 14.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(if (revealed) "Hide answer" else "Show answer", style = Type.Subheadline.semibold)
                }
                if (revealed) {
                    Column(
                        Modifier.fillMaxWidth().background(Mono.Surface, Mono.RowShape).padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        SectionLabel("Answer")
                        Text(answer, Modifier.testTag("lesson-solution"), style = Type.Body)
                    }
                }
            }
        }
    }
    if (exercise != null) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SectionLabel("Practice", Mono.NeedsYou)
            Text(
                exercise,
                Modifier.fillMaxWidth().background(Mono.Surface, Mono.RowShape).padding(14.dp)
                    .testTag("lesson-exercise"),
                style = Type.Headline,
            )
        }
    }
    if (step.links.isNotEmpty()) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SectionLabel("Resources")
            for (link in step.links) {
                LinkRow(link, openLink)
            }
        }
    }
}

@Composable
private fun LessonAnswerField(value: String, onValue: (String) -> Unit)
{
    BasicTextField(
        value = value,
        onValueChange = onValue,
        modifier = Modifier.fillMaxWidth().testTag("lesson-answer")
            .semantics { contentDescription = "Your answer, optional" }
            .background(Mono.Surface, Mono.FieldShape)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        textStyle = Type.Body.copy(color = Mono.Text),
        cursorBrush = SolidColor(Mono.Accent),
        minLines = 2,
        maxLines = 5,
        decorationBox = { inner ->
            Box {
                if (value.isEmpty()) {
                    Text(
                        "Say it in your own words (optional)",
                        Modifier.clearAndSetSemantics {},
                        color = Mono.TextFaint,
                        style = Type.Body,
                    )
                }
                inner()
            }
        },
    )
}

@Composable
private fun SectionLabel(text: String, color: Color = Mono.TextMuted)
{
    Text(text, color = color, style = Type.Caption.medium)
}
