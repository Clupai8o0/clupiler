package com.clupai.monocode.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.SystemClock
import android.view.View
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.net.toUri
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.clupai.monocode.R
import com.clupai.monocode.model.LivePage
import com.clupai.monocode.model.LiveState
import com.clupai.monocode.model.askForSite
import com.clupai.monocode.model.localSite
import java.io.ByteArrayInputStream
import java.net.URI
import java.security.MessageDigest

private const val LIVE_AWAY_TEXT = "Your computer can't be reached. This page comes back when it can."
private const val LIVE_DOWNLOAD_NOTE = "Downloads aren't supported here."
private const val LIVE_LOAD_PROBLEM = "This page didn't answer. Is it still running on your computer?"
private const val LIVE_WEBVIEW_UPDATING = "Web view isn't ready right now. Try again in a moment."
private const val LIVE_NOT_RUNNING = "This address isn't open here. Is it running on your computer?"
private const val LIVE_CRASH_LOOP = "This page keeps stopping."
private val EXTERNAL_SCHEMES = setOf("http", "https", "mailto", "tel")

internal data class OpenLive(val page: LivePage, val url: String, val onList: Boolean)

internal enum class LiveNavigation
{
    Load,
    OpenOutside,
    NotRunning,
    Block,
}

internal fun liveAddressLabel(url: String) = url.substringAfter("://").removeSuffix("/")

internal fun liveBarTitle(pageTitle: String?, place: String): Pair<String, String?>
{
    val trimmed = pageTitle?.trim().nonBlank()
    val clean = trimmed?.takeUnless {
        it == "about:blank" ||
            it.equals(place, ignoreCase = true) ||
            it.removePrefix("http://").removeSuffix("/").equals(place.removeSuffix("/"), ignoreCase = true)
    }
    return if (clean != null) {
        clean to place.nonBlank()
    } else {
        val host = place.takeWhile { it !in "/?#" }
        host to place.takeIf { it != host }
    }
}

internal fun liveUserAgent(defaultAgent: String, key: String): String =
    if (defaultAgent.isBlank()) "Clupiler/$key" else "$defaultAgent Clupiler/$key"

internal fun liveProfileName(machine: String): String
{
    val digest = MessageDigest.getInstance("SHA-256")
        .digest("live-site:$machine".toByteArray(Charsets.UTF_8))
    val hex = digest.take(16).joinToString("") { "%02x".format(it) }
    return "live-$hex"
}

internal fun allowsLiveRequest(url: String, isHere: (String) -> Boolean): Boolean
{
    val scheme = url.substringBefore(':', "").lowercase()
    return when (scheme) {
        "https", "data", "blob", "about" -> true
        "http" -> isHere(url)
        else -> false
    }
}

private fun isValidExternalUrl(url: String, scheme: String): Boolean
{
    if (scheme == "mailto" || scheme == "tel") {
        return url.substringAfter(':').isNotBlank()
    }
    val parsed = runCatching { URI(url.trim().replace(" ", "%20")) }.getOrNull() ?: return false
    return !parsed.host.isNullOrBlank()
}

internal fun liveNavigationAction(url: String, isMainFrame: Boolean, isHere: (String) -> Boolean): LiveNavigation
{
    val scheme = url.substringBefore(':', "").lowercase()
    if (!isMainFrame) {
        return if (allowsLiveRequest(url, isHere)) LiveNavigation.Load else LiveNavigation.Block
    }
    if (isHere(url)) {
        return LiveNavigation.Load
    }
    // The phone's own browser can't open the computer's address either.
    if (localSite(url)) {
        return LiveNavigation.NotRunning
    }
    return if (scheme in EXTERNAL_SCHEMES && isValidExternalUrl(url, scheme)) {
        LiveNavigation.OpenOutside
    } else {
        LiveNavigation.Block
    }
}

