package com.clupai.monocode.model


sealed interface MdSpan
{
    data class Plain(val text: String) : MdSpan
    data class Bold(val text: String) : MdSpan
    data class Italic(val text: String) : MdSpan
    data class Code(val text: String) : MdSpan
    data class Link(val label: String, val url: String) : MdSpan
}

enum class MdAlign { Start, Center, End }

sealed interface MdBlock
{
    data class Paragraph(val spans: List<MdSpan>) : MdBlock
    data class Heading(val level: Int, val spans: List<MdSpan>) : MdBlock
    data class Code(val lang: String?, val text: String) : MdBlock
    data class Bullet(val depth: Int, val spans: List<MdSpan>) : MdBlock
    data class Numbered(val n: Int, val spans: List<MdSpan>) : MdBlock
    data class Task(val depth: Int, val spans: List<MdSpan>, val checked: Boolean, val pick: String) : MdBlock
    data class Quote(val spans: List<MdSpan>) : MdBlock
    data class Table(
        val aligns: List<MdAlign>,
        val header: List<List<MdSpan>>,
        val rows: List<List<List<MdSpan>>>,
    ) : MdBlock
}

/** Widths that fit [room] when they can: only columns wider than a common limit shrink, and none below [least]. */
fun tableColumns(natural: List<Double>, room: Double, least: Double, most: Double): List<Double>
{
    val widths = natural.map { minOf(it, most).coerceAtLeast(0.0) }
    if (widths.sum() <= room) {
        return widths
    }
    var remaining = room
    for ((i, width) in widths.sorted().withIndex()) {
        val share = remaining / (widths.size - i)
        if (width >= share) {
            val limit = maxOf(0.0, least, share)
            return widths.map { minOf(it, limit) }
        }
        remaining -= width
    }
    return widths
}

private val FENCE_OPEN = Regex("""^ {0,3}(`{3,}|~{3,})(.*)$""")
private val HEADING_LINE = Regex("""^ {0,3}(#{1,6})(?:\s+(.*))?$""")
private val TRAILING_HASHES = Regex("""\s+#+\s*$""")
private val QUOTE_LINE = Regex("""^ {0,3}>\s?(.*)$""")
private val INDENTED_CODE = Regex("""^(?: {4}| {0,3}\t)""")
private val TABLE_DELIMITER = Regex(""":?-+:?""")
private val TABLE_BREAK = Regex("""<br(?: ?/)?>""", RegexOption.IGNORE_CASE)
private val RULE_LINE = Regex("""^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$""")
// The phones draw every cell of a table at once.
private const val MOST_CELLS = 2_000
private val LIST_LINE = Regex("""^( *)(?:[-*+]|(\d+)\.) +(.*)$""")
private val TASK = Regex("""^\[([ xX])\]\s+(\S.*)$""")
private val SPACE = Regex("""\s+""")
private val RECOMMENDED = Regex("""\s+\(recommended\)""", RegexOption.IGNORE_CASE)
private val DECISIONS = Regex("""^decisions? for you\b\s*(?:\(([^)]*)\))?\s*[:.]?\s*""", RegexOption.IGNORE_CASE)

private fun pickText(label: String, question: String): String
{
    val choice = label.replaceFirst(RECOMMENDED, "").trim().ifEmpty { label }
    val asked = question.replace(DECISIONS) {
        val about = it.groupValues[1]
        if (about.isEmpty()) "" else "$about: "
    }.trimEnd { it.isWhitespace() || it == ':' || it == '.' }
    return when {
        asked.isEmpty() -> choice
        asked.endsWith('?') -> "$asked $choice"
        else -> "$asked: $choice"
    }
}

// Resolve labels after parsing. A parent can continue even after a nested list.
private class ListItem(val indent: Int, val index: Int, val parent: ListItem?, text: String)
{
    val source = StringBuilder(text)
    val spans by lazy { parseInline(source.toString()) }
    val label by lazy {
        spans.joinToString("") {
            when (it) {
                is MdSpan.Plain -> it.text
                is MdSpan.Bold -> it.text
                is MdSpan.Italic -> it.text
                is MdSpan.Code -> it.text
                is MdSpan.Link -> it.label
            }
        }.replace(SPACE, " ").trim()
    }
}

