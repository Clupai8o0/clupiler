package com.clupai.monocode.model

data class FileLink(val path: String, val line: Int? = null)

private val lineAnchor = Regex("""L\d+(?:-L\d+)?""")
private val location = Regex("""(?::(\d+)(?::\d+)?|#L(\d+)(?:-L\d+)?)$""")
private val scheme = Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*:""")
private val drive = Regex("""^[a-zA-Z]:[/\\]""")
private val extension = Regex("""\.(?:[a-z][a-z0-9+]{0,11}|3g[p2])$""", RegexOption.IGNORE_CASE)
private val extensionless = setOf("dockerfile", "makefile", "gemfile", "license")

/** Only relative resources of the page on screen. The machine still checks access to the result. */
internal fun siblingPath(page: String, reference: String): String?
{
    val path = decoded(reference.substringBefore('#').substringBefore('?').trim()) ?: return null
    if (path.isBlank() || path.startsWith('/') || path == "~" || path.startsWith("~/") || "//" in path ||
        '\\' in path || '\u0000' in path || scheme.containsMatchIn(path)) {
        return null
    }
    val source = if (drive.containsMatchIn(page)) page.replace('\\', '/') else page
    val root = when {
        source.startsWith('/') -> "/"
        drive.containsMatchIn(source) -> source.take(3)
        else -> ""
    }
    val folder = source.removePrefix(root).substringBeforeLast('/', "")
    val parts = mutableListOf<String>()
    for (part in "$folder/$path".split('/')) {
        when (part) {
            "", "." -> continue
            ".." -> if (parts.isNotEmpty() && parts.last() != "..") {
                parts.removeLast()
            } else if (root.isEmpty()) {
                parts += part
            }
            else -> parts += part
        }
    }
    val result = parts.joinToString("/")
    if (result.isEmpty() || result == "~" || result.startsWith("~/") || scheme.containsMatchIn(result)) {
        return null
    }
    return root + result
}

/** A literal percent is legal in a file name. Decode a URL once, and leave '+' alone. */
private fun decoded(value: String): String?
{
    if ('%' !in value) {
        return value
    }
    val bytes = value.encodeToByteArray()
    var size = 0
    var i = 0
    while (i < bytes.size) {
        val byte = bytes[i++]
        if (byte == '%'.code.toByte()) {
            if (i + 2 > bytes.size) {
                return null
            }
            val high = bytes[i++].toInt().toChar().digitToIntOrNull(16) ?: return null
            val low = bytes[i++].toInt().toChar().digitToIntOrNull(16) ?: return null
            bytes[size++] = (high * 16 + low).toByte()
        } else {
            bytes[size++] = byte
        }
    }
    return runCatching { bytes.decodeToString(0, size, throwOnInvalidSequence = true) }.getOrNull()
}

/** The file a Markdown link or image points at, or null for a web link or anything else. */
fun fileLink(url: String): FileLink?
{
    val value = url.trim()
    // Remove the heading and source position first, so %23 remains part of the name.
    val anchor = value.substringAfter('#', "")
    var path = value.substringBefore('#').substringBefore('?')
    if (lineAnchor.matches(anchor)) {
        path += "#$anchor"
    }
    val at = location.find(path)
    val line = (at?.groups?.get(1) ?: at?.groups?.get(2))?.value?.toIntOrNull()?.takeIf { it > 0 }
    if (at != null) {
        path = path.take(at.range.first)
    }
    if (path.startsWith("file://", ignoreCase = true)) {
        path = path.drop(7)
        if (path.startsWith("localhost/", ignoreCase = true)) {
            path = path.drop(9)
        }
        if (!path.startsWith('/') && !drive.containsMatchIn(path)) {
            return null
        }
    }
    path = decoded(path) ?: path
    if (path.isBlank() || "://" in path || '\u0000' in path ||
        (path.length >= 2 && path[0] in "/\\" && path[1] in "/\\")) {
        return null
    }
    if (path.startsWith('/') && drive.containsMatchIn(path.drop(1))) {
        path = path.drop(1)
    }
    if (drive.containsMatchIn(path)) {
        path = path.replace('\\', '/')
    } else if (scheme.containsMatchIn(path)) {
        return null
    }
    if ('/' !in path && !extension.containsMatchIn(path) && path.lowercase() !in extensionless) {
        return null
    }
    return FileLink(path, line)
}

private val textExtensions = setOf(
    "c", "cpp", "cc", "h", "hpp", "cs", "go", "rs", "py", "rb", "php", "java", "kt", "kts", "swift", "m",
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte", "css", "scss", "dart", "lua",
    "sh", "bash", "zsh", "sql", "gradle", "xml", "yaml", "yml", "json", "jsonl", "toml", "ini", "env",
    "md", "mdx", "txt", "log", "csv", "tsv", "rtf", "markdown", "conf", "jsonc", "diff", "patch",
)

private val familiar = textExtensions + setOf("doc", "docx", "xls", "xlsx", "pptx", "zip")

internal fun textFile(name: String) = name.substringAfterLast('.', "").lowercase() in textExtensions ||
    name.lowercase() in extensionless

/** Code spans also contain expressions, commands, versions and domain names. */
fun fileInCode(text: String): FileLink?
{
    if (text.any { it.isWhitespace() || it == '?' }) {
        return null
    }
    val link = fileLink(text) ?: return null
    val path = link.path
    if (path.startsWith('-') || path.endsWith('/') ||
        path.any { it.isWhitespace() || it in "*?[]{}()<>|=\"'" }) {
        return null
    }
    return when {
        path.startsWith('/') || path.startsWith("~/") || drive.containsMatchIn(path) -> link
        '/' in path -> link.takeIf { extension.containsMatchIn(path.substringAfterLast('/')) }
        mediaKind(path) != null || path.substringAfterLast('.').lowercase() in familiar -> link
        else -> null
    }
}
