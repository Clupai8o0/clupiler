package com.clupai.monocode.model

import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.MAX_FILES
import com.clupai.monocode.core.MAX_FILE_BYTES
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.download
import com.clupai.monocode.core.excludeDraftsFromBackup
import com.clupai.monocode.core.readCacheFile
import com.clupai.monocode.core.sha256
import com.clupai.monocode.core.upload
import com.clupai.monocode.core.writeCacheFile
import kotlin.uuid.Uuid
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.io.files.Path
import kotlinx.io.files.SystemFileSystem as fs
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

private const val MANIFEST = "draft.json"
private const val TOO_MANY = "Choose up to 20 files per message."
private const val TOO_BIG = "Choose a file of 20 MB or less."
private const val UNREADABLE = "Couldn't save this file. Try choosing it again."

private val UNKNOWN_DELIVERY = listOf("may still run", "hasn't confirmed delivery")

@Serializable
private data class Manifest(
    val files: List<RemoteAttachment> = emptyList(),
    val commandId: String? = null,
    val text: String? = null,
)

data class AttachmentState(
    val files: List<RemoteAttachment> = emptyList(),
    val importing: Boolean = false,
    val uploading: Boolean = false,
    val dispatching: Boolean = false,
    val percent: Int = 0,
    val error: String? = null,
    val sent: Int = 0,
) {
    val busy: Boolean get() = importing || uploading || dispatching
}

/** One pairing and chat. Only the small manifest and UI state live in memory.
 * The native pickers write directly to a fresh, private, app-owned filename. */
