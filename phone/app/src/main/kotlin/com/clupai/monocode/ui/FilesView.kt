package com.clupai.monocode.ui

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.clupai.monocode.R
import com.clupai.monocode.core.HostFile
import com.clupai.monocode.model.AssetKind
import com.clupai.monocode.model.FileAsset
import com.clupai.monocode.model.FileView
import com.clupai.monocode.model.FilesModel
import com.clupai.monocode.model.FilesState
import com.clupai.monocode.ui.Type.mono
import com.clupai.monocode.ui.Type.semibold
import java.io.File
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun goneText(machine: String): String = "$machine is no longer on this phone."

/** One folder's files. */
internal fun LazyListScope.filesRows(model: FilesModel?, state: FilesState?, machine: String)
{
    if (model == null || state == null) {
        item("files-note") { PageNote(goneText(machine)) }
        return
    }
    if (state.folder.isNotEmpty()) {
        item("folder-up") { FolderUp(state.folder, "Back from ${state.folder}", "folder-up", model::up) }
    }
    val problem = state.problem
    val entries = state.entries
    when {
        problem != null -> item("files-note") { PageNote(problem, model::load) }
        entries == null -> item("files-loading") { PageSpinner() }
        entries.isEmpty() -> item("files-note") { PageNote("This folder is empty.") }
        else -> items(entries.distinctBy { it.path }, key = { "file/${it.path}" }, contentType = { "file" }) { entry ->
            FileEntryRow(entry) { model.open(entry) }
        }
    }
}

/** Out of the folder [path] names. A long one loses its beginning, so the folder itself stays in sight. */
@Composable
internal fun FolderUp(path: String, spoken: String, tag: String, up: () -> Unit)
{
    Row(
        Modifier.fillMaxWidth().testTag(tag).tap(onClick = up).semantics { contentDescription = spoken }
            .heightIn(min = 48.dp).padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.width(26.dp), contentAlignment = Alignment.Center) {
            MonoIcon(R.drawable.ic_back, 20.dp, tint = Mono.TextMuted)
        }
        Text(path, Modifier.weight(1f).clearAndSetSemantics {}, color = Mono.TextMuted, style = Type.Subheadline.semibold,
            maxLines = 1, overflow = TextOverflow.StartEllipsis)
    }
}

/** A folder or a file by its name. [quiet] ones are there, but seldom looked for. */
@Composable
internal fun EntryRow(name: String, isFolder: Boolean, tag: String, quiet: Boolean = false, enabled: Boolean = true, open: () -> Unit)
{
    Row(
        Modifier.fillMaxWidth().testTag(tag).tap(enabled = enabled, onClick = open)
            .semantics { contentDescription = "$name, ${if (isFolder) "Folder" else "File"}" }
            .alpha(if (quiet) 0.5f else 1f).heightIn(min = 48.dp).padding(horizontal = 20.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.width(26.dp), contentAlignment = Alignment.Center) {
            if (isFolder) {
                MonoIcon(R.drawable.ic_folder, 21.dp, tint = Mono.Accent)
            } else {
                MonoIcon(R.drawable.ic_file, 21.dp, tint = Mono.TextFaint)
            }
        }
        Text(name, Modifier.weight(1f).clearAndSetSemantics {}, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (isFolder) {
            MonoIcon(R.drawable.ic_forward, 18.dp, tint = Mono.TextFaint)
        }
    }
}

@Composable
private fun FileEntryRow(entry: HostFile, open: () -> Unit)
{
    EntryRow(entry.name, entry.isDir, "file-${entry.path}", quiet = entry.ignored, open = open)
}

@Composable
internal fun BoxScope.FileOverlay(model: FilesModel?, file: FileView?)
{
    if (model != null) {
        BackHandler(file != null) { model.closeFile() }
        Over(file != null, Mono.Surface) { FileSheet(model, file) }
    }
}

/** Keep the last page in view while it slides away. */
@Composable
private fun FileSheet(model: FilesModel, file: FileView?)
{
    var last by remember { mutableStateOf(file) }
    if (file != null && file != last) {
        last = file
    }
    val shown = last ?: return
    val asset = shown.asset
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    fun send(action: String)
    {
        if (file != null && asset != null) {
            scope.launch { sendFile(context, action, asset) }
        }
    }
    Column(Modifier.fillMaxSize().testTag("file-sheet").statusBarsPadding().navigationBarsPadding()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, top = 6.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                Modifier.weight(1f).semantics(mergeDescendants = true) { heading() },
                verticalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                Text(shown.name, style = Type.Headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val folder = shown.path.substringBeforeLast('/', "")
                if (folder.isNotEmpty()) {
                    Text(folder, color = Mono.TextMuted, style = Type.Footnote, maxLines = 1,
                        overflow = TextOverflow.StartEllipsis)
                }
            }
            if (asset != null) {
                TextTap("Share", { send(Intent.ACTION_SEND) }, Modifier.testTag("file-share"))
            }
            CloseButton(model::closeFile)
        }
        key(shown.path, asset) {
            val lines = shown.lines
            val problem = shown.problem
            val waiting = shown.waiting
            when {
                problem != null -> PageNote(problem)
                lines != null -> FileText(lines, shown.line)
                waiting != null -> FileAction(shown.name, "Get file (${fileSize(waiting)})", "file-get", model::fetch)
                asset == null -> FileProgress(shown.progress)
                else -> when (asset.kind) {
                    AssetKind.Image -> FileImage(asset)
                    AssetKind.Pdf -> FilePdf(asset)
                    AssetKind.Other -> FileAction("This kind of file opens in another app", "Open", "file-open") {
                        send(Intent.ACTION_VIEW)
                    }
                    AssetKind.Html -> if (file != null) {
                        FileWeb(asset, model, shown.path)
                    }
                    AssetKind.Video, AssetKind.Audio -> if (file != null) {
                        FileMedia(asset)
                    }
                }
            }
        }
    }
}

