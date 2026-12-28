package com.clupai.monocode.model

import com.clupai.monocode.core.AssetPart
import com.clupai.monocode.core.AssetRequest
import com.clupai.monocode.core.FileCache
import com.clupai.monocode.core.FileTooBig
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostFile
import com.clupai.monocode.core.MAX_FILE_BYTES
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.WorkFolder
import com.clupai.monocode.core.download
import com.clupai.monocode.core.files
import com.clupai.monocode.core.readCacheFile
import com.clupai.monocode.core.readFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.io.IOException
import kotlinx.io.files.Path

data class FilesState(
    /** The folder on screen, from the project's own. That one is "". */
    val folder: String = "",
    /** Null until they were read once. */
    val entries: List<HostFile>? = null,
    /** Why they can't be read. */
    val problem: String? = null,
    val file: FileView? = null,
)

enum class AssetKind
{
    Image, Pdf, Html, Video, Audio, Other
}

/** [path] is the phone's copy, with the file's own name and extension. */
data class FileAsset(val path: String, val kind: AssetKind, val mime: String, val size: Long)

data class FileView(
    val path: String,
    val lines: List<String>? = null,
    val problem: String? = null,
    val asset: FileAsset? = null,
    /** 0..1 while it is on its way, null before the first part. */
    val progress: Float? = null,
    /** Size of a file waiting for [FilesModel.fetch]. */
    val waiting: Long? = null,
    /** 1-based line a link pointed at. */
    val line: Int? = null,
    /** What to ask the agent for when this can't be shown here. Null when asking can't help. */
    val request: String? = null,
)
{
    val name: String get() = path.substringAfterLast('/')
}

private const val UPDATE = "Update Clupiler on your computer to open this"

// Text is shown as lines, without a FileAsset.
private fun AssetPart.assetKind(): AssetKind? = when (kind) {
    "text" -> null
    "image" -> AssetKind.Image
    "pdf" -> AssetKind.Pdf
    "html" -> AssetKind.Html
    "video" -> AssetKind.Video
    "audio" -> AssetKind.Audio
    else -> AssetKind.Other
}

private fun RemoteAttachment.assetKind(): AssetKind? = when (itemKind()) {
    ItemKind.Picture -> AssetKind.Image
    ItemKind.Page -> AssetKind.Html
    ItemKind.Pdf -> AssetKind.Pdf
    ItemKind.Video -> AssetKind.Video
    ItemKind.Audio -> AssetKind.Audio
    else -> if (textFile(name) || mime.startsWith("text/")) null else AssetKind.Other
}

private fun FileView.refused(problem: String, fromChat: Boolean): FileView
{
    val request = if (fromChat && !problem.startsWith("Update ")) askForFile(path) else null
    return copy(problem = problem, request = request)
}

private fun lines(text: String) = text.removeSuffix("\n").split('\n').map { shownLine(it.removeSuffix("\r")) }

