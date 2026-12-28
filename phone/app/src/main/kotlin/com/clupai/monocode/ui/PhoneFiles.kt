package com.clupai.monocode.ui

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.clupai.monocode.R
import com.clupai.monocode.core.MAX_FILES
import com.clupai.monocode.core.MAX_FILE_BYTES
import com.clupai.monocode.model.AttachmentDraft
import com.clupai.monocode.model.AttachmentState
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal const val TOO_LARGE = "Choose a file of 20 MB or less."
private const val CANNOT_READ = "Couldn't read this file. Try choosing it again."

internal fun copyDocument(input: InputStream, output: OutputStream)
{
    val buffer = ByteArray(64 * 1024)
    var total = 0
    while (true) {
        val length = input.read(buffer)
        if (length < 0) {
            return
        }
        total += length
        require(total <= MAX_FILE_BYTES) { TOO_LARGE }
        output.write(buffer, 0, length)
    }
}

internal fun photoSize(width: Int, height: Int, limit: Int = 2000): Pair<Int, Int>
{
    val scale = minOf(1.0, limit.toDouble() / maxOf(width, height))
    return maxOf(1, (width * scale).toInt()) to maxOf(1, (height * scale).toInt())
}

private const val PNG_LIMIT = 4L * 1024 * 1024

internal fun keepPng(mime: String, size: Long) = mime == "image/png" && size in 0..PNG_LIMIT

internal fun decodePhoto(source: ImageDecoder.Source, limit: Int): Bitmap =
    ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        val (width, height) = photoSize(info.size.width, info.size.height, limit)
        decoder.setTargetSize(width, height)
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
    }

private fun importFile(context: Context, uri: Uri, destination: File, photo: Boolean): Pair<String, String>
{
    val resolver = context.contentResolver
    val mime = resolver.getType(uri) ?: "application/octet-stream"
    val details = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
        ?.use { cursor ->
            if (!cursor.moveToFirst()) {
                return@use null
            }
            val title = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val length = cursor.getColumnIndex(OpenableColumns.SIZE)
            val size = if (length >= 0 && !cursor.isNull(length)) cursor.getLong(length) else null
            (if (title >= 0) cursor.getString(title) else null) to size
        }
    val name = details?.first ?: uri.lastPathSegment ?: "File"
    require((details?.second ?: 0) <= MAX_FILE_BYTES) { TOO_LARGE }
    if (!photo && mime !in setOf("image/png", "image/jpeg", "image/heic", "image/heif")) {
        checkNotNull(resolver.openInputStream(uri)).use { input ->
            destination.outputStream().use { output -> copyDocument(input, output) }
        }
        return name to mime
    }
    // ImageDecoder applies EXIF orientation. Encoding the pixels drops GPS and other metadata.
    var size = details?.second ?: -1L
    val bitmap = if (size >= 0) {
        decodePhoto(ImageDecoder.createSource(resolver, uri), 2000)
    } else {
        // Some clipboard and cloud providers don't report a length.
        val original = File.createTempFile("photo", null, context.cacheDir)
        try {
            checkNotNull(resolver.openInputStream(uri)).use { input ->
                original.outputStream().use { copyDocument(input, it) }
            size = original.length()
            }
            decodePhoto(ImageDecoder.createSource(original), 2000)
        } finally {
            original.delete()
        }
    }
    try {
        if (keepPng(mime, size)) {
            destination.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            if (destination.length() <= PNG_LIMIT) {
                return name.substringBeforeLast('.') + ".png" to "image/png"
            }
        }
        destination.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 89, it)) }
        return name.substringBeforeLast('.') + ".jpg" to "image/jpeg"
    } finally {
        bitmap.recycle()
    }
}