private suspend fun sendFile(context: Context, action: String, asset: FileAsset)
{
    var sample: File? = null
    try {
        val uri = withContext(Dispatchers.IO) {
            val file = File(asset.path).canonicalFile
            check(file.isFile)
            val cache = checkNotNull(file.parentFile?.parentFile?.parentFile)
            check(cache.name == "files")
            val root = checkNotNull(cache.parentFile?.parentFile)
            // Demo files live in a temporary folder. Share just that sample through the existing capture path.
            val source = if (root == context.cacheDir.canonicalFile && cache.parentFile?.name?.startsWith("demo-") == true) {
                val folder = File(context.cacheDir, "capture").apply { mkdirs() }
                val copy = File.createTempFile("demo-", ".${file.extension}", folder)
                sample = copy
                file.copyTo(copy, overwrite = true)
            } else {
                check(root == File(context.filesDir, "host-cache").canonicalFile)
                file
            }
            FileProvider.getUriForFile(context, "${context.packageName}.capture", source, file.name)
        }
        val intent = Intent(action).apply {
            if (action == Intent.ACTION_SEND) {
                type = asset.mime
                putExtra(Intent.EXTRA_STREAM, uri)
            } else {
                setDataAndType(uri, asset.mime)
            }
            clipData = ClipData.newRawUri(null, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(Intent.createChooser(intent, null))
        // Keep the sample readable until the sheet closes, as the model does with real files.
        if (sample != null) {
            awaitCancellation()
        }
    } catch (cancel: CancellationException) {
        throw cancel
    } catch (_: Exception) {
        Toast.makeText(context, "Couldn't open this file in another app", Toast.LENGTH_SHORT).show()
    } finally {
        sample?.let { withContext(NonCancellable + Dispatchers.IO) { it.delete() } }
    }
}

internal fun fileSize(bytes: Long): String
{
    if (bytes < 1024) {
        return if (bytes == 1L) "1 byte" else "$bytes bytes"
    }
    val mb = bytes >= 1024 * 1024
    val unit = if (mb) 1024 * 1024 else 1024
    val tenths = (bytes * 10.0 / unit).roundToInt()
    val amount = if (tenths % 10 == 0) (tenths / 10).toString() else (tenths / 10.0).toString()
    return "$amount ${if (mb) "MB" else "KB"}"
}

@Composable
private fun FileAction(message: String, title: String, tag: String, action: () -> Unit)
{
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
    ) {
        MonoIcon(R.drawable.ic_file, 38.dp, tint = Mono.TextFaint)
        Text(message, color = Mono.TextMuted, textAlign = TextAlign.Center, maxLines = 3, overflow = TextOverflow.Ellipsis)
        CardButton(title, action, Modifier.testTag(tag), main = true)
    }
}

@Composable
internal fun FileProgress(progress: Float? = null)
{
    Column(
        Modifier.fillMaxSize().testTag("file-progress"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
    ) {
        if (progress == null) {
            Box(Modifier.semantics { contentDescription = "Loading" }) { Spinner(26.dp) }
        } else {
            LinearProgressIndicator({ progress }, Modifier.fillMaxWidth(0.6f), color = Mono.Accent, trackColor = Mono.Fill)
            Text("${(progress * 100).roundToInt()}%", style = Type.Footnote.mono, color = Mono.TextMuted)
        }
    }
}

@Composable
private fun FileText(lines: List<String>, line: Int?)
{
    val target = line?.takeIf { it in 1..lines.size }
    val state = rememberLazyListState(initialFirstVisibleItemIndex = (target ?: 1) - 1)
    LazyColumn(Modifier.fillMaxSize(), state = state, contentPadding = PaddingValues(vertical = 8.dp)) {
        items(lines.size) { place ->
            val text = lines[place]
            val mark = if (place + 1 == target) Modifier.background(Mono.Accent.copy(alpha = 0.14f)) else Modifier
            CodeLine("${place + 1}", text, Mono.Text, text.ifEmpty { "Empty line" }, mark)
        }
    }
}

/** One line of code with its number. A long one goes on below itself. */
@Composable
internal fun CodeLine(number: String, text: String, color: Color, spoken: String, modifier: Modifier = Modifier)
{
    CappedText(1.5f) {
        Row(
            modifier.fillMaxWidth().clearAndSetSemantics { contentDescription = spoken }
                .padding(start = 12.dp, end = 16.dp, top = 3.dp, bottom = 3.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(number, Modifier.widthIn(min = 34.dp), color = Mono.TextFaint, style = Type.Footnote.mono,
                textAlign = TextAlign.End, maxLines = 1)
            Text(text, Modifier.weight(1f), color = color, style = Type.Footnote.mono)
        }
    }
}
