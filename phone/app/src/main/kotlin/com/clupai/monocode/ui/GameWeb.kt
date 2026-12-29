package com.clupai.monocode.ui

import android.annotation.SuppressLint
import android.content.res.AssetManager
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.clupai.monocode.BuildConfig
import com.clupai.monocode.model.GAME_HEADERS
import com.clupai.monocode.model.Game
import com.clupai.monocode.model.gamePageStart
import java.io.IOException
import java.io.SequenceInputStream
import kotlin.math.roundToInt

private const val PAGE = "https://games.invalid/games.html"

internal class GameAddress(game: Game, bottom: Int)
{
    val url = "$PAGE#${game.id}&bottom=${bottom.coerceAtLeast(0)}"

    // The resource request can arrive without the fragment.
    fun serves(request: String, method: String, mainFrame: Boolean, redirect: Boolean): Boolean =
        mainFrame && !redirect && method == "GET" && (request == PAGE || request == url)

    fun embedded(scheme: String?, method: String, mainFrame: Boolean, redirect: Boolean): Boolean =
        !mainFrame && !redirect && method == "GET" && (scheme == "data" || scheme == "blob")
}

@Composable
internal fun GameScreen(ui: PhoneUi, game: Game, covered: Boolean)
{
    val density = LocalDensity.current
    val bottom = (WindowInsets.navigationBars.getBottom(density) / density.density).roundToInt()
    var attempt by remember(game) { mutableIntStateOf(0) }
    Column(Modifier.fillMaxSize().background(Mono.Background)) {
        PageBar(game.name, ui::back)
        if (attempt >= 2) {
            Column(
                Modifier.fillMaxSize().padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
            ) {
                Text("Couldn't open this game", style = Type.Headline)
                TextTap("Try again", { attempt = 0 })
            }
        } else {
            key(game, attempt) {
                GameWeb(game, bottom, covered, retry = { attempt++ }, failed = { attempt = 2 })
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun GameWeb(game: Game, bottom: Int, covered: Boolean, retry: () -> Unit, failed: () -> Unit)
{
    val assets = LocalContext.current.assets
    val client = remember { GameClient(GameAddress(game, bottom), assets, retry, failed) }
    LifecycleResumeEffect(covered) {
        client.show(!covered)
        onPauseOrDispose { client.show(false) }
    }
    Box(Modifier.fillMaxSize().clipToBounds().testTag("game-web")) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { context ->
                blockServiceWorkers()
                WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
                WebView(context).apply {
                    // Left at the default (wrap content), WebView lays the page out with no height at all.
                    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                    setBackgroundColor(Mono.Background.toArgb())
                    overScrollMode = View.OVER_SCROLL_NEVER
                    isLongClickable = false
                    setOnLongClickListener { true }
                    settings.apply {
                        blockNetworkLoads = true
                        cacheMode = WebSettings.LOAD_NO_CACHE
                        allowFileAccess = false
                        allowContentAccess = false
                        domStorageEnabled = true
                        setGeolocationEnabled(false)
                        javaScriptCanOpenWindowsAutomatically = false
                        // With no WebChromeClient, new windows and permission requests are refused.
                        setSupportMultipleWindows(true)
                        setSupportZoom(false)
                        javaScriptEnabled = true
                    }
                    setDownloadListener { _, _, _, _, _ -> }
                    client.attach(this)
                }
            },
            onRelease = client::release,
            update = { client.inset(bottom) },
        )
    }
}

private class GameClient(
    private val address: GameAddress,
    private val assets: AssetManager,
    private val gone: () -> Unit,
    private val failed: () -> Unit,
) : WebViewClient()
{
    private var web: WebView? = null
    private var bottom = 0
    @Volatile private var visible = false

    fun attach(view: WebView)
    {
        web = view
        view.webViewClient = this
        view.loadUrl(address.url)
        show(visible)
    }

    fun release(view: WebView)
    {
        web = null
        view.destroy()
    }

    fun show(value: Boolean)
    {
        visible = value
        val view = web ?: return
        if (visible) {
            view.onResume()
            view.evaluateJavascript("window.setGameCovered?.(false)", null)
        } else {
            view.evaluateJavascript("window.setGameCovered?.(true)", null)
            view.onPause()
        }
    }

    fun inset(value: Int)
    {
        if (value != bottom) {
            bottom = value
            web?.evaluateJavascript("window.setGameInset?.($bottom)", null)
        }
    }

    override fun onPageFinished(view: WebView, url: String)
    {
        if (web === view) {
            view.evaluateJavascript("window.setGameCovered?.(${!visible}); window.setGameInset?.($bottom)", null)
        }
    }

    // Our own loadUrl bypasses this callback. No navigation from the page gets through.
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse?
    {
        // Let WebView decode in-memory resources. The page policy limits what can use them.
        if (address.embedded(request.url.scheme, request.method, request.isForMainFrame, request.isRedirect)) {
            return null
        }
        if (!address.serves(request.url.toString(), request.method, request.isForMainFrame, request.isRedirect)) {
            return forbidden()
        }
        return try {
            val start = gamePageStart(covered = !visible).byteInputStream()
            WebResourceResponse("text/html", "utf-8", 200, "OK", GAME_HEADERS,
                SequenceInputStream(start, assets.open("games.html")))
        } catch (_: IOException) {
            forbidden()
        }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError)
    {
        if (web === view && request.isForMainFrame) {
            failed()
        }
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, answer: WebResourceResponse)
    {
        if (web === view && request.isForMainFrame) {
            failed()
        }
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean
    {
        if (web === view) {
            web = null
            gone()
        }
        return true
    }
}
