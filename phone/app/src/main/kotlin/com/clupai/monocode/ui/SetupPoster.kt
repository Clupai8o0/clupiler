package com.clupai.monocode.ui

import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.icu.lang.UCharacter
import android.icu.lang.UProperty
import android.os.SystemClock
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import com.clupai.monocode.model.POSTER_PAGE
import com.clupai.monocode.model.posterLines
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

internal val posterFace: Typeface by lazy {
    Typeface.create(Typeface.create("sans-serif-condensed", Typeface.NORMAL), 900, false)
}

private class Glyph(private val text: String, paint: Paint)
{
    // Emoji are pictures without an outline, so a line with one is drawn as text.
    private val path = if (text.any { it.isSurrogate() || it == '\uFE0F' || UCharacter.hasBinaryProperty(it.code, UProperty.EMOJI_PRESENTATION) }) {
        null
    } else {
        Path().apply { paint.getTextPath(text, 0, text.length, 0f, 0f, this) }.takeUnless { it.isEmpty }
    }
    val bounds = RectF().also { box ->
        path?.computeBounds(box, true) ?: Rect().let {
            paint.getTextBounds(text, 0, text.length, it)
            box.set(it)
        }
    }

    fun draw(canvas: AndroidCanvas, paint: Paint)
    {
        if (path == null) {
            canvas.drawText(text, 0f, 0f, paint)
        } else {
            canvas.drawPath(path, paint)
        }
    }
}

/** Cache only names that have actually come into view. Scale the ink bounds, not the font's line box. */
private class Poster(private val names: List<String>, private val split: Boolean, private val width: Int)
{
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = posterFace
        textSize = 200f
    }
    private val lines = mutableMapOf<Int, List<Glyph>>()
    private val weights = FloatArray(5)

    fun draw(scope: DrawScope, position: Float, ink: Color, paper: Color, fill: Float, moving: Boolean)
    {
        paint.color = ink.toArgb()
        val centre = position.roundToInt()
        val range = if (names.size == 1) 0..0 else -2..2
        var sum = 0f
        for (offset in range) {
            val d = centre + offset - position
            val weight = exp(-d * d * 2.3f)
            weights[offset + 2] = if (weight > .02f) weight else 0f
            sum += weights[offset + 2]
        }
        var y = 0f
        with(scope) {
            for (offset in range) {
                val h = size.height * weights[offset + 2] / sum
                if (h > 5.dp.toPx()) {
                    val index = (centre + offset).mod(names.size)
                    val row = lines.getOrPut(index) {
                        val name = names[index].uppercase()
                        (if (split) name.split(' ') else posterLines(name, width)).map { Glyph(it, paint) }
                    }
                    val line = (h - min(8.dp.toPx(), h * .12f)) / row.size
                    val canvas = drawContext.canvas.nativeCanvas
                    row.forEachIndexed { k, glyph ->
                        val b = glyph.bounds
                        if (!b.isEmpty) {
                            val gap = if (k == row.lastIndex) 0f else min(8.dp.toPx(), line * .1f)
                            canvas.save()
                            canvas.translate(0f, y + k * line)
                            canvas.scale(size.width / b.width(), (line - gap) / b.height())
                            canvas.translate(-b.left, -b.top)
                            glyph.draw(canvas, paint)
                            canvas.restore()
                        }
                    }
                    if (fill < .995f) {
                        val period = when {
                            h > 200.dp.toPx() -> 15.dp
                            h > 70.dp.toPx() -> 10.dp
                            else -> 6.dp
                        }.toPx()
                        val run = if (moving) SystemClock.uptimeMillis() / 40f * density % period else 0f
                        clipRect(top = y, bottom = y + h) {
                            var stripe = y - period + run
                            while (stripe < y + h) {
                                drawRect(paper, Offset(0f, stripe), Size(size.width, period * (1f - fill)))
                                stripe += period
                            }
                        }
                    }
                }
                y += h
            }
        }
    }
}

@Composable
internal fun SetupPoster(
    names: List<String>, fill: Float, ink: Color, paper: Color, modifier: Modifier, split: Boolean = false,
    width: Int = POSTER_PAGE,
    position: () -> Float = { 0f },
)
{
    val poster = remember(names, split, width) { Poster(names, split, width) }
    val amount by animateFloatAsState(fill, tween(if (fill == 1f) 700 else 0, easing = LinearEasing), label = "stripes")
    Canvas(modifier) { poster.draw(this, position(), ink, paper, min(fill, amount), amount < fill) }
}

/** TalkBack sends fractional steps for a two-choice range. */
internal fun setupAdjustment(index: Int, requested: Float, count: Int): Int
{
    val delta = requested.coerceIn(0f, count - 1f) - index
    return if (abs(delta) < 1f) delta.compareTo(0f) else delta.roundToInt()
}

@Composable
internal fun SetupReel(
    part: SetupPart, names: List<String>, index: Int, fill: Float, split: Boolean, calm: Boolean,
    modifier: Modifier, pick: (Int) -> Unit, press: () -> Unit,
)
{
    val count = names.size
    val haptics = LocalHapticFeedback.current
    var distance by remember { mutableFloatStateOf(1f) }
    var target by remember(names) { mutableFloatStateOf(index.toFloat()) }
    var position by remember(names, calm) {
        mutableFloatStateOf(if (calm || count == 1) target else target - maxOf(3, count))
    }
    if (!calm && count > 1) {
        // Follow a moving target without restarting the spring for each drag event.
        LaunchedEffect(names) {
            snapshotFlow { target }.collect {
                var last = withFrameNanos { it }
                while (abs(target - position) > .0005f) {
                    withFrameNanos { now ->
                        val dt = ((now - last) / 16_700_000f).coerceIn(.2f, 4f)
                        position += (target - position) * (1f - .89f.pow(dt))
                        last = now
                    }
                }
                position = target
            }
        }
    }
    fun move(to: Float)
    {
        val before = target.roundToInt().mod(count)
        target = to
        val after = to.roundToInt().mod(count)
        if (after != before) {
            pick(after)
            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
        }
    }
    val job = part == SetupPart.Job
    Box(modifier.then(if (job) Modifier.testTag("setup-word") else Modifier)) {
        val drag = rememberDraggableState { move(target - it / distance) }
        val control = Modifier.fillMaxSize()
            .testTag(if (job) "setup-starter-$index" else "setup-word")
            .onSizeChanged { distance = it.height * .5f }
            .draggable(drag, Orientation.Vertical, enabled = count > 1, onDragStopped = { velocity ->
                val toss = (-velocity / distance * .12f).coerceIn(-2f, 2f) * .6f
                move((target + toss).roundToInt().toFloat())
            })
            .clickable(interactionSource = null, indication = null) {
                if (count == 1) {
                    press()
                } else {
                    move(target.roundToInt() + 1f)
                }
            }.semantics {
                contentDescription = part.label
                stateDescription = names[index] + if (fill == 1f) ", set up" else ", not set up"
                if (count > 1) {
                    progressBarRangeInfo = ProgressBarRangeInfo(index.toFloat(), 0f..count - 1f, count - 2)
                    setProgress {
                        val by = setupAdjustment(index, it, count)
                        move(target.roundToInt().toFloat() + by)
                        by != 0
                    }
                }
            }
        SetupPoster(names, fill, SetupInk, part.color, control, split) { if (calm) target else position }
    }
}
