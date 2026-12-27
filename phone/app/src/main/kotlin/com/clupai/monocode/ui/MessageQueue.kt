package com.clupai.monocode.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.SessionMeta
import com.clupai.monocode.model.PhoneModel
import com.clupai.monocode.model.QueuedRow
import com.clupai.monocode.model.queuedRows
import com.clupai.monocode.ui.Type.semibold

internal class MessageQueue(meta: SessionMeta?, working: Boolean)
{
    val heading = if (meta?.queueStatus == "paused") "Paused" else "Waiting"
    val rows = queuedRows(meta?.queuedMessages.orEmpty(), meta?.harness.orEmpty(), working)
}

internal fun queueHeight(available: Dp, question: Boolean = false): Dp
{
    val limit = if (question) available - 340.dp else available * 0.4f
    return limit.coerceIn(48.dp, 144.dp)
}

internal fun queuePageHeight(composer: Dp, question: Boolean, fontScale: Float): Dp
{
    // Allow for the bar, the list and its heading, and at least 80 dp of transcript.
    val minimum = 88.dp + 144.dp + 24.dp + 80.dp + if (question) 96.dp else 0.dp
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
            Column(Modifier.padding(horizontal = 12.dp)) {
                Text(shown.heading, Modifier.padding(start = 8.dp, bottom = 4.dp).semantics { heading() },
                    style = Type.Footnote, color = Mono.TextMuted)
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = limit).panel(Mono.FieldShape)) {
                    items(shown.rows, key = { it.id }) { row ->
                        WaitingMessage(row, row.id in pending, online && shown === queue) { up ->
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

@Composable
private fun WaitingMessage(row: QueuedRow, pending: Boolean, online: Boolean, act: (Boolean) -> Unit)
{
    val enabled = online && !pending
    val modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 14.dp, end = 6.dp)
    val message = @Composable { text: Modifier ->
        Column(text.padding(vertical = 3.dp)) {
            Text(row.label, Modifier.testTag("queued-row"), style = Type.Subheadline, maxLines = 2,
                overflow = TextOverflow.Ellipsis)
            row.error?.let { Text(it, style = Type.Footnote, color = Mono.Error) }
        }
    }
    val actions = @Composable {
        Row(Modifier.alpha(if (enabled) 1f else 0.45f), verticalAlignment = Alignment.CenterVertically) {
            if (row.moveUp) {
                IconTap(R.drawable.ic_key_up, "Move up: ${row.label}", "queued-up", { act(true) },
                    size = 20.dp, tint = Mono.TextMuted, enabled = enabled)
            }
            if (row.send || pending) {
                val title = if (pending) "Sending…" else row.sendLabel
                Box(
                    Modifier.testTag("queued-send").tap(enabled = enabled) { act(false) }
                        .semantics { contentDescription = "$title: ${row.label}" }
                        .heightIn(min = 48.dp).widthIn(min = 48.dp).padding(horizontal = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(title, Modifier.clearAndSetSemantics {}, style = Type.Subheadline.semibold, color = Mono.Link)
                }
            }
        }
    }
    if (LocalDensity.current.fontScale > 1.3f) {
        Column(modifier, horizontalAlignment = Alignment.End) {
            message(Modifier.fillMaxWidth())
            actions()
        }
    } else {
        Row(modifier, verticalAlignment = Alignment.CenterVertically) {
            message(Modifier.weight(1f))
            actions()
        }
    }
}
