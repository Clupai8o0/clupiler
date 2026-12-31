package com.clupai.monocode

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.clupai.monocode.model.RealPhoneModel
import com.clupai.monocode.ui.PhoneUi
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging

internal const val CHANNEL = "waiting"

internal data class AlertSettings(
    val configured: Boolean = false,
    val capable: Boolean = false,
    val denied: Boolean = false,
    val enabled: Boolean = false,
    val registering: Boolean = false,
    /** The last try to turn them on got nowhere. */
    val failed: Boolean = false,
) {
    val detail get() = when {
        !configured -> "Not set up in this build"
        denied -> "Off in Android settings"
        !capable && !enabled -> "Set up on your computer first"
        else -> null
    }
}

/** A saved "no" suppresses automatic requests, but the person can still press Allow later. */
internal fun shouldAsk(
    configured: Boolean, capable: Boolean, missing: Boolean, choice: Boolean?, automatic: Boolean = true, allow: Boolean = false,
): Boolean = configured && capable && missing && if (allow) choice != true else automatic && choice == null

internal class PhoneAlerts(private val app: MonoApp)
{
    private val prefs = app.getSharedPreferences("alerts", Context.MODE_PRIVATE)
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val store = AndroidPhoneStore(app)
    private val configured = listOf(BuildConfig.firebaseAppId, BuildConfig.firebaseApiKey, BuildConfig.firebaseProjectId,
        BuildConfig.firebaseSenderId).all { it.isNotBlank() }
    private var requesting = false
    private var deleting = false
    private var phone: RealPhoneModel? = null
    var visible: PhoneUi? = null
    var settings by mutableStateOf(AlertSettings(configured))
        private set

    init {
        if (configured) {
            val options = FirebaseOptions.Builder()
                .setApplicationId(BuildConfig.firebaseAppId)
                .setApiKey(BuildConfig.firebaseApiKey)
                .setProjectId(BuildConfig.firebaseProjectId)
                .setGcmSenderId(BuildConfig.firebaseSenderId)
                .build()
            FirebaseApp.initializeApp(app, options)
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "Chats that need you",
                NotificationManager.IMPORTANCE_HIGH))
        }
    }

    private val missing get() = Build.VERSION.SDK_INT >= 33 &&
        app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED

    private val blocked get() = !manager.areNotificationsEnabled() ||
        manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE

    private val wanted get() = configured && prefs.getBoolean("wanted", false) && !blocked
    val on get() = wanted && store.registered

    fun unpaired(machine: String) = phone?.hasAlertMachine(machine) == false

    // Android settings can change without the activity ever coming back.
    suspend fun checkRevoked()
    {
        if (!wanted && store.registered) {
            val model = runCatching { app.model }.getOrNull() ?: return
            disable(model)
            if (runCatching { !model.alertsEnabled }.getOrDefault(false)) {
                model.renewAlerts()
            }
        }
    }

    fun beforeResume(model: RealPhoneModel)
    {
        // Don't send a saved token when permission changed while the app was closed.
        if (!wanted && store.registered) {
            disable(model)
        }
    }

    fun check(model: RealPhoneModel, allow: Boolean, ask: () -> Unit)
    {
        phone = model
        if (!configured) {
            return
        }
        val capable = model.canSendAlerts.value
        val choice = if (prefs.contains("wanted")) prefs.getBoolean("wanted", false) else null
        // During setup the green page asks, once the person presses Allow.
        val automatic = model.setupGuide.value == null && model.feed.value.machines.any { it.loaded }
        if (shouldAsk(configured, capable, missing, choice, automatic, allow)) {
            // Keep the choice across process death, even if the system dialog was dismissed.
            prefs.edit().putBoolean("wanted", true).apply()
            ask()
            return
        }
        val denied = blocked && (!missing || choice == true)
        settings = AlertSettings(true, capable, denied, wanted && store.registered, wanted && requesting,
            settings.failed)
        if (allow) {
            setEnabled(true)
        } else if (!wanted) {
            disable(model)
        } else if (capable) {
            request(model)
        }
    }

    fun setEnabled(enabled: Boolean)
    {
        val model = phone ?: return
        // A "no" is always kept, also while Android settings already block them.
        if (!configured || enabled && (settings.denied || !settings.capable)) {
            return
        }
        prefs.edit().putBoolean("wanted", enabled).apply()
        if (enabled) {
            request(model)
        } else {
            settings = settings.copy(enabled = false, registering = false, failed = false)
            disable(model)
        }
    }

    // The token API is intentional. The installation-id API returns a different kind of address.
    @Suppress("DEPRECATION")
    private fun request(model: RealPhoneModel)
    {
        if (!wanted || requesting || deleting || !model.canSendAlerts.value) {
            return
        }
        requesting = true
        settings = settings.copy(registering = true, failed = false)
        prefs.edit().putBoolean("hasToken", true).apply()
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            requesting = false
            if (!wanted) {
                settings = settings.copy(enabled = false, registering = false)
                disable(model)
                return@addOnCompleteListener
            }
            if (task.isSuccessful) {
                received(task.result)
            }
            settings = settings.copy(enabled = store.registered, registering = false, failed = !store.registered)
        }
    }

    fun received(token: String): Boolean
    {
        if (wanted && !deleting && prefs.getBoolean("hasToken", false) &&
            runCatching { app.model.setAlerts(token, "google") }.getOrDefault(false)) {
            settings = settings.copy(enabled = true, failed = false)
            return true
        }
        return false
    }

    @Suppress("DEPRECATION")
    private fun disable(model: RealPhoneModel)
    {
        if (store.registered) {
            runCatching { model.alertsOff() }
            app.notifications.clear()
        }
        // If a token request is still on its way, let it finish before deleting its result.
        if (configured && !deleting && !requesting && prefs.getBoolean("hasToken", false)) {
            deleting = true
            FirebaseMessaging.getInstance().deleteToken().addOnCompleteListener { task ->
                deleting = false
                if (task.isSuccessful) {
                    prefs.edit().remove("hasToken").apply()
                }
                if (wanted) {
                    request(model)
                }
            }
        }
    }
}
