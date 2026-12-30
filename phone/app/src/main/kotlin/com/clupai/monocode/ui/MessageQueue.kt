package com.clupai.monocode.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.RunningJob
import com.clupai.monocode.core.SessionMeta
import com.clupai.monocode.model.PhoneModel
import com.clupai.monocode.model.QueuedRow
import com.clupai.monocode.model.queueTitle
import com.clupai.monocode.model.queuedRows
import com.clupai.monocode.ui.Type.medium

internal class MessageQueue(meta: SessionMeta?, working: Boolean, editable: Boolean)
{
    /** A question wants the room more than the queue does. */
    val asking = meta?.pendingQuestion != null
    val paused = meta?.queueStatus == "paused"
    val rows = queuedRows(meta?.queuedMessages.orEmpty(), meta?.harness.orEmpty(), working, editable)
    val heading = queueTitle(rows.size, meta?.queueStatus)
}

internal val ComposerTop = 8.dp
internal val ComposerBottom = 6.dp
private val StatusHeight = 48.dp
private val ListLimit = 164.dp
private val ListBottom = 6.dp

/** The tallest the list of rows may be. A fourth row peeks out, so it is clear that the list scrolls. */
internal fun queueHeight(available: Dp, question: Boolean = false): Dp
{
    val limit = if (question) available - 364.dp else available * 0.4f
    return limit.coerceIn(48.dp, ListLimit)
}

internal fun queuePageHeight(composer: Dp, question: Boolean, fontScale: Float, hasRows: Boolean): Dp
{
    // Only the raised field is measured. Reserve one status line and at least 80 dp of transcript.
    val minimum = 88.dp + StatusHeight + 80.dp + if (question) 96.dp else 0.dp
    val list = if (hasRows) ListLimit + ListBottom else 0.dp
    return ComposerTop + composer + ComposerBottom + list + minimum * fontScale.coerceAtLeast(1f)
}

@Composable
internal fun WaitingTray(
    ui: PhoneUi,
    queue: MessageQueue,
    jobs: List<RunningJob>,
    draft: ChatDraft,
    online: Boolean,
    limit: Dp,
    agents: List<HostAgent> = emptyList(),
)
{
    val model = ui.model
    // Keep the editor alive when even the last row has gone.
    var editor by rememberSaveable(stateSaver = QueueEditor.Saver) { mutableStateOf<QueueEditor?>(null) }
    editor?.let { edit ->
        if (draft.current) {
            ChatCover(ui, edit) {
                if (edit.changed) {
                    model.keepEdit(edit.field.text)
                }
                editor = null
            }
            EditMessage(edit, queue.rows.none { it.id == edit.id }, online, close = { editor = null }) {
                if (draft.current && editor === edit) {
                    model.editQueued(edit.id, edit.field.text)
                    editor = null
                }
            }
        }
    }
    val running = jobs.isNotEmpty()
    val waiting = queue.rows.isNotEmpty()
    if (!running && !waiting) {
        return
    }
    // A new batch starts with the question's default, even if jobs kept the tray open.
    var choice by rememberSaveable(waiting) { mutableStateOf<Boolean?>(null) }
    val refused = queue.rows.indexOfFirst { it.error != null }
    val folds = queue.rows.size > 1 && refused < 0
    val folded = folds && (choice ?: queue.asking)
    // The largest text has no room for both on one line. Not decided by what is shown, which would close the sheet.
    val stacked = LocalDensity.current.fontScale > 1.6f
    val status = @Composable {
        if (running) {
            RunningLine(jobs, agents)
        }
        if (waiting) {
            QueueHeading(queue, running && !stacked, folded, if (folds) ({ choice = !folded }) else null)
        }
    }
    if (stacked) {
        Column(Modifier.fillMaxWidth()) { status() }
    } else {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) { status() }
    }
    if (waiting && !folded) {
        WaitingList(queue, refused, model, draft, online, limit) { row ->
            editor = QueueEditor(row.id, row.text, row.canBeBlank, row.text)
        }
    }
}

@Composable
private fun WaitingList(queue: MessageQueue, refused: Int, model: PhoneModel, draft: ChatDraft, online: Boolean, limit: Dp,
    edit: (QueuedRow) -> Unit)
{
    val pending by model.pendingQueued.collectAsState()
    val haptics = LocalHapticFeedback.current
    val list = rememberLazyListState()
    LaunchedEffect(queue.rows.getOrNull(refused)?.id) {
        if (refused >= 0) {
            list.animateScrollToItem(refused)
        }
    }
    LazyColumn(Modifier.fillMaxWidth().padding(bottom = ListBottom).heightIn(max = limit), list) {
        itemsIndexed(queue.rows, key = { _, row -> row.id }) { index, row ->
            WaitingMessage(index + 1, row, row.id in pending, online) { action ->
                if (draft.current && row.id !in model.pendingQueued.value) {
                    haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                    when (action) {
                        QueueAction.Send -> model.sendQueued(row.id)
                        QueueAction.Up -> model.moveQueuedUp(row.id)
                        QueueAction.Edit -> edit(row)
                        QueueAction.Delete -> model.removeQueued(row.id)
                    }
                }
            }
        }
    }
}

@Composable
private fun QueueHeading(queue: MessageQueue, beside: Boolean, folded: Boolean, fold: (() -> Unit)?)
{
    val color = if (queue.paused) Mono.NeedsYou else Mono.TextMuted
    val button = if (fold == null) Modifier else {
        Modifier.testTag("queue-fold").tap(label = if (folded) "Show" else "Hide", onClick = fold)
            .semantics { stateDescription = if (folded) "Hidden" else "Shown" }
    }
    Row(
        Modifier.fillMaxWidth().then(button).heightIn(min = StatusHeight).padding(start = if (beside) 8.dp else 21.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (queue.paused) {
            MonoIcon(R.drawable.ic_pause, 14.dp, tint = color)
        }
        Text(queue.heading, Modifier.weight(1f).semantics { heading() }, style = Type.Footnote.medium, color = color)
        if (fold != null) {
            Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                MonoIcon(R.drawable.ic_down, 18.dp, Modifier.rotate(if (folded) 180f else 0f), Mono.TextMuted)
            }
        }
    }
}

