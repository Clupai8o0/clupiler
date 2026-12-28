package com.clupai.monocode.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.SessionMeta
import com.clupai.monocode.model.PhoneModel
import com.clupai.monocode.model.QueuedRow
import com.clupai.monocode.model.queueTitle
import com.clupai.monocode.model.queuedRows
import com.clupai.monocode.ui.Type.medium

internal class MessageQueue(meta: SessionMeta?, working: Boolean)
{
    /** A question wants the room more than the queue does. */
    val asking = meta?.pendingQuestion != null
    val paused = meta?.queueStatus == "paused"
    val rows = queuedRows(meta?.queuedMessages.orEmpty(), meta?.harness.orEmpty(), working)
    val heading = queueTitle(rows.size, meta?.queueStatus)
}

/** The tallest the list of rows may be. A fourth row peeks out, so it is clear that the list scrolls. */
internal fun queueHeight(available: Dp, question: Boolean = false): Dp
{
    val limit = if (question) available - 364.dp else available * 0.4f
    return limit.coerceIn(48.dp, 164.dp)
}

internal fun queuePageHeight(composer: Dp, question: Boolean, fontScale: Float): Dp
{
    // Allow for the bar, the list and its heading, and at least 80 dp of transcript.
    val minimum = 88.dp + 164.dp + 52.dp + 80.dp + if (question) 96.dp else 0.dp
    return composer + minimum * fontScale.coerceAtLeast(1f)
}

@Composable
internal fun QueueSlot(queue: MessageQueue, model: PhoneModel, draft: ChatDraft, online: Boolean, limit: Dp)
{
    val pending by model.pendingQueued.collectAsState()
    val haptics = LocalHapticFeedback.current
    AnimatedContent(
        queue,
        contentKey = { it.rows.isEmpty() },
        transitionSpec = { (fadeIn(tween(150)) togetherWith fadeOut(tween(100))).using(null) },
        label = "waiting messages",
    ) { shown ->
        if (shown.rows.isNotEmpty()) {
            // What the person chose. Until then it folds while a question is open.
            var choice by rememberSaveable { mutableStateOf<Boolean?>(null) }
            val folded = choice ?: shown.asking
            // One message has nothing to fold, and a refused one must stay in sight.
            val folds = shown.rows.size > 1 && shown.rows.none { it.error != null }
            Column(Modifier.padding(start = 12.dp, top = 8.dp, end = 12.dp).panel(Mono.FieldShape)) {
                QueueHeading(shown, folded, if (folds) ({ choice = !folded }) else null)
                if (!folds || !folded) {
                    val list = rememberLazyListState()
                    val refused = shown.rows.indexOfFirst { it.error != null }
                    LaunchedEffect(shown.rows.getOrNull(refused)?.id) {
                        if (refused >= 0) {
                            list.animateScrollToItem(refused)
                        }
                    }
                    LazyColumn(Modifier.fillMaxWidth().padding(bottom = 4.dp).heightIn(max = limit), list) {
                        itemsIndexed(shown.rows, key = { _, row -> row.id }) { index, row ->
                            WaitingMessage(index + 1, row, row.id in pending, online && shown === queue) { up ->
                                if (draft.current && row.id !in model.pendingQueued.value) {
                                    haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                                    if (up) {
                                        model.moveQueuedUp(row.id)
                                    } else {
                                        model.sendQueued(row.id)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QueueHeading(queue: MessageQueue, folded: Boolean, fold: (() -> Unit)?)
{
    val color = if (queue.paused) Mono.NeedsYou else Mono.TextMuted
    val button = if (fold == null) Modifier else {
        Modifier.testTag("queue-fold").tap(label = if (folded) "Show" else "Hide", onClick = fold)
            .semantics { stateDescription = if (folded) "Hidden" else "Shown" }
    }
    Row(
        Modifier.fillMaxWidth().then(button).heightIn(min = 40.dp).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (queue.paused) {
            MonoIcon(R.drawable.ic_pause, 14.dp, tint = color)
        }
        Text(queue.heading, Modifier.weight(1f).semantics { heading() }, style = Type.Footnote.medium, color = color)
        if (fold != null) {
            Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) {
                MonoIcon(R.drawable.ic_down, 18.dp, Modifier.rotate(if (folded) 180f else 0f), Mono.TextMuted)
            }
        }
    }
}

@Composable
private fun WaitingMessage(place: Int, row: QueuedRow, pending: Boolean, online: Boolean, act: (Boolean) -> Unit)
{
    val enabled = online && !pending
    val options = enabled && (row.send || row.moveUp)
    // Going offline closes the menu, and it stays closed after that.
    var menu by remember(options) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(end = 5.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
            val spoken = listOfNotNull(row.label, row.error).joinToString(". ")
            val button = if (!row.moveUp && !row.send) Modifier else {
                Modifier.tap(enabled = enabled, label = "Options") { menu = true }
            }
            Box(
                Modifier.fillMaxWidth().testTag("queued-row").then(button).semantics { contentDescription = spoken }
                    .heightIn(min = 48.dp).padding(start = 14.dp, top = 5.dp, end = 4.dp, bottom = 5.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Row(Modifier.clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("$place", Modifier.alignByBaseline(), style = Type.Footnote.medium, color = Mono.TextFaint)
                    Column(Modifier.weight(1f).alignByBaseline()) {
                        Text(row.label, style = Type.Subheadline, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        row.error?.let { Text(it, style = Type.Footnote, color = Mono.Error) }
                    }
                }
            }
            if (menu) {
                QueuedMenu(row, { menu = false }, act)
            }
        }
        if (pending) {
            Box(Modifier.size(48.dp).semantics { contentDescription = "Sending…: ${row.label}" },
                contentAlignment = Alignment.Center) { Spinner(18.dp, Mono.TextMuted) }
        } else if (row.send) {
            Box(
                Modifier.size(48.dp).testTag("queued-send").tap(enabled = enabled) { act(false) }
                    .semantics { contentDescription = "${row.sendLabel}: ${row.label}" }.alpha(if (enabled) 1f else 0.45f),
                contentAlignment = Alignment.Center,
            ) {
                RoundIcon(if (row.sendNext) R.drawable.ic_send_next else R.drawable.ic_send, size = 32.dp)
            }
        }
    }
}

@Composable
private fun QueuedMenu(row: QueuedRow, dismiss: () -> Unit, act: (Boolean) -> Unit)
{
    @Composable fun choice(title: String, tag: String, up: Boolean, icon: @Composable () -> Unit)
    {
        DropdownMenuItem(
            text = { Text(title, style = Type.Subheadline) },
            onClick = {
                dismiss()
                act(up)
            },
            modifier = Modifier.heightIn(min = 48.dp).testTag(tag),
            leadingIcon = icon,
        )
    }
    DropdownMenu(
        expanded = true,
        onDismissRequest = dismiss,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        shape = Mono.FieldShape,
        containerColor = Mono.SurfaceRaised,
    ) {
        if (row.send) {
            choice(row.sendLabel, "queued-menu-send", up = false) {
                MonoIcon(if (row.sendNext) R.drawable.ic_send_next else R.drawable.ic_send, 20.dp)
            }
        }
        if (row.moveUp) {
            choice("Move up", "queued-up", up = true) { MonoIcon(R.drawable.ic_down, 20.dp, Modifier.rotate(180f)) }
        }
    }
}
