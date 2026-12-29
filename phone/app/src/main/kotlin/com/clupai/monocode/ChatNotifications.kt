package com.clupai.monocode

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import com.clupai.monocode.model.ChatAlerts
import com.clupai.monocode.model.RealPhoneModel
import com.clupai.monocode.model.stillWaiting
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

internal fun AlertId.bundle() = Bundle().apply {
    putString("m", machine)
    putString("s", chat)
    putString("r", run)
    putString("q", request.toString())
}

private suspend fun <T> MonoApp.withChat(timeout: Long, action: suspend (ChatAlerts) -> T?): T? =
    withTimeoutOrNull(timeout) {
        withContext(Dispatchers.IO) {
            val client = ChatAlerts(AndroidPhoneStore(this@withChat))
            try {
                action(client)
            } finally {
                client.close()
            }
        }
    }

class ChatMessagingService : FirebaseMessagingService()
{
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onNewToken(token: String)
    {
        val app = application as MonoApp
        runBlocking(Dispatchers.Main) {
            if (app.alerts.received(token)) {
                app.model.renewAlerts()
            } else {
                app.alerts.checkRevoked()
            }
        }
    }

    override fun onMessageReceived(message: RemoteMessage)
    {
        val app = application as MonoApp
        val id = AlertId.read(message.data::get) ?: return
        if (!app.alerts.on) {
            runBlocking(Dispatchers.Main) { app.alerts.checkRevoked() }
            return
        }
        when (message.data["done"]) {
            "true" -> runBlocking(Dispatchers.Main) { app.notifications.withdraw(id, message.sentTime) }
            null -> receive(app, id, message.sentTime)
        }
    }

    // Keep the service's worker alive until delivery. Its binding expires after 20 seconds.
    private fun receive(app: MonoApp, id: AlertId, sentAt: Long) = runBlocking {
        if (withContext(Dispatchers.Main) { app.notifications.ignore(id, sentAt) }) {
            return@runBlocking
        }
        val lookup = app.withChat(15_000) { it.lookup(id.machine, id.chat, id.run, id.number) }
        if (lookup?.paired == false) {
            return@runBlocking
        }
        withContext(Dispatchers.Main) {
            if (app.alerts.on && !app.notifications.ignore(id, sentAt)) {
                app.notifications.deliver(id, alertContent(lookup), sentAt)
            }
        }
    }
}

class AlertAnswerReceiver : BroadcastReceiver()
{
    override fun onReceive(context: Context, intent: Intent)
    {
        val app = context.applicationContext as MonoApp
        val id = AlertId.read(intent::getStringExtra) ?: return
        val number = id.number ?: return
        val shown = intent.getStringExtra("shown") ?: return
        val allow = intent.getBooleanExtra("allow", false)
        if (!app.alerts.on) {
            return
        }
        val attempt = app.notifications.begin(id, intent) ?: return
        // goAsync keeps a cold process alive. Leave time in the broadcast window to report a failure.
        val pending = goAsync()
        CoroutineScope(Dispatchers.Main).launch {
            try {
                val unlocked = !app.getSystemService(KeyguardManager::class.java).isDeviceLocked
                val sent = unlocked && app.withChat(7_000) {
                    it.answer(id.machine, id.chat, id.run, number, allow, shown)
                } == true
                app.notifications.finish(id, attempt, sent)
            } finally {
                pending.finish()
            }
        }
    }
}

internal class ChatNotifications(private val app: MonoApp)
{
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val ended = app.getSharedPreferences("withdrawals", Context.MODE_PRIVATE)
    private val answers = AlertAnswers()
    private val proof by lazy {
        val prefs = app.getSharedPreferences("alerts", Context.MODE_PRIVATE)
        prefs.getString("tap", null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString("tap", it).apply()
        }
    }

    fun ignore(id: AlertId, sentAt: Long): Boolean =
        app.alerts.visible?.showingAlert(id) == true || app.alerts.unpaired(id.machine) ||
            outdated(sentAt, ended.getLong(id.tag, 0), shownAt(id))

    private fun shownAt(id: AlertId) =
        delivered().firstOrNull { it.tag == id.tag }?.notification?.extras?.getLong(SENT) ?: 0L

    private fun cancel(id: AlertId, sentAt: Long = 0)
    {
        answers.cancel(id.tag, sentAt)
        manager.cancel(id.tag, NOTICE)
    }

    fun withdraw(id: AlertId, sentAt: Long)
    {
        // FCM can deliver a withdrawal first. Keep only the tag and send time for the message lifetime.
        if (sentAt > 0) {
            val edit = ended.edit()
            for ((key, time) in ended.all) {
                if (time is Long && time < sentAt - 3_600_000) {
                    edit.remove(key)
                }
            }
            edit.putLong(id.tag, maxOf(sentAt, ended.getLong(id.tag, 0))).apply()
            if (shownAt(id) > sentAt) {
                return
            }
        }
        cancel(id, sentAt)
    }