private enum class QueueAction { Send, Up, Edit, Delete }

@Composable
private fun WaitingMessage(place: Int, row: QueuedRow, pending: Boolean, online: Boolean, act: (QueueAction) -> Unit)
{
    val enabled = online && !pending
    val actions = row.send || row.moveUp || row.edit || row.remove
    val options = enabled && actions
    // Going offline closes the menu, and it stays closed after that.
    var menu by remember(options) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
            val spoken = listOfNotNull(row.label, row.error).joinToString(". ")
            val button = if (!actions) Modifier else {
                Modifier.tap(enabled = enabled, label = "Options") { menu = true }
            }
            Box(
                Modifier.fillMaxWidth().testTag("queued-row").then(button).semantics { contentDescription = spoken }
                    .heightIn(min = 48.dp).padding(top = 5.dp, end = 4.dp, bottom = 5.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Row(Modifier.clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("$place", Modifier.width(48.dp).alignByBaseline(), textAlign = TextAlign.Center,
                        style = Type.Footnote.medium, color = Mono.TextFaint)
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
                Modifier.size(48.dp).testTag("queued-send").tap(enabled = enabled) { act(QueueAction.Send) }
                    .semantics { contentDescription = "${row.sendLabel}: ${row.label}" }.alpha(if (enabled) 1f else 0.45f),
                contentAlignment = Alignment.Center,
            ) {
                MonoIcon(if (row.sendNext) R.drawable.ic_send_next else R.drawable.ic_send, 18.dp, tint = Mono.TextMuted)
            }
        }
    }
}

@Composable
private fun QueuedMenu(row: QueuedRow, dismiss: () -> Unit, act: (QueueAction) -> Unit)
{
    @Composable fun choice(title: String, tag: String, action: QueueAction, icon: @Composable () -> Unit)
    {
        DropdownMenuItem(
            text = { Text(title, style = Type.Subheadline, color = if (action == QueueAction.Delete) Mono.Error else Mono.Text) },
            onClick = {
                dismiss()
                act(action)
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
            choice(row.sendLabel, "queued-menu-send", QueueAction.Send) {
                MonoIcon(if (row.sendNext) R.drawable.ic_send_next else R.drawable.ic_send, 20.dp)
            }
        }
        if (row.moveUp) {
            choice("Move up", "queued-up", QueueAction.Up) { MonoIcon(R.drawable.ic_down, 20.dp, Modifier.rotate(180f)) }
        }
        if (row.edit) {
            choice("Edit", "queued-edit", QueueAction.Edit) { MonoIcon(R.drawable.ic_pencil, 20.dp) }
        }
        if (row.remove) {
            choice("Delete", "queued-delete", QueueAction.Delete) { MonoIcon(R.drawable.ic_delete, 20.dp, tint = Mono.Error) }
        }
    }
}

internal class QueueEditor(val id: String, private val original: String?, private val canBeBlank: Boolean, text: String)
{
    var field by mutableStateOf(TextFieldValue(text, TextRange(text.length)))

    val changed get() = field.text != original

    fun canSave(online: Boolean): Boolean = online && changed && (field.text.isNotBlank() || canBeBlank)

    fun saved(): List<Any?> = if (field.text.length > 20_000) emptyList() else {
        listOf(id, original?.takeIf { it.length <= 20_000 }, canBeBlank, field.text)
    }

    companion object
    {
        val Saver = listSaver<QueueEditor?, Any?>(
            save = { it?.saved().orEmpty() },
            restore = { QueueEditor(it[0] as String, it[1] as String?, it[2] as Boolean, it[3] as String) },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EditMessage(editor: QueueEditor, gone: Boolean, online: Boolean, close: () -> Unit, save: () -> Unit)
{
    ModalBottomSheet(
        onDismissRequest = close,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Mono.Surface,
        contentColor = Mono.Text,
    ) {
        val focus = remember { FocusRequester() }
        val keyboard = LocalSoftwareKeyboardController.current
        val ready = editor.canSave(online)
        Column(
            Modifier.fillMaxWidth().semantics { testTagsAsResourceId = true }.padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Edit message", Modifier.weight(1f).semantics { heading() }, style = Type.Headline)
                TextTap("Cancel", close, Modifier.testTag("queued-edit-cancel"))
                TextTap("Save", save, Modifier.testTag("queued-edit-save"),
                    color = if (ready) Mono.Link else Mono.TextFaint, enabled = ready)
            }
            if (gone) {
                Text("This message is no longer waiting." + if (editor.changed) " Save puts your text in the message box." else "",
                    style = Type.Footnote, color = Mono.TextMuted)
            }
            BasicTextField(
                value = editor.field,
                onValueChange = { editor.field = it },
                modifier = Modifier.fillMaxWidth().focusRequester(focus).testTag("queued-edit-field")
                    .semantics { contentDescription = "Message" }
                    .background(Mono.SurfaceRaised, Mono.FieldShape).padding(14.dp),
                textStyle = Type.Body.copy(color = Mono.Text),
                cursorBrush = SolidColor(Mono.Accent),
                minLines = 3,
                maxLines = 8,
            )
        }
        LaunchedEffect(focus) {
            focus.requestFocus()
            keyboard?.show()
        }
    }
}
