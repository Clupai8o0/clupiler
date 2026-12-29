package com.clupai.monocode.model

import com.clupai.monocode.core.Block
import com.clupai.monocode.core.RemoteAttachment

enum class ItemKind
{
    Picture, Page, Pdf, Video, Audio, File, Web, Local
}

/** Exactly one of [attachment], [file] and [url] says how to open it. */
data class ChatItem(
    val id: String,
    val name: String,
    val detail: String,
    val kind: ItemKind,
    val attachment: RemoteAttachment? = null,
    val file: FileLink? = null,
    val url: String? = null,
)

data class ChatItems(
    val pictures: List<ChatItem>,
    val previews: List<ChatItem>,
    val links: List<ChatItem>,
    val files: List<ChatItem>,
)
{
    val isEmpty: Boolean get() = pictures.isEmpty() && previews.isEmpty() && links.isEmpty() && files.isEmpty()
}

internal fun mediaKind(path: String): ItemKind? = when (path.substringAfterLast('.', "").lowercase()) {
    "html", "htm", "svg" -> ItemKind.Page
    "pdf" -> ItemKind.Pdf
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "heic", "heif", "avif" -> ItemKind.Picture
    "mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv", "mpg", "mpeg", "3gp", "3g2" -> ItemKind.Video
    "mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "aif", "aiff" -> ItemKind.Audio
    else -> null
}

internal val RemoteAttachment.mime: String get() = mimeType.substringBefore(';').trim().lowercase()

internal fun RemoteAttachment.itemKind(): ItemKind
{
    mediaKind(name)?.let { return it }
    val type = mime
    return when {
        type == "text/html" || type == "image/svg+xml" -> ItemKind.Page
        type == "application/pdf" -> ItemKind.Pdf
        type.startsWith("image/") -> ItemKind.Picture
        type.startsWith("video/") -> ItemKind.Video
        type.startsWith("audio/") -> ItemKind.Audio
        kind == "image" -> ItemKind.Picture
        else -> ItemKind.File
    }
}

enum class MessageFileKind
{
    Picture, File, Folder
}

/** How a file looks beside its message. A drawing needs the file viewer, and a folder can't open. */
val RemoteAttachment.messageKind: MessageFileKind
    get() = when {
        mime == "inode/directory" -> MessageFileKind.Folder
        kind == "image" && itemKind() == ItemKind.Picture -> MessageFileKind.Picture
        else -> MessageFileKind.File
    }

private val site = Regex("""https?://(?:[^\s/?#@]*@)?(\[[a-f0-9:.]+\]|[^\s/@:?#\[\]\\]+)(?::(\d+))?([/?#]\S*)?""",
    RegexOption.IGNORE_CASE)

private fun webHost(url: String) = site.matchEntire(url)?.groupValues?.get(1)

fun isSite(text: String): Boolean = webHost(text) != null

/** A site that only the computer itself can open. */
fun localSite(url: String): Boolean = webHost(address(url))?.let(::isLocal) ?: false

internal fun liveAddress(url: String): Pair<Int, String>?
{
    val text = address(url)
    if (!text.startsWith("http://", true)) {
        return null
    }
    val (host, number, path) = site.matchEntire(text)?.destructured ?: return null
    val port = number.toIntOrNull() ?: return null
    if (port !in 1024..65535 || !isLocal(host) || !text.startsWith("http://$host:", true)) {
        return null
    }
    // A server can tell its sites apart by this name.
    val name = host.lowercase().takeIf { it.endsWith(".localhost") } ?: "localhost"
    return port to "http://$name:$port$path"
}

fun livePort(url: String): Int? = liveAddress(url)?.first

/** Markdown can write an address with its spaces, inside <>. */
private fun address(url: String) = url.trim().replace(" ", "%20")

private fun isLocal(host: String): Boolean
{
    if (host.equals("localhost", true) || host.endsWith(".localhost", true) || host == "0.0.0.0" || host == "[::1]") {
        return true
    }
    if (!host.startsWith("127.")) {
        return false
    }
    val parts = host.split('.')
    return parts.size == 4 && parts.all { it.length in 1..3 && it.all(Char::isDigit) && it.toIntOrNull() in 0..255 }
}

