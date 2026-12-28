package com.clupai.monocode.ui

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.clupai.monocode.model.FileAsset
import com.clupai.monocode.model.FilesModel
import java.io.File
import java.io.InputStream
import java.io.SequenceInputStream
import java.net.URI
import java.util.UUID
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking

/** A fresh origin per page. Keep the directory depth so WebView can resolve ../ in HTML and nested CSS. */
internal class PageAddress(path: String)
{
    val host = "${UUID.randomUUID()}.invalid"
    val origin = "https://$host"
    private val root = "$origin/local/"
    private val segment = UUID.randomUUID().toString().take(8) + "/"
    private val depth = path.count { it == '/' }
    private val name = URI(null, null, "/" + path.substringAfterLast('/'), null).toASCIIString().drop(1)
    val url = root + segment.repeat(depth) + name

    fun resource(url: String): String?
    {
        if (!url.startsWith(root)) {
            return null
        }
        val path = url.removePrefix(root).substringBefore('#').substringBefore('?')
        var up = depth
        var start = 0
        while (up > 0 && path.startsWith(segment, start)) {
            start += segment.length
            up--
        }
        val rest = path.substring(start)
        if (rest.isEmpty() || rest.startsWith('/') || '\\' in rest) {
            return null
        }
        return "../".repeat(up) + rest
    }

    val headers = mapOf(
        "Content-Security-Policy" to
            "sandbox allow-scripts; default-src $origin data: blob:; connect-src $origin data: blob:; " +
            "style-src $origin data: blob: 'unsafe-inline'; script-src $origin data: blob: 'unsafe-inline'; " +
            "worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; webrtc 'block'",
        // A sandboxed document has an opaque origin, including when it imports a local module.
        "Access-Control-Allow-Origin" to "null",
        "Cache-Control" to "no-store",
        "X-DNS-Prefetch-Control" to "off",
        "Referrer-Policy" to "no-referrer",
    )
}

// Older WebViews don't implement the webrtc directive. Route anchor taps through the main frame
// before the sandbox rejects new-window targets.
private const val offline = """<script xmlns="http://www.w3.org/2000/svg">
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebSocket"]) {
    Object.defineProperty(window, name, {value: undefined, configurable: false, writable: false});
}
document.addEventListener("click", event => {
    const link = event.target.closest("a,area");
    if (link) {
        link.setAttribute("target", "_self");
    }
}, true);
</script>"""

private val svgPrologue = Regex("""\s*(?:<\?.*?\?>|<!--.*?-->|<!DOCTYPE\s[^>\[]*>)""", RegexOption.DOT_MATCHES_ALL)
private val svgStart = Regex("""\s*<svg(?:\s[^<>]*)?(?<!/)>""")

/** Stream the rest unchanged. If the SVG prologue is unfamiliar, show it with scripting disabled. */
internal fun offlinePage(stream: InputStream, svg: Boolean): InputStream?
{
    if (!svg) {
        return SequenceInputStream("<!doctype html>$offline".byteInputStream(), stream)
    }
    val start = ByteArray(8192)
    stream.mark(start.size)
    val size = stream.read(start).coerceAtLeast(0)
    stream.reset()
    val prefix = start.decodeToString(0, size)
    var offset = if (prefix.startsWith('\uFEFF')) 1 else 0
    while (true) {
        val prologue = svgPrologue.matchAt(prefix, offset) ?: break
        offset = prologue.range.last + 1
    }
    val root = svgStart.matchAt(prefix, offset) ?: return null
    val tag = prefix.take(root.range.last + 1)
    val count = tag.encodeToByteArray().size
    if (stream.skip(count.toLong()) != count.toLong()) {
        stream.reset()
        return null
    }
    return SequenceInputStream((tag + offline).byteInputStream(), stream)
}

private fun forbidden() = WebResourceResponse(
    "text/plain", "utf-8", 403, "Forbidden",
    mapOf("Content-Security-Policy" to "default-src 'none'; sandbox"), byteArrayOf().inputStream(),
)

// Nobody reads a longer address, so it can't be agreed to.
private const val LONGEST_LINK = 2000

