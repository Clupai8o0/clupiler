package com.clupai.monocode.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CollectionInfo
import androidx.compose.ui.semantics.CollectionItemInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collectionInfo
import androidx.compose.ui.semantics.collectionItemInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.clupai.monocode.R
import com.clupai.monocode.model.DraftPicks
import com.clupai.monocode.model.FileLink
import com.clupai.monocode.model.MdAlign
import com.clupai.monocode.model.MdBlock
import com.clupai.monocode.model.MdSpan
import com.clupai.monocode.model.fileInCode
import com.clupai.monocode.model.fileLink
import com.clupai.monocode.model.isSite
import com.clupai.monocode.model.pickKey
import com.clupai.monocode.model.tableColumns
import com.clupai.monocode.ui.Type.medium

internal val LocalOpenFile = compositionLocalOf<((FileLink) -> Unit)?> { null }

@Composable
fun MarkdownText(
    blocks: List<MdBlock>,
    modifier: Modifier = Modifier,
    streaming: Boolean = false,
    blockId: String = "",
    picks: DraftPicks? = null,
    onPick: ((String, String, Boolean) -> Unit)? = null,
)
{
    val bodyStyle = Type.Body.copy(color = Mono.Text)

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        blocks.forEachIndexed { index, block ->
            val showInlineCursor = streaming && index == blocks.lastIndex && block !is MdBlock.Code
            when (block) {
                is MdBlock.Paragraph -> {
                    Text(
                        text = spanText(block.spans, showInlineCursor),
                        style = bodyStyle,
                    )
                }

                is MdBlock.Heading -> {
                    val style = when (block.level) {
                        1 -> Type.Title2
                        2 -> Type.Title3
                        else -> Type.Headline
                    }
                    Text(
                        text = spanText(block.spans, showInlineCursor),
                        style = style.copy(color = Mono.Text, fontWeight = FontWeight.SemiBold),
                        modifier = Modifier.padding(top = if (index == 0) 0.dp else 4.dp).semantics { heading() },
                    )
                }

                is MdBlock.Code -> {
                    CodeBlockView(lang = block.lang, code = block.text)
                }

                is MdBlock.Table -> TableView(block, showInlineCursor)

                is MdBlock.Bullet -> {
                    val indent = (block.depth * 14).dp
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = indent),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "•",
                            style = bodyStyle.copy(color = Mono.TextMuted),
                        )
                        Text(
                            text = spanText(block.spans, showInlineCursor),
                            style = bodyStyle,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                is MdBlock.Task -> TaskRow(
                    block, pickKey(blockId, index, block.pick), picks, showInlineCursor,
                    if (streaming) null else onPick,
                )

                is MdBlock.Numbered -> {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "${block.n}.",
                            style = bodyStyle.copy(color = Mono.TextMuted),
                        )
                        Text(
                            text = spanText(block.spans, showInlineCursor),
                            style = bodyStyle,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                is MdBlock.Quote -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .drawBehind {
                                val strokeWidth = 2.dp.toPx()
                                drawLine(
                                    color = Mono.TextFaint,
                                    start = Offset(strokeWidth / 2f, 2.dp.toPx()),
                                    end = Offset(strokeWidth / 2f, size.height - 2.dp.toPx()),
                                    strokeWidth = strokeWidth,
                                )
                            }
                            .padding(start = 12.dp),
                    ) {
                        Text(
                            text = spanText(block.spans, showInlineCursor, Mono.TextMuted),
                            style = bodyStyle.copy(color = Mono.TextMuted),
                        )
                    }
                }
            }
        }

        if (streaming && (blocks.isEmpty() || blocks.last() is MdBlock.Code)) {
            Text(
                text = "▍",
                style = bodyStyle.copy(color = Mono.TextFaint),
            )
        }
    }
}

