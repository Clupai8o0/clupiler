package com.clupai.monocode.core

import kotlin.io.encoding.Base64
import kotlin.uuid.Uuid
import kotlinx.atomicfu.locks.SynchronizedObject
import kotlinx.atomicfu.locks.synchronized
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.yield
import kotlinx.io.buffered
import kotlinx.io.files.Path
import kotlinx.io.files.SystemFileSystem
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.put

private const val MAX_ASSET_BYTES = 100L * 1024 * 1024

internal class FileTooBig : Exception()

@Serializable
internal class AssetPart(
    val path: String,
    val name: String,
    val kind: String,
    val mime: String,
    val size: Long,
    val stamp: String,
    val offset: Long,
    private val data: String,
)
{
    val bytes by lazy { Base64.decode(data) }
    val progress: Float get() = if (size == 0L) 1f else offset.toFloat() / size

    fun checkPart(previous: AssetPart?, limit: Int)
    {
        val start = previous?.offset ?: 0L
        if (size > MAX_ASSET_BYTES) {
            throw FileTooBig()
        }
        check(size >= 0 && offset in start..size && (size == 0L || offset > start))
        check(offset - start <= limit && data.length <= ((limit + 2) / 3) * 4)
        check(bytes.size.toLong() == offset - start)
        if (previous == null) {
            check(path.isNotEmpty() && stamp.isNotBlank() && mime.isNotBlank())
            check(kind in setOf("text", "image", "pdf", "html", "video", "audio", "other"))
        } else {
            check(path == previous.path && name == previous.name && kind == previous.kind &&
                mime == previous.mime && size == previous.size && stamp == previous.stamp)
        }
    }
}

/** Keep asking for the original path even if the machine returns a shorter one. */
internal class AssetRequest(
    private val host: HostClient,
    private val folder: WorkFolder,
    private val path: String,
    private val sessionId: String?,
)
{
    suspend fun part(previous: AssetPart? = null): AssetPart
    {
        val part = host.ask("files.asset", AssetPart.serializer(), folder) {
            put("path", path)
            if (sessionId != null) {
                put("sessionId", sessionId)
            }
            put("offset", previous?.offset ?: 0L)
            put("limit", host.partBytes)
            if (previous != null) {
                put("stamp", previous.stamp)
            }
        }
        part.checkPart(previous, host.partBytes)
        return part
    }

    suspend fun download(first: AssetPart, temp: Path, progress: (Float) -> Unit)
    {
        SystemFileSystem.sink(temp).buffered().use { sink ->
            var current = first
            while (true) {
                currentCoroutineContext().ensureActive()
                sink.write(current.bytes)
                if (current.offset == current.size) {
                    break
                }
                yield()
                current = part(current)
                progress(current.progress)
            }
        }
        currentCoroutineContext().ensureActive()
        check(SystemFileSystem.metadataOrNull(temp)?.size == first.size)
    }
}

private fun safeName(name: String): String
{
    val clean = name.map { if (it in "/\\:" || it.isISOControl()) '_' else it }
        .joinToString("").trim().trimStart('.').ifEmpty { "file" }
    // At most 240 UTF-8 bytes, preserving the suffix even for a long title.
    if (clean.length <= 80) {
        return clean
    }
    val suffix = clean.substringAfterLast('.', "").takeIf { it.length in 1..24 }?.let { ".$it" }.orEmpty()
    val stem = clean.take(80 - suffix.length)
    return stem.dropLastWhile { it.isHighSurrogate() } + suffix
}

/** One per FilesModel. Page resources may be requested together, including the same one twice. */
internal class FileCache(
    machine: Path,
    private val ready: Job? = null,
    private val maxBytes: Long = 200L * 1024 * 1024,
)
{
    private val directory = Path(machine, "files", Uuid.random().toString())
    private val lock = SynchronizedObject()
    // Sent files are immutable within this chat. Only project files have stamps.
    private data class Key(val id: String, val stamp: String? = null)
    private val copies = linkedMapOf<Key, Copy>()
    private class Copy(val path: Path, val size: Long)
    {
        val writer = Mutex()
        var readers = 0
    }

    suspend fun copy(
        request: AssetRequest,
        first: AssetPart,
        keep: String? = null,
        progress: (Float) -> Unit = {},
    ): Path = copy(Key(first.path, first.stamp), first.name, first.size, keep) {
        request.download(first, it, progress)
    }

    suspend fun copy(file: RemoteAttachment, download: suspend (Path) -> Unit): Path =
        copy(Key(file.id), file.name, file.size, null, download)

    private suspend fun copy(key: Key, name: String, size: Long, keep: String?, download: suspend (Path) -> Unit): Path
    {
        ready?.join()
        val caller = currentCoroutineContext()
        // Reserve space before writing. Only readers of this copy wait on its network transfer.
        val copy = synchronized(lock) {
            caller.ensureActive()
            val item = copies[key] ?: run {
                makeRoom(size, keep)
                SystemFileSystem.createDirectories(directory)
                check(excludeDraftsFromBackup(directory))
                Copy(Path(directory, Uuid.random().toString(), safeName(name)), size)
            }
            check(item.size == size)
            copies.remove(key)
            copies[key] = item
            item.readers++
            item
        }
        try {
            return copy.writer.withLock {
                if (SystemFileSystem.metadataOrNull(copy.path)?.size != size) {
                    writeAtomically(checkNotNull(copy.path.parent), copy.path.name) {
                        download(it)
                    }
                }
                copy.path
            }
        } finally {
            synchronized(lock) {
                copy.readers--
                if (copy.readers == 0 && !SystemFileSystem.exists(copy.path)) {
                    copies.remove(key)
                    remove(checkNotNull(copy.path.parent))
                }
            }
        }
    }

    private fun makeRoom(incoming: Long, keep: String?)
    {
        var total = incoming + copies.values.sumOf { it.size }
        val iterator = copies.values.iterator()
        while (total > maxBytes && iterator.hasNext()) {
            val old = iterator.next()
            if (old.readers == 0 && old.path.toString() != keep) {
                SystemFileSystem.delete(old.path, mustExist = false)
                check(!SystemFileSystem.exists(old.path))
                remove(checkNotNull(old.path.parent))
                total -= old.size
                iterator.remove()
            }
        }
        check(total <= maxBytes)
    }

    fun close() = remove(directory)

    private fun remove(folder: Path)
    {
        runCatching {
            deleteContents(folder)
            SystemFileSystem.delete(folder, mustExist = false)
        }
    }
}