fun parseMarkdown(text: String): List<MdBlock>
{
    if (text.isEmpty()) {
        return emptyList()
    }
    val lines = text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
    val blocks = mutableListOf<MdBlock>()
    val parents = ArrayDeque<ListItem>()
    val tasks = mutableListOf<ListItem>()
    // Whether plain text on the next line still belongs to the item above it.
    var open = false
    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        if (line.isBlank()) {
            i++
            continue
        }

        val item = LIST_LINE.matchEntire(line)
        val fence = matchFenceOpen(line, parents.isNotEmpty())
        val heading = HEADING_LINE.matchEntire(line)
        val quote = QUOTE_LINE.matchEntire(line)
        val otherBlock = item != null || fence != null || heading != null || quote != null
        val table = if (otherBlock) null else matchTableStart(lines, i, parents.firstOrNull()?.indent)
        if (otherBlock || table != null || !open || lines[i - 1].isBlank()) {
            val indent = line.indexOfFirst { !it.isWhitespace() }
            while (parents.isNotEmpty() && parents.last().indent >= indent) {
                parents.removeLast()
            }
        }
        open = item != null
        if (item != null) {
            val (spaces, number, raw) = item.destructured
            val task = TASK.matchEntire(raw)
            val entry = ListItem(spaces.length, blocks.size, parents.lastOrNull(), task?.groupValues?.get(2) ?: raw)
            parents.addLast(entry)
            val depth = spaces.length / 2
            if (task != null) {
                tasks.add(entry)
                blocks.add(MdBlock.Task(depth, emptyList(), task.groupValues[1] != " ", ""))
            } else if (number.isEmpty()) {
                blocks.add(MdBlock.Bullet(depth, parseInline(raw)))
            } else {
                blocks.add(MdBlock.Numbered(number.toIntOrNull() ?: 1, parseInline(raw)))
            }
            i++
            continue
        }

        if (fence != null) {
            val (fenceChar, fenceLen, lang, indent) = fence
            i++
            val codeLines = mutableListOf<String>()
            while (i < lines.size && !isFenceClose(lines[i], fenceChar, fenceLen, indent)) {
                codeLines.add(lines[i].unindent(indent))
                i++
            }
            if (i < lines.size) {
                i++
            }
            blocks.add(MdBlock.Code(lang = lang, text = codeLines.joinToString("\n")))
            continue
        }

        if (heading != null) {
            val level = heading.groupValues[1].length
            val raw = heading.groupValues[2].replace(TRAILING_HASHES, "").trim()
            blocks.add(MdBlock.Heading(level = level, spans = parseInline(raw)))
            i++
            continue
        }

        if (quote != null) {
            val quoteLines = mutableListOf(quote.groupValues[1])
            i++
            while (i < lines.size) {
                val nextQuote = QUOTE_LINE.matchEntire(lines[i]) ?: break
                quoteLines.add(nextQuote.groupValues[1])
                i++
            }
            blocks.add(MdBlock.Quote(spans = parseInline(quoteLines.joinToString("\n"))))
            continue
        }

        if (table != null) {
            val columns = table.header.size
            // A row that stands further out than the item's own text is no longer in the list.
            val least = parents.lastOrNull()?.let { minOf(it.indent + 2, line.indexOfFirst { c -> !c.isWhitespace() }) } ?: 0
            val start = i
            i += 2
            while (i < lines.size && lines[i].isNotBlank() && !isBlockStart(lines[i], parents.isNotEmpty()) &&
                !isRule(lines[i], parents.isNotEmpty()) && lines[i].indexOfFirst { !it.isWhitespace() } >= least) {
                i++
            }
            if ((i - start).toLong() * columns > MOST_CELLS) {
                blocks.add(MdBlock.Code(lang = null, text = lines.subList(start, i).joinToString("\n")))
                continue
            }
            val rows = lines.subList((start + 2).coerceAtMost(i), i).map { row ->
                val cells = tableCells(row, columns).map(::parseCell)
                List(columns) { cells.getOrNull(it).orEmpty() }
            }
            blocks.add(MdBlock.Table(table.aligns, table.header.map(::parseCell), rows))
            continue
        }

        val paraLines = mutableListOf(line)
        i++
        while (i < lines.size) {
            val next = lines[i]
            if (next.isBlank() || isBlockStart(next, parents.isNotEmpty()) ||
                matchTableStart(lines, i, parents.firstOrNull()?.indent) != null) {
                break
            }
            paraLines.add(next)
            i++
        }
        val parent = parents.lastOrNull()
        if (parent != null) {
            open = true
            val task = blocks[parent.index] is MdBlock.Task
            // Text below code or a nested list keeps its place instead of joining the choice above.
            if (!task || parent.index == blocks.lastIndex) {
                for (part in paraLines) {
                    parent.source.append(' ').append(part.trim())
                }
                if (task) {
                    continue
                }
            }
        }
        blocks.add(MdBlock.Paragraph(spans = parseInline(paraLines.joinToString("\n"))))
    }
    for (item in tasks) {
        val task = blocks[item.index] as MdBlock.Task
        blocks[item.index] = task.copy(spans = item.spans, pick = pickText(item.label, item.parent?.label.orEmpty()))
    }
    return blocks
}

