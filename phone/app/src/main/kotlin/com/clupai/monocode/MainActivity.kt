package com.clupai.monocode

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.lifecycleScope
import com.clupai.monocode.model.FakePhoneModel
import com.clupai.monocode.model.Screen
import com.clupai.monocode.ui.AppRoot
import com.clupai.monocode.ui.Locked
import com.clupai.monocode.ui.PhoneUi
import com.clupai.monocode.ui.receive
import com.clupai.monocode.ui.rememberPhoneUi
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity()
{
    /** Null while the keystore can't open the saved machines. */
    private val model get() = runCatching { (application as MonoApp).model }.getOrNull()
    private var demo = false
    /** A link that came while the keystore was closed; it is opened after "Try again". */
    private var waiting: Uri? = null
    private var locked = false
    private val app get() = application as MonoApp
    private var pending: AlertId? = null
    private var ui: PhoneUi? = null
    private var active = false
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { checkAlerts() }

    override fun onCreate(savedInstanceState: Bundle?)
    {
        // The app is dark on a light phone too, so its bars always need light signs.
        val bars = SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(bars, bars)
        super.onCreate(savedInstanceState)
        // Debug builds only: `adb shell am start -n com.clupai.monocode/.MainActivity --ez demo true`
        // shows sample data, for screenshots without a host.
        val debuggable = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        demo = debuggable && intent?.getBooleanExtra("demo", false) == true
        if (!demo) {
            // From the recent apps comes the link that once started it, long used.
            val old = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
            pending = when {
                savedInstanceState != null -> savedInstanceState.getBundle(ALERT)?.let { AlertId.read(it::getString) }
                old -> null
                else -> app.notifications.tapped(intent)
            }
            handle(when {
                savedInstanceState != null -> savedInstanceState.getString(WAITING)?.let(Uri::parse)
                old -> null
                else -> intent?.data
            })
        }
        val phone = if (demo) FakePhoneModel(Screen.Chats) else model
        locked = phone == null
        // The keystore can open between the two looks at it.
        if (!locked) {
            handle(waiting)
        }
        if (!demo && !locked && app.alerts.settings.configured) {
            model?.let { real ->
                real.watchAlerts()
                lifecycleScope.launch { real.canSendAlerts.collect { checkAlerts() } }
                lifecycleScope.launch { real.machines.collect { app.notifications.removeUnpaired(real) } }
            }
        }
        setContent {
            if (phone == null) {
                Locked(onRetry = { recreate() })
            } else {
                val state = rememberPhoneUi(phone)
                DisposableEffect(state) {
                    ui = state
                    if (active && !demo) {
                        app.alerts.visible = state
                        openPending()
                    }
                    onDispose {
                        if (app.alerts.visible === state) {
                            app.alerts.visible = null
                        }
                        ui = null
                    }
                }
                AppRoot(state, onExit = { finish() })
            }
        }
    }

    override fun onNewIntent(intent: Intent)
    {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!demo && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            app.notifications.tapped(intent)?.let {
                waiting = null
                pending = it
                openPending()
            }
            handle(intent.data)
            // The keystore opened since: show what the link asks.
            if (locked && model != null) {
                recreate()
            }
        }
    }

    private fun openPending()
    {
        val id = pending ?: return
        val state = ui ?: return
        if (active) {
            pending = null
            state.prepareForAlert()
            model?.openAlert(id.machine, id.chat)
        }
    }

    internal fun checkAlerts(allow: Boolean = false)
    {
        if (active && !demo && !locked) {
            model?.let { app.alerts.check(it, allow) { permission.launch(Manifest.permission.POST_NOTIFICATIONS) } }
        }
    }

    override fun onResume()
    {
        super.onResume()
        active = true
        if (!demo && !locked) {
            app.alerts.visible = ui
            openPending()
            checkAlerts()
            model?.let { app.notifications.removeEnded(it, lifecycleScope) }
        }
    }

    override fun onPause()
    {
        active = false
        app.alerts.visible = null
        super.onPause()
    }

    override fun onStart()
    {
        super.onStart()
        if (!demo && !locked) {
            model?.let {
                app.alerts.beforeResume(it)
                it.resume()
            }
        }
    }

    override fun onStop()
    {
        if (!demo && !locked) {
            model?.pause()
        }
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle)
    {
        super.onSaveInstanceState(outState)
        outState.putString(WAITING, waiting?.toString())
        outState.putBundle(ALERT, pending?.bundle())
    }

    private fun handle(data: Uri?)
    {
        // Opening the app from its icon brings no link, and leaves a waiting one alone.
        if (data?.scheme != "monocode") {
            return
        }
        val model = model
        waiting = if (model == null) data else null
        if (model == null) {
            return
        }
        // The same door as a scanned or pasted link, so a tapped one meets the same rules.
        model.receive(data)
    }

    private companion object
    {
        const val WAITING = "link-waiting"
        const val ALERT = "alert-waiting"
    }
}
