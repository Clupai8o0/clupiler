package com.clupai.monocode.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import com.clupai.monocode.model.Feed
import com.clupai.monocode.model.FeedChat
import com.clupai.monocode.model.PhoneModel

internal fun Feed.rows() = needsYou + working + pinned + earlier

internal fun canSaveTitle(original: String, input: String): Boolean =
    input.trim().let { it.length in 1..200 && it != original.trim() }

internal enum class Prompt { Rename, Archive }

internal typealias ChatPrompt = (FeedChat, Prompt) -> Unit

/** A working chat can move to a different section while its title is being edited.
 * The page owns the dialog, so disposing the old lazy item cannot discard the edit. */
@Composable
internal fun rememberChatPrompt(model: PhoneModel): ChatPrompt
{
    var pending by remember(model) { mutableStateOf<Pair<FeedChat, Prompt>?>(null) }
    pending?.let { (chat, prompt) ->
        key(chat.id, prompt) {
            ChatDialog(model, chat, prompt == Prompt.Rename) { pending = null }
        }
    }
    return remember(model) { { chat, prompt -> pending = chat to prompt } }
}

private class Choice(val name: String, val tag: String, val choose: () -> Unit)

/** The title row and the open chat use the same choices, including for TalkBack. */
@Composable
internal fun ChatMenu(
    model: PhoneModel,
    chat: FeedChat?,
    prompt: ChatPrompt = rememberChatPrompt(model),
    folderItems: (@Composable (dismiss: () -> Unit) -> Unit)? = null,
    anchor: @Composable (show: (() -> Unit)?, actions: Modifier) -> Unit,
)
{
    val target = chat?.takeIf { it.canChange }
    if (target == null && folderItems == null) {
        anchor(null, Modifier)
        return
    }
    var menu by remember(target?.id) { mutableStateOf(false) }
    val choices = remember(model, target, prompt) {
        if (target == null) {
            emptyList()
        } else {
            val pinned = target.row.pinned
            listOf(
                Choice("Rename", "chat-rename") { prompt(target, Prompt.Rename) },
                Choice(if (pinned) "Unpin" else "Pin", "chat-pin") { model.pinChat(target, !pinned) },
                Choice("Archive", "chat-archive") { prompt(target, Prompt.Archive) },
            )
        }
    }
    val actions = remember(choices) {
        Modifier.semantics {
            customActions = choices.map { choice ->
                CustomAccessibilityAction(choice.name) {
                    choice.choose()
                    true
                }
            }
        }
    }
    Box {
        anchor({ menu = true }, actions)
        if (menu) {
            DropdownMenu(
                expanded = true,
                onDismissRequest = { menu = false },
                modifier = Modifier.semantics { testTagsAsResourceId = true },
                shape = Mono.FieldShape,
                containerColor = Mono.SurfaceRaised,
            ) {
                folderItems?.invoke { menu = false }
                for (choice in choices) {
                    DropdownMenuItem(
                        text = { Text(choice.name, style = Type.Subheadline) },
                        modifier = Modifier.heightIn(min = 48.dp).testTag(choice.tag),
                        onClick = {
                            menu = false
                            choice.choose()
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ChatDialog(model: PhoneModel, chat: FeedChat, rename: Boolean, dismiss: () -> Unit)
{
    val original = remember { chat.title }
    var title by remember { mutableStateOf(TextFieldValue(original, TextRange(0, original.length))) }
    val ready = !rename || canSaveTitle(original, title.text)
    val confirm = {
        if (ready) {
            dismiss()
            if (rename) {
                model.renameChat(chat, title.text.trim())
            } else {
                model.archiveChat(chat)
            }
        }
    }
    AlertDialog(
        onDismissRequest = dismiss,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text(if (rename) "Rename chat" else "Archive \"$original\"?", Modifier.verticalScroll(rememberScrollState())) },
        text = {
            if (rename) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { focus.requestFocus() }
                BasicTextField(
                    value = title,
                    onValueChange = { title = it },
                    modifier = Modifier.fillMaxWidth().focusRequester(focus).testTag("chat-rename-field")
                        .semantics { contentDescription = "Chat title" },
                    textStyle = Type.Body.copy(color = Mono.Text),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { confirm() }),
                    cursorBrush = SolidColor(Mono.Accent),
                ) { field ->
                    Box(Modifier.panel(Mono.FieldShape, Mono.Fill).heightIn(min = 50.dp).padding(horizontal = 14.dp),
                        contentAlignment = Alignment.CenterStart) {
                        field()
                    }
                }
            } else {
                Text("You can bring it back on the computer.", color = Mono.TextMuted)
            }
        },
        confirmButton = {
            TextButton(confirm, enabled = ready,
                modifier = Modifier.testTag(if (rename) "chat-rename-save" else "chat-archive-confirm")) {
                Text(if (rename) "Save" else "Archive", color = if (ready) Mono.Text else Mono.TextFaint)
            }
        },
        dismissButton = { TextButton(dismiss) { Text("Cancel", color = Mono.TextMuted) } },
        containerColor = Mono.SurfaceRaised,
        shape = Mono.CardShape,
    )
}