/** [indent] is how far a fence deep in a list stands in, and 0 for one that stands where any fence can. */
private data class FenceOpen(val char: Char, val length: Int, val lang: String?, val indent: Int)

private fun String.unindent(most: Int): String = drop(takeWhile { it == ' ' }.length.coerceAtMost(most))

private fun matchFenceOpen(line: String, inList: Boolean): FenceOpen?
{
    val spaces = line.takeWhile { it == ' ' }.length
    val indent = if (inList && spaces > 3) spaces else 0
    val match = FENCE_OPEN.matchEntire(line.drop(indent)) ?: return null
    val marker = match.groupValues[1]
    val info = match.groupValues[2]
    if (marker[0] == '`' && info.contains('`')) {
        return null
    }
    val lang = info.trim().takeIf { it.isNotEmpty() }
    return FenceOpen(char = marker[0], length = marker.length, lang = lang, indent = indent)
}

private fun isFenceClose(line: String, fenceChar: Char, fenceLen: Int, indent: Int): Boolean
{
    var idx = 0
    while (idx < line.length && idx < indent + 3 && line[idx] == ' ') {
        idx++
    }
    var count = 0
    while (idx < line.length && line[idx] == fenceChar) {
        count++
        idx++
    }
    if (count < fenceLen) {
        return false
    }
    while (idx < line.length) {
        if (!line[idx].isWhitespace()) {
            return false
        }
        idx++
    }
    return true
}

private data class TableStart(val header: List<String>, val aligns: List<MdAlign>)

private fun matchTableStart(lines: List<String>, i: Int, listIndent: Int?): TableStart?
{
    val line = lines[i]
    val delimiter = lines.getOrNull(i + 1) ?: return null
    // A lone "---" is a rule, and "Name" over "|---|" is a table of one column.
    if (delimiter.any { it !in "|:- \t" } || ('|' !in delimiter && ':' !in delimiter)) {
        return null
    }
    val unfinished = i + 1 == lines.lastIndex && '|' in line && delimiter.trimStart().startsWith('|')
    if (!unfinished && '-' !in delimiter) {
        return null
    }
    val inList = listIndent != null && line.indexOfFirst { !it.isWhitespace() } > listIndent
    if (!inList && (INDENTED_CODE.containsMatchIn(line) || INDENTED_CODE.containsMatchIn(delimiter))) {
        return null
    }
    val cells = tableCells(delimiter)
    if (!unfinished && cells.any { !TABLE_DELIMITER.matches(it) }) {
        return null
    }
    if (isRule(line, inList)) {
        return null
    }
    val header = tableCells(line)
    val count = if (unfinished) cells.count { it.isNotEmpty() } else cells.size
    if (header.isEmpty() || count > header.size || (!unfinished && count != header.size)) {
        return null
    }
    val aligns = List(header.size) { column ->
        val marker = cells.getOrNull(column).orEmpty()
        when {
            marker.length < 2 || !marker.endsWith(':') -> MdAlign.Start
            marker.startsWith(':') -> MdAlign.Center
            else -> MdAlign.End
        }
    }
    return TableStart(header, aligns)
}

private fun tableCells(line: String, limit: Int = Int.MAX_VALUE): List<String>
{
    val text = line.trim()
    val cells = mutableListOf<String>()
    var start = if (text.startsWith('|')) 1 else 0
    var i = start
    while (i < text.length) {
        if (text[i] == '\\' && i + 1 < text.length && text[i + 1] in "\\|") {
            i += 2
            continue
        }
        if (text[i] == '|') {
            cells.add(text.substring(start, i).trim())
            if (cells.size == limit) {
                return cells
            }
            start = i + 1
        }
        i++
    }
    if (start < text.length) {
        cells.add(text.substring(start).trim())
    }
    return cells
}

