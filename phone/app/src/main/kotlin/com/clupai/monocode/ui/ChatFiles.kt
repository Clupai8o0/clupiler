package com.clupai.monocode.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.Block
import com.clupai.monocode.model.AttachmentDraft
import com.clupai.monocode.model.ChatItem
import com.clupai.monocode.model.ChatItems
import com.clupai.monocode.model.ItemKind
import com.clupai.monocode.model.LiveSite
import com.clupai.monocode.model.SHOW_ME
import com.clupai.monocode.model.askForSite
import com.clupai.monocode.model.chatItems
import com.clupai.monocode.model.detail
import com.clupai.monocode.model.linksBesides
import com.clupai.monocode.model.livePort
import com.clupai.monocode.model.localSite
import com.clupai.monocode.model.url
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.withContext

internal class ChatLinks(
    private val browser: UriHandler,
    private val failed: () -> Unit = {},
    private val question: (String) -> Unit,
) : UriHandler
{
    override fun openUri(uri: String)
    {
        if (localSite(uri)) {
            question(uri)
        } else {
            // Android looks for a browser by the exact letters of the scheme.
            runCatching { browser.openUri(uri.replaceBefore(":", uri.substringBefore(':').lowercase())) }.onFailure { failed() }
        }
    }
}

@Composable
internal fun SiteQuestion(site: String, ask: ((String) -> Unit)?, close: () -> Unit)
{
    AskDialog(
        title = "This only opens on your computer",
        text = if (ask == null) site else "$site\n\nThe agent can send a picture or a copy of it.",
        yes = if (ask == null) "OK" else "Ask for a preview",
        no = if (ask == null) null else "Cancel",
    ) { yes ->
        close()
        if (yes && ask != null) {
            ask(askForSite(site))
        }
    }
}

@Composable
internal fun rememberChatItems(blocks: List<Block>?, files: Boolean): ChatItems?
{
    // A closed sheet supplies no blocks. Keep the last result and the pause across a quick reopen.
    val source by rememberUpdatedState(blocks?.let { it to files })
    val items by produceState<ChatItems?>(null) {
        snapshotFlow { source }.filterNotNull().distinctUntilChanged().collect { (messages, allowed) ->
            value = withContext(Dispatchers.Default) { chatItems(messages, allowed) }
            delay(1000)
        }
    }
    return items
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatFilesSheet(
    items: ChatItems?,
    sites: List<LiveSite>?,
    canOpenLive: Boolean,
    pictures: AttachmentDraft,
    hint: String,
    ask: ((String) -> Unit)?,
    close: () -> Unit,
    open: (ChatItem) -> Unit,
)
{
    ModalBottomSheet(
        onDismissRequest = close,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Mono.Surface,
        contentColor = Mono.Text,
    ) {
        BoxWithConstraints(Modifier.testTag("chat-files-sheet").semantics { testTagsAsResourceId = true }) {
            val short = maxHeight < 260.dp * LocalDensity.current.fontScale
            val running = sites.orEmpty().map {
                ChatItem("site-${it.port}", "localhost:${it.port}", it.detail, ItemKind.Local, url = it.url)
            }
            Column {
                if (!short) {
                    FilesTitle(close)
                }
                LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false), contentPadding = PaddingValues(bottom = 16.dp)) {
                    if (short) {
                        item { FilesTitle(close) }
                    }
                    when {
                        running.isEmpty() && (items == null || items.isEmpty && canOpenLive && sites == null) ->
                            item { PageSpinner() }
                        running.isEmpty() && items?.isEmpty == true -> item { PageNote("Nothing to open in this chat yet.") }
                        else -> {
                            section("Running now", running, canOpenLive, open)
                            if (items != null) {
                                if (items.pictures.isNotEmpty()) {
                                    item("pictures") { PictureStrip(items.pictures, pictures) }
                                }
                                section("Previews", items.previews, canOpenLive, open)
                                section("Links", items.linksBesides(sites.orEmpty()), canOpenLive, open)
                                section("Other files", items.files, canOpenLive, open)
                            }
                        }
                    }
                }
                AskButton("Ask for a preview", "ask-preview", hint, ask, SHOW_ME)
            }
        }
    }
}