@Composable
private fun TaskRow(
    task: MdBlock.Task,
    key: String,
    picks: DraftPicks?,
    cursor: Boolean,
    onPick: ((String, String, Boolean) -> Unit)?,
)
{
    val haptics = LocalHapticFeedback.current
    val on = picks?.ticked?.collectAsState()?.value?.get(key) ?: task.checked
    val shape = RoundedCornerShape(5.dp)
    val label = spanText(task.spans, cursor)
    val linked = label.hasLinkAnnotations(0, label.length)
    Row(
        Modifier.fillMaxWidth().testTag("task-box")
            .tap(enabled = onPick != null, role = Role.Checkbox) {
                if (onPick != null) {
                    // Read now: a second quick tap can come before the first one is drawn.
                    onPick(key, task.pick, !(picks?.ticked?.value?.get(key) ?: task.checked))
                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                }
            }
            .semantics(mergeDescendants = true) {
                toggleableState = ToggleableState(on)
                if (linked) {
                    contentDescription = label.text
                }
            }
            .heightIn(min = 48.dp).padding(start = (task.depth * 14).dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(20.dp).background(if (on) Mono.Accent else Color.Transparent, shape)
                .border(1.5.dp, if (on) Mono.Accent else Mono.TextMuted, shape),
            contentAlignment = Alignment.Center,
        ) {
            if (on) {
                MonoIcon(R.drawable.ic_check, 14.dp, tint = Mono.OnPrimary)
            }
        }
        Text(
            text = label,
            style = Type.Body.copy(color = Mono.Text),
            // Keep the link's TalkBack action separate from the checkbox.
            modifier = Modifier.weight(1f).then(if (linked) Modifier.semantics(mergeDescendants = true) {} else Modifier),
        )
    }
}

@Composable
private fun CodeBlockView(lang: String?, code: String)
{
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(Mono.RowShape)
            .background(Mono.Surface)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!lang.isNullOrBlank()) {
            Text(
                text = lang,
                color = Mono.TextFaint,
                fontSize = 11.sp,
                lineHeight = 14.sp,
                fontFamily = FontFamily.Monospace,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
        ) {
            Text(
                text = code,
                color = Mono.Text,
                fontSize = 13.sp,
                lineHeight = 19.sp,
                fontFamily = FontFamily.Monospace,
                softWrap = false,
            )
        }
    }
}

private val tableGap = 16.dp
private val tableRowGap = 14.dp
private val tableLeast = 140.dp
private val tableScrolled = 220.dp
private val tableMost = 320.dp

@Composable
private fun TableView(table: MdBlock.Table, cursor: Boolean)
{
    val columns = table.header.size
    val cells = remember(table) { table.header + table.rows.flatten() }
    // The row being written has its later cells still empty.
    val last = if (cursor) cells.indexOfLast { it.isNotEmpty() } else -1
    Layout(
        content = {
            cells.forEachIndexed { index, spans ->
                val head = index < columns
                val column = index % columns
                Text(
                    text = spanText(spans, index == last, if (head) Mono.TextMuted else Mono.Text),
                    style = if (head) Type.Subheadline.medium else Type.Subheadline,
                    textAlign = when (table.aligns[column]) {
                        MdAlign.Start -> TextAlign.Start
                        MdAlign.Center -> TextAlign.Center
                        MdAlign.End -> TextAlign.End
                    },
                    modifier = Modifier.semantics {
                        collectionItemInfo = CollectionItemInfo(index / columns, 1, column, 1)
                        if (head) {
                            heading()
                        }
                    },
                )
            }
        },
        modifier = Modifier.fillMaxWidth().clip(Mono.RowShape).background(Mono.Surface).testTag("table")
            .semantics { collectionInfo = CollectionInfo(cells.size / columns, columns) }
            .horizontalScroll(rememberScrollState()).padding(12.dp),
    ) { measurables, constraints ->
        val natural = DoubleArray(columns)
        measurables.forEachIndexed { index, cell ->
            val width = cell.maxIntrinsicWidth(Constraints.Infinity).toDouble()
            natural[index % columns] = maxOf(natural[index % columns], width)
        }
        // A sideways scroller lets its content grow without end, but still asks for its own width.
        val gap = tableGap.roundToPx()
        val room = (constraints.minWidth - gap * (columns - 1)).coerceAtLeast(0)
        val most = tableMost.toPx().toDouble()
        val fitted = tableColumns(natural.asList(), room.toDouble(), tableLeast.toPx().toDouble(), most)
        val widths = if (fitted.sum() <= room + 0.5) {
            fitted
        } else {
            tableColumns(natural.asList(), 0.0, tableScrolled.toPx().toDouble(), most)
        }.map { it.toInt() }
        val placed = measurables.mapIndexed { index, cell ->
            cell.measure(Constraints.fixedWidth(widths[index % columns]))
        }
        val heights = placed.chunked(columns) { row -> row.maxOf { it.height } }
        val rowGap = tableRowGap.roundToPx()
        layout(
            maxOf(constraints.minWidth, widths.sum() + gap * (columns - 1)),
            heights.sum() + rowGap * (heights.size - 1),
        ) {
            var y = 0
            heights.forEachIndexed { row, height ->
                var x = 0
                for (column in 0 until columns) {
                    placed[row * columns + column].placeRelative(x, y)
                    x += widths[column] + gap
                }
                y += height + rowGap
            }
        }
    }
}