/** Newest first. [files] means this phone may open the project's files. What was sent in the chat opens without
 * that. Safe on any thread. */
fun chatItems(blocks: List<Block>, files: Boolean): ChatItems
{
    val pictures = mutableListOf<ChatItem>()
    val previews = mutableListOf<ChatItem>()
    val links = mutableListOf<ChatItem>()
    val other = mutableListOf<ChatItem>()
    val seen = mutableSetOf<String>()
    val sites = mutableMapOf<String, Int>()

    fun add(item: ChatItem)
    {
        if (!seen.add(item.id)) {
            return
        }
        when {
            item.url != null -> links.add(item)
            item.kind == ItemKind.Picture && item.attachment != null -> pictures.add(item)
            !files && item.file != null -> return
            item.kind == ItemKind.File -> other.add(item)
            else -> previews.add(item)
        }
    }

    fun path(link: FileLink, code: Boolean = false)
    {
        val kind = mediaKind(link.path) ?: ItemKind.File
        if (code && kind == ItemKind.File) {
            return
        }
        val name = link.path.substringAfterLast('/')
        val folder = link.path.substringBeforeLast('/', "")
        add(ChatItem("path:${link.path}", name, folder.takeUnless { it == name }.orEmpty(), kind, file = link))
    }

    fun web(link: String, label: String = "")
    {
        val url = address(link)
        val host = webHost(url) ?: return
        val key = if ('?' in url || '#' in url) url else url.trimEnd('/')
        val bare = key.substringAfter("://")
        val name = label.takeUnless { it.isBlank() || it == link } ?: bare
        val detail = if (name.equals(host, true)) "" else host
        val item = ChatItem("url:$key", name, detail, if (isLocal(host)) ItemKind.Local else ItemKind.Web, url = url)
        val known = sites.getOrPut(item.id) { links.size }
        if (known == links.size) {
            add(item)
        } else if (name != bare && links[known].name == bare) {
            // A name says more than the address, even when that was written later.
            links[known] = item
        }
    }

    /** Code with an address inside is often a command. Only the address alone opens. */
    fun codeSite(text: String)
    {
        if (isSite(text)) {
            web(text)
        }
    }

    fun spans(parts: List<MdSpan>, depth: Int = 0)
    {
        fun emphasis(text: String)
        {
            if (depth < 3 && ('[' in text || '`' in text || "://" in text)) {
                spans(parseInline(text), depth + 1)
            }
        }

        for (span in parts) {
            when (span) {
                is MdSpan.Link -> fileLink(span.url)?.let { path(it) } ?: web(span.url, span.label)
                is MdSpan.Code -> fileInCode(span.text)?.let { path(it, code = true) } ?: codeSite(span.text)
                is MdSpan.Plain -> Unit
                is MdSpan.Bold -> emphasis(span.text)
                is MdSpan.Italic -> emphasis(span.text)
            }
        }
    }

    for (block in blocks.asReversed()) {
        if (block.internal || block.draft || block.streaming) {
            continue
        }
        for (file in block.files) {
            if (file.mime != "inode/directory") {
                add(ChatItem("attachment:${file.id}", file.name, "", file.itemKind(), attachment = file))
            }
        }
        if (block.role == "user") {
            for (span in promptSpans(block.text)) {
                when (span) {
                    is MdSpan.Link -> web(span.url, span.label)
                    is MdSpan.Code -> codeSite(span.text)
                    else -> Unit
                }
            }
        }
        if (block.role != "assistant") {
            continue
        }
        for (part in parseMarkdown(block.text)) {
            when (part) {
                is MdBlock.Paragraph -> spans(part.spans)
                is MdBlock.Heading -> spans(part.spans)
                is MdBlock.Bullet -> spans(part.spans)
                is MdBlock.Numbered -> spans(part.spans)
                is MdBlock.Task -> spans(part.spans)
                is MdBlock.Quote -> spans(part.spans)
                is MdBlock.Table -> {
                    part.header.forEach(::spans)
                    part.rows.forEach { it.forEach(::spans) }
                }
                is MdBlock.Code -> Unit
            }
        }
    }
    return ChatItems(pictures, previews, links, other)
}
