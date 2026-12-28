package com.clupai.monocode.ui

import android.graphics.ImageDecoder
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.core.graphics.createBitmap
import com.clupai.monocode.model.FileAsset
import java.io.File
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

@Composable
internal fun FileImage(asset: FileAsset)
{
    var image by remember { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(asset) {
        val file = File(asset.path)
        val bitmap = withContext(Dispatchers.IO) {
            runCatching { decodePhoto(ImageDecoder.createSource(file), 3000).asImageBitmap() }.getOrNull()
        }
        image = bitmap
        failed = bitmap == null
    }
    val bitmap = image
    if (bitmap == null) {
        if (failed) {
            PageNote("This picture can't be shown here")
        } else {
            FileProgress()
        }
        return
    }
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds().testTag("file-image")) {
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val fit = minOf(width.toFloat() / bitmap.width, height.toFloat() / bitmap.height)
        var scale by remember(width, height) { mutableFloatStateOf(1f) }
        var offset by remember(width, height) { mutableStateOf(Offset.Zero) }
        fun zoom(at: Offset, pan: Offset, next: Float)
        {
            val center = at - Offset(width / 2f, height / 2f)
            val moved = center + (offset - center) * (next / scale) + pan
            val x = max(0f, (bitmap.width * fit * next - width) / 2f)
            val y = max(0f, (bitmap.height * fit * next - height) / 2f)
            offset = Offset(moved.x.coerceIn(-x, x), moved.y.coerceIn(-y, y))
            scale = next
        }
        Image(
            bitmap, File(asset.path).name,
            Modifier.fillMaxSize().pointerInput(width, height) {
                detectTapGestures(onDoubleTap = { zoom(it, Offset.Zero, if (scale > 1f) 1f else 2.5f) })
            }.pointerInput(width, height) {
                detectTransformGestures { at, pan, factor, _ -> zoom(at, pan, (scale * factor).coerceIn(1f, 6f)) }
            }.graphicsLayer {
                scaleX = scale
                scaleY = scale
                translationX = offset.x
                translationY = offset.y
            },
            contentScale = ContentScale.Fit,
        )
    }
}

/** Keep a page under 32 MB even on a tablet, and small enough for a hardware texture. */
internal fun pdfSize(width: Int, height: Int, screen: Int): Pair<Int, Int>
{
    require(width > 0 && height > 0 && screen > 0)
    val scale = minOf(screen.toDouble() / width, 8192.0 / max(width, height),
        sqrt(8_000_000.0 / width / height))
    return max(1, (width * scale).toInt()) to max(1, (height * scale).toInt())
}

/** Opening, drawing and closing all run off the main thread. Only one page may be open at once. */
private class PdfPages(file: File)
{
    private val renderer: PdfRenderer
    private val lock = Mutex()
    val count: Int

    init {
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        try {
            renderer = PdfRenderer(descriptor)
        } catch (error: Exception) {
            descriptor.close()
            throw error
        }
        count = renderer.pageCount
    }

    suspend fun render(index: Int, width: Int): ImageBitmap = withContext(Dispatchers.IO) {
        lock.withLock {
            renderer.openPage(index).use { page ->
                val (w, h) = pdfSize(page.width, page.height, width)
                val bitmap = createBitmap(w, h)
                bitmap.eraseColor(android.graphics.Color.WHITE)
                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                bitmap.asImageBitmap()
            }
        }
    }

    suspend fun close() = lock.withLock { renderer.close() }
}

private const val MAX_PAGE_HEIGHT = 32_000

internal fun pageZoomRatio(before: Float, after: Float, height: Float): Float
{
    val limit = MAX_PAGE_HEIGHT / height
    return minOf(after, limit) / minOf(before, limit)
}

@Composable
internal fun FilePdf(asset: FileAsset)
{
    var pages by remember { mutableStateOf<PdfPages?>(null) }
    var failed by remember { mutableStateOf(false) }
    if (failed) {
        PageNote("This PDF can't be shown here")
        return
    }
    LaunchedEffect(asset) {
        try {
            withContext(Dispatchers.IO) {
                val document = PdfPages(File(asset.path))
                try {
                    check(document.count > 0)
                    pages = document
                    awaitCancellation()
                } finally {
                    withContext(NonCancellable) { document.close() }
                }
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            failed = true
        }
    }
    val document = pages
    if (document == null) {
        FileProgress()
        return
    }
    BoxWithConstraints(Modifier.fillMaxSize().testTag("file-pdf")) {
        val width = constraints.maxWidth
        val across = maxWidth
        // Very tall receipts at 4x can exceed Compose's maximum layout height.
        val maxPageHeight = with(LocalDensity.current) { MAX_PAGE_HEIGHT.toDp() }
        val heights = remember(width) { mutableMapOf<Int, Float>() }
        val list = rememberLazyListState()
        val horizontal = rememberScrollState()
        var scale by remember { mutableFloatStateOf(1f) }
        Box(
            Modifier.fillMaxSize().pointerInput(width) {
                // Leave single-finger motion to the two scroll axes.
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (event.changes.count { it.pressed } >= 2) {
                            val next = (scale * event.calculateZoom()).coerceIn(1f, 4f)
                            val at = event.calculateCentroid()
                            val delta = next / scale - 1
                            if (delta != 0f) {
                                val index = list.firstVisibleItemIndex
                                val top = list.firstVisibleItemScrollOffset
                                val ratio = heights[index]?.let { pageZoomRatio(scale, next, it) } ?: (next / scale)
                                list.requestScrollToItem(index, ((top + at.y) * ratio - at.y).roundToInt())
                                horizontal.dispatchRawDelta((horizontal.value + at.x) * delta)
                                scale = next
                            }
                            event.changes.forEach { it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                }
            }.horizontalScroll(horizontal),
        ) {
            val pageWidth = across * scale
            LazyColumn(Modifier.width(pageWidth), state = list, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(document.count) { index ->
                    // The lazy item owns the bitmap. Pinching reuses the screen-width render.
                    key(width) {
                        var image by remember { mutableStateOf<ImageBitmap?>(null) }
                        LaunchedEffect(document, index) {
                            try {
                                image = document.render(index, width)
                            } catch (cancel: CancellationException) {
                                throw cancel
                            } catch (_: Exception) {
                                failed = true
                            }
                        }
                        val bitmap = image
                        if (bitmap == null) {
                            Box(Modifier.fillMaxWidth().aspectRatio(0.75f), contentAlignment = Alignment.Center) {
                                Spinner(24.dp)
                            }
                        } else {
                            val aspect = bitmap.height.toFloat() / bitmap.width
                            DisposableEffect(aspect) {
                                heights[index] = width * aspect
                                onDispose { heights.remove(index) }
                            }
                            val height = pageWidth * aspect
                            Image(bitmap, "Page ${index + 1} of ${document.count}",
                                Modifier.fillMaxWidth().height(minOf(height, maxPageHeight)), contentScale = ContentScale.Fit)
                        }
                    }
                }
            }
        }
    }
}