class AttachmentDraft internal constructor(
    root: Path,
    private val chat: String,
    private val demoImages: Path? = null,
    private val client: () -> HostClient?,
) {
    private val key = sha256(chat.encodeToByteArray()).toHexString()
    private val directory = Path(root, "outgoing", key)
    private val images = Path(root, "images", key)
    private val reads = Mutex()
    private var manifest = runCatching {
        Json.decodeFromString<Manifest>(readCacheFile(Path(directory, MANIFEST)) ?: "{}").also { saved ->
            require(saved.files.size <= MAX_FILES && saved.files.all { Uuid.parse(it.id).toString() == it.id })
        }
    }.getOrDefault(Manifest())
    private val current = MutableStateFlow(AttachmentState(files = manifest.files))
    val state: StateFlow<AttachmentState> = current
    private var job: Job? = null
    private var pending: Path? = null

    fun begin(count: Int): Boolean
    {
        if (current.value.busy || count < 1) {
            return false
        }
        if (count > MAX_FILES - manifest.files.size) {
            problem(TOO_MANY)
            return false
        }
        current.value = current.value.copy(importing = true, error = null)
        return true
    }

    fun destination(): String?
    {
        if (!current.value.importing || pending != null || manifest.files.size >= MAX_FILES) {
            return null
        }
        return runCatching {
            fs.createDirectories(directory)
            check(excludeDraftsFromBackup(directory))
            Path(directory, Uuid.random().toString()).also { pending = it }.toString()
        }.getOrNull()
    }

    fun added(name: String, mimeType: String)
    {
        val path = pending ?: return
        val size = runCatching { fs.metadataOrNull(path)?.size }.getOrNull()
        if (size == null || size > MAX_FILE_BYTES) {
            problem(if (size == null) UNREADABLE else TOO_BIG)
            return
        }
        val mime = mimeType.takeIf { it.isNotBlank() && it.length <= 128 } ?: "application/octet-stream"
        val kind = when (mime.substringBefore('/')) {
            "image" -> "image"
            "audio" -> "audio"
            else -> "file"
        }
        val file = RemoteAttachment(path.name, name.trim().takeLast(255).ifBlank { "File" }, mime, kind, size)
        if (save(Manifest(manifest.files + file))) {
            pending = null
        }
    }

    fun finishImport()
    {
        pending?.let { runCatching { fs.delete(it, mustExist = false) } }
        pending = null
        current.value = current.value.copy(importing = false)
    }

    fun problem(message: String)
    {
        current.value = current.value.copy(error = message)
    }

    private fun save(next: Manifest): Boolean
    {
        return try {
            if (next.files.isEmpty()) {
                fs.delete(Path(directory, MANIFEST), mustExist = false)
            } else {
                writeCacheFile(directory, MANIFEST, Json.encodeToString(next))
            }
            manifest = next
            current.value = current.value.copy(files = next.files, error = null)
            true
        } catch (_: Exception) {
            problem(UNREADABLE)
            false
        }
    }

    fun remove(id: String)
    {
        if (current.value.busy || manifest.files.none { it.id == id }) {
            return
        }
        if (save(Manifest(manifest.files.filterNot { it.id == id }))) {
            runCatching { fs.delete(Path(directory, id), mustExist = false) }
        }
    }

    /** A first message changes its chat key only after create succeeds. Both
     * folders are on the same disk, even when the sheet switched machines. */
    internal fun transferTo(chat: AttachmentDraft): Boolean
    {
        if (manifest.files.isEmpty()) {
            return true
        }
        return try {
            fs.createDirectories(checkNotNull(chat.directory.parent))
            fs.atomicMove(directory, chat.directory)
            chat.manifest = manifest
            chat.current.value = AttachmentState(files = manifest.files)
            manifest = Manifest()
            current.value = AttachmentState()
            true
        } catch (_: Exception) {
            problem(UNREADABLE)
            false
        }
    }

    fun cancel()
    {
        if (current.value.uploading) {
            job?.cancel()
        }
    }

    internal fun forget()
    {
        job?.cancel()
        finishImport()
        current.value = AttachmentState()
        for (file in manifest.files) {
            remove(file.id)
        }
    }

    internal fun send(scope: CoroutineScope, host: HostClient, typed: String, sent: () -> Unit)
    {
        if (current.value.busy || manifest.files.isEmpty()) {
            return
        }
        // A restart cuts a very long draft short. Unedited, it is still the message
        // that was already sent, so repeat it whole under its own id.
        val whole = manifest.text.orEmpty()
        val restored = whole.length > MAX_TEXT && typed.trim() == cutDraft(whole).trim()
        val text = if (restored) whole else typed
        val command = manifest.commandId?.takeIf { manifest.text == text } ?: HostClient.newCommandId()
        if (!save(manifest.copy(commandId = command, text = text))) {
            return
        }
        val files = manifest.files
        current.value = current.value.copy(uploading = true, percent = 0)
        job = scope.launch {
            try {
                val machine = host.describe()
                if ("attachments.phone" !in machine.capabilities) {
                    problem("Update Clupiler on ${machine.name.ifBlank { host.pairing.name }} to send files from the phone")
                    return@launch
                }
                host.upload(directory, files) { offset, total ->
                    withContext(Dispatchers.Main) {
                        current.value = current.value.copy(percent = if (total > 0) (100 * offset / total).toInt() else 100)
                    }
                }
                currentCoroutineContext().ensureActive()
                current.value = current.value.copy(uploading = false, dispatching = true)
                host.send(chat, text, command, files)
                sent()
                complete()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                // A transport failure may have lost a success. A definite refusal
                // from the Mac is cached too, and needs a new id on the next tap.
                // The hub and the Mac window each have words for "it may have arrived".
                val unknown = UNKNOWN_DELIVERY.any { error.message.orEmpty().contains(it) }
                if (current.value.dispatching && error is HostError.Remote && !error.unsure && !unknown) {
                    save(Manifest(files))
                }
                problem(if (error is HostError.Remote) error.message.orEmpty()
                    else "Couldn't send the files. Check the connection and try again.")
            } finally {
                current.value = current.value.copy(uploading = false, dispatching = false)
            }
        }
    }

    internal fun complete()
    {
        val files = manifest.files
        if (save(Manifest())) {
            current.value = AttachmentState(sent = current.value.sent + 1)
            for (file in files) {
                val path = Path(directory, file.id)
                runCatching {
                    if (demoImages != null && file.kind == "image") {
                        fs.createDirectories(demoImages)
                        fs.atomicMove(path, Path(demoImages, file.id))
                    } else {
                        fs.delete(path, mustExist = false)
                    }
                }
            }
        }
    }

    /** A private cache per chat. Concurrent views (thumbnail, full screen,
     * re-bound transcript row) share one completed file, never a partial. */
    @Throws(Exception::class)
    suspend fun image(file: RemoteAttachment): String?
    {
        if (demoImages != null) {
            return Path(demoImages, Uuid.parse(file.id).toString()).takeIf { fs.exists(it) }?.toString()
        }
        val host = withContext(Dispatchers.Main.immediate) { client() } ?: return null
        return withContext(Dispatchers.IO) {
            reads.withLock {
                val id = sha256(file.id.encodeToByteArray()).toHexString()
                val path = Path(images, id)
                if (fs.metadataOrNull(path)?.size == file.size) {
                    return@withLock path.toString()
                }
                if (file.kind != "image" && "attachments.files" !in (host.description ?: host.describe()).capabilities) {
                    return@withLock null
                }
                fs.createDirectories(images)
                check(excludeDraftsFromBackup(images))
                val temp = Path(images, "${Uuid.random()}.tmp")
                try {
                    host.download(chat, file, temp)
                    fs.atomicMove(temp, path)
                    path.toString()
                } finally {
                    fs.delete(temp, mustExist = false)
                }
            }
        }
    }
}