private class FileImport(val draft: AttachmentDraft, val context: Context, val scope: CoroutineScope)
{
    fun receive(uris: List<Uri>, photo: Boolean, temporary: File? = null)
    {
        if (!draft.begin(uris.size)) {
            temporary?.delete()
            return
        }
        scope.launch {
            try {
                for (uri in uris) {
                    val path = checkNotNull(draft.destination())
                    val (name, mime) = withContext(Dispatchers.IO) { importFile(context, uri, File(path), photo) }
                    draft.added(name, mime)
                    if (draft.state.value.error != null) {
                        break
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                draft.problem(if (error.message == TOO_LARGE) TOO_LARGE else CANNOT_READ)
            } finally {
                temporary?.delete()
                draft.finishImport()
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun Modifier.imagePaste(draft: AttachmentDraft): Modifier
{
    val receiver = FileImport(draft, LocalContext.current, rememberCoroutineScope())
    return contentReceiver { content ->
        if (!content.hasMediaType(MediaType.Image) || draft.state.value.busy) {
            return@contentReceiver content
        }
        val images = mutableListOf<Uri>()
        val rest = content.consume { item ->
            val uri = item.uri
            uri != null && uri.scheme == "content" && images.add(uri)
        }
        receiver.receive(images, true)
        rest
    }
}

@Composable
internal fun FilePicker(draft: AttachmentDraft, enabled: Boolean)
{
    val context = LocalContext.current
    val receiver = FileImport(draft, context, rememberCoroutineScope())
    var open by remember { mutableStateOf(false) }
    var capture by rememberSaveable { mutableStateOf<String?>(null) }
    fun cameraUri(file: File) = FileProvider.getUriForFile(context, "${context.packageName}.capture", file)
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_FILES)) {
        receiver.receive(it.distinct(), true)
    }
    val documents = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) {
        receiver.receive(it.distinct(), false)
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        capture?.let {
            val file = File(it)
            if (saved) {
                receiver.receive(listOf(cameraUri(file)), true, file)
            } else {
                file.delete()
            }
        }
        capture = null
    }
    Box {
        IconTap(R.drawable.ic_plus, "Add attachment", "attach", { open = true }, enabled = enabled)
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = Mono.SurfaceRaised) {
            @Composable fun choice(title: String, action: () -> Unit)
            {
                DropdownMenuItem(text = { Text(title, color = Mono.Text) }, onClick = {
                    open = false
                    try {
                        action()
                    } catch (_: Exception) {
                        capture?.let { File(it).delete() }
                        capture = null
                        draft.problem("Couldn't open $title. Try another way to add the file.")
                    }
                })
            }
            choice("Photos") { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
            choice("Take photo") {
                val file = File.createTempFile("photo", ".jpg", File(context.cacheDir, "capture").apply { mkdirs() })
                capture = file.path
                camera.launch(cameraUri(file))
            }
            choice("Files") { documents.launch(arrayOf("*/*")) }
            val clipboard = context.getSystemService(ClipboardManager::class.java)
            if (open && clipboard.primaryClipDescription?.hasMimeType("image/*") == true) {
                choice("Paste photo") {
                    val clip = checkNotNull(clipboard.primaryClip)
                    receiver.receive((0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }, true)
                }
            }
        }
    }
}

@Composable
internal fun FileStrip(
    draft: AttachmentDraft,
    state: AttachmentState,
    enabled: Boolean = true,
    padding: PaddingValues = PaddingValues(horizontal = 16.dp),
)
{
    if (state.files.isEmpty() && !state.busy && state.error == null) {
        return
    }
    Column(Modifier.padding(padding), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (state.files.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (file in state.files) {
                    Row(Modifier.testTag("attachment-chip").background(Mono.FillStrong, Mono.GroupShape)
                        .padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(file.name, Modifier.widthIn(max = 164.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
                            style = Type.Subheadline, color = Mono.Text)
                        IconTap(R.drawable.ic_close, "Remove ${file.name}", "remove-file", { draft.remove(file.id) },
                            enabled = enabled && !state.busy, size = 16.dp)
                    }
                }
            }
        }
        when {
            state.importing -> Hint("Preparing files…")
            state.dispatching -> Hint("Sending…")
            state.uploading -> Row(verticalAlignment = Alignment.CenterVertically) {
                Hint("Uploading ${state.percent}%")
                Text("Cancel", Modifier.testTag("cancel-upload").tap(onClick = draft::cancel).padding(12.dp),
                    color = Mono.Accent)
            }
        }
        state.error?.let { Hint(it, color = Mono.NeedsYou) }
    }
}