@Composable
internal fun spanText(spans: List<MdSpan>, cursor: Boolean = false, color: Color = Mono.Text): AnnotatedString =
    buildSpanText(spans, LocalUriHandler.current, LocalOpenFile.current, cursor, color)

internal fun buildSpanText(
    spans: List<MdSpan>,
    uriHandler: UriHandler,
    openFile: ((FileLink) -> Unit)?,
    appendCursor: Boolean,
    baseColor: Color = Mono.Text,
): AnnotatedString
{
    // Without its own style a link takes the theme's colour, which is white here.
    val styles = TextLinkStyles(SpanStyle(color = Mono.Link, textDecoration = TextDecoration.Underline))
    return buildAnnotatedString {
        for (span in spans) {
            when (span) {
                is MdSpan.Plain -> {
                    // A line that is nothing but a path opens too, without the code marks.
                    val file = if (openFile != null && spans.size == 1) fileInCode(span.text) else null
                    if (file != null && openFile != null) {
                        withLink(LinkAnnotation.Clickable(span.text, styles) { openFile(file) }) {
                            append(span.text)
                        }
                    } else {
                        withStyle(SpanStyle(color = baseColor)) {
                            append(span.text)
                        }
                    }
                }

                is MdSpan.Bold -> {
                    withStyle(SpanStyle(color = baseColor, fontWeight = FontWeight.SemiBold)) {
                        append(span.text)
                    }
                }

                is MdSpan.Italic -> {
                    withStyle(SpanStyle(color = baseColor, fontStyle = FontStyle.Italic)) {
                        append(span.text)
                    }
                }

                is MdSpan.Code -> {
                    val file = if (openFile != null) fileInCode(span.text) else null
                    val site = isSite(span.text)
                    withStyle(
                        SpanStyle(
                            color = if (file == null && !site) Mono.Text else Mono.Link,
                            background = Mono.SurfaceRaised,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 0.88.em,
                        ),
                    ) {
                        if (file != null && openFile != null) {
                            withLink(LinkAnnotation.Clickable(span.text, styles) { openFile(file) }) {
                                append(" ${span.text} ")
                            }
                        } else if (site) {
                            append(' ')
                            withLink(LinkAnnotation.Clickable(span.text, styles) {
                                runCatching { uriHandler.openUri(span.text) }
                            }) {
                                append(span.text)
                            }
                            append(' ')
                        } else {
                            append(" ${span.text} ")
                        }
                    }
                }

                is MdSpan.Link -> {
                    val file = fileLink(span.url)
                    val annotation = when {
                        file == null -> LinkAnnotation.Url(span.url, styles) {
                            runCatching { uriHandler.openUri(span.url) }
                        }
                        openFile != null -> LinkAnnotation.Clickable(span.url, styles) { openFile(file) }
                        else -> {
                            withStyle(SpanStyle(color = baseColor)) { append(span.label) }
                            continue
                        }
                    }
                    withLink(annotation) {
                        append(span.label)
                    }
                }
            }
        }
        if (appendCursor) {
            withStyle(SpanStyle(color = Mono.TextFaint)) {
                append(" ▍")
            }
        }
    }
}