private fun forbiddenResponse(): WebResourceResponse = WebResourceResponse(
    "text/plain",
    "utf-8",
    403,
    "Forbidden",
    emptyMap(),
    ByteArrayInputStream(ByteArray(0)),
)

private fun openExternalUrl(context: Context, url: String)
{
    val scheme = url.substringBefore(':', "").lowercase()
    if (scheme !in EXTERNAL_SCHEMES) {
        return
    }
    val uri = url.replaceBefore(":", scheme).toUri()
    val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
    if (scheme == "http" || scheme == "https") {
        val browser = Intent(intent).apply {
            selector = Intent(Intent.ACTION_VIEW, "https:".toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
        }
        runCatching { context.startActivity(browser) }
    } else {
        runCatching { context.startActivity(intent) }
    }
}

private class Question(val message: String, val result: JsResult, val initial: String? = null, val alert: Boolean = false)

// WebView skips shouldInterceptRequest on subresource redirects and WebSockets.
// Only TLS and the bound ports go direct. Other traffic hits a closed loopback port.
internal fun liveProxy(ports: Set<Int>): ProxyConfig
{
    val rules = ProxyConfig.Builder().removeImplicitRules()
        .addProxyRule("https://127.0.0.1:1")
        .addBypassRule("https://*")
        .addBypassRule("wss://*")
    for (port in ports) {
        for (host in listOf("localhost", "*.localhost", "127.0.0.1", "[::1]")) {
            rules.addBypassRule("$host:$port")
        }
    }
    return rules.build()
}

private class Browser(val page: LivePage, initial: String) : WebViewClient()
{
    var view: WebView? = null
    var opened by mutableStateOf<LiveState.Open?>(null)
    var address by mutableStateOf(initial)
    var title by mutableStateOf("")
    var progress by mutableIntStateOf(0)
    var problem by mutableStateOf<String?>(null)
    var question by mutableStateOf<Question?>(null)
    var picker: ValueCallback<Array<Uri>>? = null
    var generation by mutableIntStateOf(0)
    private var crashed = 0L
    private var muted = false

    fun show(state: LiveState.Open)
    {
        if (opened !== state) {
            address = state.url
            title = ""
            problem = null
            opened = state
            generation++
        }
    }

    fun reload()
    {
        problem = null
        view?.reload() ?: generation++
    }

    fun cancelPending()
    {
        answer(false)
        picker?.onReceiveValue(null)
        picker = null
    }

    fun answer(ok: Boolean, value: String = "", stop: Boolean = false)
    {
        val result = question?.result ?: return
        question = null
        muted = muted || stop
        when {
            !ok -> result.cancel()
            result is JsPromptResult -> result.confirm(value)
            else -> result.confirm()
        }
    }

    fun ask(next: Question): Boolean
    {
        if (muted || question != null) {
            next.result.cancel()
        } else {
            question = next
        }
        return true
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean
    {
        val url = request.url.toString()
        return when (liveNavigationAction(url, request.isForMainFrame, page::isHere)) {
            LiveNavigation.Load -> false
            LiveNavigation.OpenOutside -> {
                openExternalUrl(view.context, url)
                true
            }
            LiveNavigation.NotRunning -> {
                Toast.makeText(view.context, LIVE_NOT_RUNNING, Toast.LENGTH_SHORT).show()
                true
            }
            LiveNavigation.Block -> true
        }
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse?
    {
        val url = request.url.toString()
        if (request.isForMainFrame && !page.isHere(url)) {
            return forbiddenResponse()
        }
        return if (allowsLiveRequest(url, page::isHere)) null else forbiddenResponse()
    }

    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?)
    {
        if (page.isHere(url)) {
            address = url
            problem = null
        } else {
            // WebView does not ask shouldOverrideUrlLoading about a form POST.
            view.stopLoading()
        }
    }

    override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean)
    {
        if (page.isHere(url)) {
            address = url
        }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError)
    {
        if (request.isForMainFrame && page.isHere(request.url.toString())) {
            problem = LIVE_LOAD_PROBLEM
        }
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean
    {
        this.view = null
        cancelPending()
        val now = SystemClock.elapsedRealtime()
        if (crashed != 0L && now - crashed < 10_000) {
            problem = LIVE_CRASH_LOOP
        }
        crashed = now
        generation++
        return true
    }
}

@Composable
internal fun BoxScope.LiveSiteOverlay(open: OpenLive?, ask: ((String) -> Unit)?, close: () -> Unit)
{
    if (open == null) {
        return
    }
    val browser = remember(open.page) { Browser(open.page, open.url) }
    val back = {
        val view = browser.view
        if (view != null && view.canGoBack()) {
            view.goBack()
        } else {
            close()
        }
    }
    if (open.onList) {
        Dialog(back, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
            Surface(Modifier.semantics { testTagsAsResourceId = true }, color = Mono.Surface, contentColor = Mono.Text) {
                LiveSiteScreen(browser, ask, close)
            }
        }
    } else {
        BackHandler { back() }
        Over(true, Mono.Surface) { LiveSiteScreen(browser, ask, close) }
    }
}

@Composable
private fun LiveSiteScreen(browser: Browser, ask: ((String) -> Unit)?, close: () -> Unit)
{
    val page = browser.page
    val state by page.state.collectAsState()
    val now = state
    LaunchedEffect(now) {
        if (now is LiveState.Open) {
            browser.show(now)
        }
    }
    LifecycleResumeEffect(page) {
        page.resume()
        browser.view?.onResume()
        onPauseOrDispose { browser.view?.onPause() }
    }

    val place = liveAddressLabel(browser.address)
    val (title, subtitle) = liveBarTitle(browser.title, place)
    val failure = now as? LiveState.Failed
    val problem = failure?.text ?: browser.problem
    val away = now is LiveState.Away
    Column(
        Modifier.fillMaxSize().testTag("live-page").statusBarsPadding()
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
    ) {
        ViewerBar(title, subtitle.orEmpty(), close, "live-close") {
            IconTap(R.drawable.ic_reload, "Reload", "live-reload", browser::reload, enabled = now is LiveState.Open)
        }
        if (browser.progress in 1..99 && problem == null && !away) {
            LinearProgressIndicator({ browser.progress / 100f }, Modifier.fillMaxWidth().height(2.dp),
                color = Mono.Accent, trackColor = Mono.Fill)
        }
        if (away) {
            Hint(LIVE_AWAY_TEXT, Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        }
        when {
            now is LiveState.Opening -> PageSpinner()
            problem != null && !away -> Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                PageNote(problem)
                PrimaryButton("Try again", true, {
                    if (failure == null) {
                        browser.reload()
                    } else {
                        page.retry()
                    }
                }, Modifier.padding(horizontal = 32.dp).testTag("live-retry"))
                if (ask != null) {
                    TextTap("Ask for a preview", { ask(failure?.request ?: askForSite(browser.address)) },
                        Modifier.testTag("live-ask"))
                }
            }
            browser.opened != null && problem == null -> key(browser.generation) { LiveWeb(browser) }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun LiveWeb(browser: Browser)
{
    val page = browser.page
    val capture = "${LocalContext.current.packageName}.capture"
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = browser.picker
        browser.picker = null
        val data = result.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        val files = data?.clipData?.let { clip ->
            (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
        } ?: listOfNotNull(data?.data)
        val chosen = files.filter { it.scheme == "content" && it.authority?.substringAfterLast('@') != capture }
        callback?.onReceiveValue(chosen.takeIf { it.isNotEmpty() }?.toTypedArray())
    }
    val chrome = remember(browser) {
        object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int)
            {
                browser.progress = newProgress
            }

            override fun onReceivedTitle(view: WebView, title: String?)
            {
                browser.title = title.orEmpty()
            }

            override fun onPermissionRequest(request: PermissionRequest) = request.deny()

            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
                callback.invoke(origin, false, false)

            override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult) =
                browser.ask(Question(message, result, alert = true))

            override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult) =
                browser.ask(Question(message, result))

            override fun onJsPrompt(view: WebView, url: String, message: String, defaultValue: String?, result: JsPromptResult) =
                browser.ask(Question(message, result, defaultValue.orEmpty()))

            override fun onJsBeforeUnload(view: WebView, url: String, message: String, result: JsResult): Boolean
            {
                result.confirm()
                return true
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean
            {
                if (browser.picker != null) {
                    return false
                }
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                if (params.acceptTypes.isNotEmpty() && params.acceptTypes.all { '/' in it }) {
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, params.acceptTypes)
                }
                if (runCatching { picker.launch(intent) }.isFailure) {
                    return false
                }
                browser.picker = callback
                return true
            }
        }
    }
    Box(Modifier.fillMaxSize().clipToBounds()) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { context ->
                var made: WebView? = null
                try {
                    val view = WebView(context)
                    made = view
                    // Two computers can both have a localhost:3000. Neither may read what the other one stored.
                    val ownStorage = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
                    if (ownStorage) {
                        WebViewCompat.setProfile(view, liveProfileName(page.machine))
                    }
                    view.settings.apply {
                        javaScriptEnabled = true
                        domStorageEnabled = true
                        builtInZoomControls = true
                        displayZoomControls = false
                        useWideViewPort = true
                        loadWithOverviewMode = true
                        javaScriptCanOpenWindowsAutomatically = true
                        setSupportMultipleWindows(false)
                        allowFileAccess = false
                        allowContentAccess = false
                        setGeolocationEnabled(false)
                        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        userAgentString = liveUserAgent(userAgentString, page.key)
                        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                            WebSettingsCompat.setAlgorithmicDarkeningAllowed(this, false)
                        }
                    }
                    view.webViewClient = browser
                    view.webChromeClient = chrome
                    view.setDownloadListener { _, _, _, _, _ ->
                        Toast.makeText(context, LIVE_DOWNLOAD_NOTE, Toast.LENGTH_SHORT).show()
                    }
                    browser.view = view
                    if (ownStorage && WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                        ProxyController.getInstance().setProxyOverride(liveProxy(page.ports), context.mainExecutor) {
                            if (browser.view === view) {
                                view.loadUrl(browser.address)
                            }
                        }
                    } else {
                        browser.problem = "Update Android System WebView to open this page."
                    }
                    view
                } catch (error: Throwable) {
                    // The system can replace WebView while this screen is opening.
                    if (error is VirtualMachineError) {
                        throw error
                    }
                    runCatching { made?.destroy() }
                    browser.view = null
                    browser.problem = LIVE_WEBVIEW_UPDATING
                    View(context)
                }
            },
            onRelease = { old ->
                if (browser.view === old) {
                    browser.cancelPending()
                    browser.view = null
                }
                (old as? WebView)?.destroy()
            },
        )
    }
    browser.question?.let { dialog ->
        var value by remember(dialog) { mutableStateOf(dialog.initial.orEmpty()) }
        AlertDialog(
            onDismissRequest = { browser.answer(false) },
            title = { Text("Message from this page", color = Mono.Text, style = Type.Title3) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    TextTap("Stop these messages", { browser.answer(false, stop = true) })
                    Text(dialog.message, color = Mono.TextMuted)
                    if (dialog.initial != null) {
                        BasicTextField(value, { value = it }, Modifier.fillMaxWidth().padding(vertical = 12.dp),
                            textStyle = Type.Body.copy(color = Mono.Text), cursorBrush = SolidColor(Mono.Accent))
                    }
                }
            },
            confirmButton = { TextTap("OK", { browser.answer(true, value) }) },
            dismissButton = if (dialog.alert) null else ({ TextTap("Cancel", { browser.answer(false) }) }),
            containerColor = Mono.SurfaceRaised,
        )
    }
}
