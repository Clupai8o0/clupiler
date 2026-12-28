package com.clupai.monocode.core

import kotlin.io.encoding.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import kotlinx.io.buffered
import kotlinx.io.files.Path
import kotlinx.io.files.SystemFileSystem
import kotlinx.io.readByteArray
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

const val MAX_FILE_BYTES = 20 * 1024 * 1024
const val MAX_FILES = 20

/** Deliberately no path, preview URL or inline data. */
@Serializable
data class RemoteAttachment(val id: String, val name: String, val mimeType: String, val kind: String, val size: Long)

@Serializable
internal data class AttachmentPart(val offset: Long, val size: Long? = null, val data: String? = null)

internal val HostClient.partBytes: Int get() = if (pairing.relay == null) 512 * 1024 else 128 * 1024

internal suspend fun HostClient.upload(
    directory: Path,
    files: List<RemoteAttachment>,
    progress: suspend (Long, Long) -> Unit,
) = withContext(Dispatchers.IO) {
    require(files.size in 1..MAX_FILES && files.all { it.size in 0..MAX_FILE_BYTES.toLong() })
    val total = files.sumOf { it.size }
    var done = 0L
    for (file in files) {
        val path = Path(directory, file.id)
        if (SystemFileSystem.metadataOrNull(path)?.size != file.size) {
            throw HostError.Remote("Can't find ${file.name}. Remove it and choose it again.")
        }
        suspend fun part(offset: Long, bytes: ByteArray, probe: Boolean = false): Long
        {
            return attachmentPart("attachments.upload", buildJsonObject {
                put("id", file.id)
                put("offset", offset)
                put("size", file.size)
                put("data", Base64.encode(bytes))
                if (probe) {
                    put("probe", true)
                }
            }).offset
        }
        // A lost response can mean the whole file is there already. The
        // engine's answer, including zero after expiry, is authoritative.
        var offset = part(0, byteArrayOf(), probe = true)
        check(offset in 0..file.size)
        progress(done + offset, total)
        if (offset < file.size) {
            SystemFileSystem.source(path).buffered().use { source ->
                source.skip(offset)
                while (offset < file.size) {
                    currentCoroutineContext().ensureActive()
                    val length = minOf(partBytes.toLong(), file.size - offset).toInt()
                    val next = part(offset, source.readByteArray(length))
                    check(next == offset + length)
                    offset = next
                    progress(done + offset, total)
                    yield()
                }
            }
        }
        done += file.size
    }
}

internal suspend fun HostClient.download(session: String, file: RemoteAttachment, path: Path)
{
    require(file.kind == "image" && file.size in 1..MAX_FILE_BYTES.toLong())
    SystemFileSystem.sink(path).buffered().use { sink ->
        var offset = 0L
        while (offset < file.size) {
            val part = attachmentPart("attachments.read", buildJsonObject {
                put("sessionId", session)
                put("id", file.id)
                put("offset", offset)
                put("limit", partBytes)
            })
            val data = checkNotNull(part.data)
            check(part.size == file.size && part.offset in (offset + 1)..file.size &&
                part.offset - offset <= partBytes && data.length <= ((partBytes + 2) / 3) * 4)
            val bytes = Base64.decode(data)
            check(bytes.size.toLong() == part.offset - offset)
            sink.write(bytes)
            offset = part.offset
            yield()
        }
    }
}