@Composable
private fun FilesTitle(close: () -> Unit)
{
    Row(
        Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Files and links", Modifier.weight(1f).semantics { heading() },
            style = Type.Title2.copy(fontWeight = FontWeight.Bold))
        CloseButton(close)
    }
}

@Composable
private fun PictureStrip(pictures: List<ChatItem>, draft: AttachmentDraft)
{
    Column {
        SectionTitle("Pictures")
        LazyRow(
            Modifier.fillMaxWidth().height(116.dp),
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(pictures, key = { it.id }) { item ->
                item.attachment?.let { Picture(it, draft) }
            }
        }
    }
}

private fun LazyListScope.section(title: String, rows: List<ChatItem>, canOpenLive: Boolean, open: (ChatItem) -> Unit)
{
    if (rows.isEmpty()) {
        return
    }
    item(title) { SectionTitle(title) }
    itemsIndexed(rows, key = { _, item -> item.id }) { index, item ->
        val top = if (index == 0) 20.dp else 0.dp
        val bottom = if (index == rows.lastIndex) 20.dp else 0.dp
        val shape = RoundedCornerShape(top, top, bottom, bottom)
        val opensLive = canOpenLive && item.url?.let(::livePort) != null
        val onlyOnComputer = item.kind == ItemKind.Local && !opensLive
        val detail = if (onlyOnComputer) "Only on your computer" else item.detail
        val label = when {
            onlyOnComputer -> "$detail, ${item.name}"
            item.kind == ItemKind.Web -> listOfNotNull(item.name, detail.nonBlank(), "Opens elsewhere").joinToString(", ")
            else -> listOfNotNull(item.name, detail.nonBlank()).joinToString(", ")
        }
        val iconRes = if (opensLive) R.drawable.ic_page else icon(item.kind)
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp).panel(shape, Mono.SurfaceRaised)
                .testTag(if (item.id.startsWith("site-")) item.id else "item-${item.name}")
                .rowTap(onClick = { open(item) }).semantics { contentDescription = label }
                .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            MonoIcon(iconRes, 22.dp, tint = Mono.TextMuted)
            Column(Modifier.weight(1f).clearAndSetSemantics {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                // Android supports a middle ellipsis on one line only. Keep the file extension in view.
                if (item.url == null) {
                    Text(item.name, style = Type.Body, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                } else {
                    Text(item.name, style = Type.Body, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (onlyOnComputer) {
                    Hint(detail)
                } else if (detail.isNotEmpty()) {
                    Text(detail, color = Mono.TextMuted, style = Type.Footnote, maxLines = 1, overflow = TextOverflow.StartEllipsis)
                }
            }
            if (item.kind == ItemKind.Web) {
                MonoIcon(R.drawable.ic_outside, 18.dp, tint = Mono.TextFaint)
            }
        }
    }
}

@DrawableRes
private fun icon(kind: ItemKind): Int = when (kind) {
    ItemKind.Picture -> R.drawable.ic_picture
    ItemKind.Page -> R.drawable.ic_page
    ItemKind.Pdf -> R.drawable.ic_pdf
    ItemKind.Video -> R.drawable.ic_video
    ItemKind.Audio -> R.drawable.ic_audio
    ItemKind.File -> R.drawable.ic_file
    ItemKind.Web -> R.drawable.ic_web
    ItemKind.Local -> R.drawable.ic_machine
}

@Composable
internal fun AskButton(title: String, tag: String, hint: String, ask: ((String) -> Unit)?, request: String)
{
    Column(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        PrimaryButton(title, ask != null, { ask?.invoke(request) }, Modifier.testTag(tag))
        Text(hint, color = Mono.TextMuted, style = Type.Footnote, textAlign = TextAlign.Center)
    }
}
