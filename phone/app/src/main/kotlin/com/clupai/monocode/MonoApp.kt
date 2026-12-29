package com.clupai.monocode

import android.app.Application
import android.os.Build
import com.clupai.monocode.model.RealPhoneModel
import java.io.File

/** Holds the one model so it outlives activity restarts (rotation, theme change). */
class MonoApp : Application()
{
    internal lateinit var alerts: PhoneAlerts
        private set
    internal val notifications by lazy { ChatNotifications(this) }

    override fun onCreate()
    {
        super.onCreate()
        alerts = PhoneAlerts(this)
    }

    val model: RealPhoneModel by lazy {
        RealPhoneModel(AndroidPhoneStore(this), File(filesDir, "host-cache").path, Build.MODEL,
            chatsFirst = true, alertKind = "google")
    }
}
