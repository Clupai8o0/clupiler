package com.clupai.monocode.ui

import android.graphics.ImageDecoder
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.model.AttachmentDraft
import com.clupai.monocode.model.MessageFileKind
import com.clupai.monocode.model.messageKind
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal val LocalOpenAttachment = compositionLocalOf<((RemoteAttachment) -> Unit)?> { null }
internal class PicturePreview(val file: RemoteAttachment, val label: String, val image: ImageBitmap)
internal val LocalOpenPicture = compositionLocalOf<(PicturePreview) -> Unit> { error("Missing picture viewer") }

@Composable
internal fun MessageFiles(files: List<RemoteAttachment>, draft: AttachmentDraft)
{
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (file in files) {
            when (file.messageKind) {
                MessageFileKind.Picture -> Picture(file, draft)
                MessageFileKind.Folder -> FileName(file.name)
                MessageFileKind.File -> FileButton(file)
            }
        }
    }
}

@Composable
private fun FileButton(file: RemoteAttachment)
{
    val open = LocalOpenAttachment.current
    if (open == null) {
        FileName(file.name)
    } else {
        FileName(file.name, Modifier.testTag("message-file").tap(label = "Open file") { open(file) })
    }
}

@Composable
private fun FileName(name: String, modifier: Modifier = Modifier)
{
    Box(modifier.widthIn(max = 220.dp).heightIn(min = 48.dp).panel(Mono.GroupShape, Mono.SurfaceRaised).padding(12.dp),
        contentAlignment = Alignment.Center) {
        Text(name, style = Type.Subheadline, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}

@Composable
internal fun Picture(
    file: RemoteAttachment,
    draft: AttachmentDraft,
    label: String = file.name,
    size: DpSize = DpSize(116.dp, 116.dp),
    detail: Int = 360,
)
{
    val open = LocalOpenPicture.current
    var failed by remember(file, draft) { mutableStateOf(false) }
    val thumbnail by key(file, draft) {
        produceState<ImageBitmap?>(null) {
            val image = load(file, draft, detail)
            failed = image == null
            value = image
        }
    }
    if (failed) {
        // The viewer says what is wrong, and can ask for a copy.
        FileButton(file)
    } else {
        val tag = if (thumbnail == null) "loading-picture" else "message-picture"
        Box(
            Modifier.size(size).panel(Mono.GroupShape).testTag(tag).tap(enabled = thumbnail != null, label = "Open picture") {
                thumbnail?.let { open(PicturePreview(file, label, it)) }
            },
            contentAlignment = Alignment.Center,
        ) {
            thumbnail?.let {
                Image(it, label, Modifier.fillMaxSize(), alignment = Alignment.TopCenter, contentScale = ContentScale.Crop)
            } ?: Spinner(18.dp, Mono.TextMuted)
        }
    }
}

/** The row can scroll away while a reply is being written. */
@Composable
internal fun FullPicture(preview: PicturePreview, draft: AttachmentDraft, close: () -> Unit)
{
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val image by produceState(preview.image, preview, draft) {
            load(preview.file, draft, 2000)?.let { value = it }
        }
        Box(
            Modifier.fillMaxSize().background(Color.Black).testTag("full-picture").semantics { testTagsAsResourceId = true }
                .tap(label = "Close picture", onClick = close),
            contentAlignment = Alignment.Center,
        ) {
            Image(image, preview.label, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
            Box(Modifier.align(Alignment.TopEnd)) { CloseButton(close) }
        }
    }
}

private suspend fun load(file: RemoteAttachment, draft: AttachmentDraft, limit: Int): ImageBitmap?
{
    return runCatching {
        val path = draft.image(file) ?: return null
        withContext(Dispatchers.IO) {
            decodePhoto(ImageDecoder.createSource(File(path)), limit).asImageBitmap()
        }
    }.getOrNull()
}