private fun parseCell(cell: String): List<MdSpan>
{
    val spans = parseInline(cell.replace("\\|", "|"))
    if ('<' !in cell) {
        return spans
    }
    return spans.map {
        when (it) {
            is MdSpan.Plain -> MdSpan.Plain(it.text.replace(TABLE_BREAK, "\n"))
            is MdSpan.Bold -> MdSpan.Bold(it.text.replace(TABLE_BREAK, "\n"))
            is MdSpan.Italic -> MdSpan.Italic(it.text.replace(TABLE_BREAK, "\n"))
            is MdSpan.Code, is MdSpan.Link -> it
        }
    }
}

private fun isRule(line: String, inList: Boolean): Boolean = RULE_LINE.matches(if (inList) line.trimStart() else line)

private fun isBlockStart(line: String, inList: Boolean): Boolean
{
    return matchFenceOpen(line, inList) != null ||
        HEADING_LINE.matches(line) ||
        QUOTE_LINE.matches(line) ||
        LIST_LINE.matches(line)
}

private val ADDRESS = Regex("""https?://[^\s<>"'`“”‘’]+""", RegexOption.IGNORE_CASE)

/** The web address that is written out at [start], without the sentence's own punctuation behind it. */
fun webAddress(text: String, start: Int = 0): String?
{
    if (!text.startsWith("http", start, ignoreCase = true) || text.getOrNull(start - 1)?.isLetterOrDigit() == true) {
        return null
    }
    val url = ADDRESS.matchAt(text, start)?.value ?: return null
    var round = url.count { it == ')' } - url.count { it == '(' }
    var square = url.count { it == ']' } - url.count { it == '[' }
    var curly = url.count { it == '}' } - url.count { it == '{' }
    return url.trimEnd {
        when (it) {
            ')' -> round-- > 0
            ']' -> square-- > 0
            '}' -> curly-- > 0
            else -> it in ".,:;!?*_"
        }
    }.takeUnless { it.endsWith("://") }
}

/** Emphasis around nothing but an address still opens it. */
private fun emphasis(text: String, span: MdSpan): MdSpan = if (webAddress(text) == text) MdSpan.Link(text, text) else span

fun parseInline(text: String): List<MdSpan> = inline(text, marks = true)

/** A prompt stays as it was typed, apart from what opens. */
fun promptSpans(text: String): List<MdSpan> = inline(text, marks = false)

private fun inline(text: String, marks: Boolean): List<MdSpan>
{
    if (text.isEmpty()) {
        return emptyList()
    }
    val spans = mutableListOf<MdSpan>()
    val plain = StringBuilder()
    var links: LinkMatcher? = null
    // A successful scan consumes the whole match. After a valid opener scans to
    // the end, no later opener of that kind can find a closer in that suffix.
    var boldLeft = marks
    var starsLeft = marks
    var underscoresLeft = marks

    fun flushPlain()
    {
        if (plain.isNotEmpty()) {
            spans.add(MdSpan.Plain(plain.toString()))
            plain.clear()
        }
    }

    var i = 0
    while (i < text.length) {
        val c = text[i]

        if (c == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                val code = text.substring(i + 1, end)
                if (marks || isSite(code) || fileInCode(code) != null) {
                    flushPlain()
                    spans.add(MdSpan.Code(code))
                } else {
                    plain.append(text, i, end + 1)
                }
                i = end + 1
                continue
            }
        }

        val image = c == '!' && text.getOrNull(i + 1) == '['
        if (c == '[' || image) {
            if (links == null) {
                links = LinkMatcher(text)
            }
            val link = links.matchLink(if (image) i + 1 else i, allowEmpty = image)
            if (link != null) {
                flushPlain()
                val label = link.label.ifEmpty {
                    val path = fileLink(link.url)?.path ?: link.url.substringBefore('?').substringBefore('#')
                    path.trimEnd('/').substringAfterLast('/').ifBlank { link.url }
                }
                spans.add(MdSpan.Link(label = label, url = link.url))
                i = link.endIndex
                continue
            }
        }

        // Underscores and stars in a web address are part of the address.
        if (c == 'h' || c == 'H') {
            val url = webAddress(text, i)
            if (url != null) {
                flushPlain()
                spans.add(MdSpan.Link(url, url))
                i += url.length
                continue
            }
        }

        if (boldLeft && c == '*' && i + 2 < text.length && text[i + 1] == '*' && !text[i + 2].isWhitespace()) {
            val end = findClosingBold(text, i + 2)
            if (end != -1) {
                flushPlain()
                val bold = text.substring(i + 2, end)
                spans.add(emphasis(bold, MdSpan.Bold(bold)))
                i = end + 2
                continue
            }
            boldLeft = false
        }

        if (((c == '*' && starsLeft) || (c == '_' && underscoresLeft)) && opensItalic(text, i, c)) {
            val end = findClosingItalic(text, i, c)
            if (end != -1) {
                flushPlain()
                val italic = text.substring(i + 1, end)
                spans.add(emphasis(italic, MdSpan.Italic(italic)))
                i = end + 1
                continue
            }
            if (c == '*') {
                starsLeft = false
            } else {
                underscoresLeft = false
            }
        }

        plain.append(c)
        i++
    }
    flushPlain()
    return spans
}