private fun openSite(context: Context, uri: Uri)
{
    val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
    // Resolve a browser independently of any app registered for this particular domain.
    intent.selector = Intent(Intent.ACTION_VIEW, "https:".toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
    runCatching { context.startActivity(intent) }
}

private object NoWorkers : ServiceWorkerClient()
{
    override fun shouldInterceptRequest(request: WebResourceRequest) = forbidden()
}

internal fun pageMime(mime: String, path: String): String =
    if (path.endsWith(".svg", ignoreCase = true)) "image/svg+xml" else mime.substringBefore(';').trim().lowercase()

private class PageClient(
    val address: PageAddress,
    val asset: FileAsset,
    val model: FilesModel,
    val ask: (Uri) -> Unit,
    val again: () -> Boolean,
    val failed: () -> Unit,
) : WebViewClient()
{
    private val requests = Job()

    fun close(view: WebView)
    {
        // A sibling lookup can still need the main thread. Let it unwind before destroying the view.
        requests.cancel()
        requests.invokeOnCompletion {
            Handler(Looper.getMainLooper()).post {
                view.stopLoading()
                view.destroy()
            }
        }
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean
    {
        val uri = request.url
        if (request.isForMainFrame && uri.toString().startsWith(address.url + "#")) {
            return false
        }
        if (request.isForMainFrame && request.hasGesture() && !request.isRedirect &&
            uri.scheme in listOf("http", "https") && !uri.host.isNullOrBlank() && uri.host != address.host &&
            uri.toString().length <= LONGEST_LINK) {
            // A gesture can also be a tap on a scripted button. Only hand off the anchor the person touched.
            val handler = Handler(Looper.getMainLooper()) { message ->
                if (view.isAttachedToWindow && message.data.getString("url") == uri.toString()) {
                    ask(uri)
                }
                true
            }
            view.requestFocusNodeHref(handler.obtainMessage())
        }
        return true
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError)
    {
        if (request.isForMainFrame) {
            failed()
        }
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, answer: WebResourceResponse)
    {
        if (request.isForMainFrame) {
            failed()
        }
    }

    /** A page can use up the memory of its own process. Without this the app would go with it. The system also
     * ends that process while the app is in the background, so load the page once more. */
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean
    {
        if (detail.didCrash() || !again()) {
            failed()
        }
        return true
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse
    {
        if (request.method != "GET") {
            return forbidden()
        }
        val url = request.url.toString().substringBefore('#')
        return try {
            val part = when {
                url == address.url -> asset
                request.isForMainFrame -> null
                else -> address.resource(url)?.let { path -> runBlocking(requests) { model.sibling(path) } }
            } ?: return forbidden()
            val stream = File(part.path).inputStream().buffered()
            val mime = pageMime(part.mime, part.path)
            var headers = address.headers
            val body = if (request.isForMainFrame) {
                offlinePage(stream, mime == "image/svg+xml") ?: run {
                    val policy = headers.getValue("Content-Security-Policy").replace("sandbox allow-scripts", "sandbox")
                    headers = headers + ("Content-Security-Policy" to policy)
                    stream
                }
            } else {
                stream
            }
            WebResourceResponse(mime, "utf-8", 200, "OK", headers, body)
        } catch (_: Exception) {
            forbidden()
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun FileWeb(asset: FileAsset, model: FilesModel, path: String, cantShow: () -> Unit)
{
    val failed by rememberUpdatedState(cantShow)
    var site by remember(asset, model, path) { mutableStateOf<Uri?>(null) }
    var reloaded by remember(asset, model, path) { mutableStateOf(false) }
    val client = remember(asset, model, path, reloaded) {
        PageClient(PageAddress(path), asset, model, ask = { site = site ?: it },
            again = { !reloaded.also { reloaded = true } }, failed = { failed() })
    }
    val context = LocalContext.current
    var web by remember { mutableStateOf<WebView?>(null) }
    LifecycleResumeEffect(Unit) {
        web?.onResume()
        onPauseOrDispose {
            web?.apply {
                evaluateJavascript("document.querySelectorAll('audio,video').forEach(media => media.pause())", null)
                onPause()
            }
        }
    }
    site?.let { uri ->
        // The page chose this address and could have put what it read into it. Show all of it.
        AskDialog(title = "Open ${uri.host}?", text = uri.toString(), yes = "Open", no = "Cancel") { yes ->
            site = null
            if (yes) {
                openSite(context, uri)
            }
        }
    }
    // Without the clip a page with no background paints its white over the title too.
    Box(Modifier.fillMaxSize().clipToBounds().testTag("file-web")) {
        key(client) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { context ->
                    ServiceWorkerController.getInstance().apply {
                        serviceWorkerWebSettings.apply {
                            blockNetworkLoads = true
                            allowContentAccess = false
                            allowFileAccess = false
                        }
                        setServiceWorkerClient(NoWorkers)
                    }
                    WebView(context).apply {
                        settings.apply {
                            // Intercepted responses still work. No network fallback, even on a cache miss.
                            blockNetworkLoads = true
                            cacheMode = WebSettings.LOAD_NO_CACHE
                            allowFileAccess = false
                            allowContentAccess = false
                            domStorageEnabled = false
                            setGeolocationEnabled(false)
                            javaScriptCanOpenWindowsAutomatically = false
                            // Route target=_blank through the same navigation check. Never create a popup.
                            setSupportMultipleWindows(false)
                            javaScriptEnabled = true
                            builtInZoomControls = true
                            displayZoomControls = false
                            useWideViewPort = true
                            loadWithOverviewMode = true
                        }
                        setDownloadListener { _, _, _, _, _ -> }
                        web = this
                        webViewClient = client
                        loadUrl(client.address.url)
                    }
                },
                onRelease = {
                    web = null
                    client.close(it)
                },
            )
        }
    }
}