/** The project's folder or a chat's own copy. Main thread except for [sibling]. */
class FilesModel internal constructor(
    private val host: HostClient,
    parent: CoroutineScope,
    private val folder: WorkFolder,
    private val sessionId: String? = null,
    private val cache: FileCache? = null,
)
{
    private val job = Job(parent.coroutineContext[Job])
    private val scope = parent + job
    private val current = MutableStateFlow(FilesState())
    val state: StateFlow<FilesState> = current.asStateFlow()
    /** Folders seen before are there at once, then read again. */
    private val seen = mutableMapOf<String, List<HostFile>>()
    private var listing: Job? = null
    private var reading: CoroutineScope? = null
    private var waiting: CompletableDeferred<Unit>? = null
    private var capabilities: List<String>? = null
    private var viewingAttachment = false
    private var viewingFromChat = false
    // Bound the number of first parts a page with many images can hold at once.
    private val resources = Semaphore(4)

    init {
        // Wait for in-flight writers to leave their temporary files before removing the folder.
        if (cache != null) {
            parent.launch(Dispatchers.IO, start = CoroutineStart.UNDISPATCHED) {
                withContext(NonCancellable) {
                    job.join()
                    cache.close()
                }
            }
        }
    }

    fun load() = show(current.value.folder)

    fun open(entry: HostFile)
    {
        if (entry.isDir) {
            closeFile()
            show(entry.path)
            return
        }
        read(FileView(entry.path), fromChat = false)
    }

    fun openLink(link: FileLink) = read(FileView(link.path, line = link.line), fromChat = true)

    /** A file sent in this chat. Needs "attachments.files" for anything that isn't an image. */
    fun openAttachment(file: RemoteAttachment) = read(FileView(file.name), fromChat = true, attachment = file)

    // Pairings can predate an upgrade. Ask once when this screen first opens a file.
    private suspend fun supports(name: String): Boolean =
        name in (capabilities ?: host.describe().capabilities.also { capabilities = it })

    private fun read(view: FileView, fromChat: Boolean, attachment: RemoteAttachment? = null)
    {
        reading?.cancel()
        waiting = null
        viewingAttachment = attachment != null
        viewingFromChat = fromChat
        current.update { it.copy(file = view) }
        val page = scope + Job(job)
        reading = page
        page.launch {
            val result = try {
                when {
                    attachment != null -> readAttachment(view, attachment)
                    cache != null && supports("files.asset") -> readAsset(view, cache, fromChat)
                    fromChat -> view.copy(problem = UPDATE)
                    else -> view.copy(lines = lines(host.readFile(folder, view.path)))
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: FileTooBig) {
                view.refused("This file is too big to open here", fromChat)
            } catch (error: HostError.Remote) {
                view.refused(inWords(error), fromChat)
            } catch (error: HostError) {
                view.copy(problem = inWords(error))
            } catch (_: IOException) {
                view.copy(problem = "Couldn't open this file. Check the space on your phone and try again.")
            } catch (_: Exception) {
                view.copy(problem = "Couldn't open this file. Try again.")
            }
            ensureActive()
            current.update { it.copy(file = result) }
        }
    }

    private suspend fun readAttachment(view: FileView, file: RemoteAttachment): FileView
    {
        if (sessionId == null || cache == null || (file.kind != "image" && !supports("attachments.files"))) {
            return view.copy(problem = UPDATE)
        }
        if (file.size > MAX_FILE_BYTES) {
            throw FileTooBig()
        }
        require(file.size >= 0)
        val kind = file.assetKind()
        // The name decides that this is a page, whatever type its sender gave it. A browser goes by the type.
        val mime = when {
            kind != AssetKind.Html -> file.mimeType
            file.name.endsWith(".svg", ignoreCase = true) -> "image/svg+xml"
            mediaKind(file.name) == null && file.mime == "image/svg+xml" -> "image/svg+xml"
            else -> "text/html"
        }
        return receive(view, kind, mime, file.size, fromChat = true) { progress ->
            cache.copy(file) { host.download(sessionId, file, it, progress) }
        }
    }

    private suspend fun readAsset(view: FileView, cache: FileCache, fromChat: Boolean): FileView
    {
        val request = AssetRequest(host, folder, view.path, sessionId)
        val first = withContext(Dispatchers.IO) { request.part() }
        return receive(view.copy(path = first.path), first.assetKind(), first.mime, first.size, fromChat, first.progress) {
            cache.copy(request, first, progress = it)
        }
    }

    private suspend fun receive(
        view: FileView,
        kind: AssetKind?,
        mime: String,
        size: Long,
        fromChat: Boolean,
        initialProgress: Float? = null,
        download: suspend ((Float) -> Unit) -> Path,
    ): FileView
    {
        if (kind == null && size > 1024 * 1024) {
            return view.refused("This file is too long to show here", fromChat)
        }
        val file = if (fromChat && kind == AssetKind.Other) view.copy(request = askForFile(view.path)) else view
        if (kind == AssetKind.Other) {
            val gate = CompletableDeferred<Unit>()
            waiting = gate
            current.update { it.copy(file = file.copy(waiting = size)) }
            gate.await()
            waiting = null
        }
        current.update { it.copy(file = file.copy(progress = initialProgress)) }
        return withContext(Dispatchers.IO) {
            val copy = download { progress ->
                current.update { if (isActive) it.copy(file = file.copy(progress = progress)) else it }
            }
            if (kind == null) {
                file.copy(lines = lines(checkNotNull(readCacheFile(copy))))
            } else {
                file.copy(asset = FileAsset(copy.toString(), kind, mime, size))
            }
        }
    }

    fun fetch()
    {
        waiting?.complete(Unit)
    }

    /** The copy is here, but this phone can't draw or play [asset]. It can still be shared. */
    fun cantShow(asset: FileAsset, problem: String)
    {
        current.update { state ->
            val view = state.file?.takeIf { it.asset == asset } ?: return@update state
            state.copy(file = view.refused(problem, viewingFromChat))
        }
    }

    /** The web view may ask on any thread. Both the caller and the page can cancel a request. */
    suspend fun sibling(reference: String): FileAsset? = withContext(scope.coroutineContext.minusKey(Job)) {
        val page = reading ?: return@withContext null
        val view = current.value.file ?: return@withContext null
        val asset = view.asset ?: return@withContext null
        if (viewingAttachment || asset.kind != AssetKind.Html || cache == null) {
            return@withContext null
        }
        val path = siblingPath(view.path, reference) ?: return@withContext null
        resources.withPermit {
            val task = page.async(Dispatchers.IO) {
                try {
                    val request = AssetRequest(host, folder, path, sessionId)
                    val first = request.part()
                    if (first.size > MAX_FILE_BYTES) {
                        return@async null
                    }
                    val copy = cache.copy(request, first, keep = asset.path)
                    FileAsset(copy.toString(), first.assetKind() ?: AssetKind.Other, first.mime, first.size)
                } catch (_: Exception) {
                    null
                }
            }
            try {
                task.await()?.takeIf { reading === page }
            } catch (_: CancellationException) {
                currentCoroutineContext().ensureActive()
                null
            } finally {
                task.cancel()
            }
        }
    }

    fun closeFile()
    {
        reading?.cancel()
        reading = null
        waiting = null
        current.update { it.copy(file = null) }
    }

    /** To the folder around the one on screen. */
    fun up()
    {
        val from = current.value.folder
        if (from.isNotEmpty()) {
            show(from.substringBeforeLast('/', ""))
        }
    }

    fun close()
    {
        closeFile()
        job.cancel()
    }

    private fun show(path: String)
    {
        listing?.cancel()
        current.update { it.copy(folder = path, entries = seen[path], problem = null) }
        listing = scope.launch {
            try {
                val entries = host.files(folder, path)
                seen[path] = entries
                current.update { it.copy(entries = entries) }
            } catch (error: HostError) {
                current.update { it.copy(problem = inWords(error)) }
            }
        }
    }
}