internal data class LinkMatch(val label: String, val url: String, val endIndex: Int)

internal class LinkMatcher(private val text: String)
{
    private val closing = IntArray(text.length)
    private val titles = mutableMapOf<Int, Int>()

    init {
        val opens = ArrayDeque<Int>()
        var literalEnd = -1
        for (i in text.indices) {
            if (i <= literalEnd) {
                continue
            }
            when (text[i]) {
                // In ](<...>) even unmatched parentheses belong to the name.
                '<' -> {
                    var before = i - 1
                    while (before >= 0 && text[before] in " \t") {
                        before--
                    }
                    if (before < 1 || text[before] != '(' || text[before - 1] != ']') {
                        continue
                    }
                    var end = i + 1
                    while (end < text.length && text[end] !in "<>\n") {
                        end++
                    }
                    if (text.getOrNull(end) == '>') {
                        literalEnd = end
                    }
                }
                '"', '\'' -> if (opens.isNotEmpty() && text.getOrNull(opens.last() - 1) == ']' &&
                    text[i - 1].isWhitespace()) {
                    var end = i + 1
                    while (end < text.length && text[end] != text[i] && text[end] != '\n') {
                        end += if (text[end] == '\\' && text.getOrNull(end + 1) != '\n') 2 else 1
                    }
                    var after = end + 1
                    while (after < text.length && text[after] in " \t") {
                        after++
                    }
                    if (text.getOrNull(end) == text[i] && text.getOrNull(after) == ')') {
                        titles[after] = i
                        literalEnd = end
                    }
                }
                '\n' -> opens.clear()
                '(' -> opens.addLast(i)
                ')' -> if (opens.isNotEmpty()) {
                    closing[opens.removeLast()] = i
                }
            }
        }
    }

    fun matchLink(start: Int, allowEmpty: Boolean = false): LinkMatch?
    {
        // Label scans never overlap because another '[' stops the scan.
        var closeBracket = -1
        for (idx in (start + 1) until text.length) {
            val ch = text[idx]
            if (ch == '\n' || ch == '[') {
                return null
            }
            if (ch == ']') {
                closeBracket = idx
                break
            }
        }
        if (closeBracket < 0 || (!allowEmpty && closeBracket == start + 1)) {
            return null
        }
        if (closeBracket + 1 >= text.length || text[closeBracket + 1] != '(') {
            return null
        }
        val closeParen = closing[closeBracket + 1]
        if (closeParen <= closeBracket + 2) {
            return null
        }
        val label = text.substring(start + 1, closeBracket)
        val destination = text.substring(closeBracket + 2, titles[closeParen] ?: closeParen).trim()
        val url = destination.removeSurrounding("<", ">").trim()
        if (url.isEmpty()) {
            return null
        }
        return LinkMatch(label = label, url = url, endIndex = closeParen + 1)
    }
}

private fun findClosingBold(text: String, contentStart: Int): Int
{
    var idx = contentStart + 1
    while (idx + 1 < text.length) {
        if (text[idx] == '*' && text[idx + 1] == '*' && !text[idx - 1].isWhitespace()) {
            return idx
        }
        idx++
    }
    return -1
}

private fun opensItalic(text: String, start: Int, marker: Char): Boolean
{
    return start + 1 < text.length && text[start + 1] != marker && !text[start + 1].isWhitespace() &&
        !(marker == '_' && start > 0 && text[start - 1].isLetterOrDigit())
}

private fun findClosingItalic(text: String, start: Int, marker: Char): Int
{
    var idx = start + 2
    while (idx < text.length) {
        if (text[idx] == marker) {
            val doubled = idx + 1 < text.length && text[idx + 1] == marker
            val precededBySpace = text[idx - 1].isWhitespace()
            val intraWordUnderscore = marker == '_' && idx + 1 < text.length && text[idx + 1].isLetterOrDigit()
            if (!doubled && !precededBySpace && !intraWordUnderscore) {
                return idx
            }
            if (doubled) {
                idx += 2
                continue
            }
        }
        idx++
    }
    return -1
}
