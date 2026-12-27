package com.clupai.monocode.ui

import android.graphics.ImageDecoder
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.model.AttachmentDraft
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun MessageFiles(files: List<RemoteAttachment>, draft: AttachmentDraft)
{
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (file in files) {
            if (file.kind == "image") {
                key(file, draft) { Picture(file, draft) }
            } else {
                FileName(file.name)
            }
        }
    }
}

@Composable
private fun FileName(name: String)
{
    Text(name, Modifier.widthIn(max = 220.dp).background(Mono.SurfaceRaised, Mono.GroupShape).padding(12.dp),
        style = Type.Subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun Picture(file: RemoteAttachment, draft: AttachmentDraft)
{
    var full by remember(file, draft) { mutableStateOf(false) }
    var failed by remember(file, draft) { mutableStateOf(false) }
    val thumbnail by produceState<ImageBitmap?>(null, file, draft) {
        val image = load(file, draft, 360)
        failed = image == null
        value = image
    }
    if (failed) {
        FileName(file.name)
    } else {
        val tag = if (thumbnail == null) "loading-picture" else "message-picture"
        Box(Modifier.size(116.dp).panel(Mono.GroupShape).testTag(tag)
            .tap(enabled = thumbnail != null) { full = true }, contentAlignment = Alignment.Center) {
            thumbnail?.let {
                Image(it, file.name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            } ?: Spinner(18.dp, Mono.TextMuted)
        }
    }
    if (full) {
        Dialog(onDismissRequest = { full = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            val image by produceState(thumbnail, file, draft) { load(file, draft, 2000)?.let { value = it } }
            Box(Modifier.fillMaxSize().background(Color.Black).testTag("full-picture")
                .tap(label = "Close picture") { full = false }, contentAlignment = Alignment.Center) {
                image?.let { Image(it, file.name, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
                Box(Modifier.align(Alignment.TopEnd)) { CloseButton({ full = false }) }
            }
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