    private fun delivered() = manager.activeNotifications.filter { it.id == NOTICE && it.notification.channelId == CHANNEL }

    fun clear()
    {
        answers.clear()
        delivered().forEach { manager.cancel(it.tag, NOTICE) }
    }

    fun removeUnpaired(phone: RealPhoneModel)
    {
        for (notice in delivered()) {
            val id = AlertId.read(notice.notification.extras::getString) ?: continue
            if (!phone.hasAlertMachine(id.machine)) {
                cancel(id)
            }
        }
    }

    fun removeEnded(phone: RealPhoneModel, scope: CoroutineScope)
    {
        val notices = delivered().associate { it.tag to it.notification.extras }
        val ids = notices.values.mapNotNull { AlertId.read(it::getString) }
        for ((machine, group) in ids.groupBy { it.machine }) {
            phone.refreshAlerts(machine) { rows ->
                scope.launch {
                    for (id in group) {
                        val waiting = if (rows.size >= 100 && rows.none { it.id == id.chat }) {
                            app.withChat(15_000) { it.check(machine, id.chat, id.run, id.request) }
                        } else {
                            stillWaiting(rows, id.chat, id.run, id.request)
                        }
                        if (waiting == false && shownAt(id) == notices[id.tag]?.getLong(SENT)) {
                            cancel(id)
                        }
                    }
                }
            }
        }
    }

    fun tapped(intent: Intent): AlertId?
    {
        // MainActivity is exported for links. Only our own immutable tap carries this installation's proof.
        if (intent.action?.startsWith(OPEN) != true || intent.getStringExtra("proof") != proof) {
            return null
        }
        return AlertId.read(intent::getStringExtra)?.takeIf { intent.action == OPEN + it.tag }
    }

    private fun tap(id: AlertId): PendingIntent
    {
        val intent = Intent(app, MainActivity::class.java).setAction(OPEN + id.tag)
            .putExtras(id.bundle()).putExtra("proof", proof)
        return PendingIntent.getActivity(app, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun button(id: AlertId, shown: String, version: String, allow: Boolean): Notification.Action
    {
        val intent = Intent(app, AlertAnswerReceiver::class.java).setAction("${id.tag}.$version.$allow")
            .putExtras(id.bundle()).putExtra("shown", shown).putExtra("allow", allow).putExtra("version", version)
        val send = PendingIntent.getBroadcast(app, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT)
        val action = Notification.Action.Builder(null, if (allow) "Allow" else "Deny", send)
        if (Build.VERSION.SDK_INT >= 31) {
            action.setAuthenticationRequired(true)
        }
        return action.build()
    }

    private fun plain() = Notification.Builder(app, CHANNEL)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentText(GENERIC)

    fun deliver(id: AlertId, content: AlertContent, sentAt: Long)
    {
        if (!answers.pending(id.tag)) {
            show(id, content, sentAt)
        }
    }

    private fun show(id: AlertId, content: AlertContent, sentAt: Long)
    {
        val extras = id.bundle().apply { putLong(SENT, sentAt) }
        val builder = plain()
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(plain().build())
            .setGroup(id.group)
            .setContentIntent(tap(id))
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setContentTitle(content.title.ifBlank { null })
            .setContentText(content.body)
            .setStyle(Notification.BigTextStyle().bigText(content.body))
        if (content.ended) {
            builder.setTimeoutAfter(4_000).setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
        }
        if (content.buttons) {
            val version = UUID.randomUUID().toString()
            extras.putString("version", version)
            builder.addAction(button(id, content.body, version, true))
            builder.addAction(button(id, content.body, version, false))
        }
        manager.notify(id.tag, NOTICE, builder.addExtras(extras).build())
    }

    fun begin(id: AlertId, intent: Intent): AlertAnswers.Attempt?
    {
        val version = intent.getStringExtra("version") ?: return null
        val notice = delivered().firstOrNull { it.tag == id.tag }?.notification ?: return null
        if (notice.extras.getString("version") != version) {
            return null
        }
        val attempt = answers.begin(id.tag, notice.extras.getLong(SENT)) ?: return null
        notice.actions?.forEach { it.actionIntent.cancel() }
        show(id, AlertContent("Sending your answer…"), attempt.sentAt)
        return attempt
    }

    fun finish(id: AlertId, attempt: AlertAnswers.Attempt, sent: Boolean)
    {
        if (!answers.finish(id.tag, attempt)) {
            return
        }
        if (sent) {
            cancel(id)
        } else if (app.alerts.on) {
            if (app.alerts.visible?.showingAlert(id) == true) {
                cancel(id)
                app.model.notice.value = FAILED
            } else if (!ignore(id, attempt.sentAt)) {
                show(id, AlertContent(FAILED), attempt.sentAt)
            }
        }
    }

    private companion object
    {
        const val NOTICE = 1
        const val SENT = "sent"
        const val OPEN = "open.chat."
    }
}
