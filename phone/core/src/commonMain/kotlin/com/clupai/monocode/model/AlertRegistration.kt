package com.clupai.monocode.model

import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.Link
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
private class PushReceipt(val ok: Boolean)

/** Main-thread state. A wish is saved before it is sent, including the machines still owed an unregister. */
internal class AlertRegistration(private val store: PhoneStore, private val scope: CoroutineScope)
{
    private class Connection(val client: HostClient, val environment: String?)
    {
        var capable: Boolean? = null
    }

    private val online = mutableMapOf<String, Connection>()
    // An in-flight command can outlive a pause or a lost watch. Its successor must still wait for it.
    private val sending = mutableMapOf<String, Job>()
    private var version = 0L
    private val available = MutableStateFlow(false)
    val canSend = available.asStateFlow()
    val enabled: Boolean get() = store.get("alertToken") != null
    private var pending = runCatching {
        store.get("alertRemove")?.let { HostJson.decodeFromString<Set<String>>(it) }
    }.getOrNull().orEmpty()
    private var watching = enabled || pending.isNotEmpty()

    /** The iPhone also looks for capable machines before it has permission to send alerts. */
    fun watch()
    {
        if (!watching) {
            watching = true
            online.forEach { (id, connection) -> send(id, connection) }
        }
    }

    fun connected(machine: BoardMachine, environment: String?)
    {
        val connection = Connection(machine.client, environment)
        online[machine.id] = connection
        publish()
        if (watching) {
            send(machine.id, connection)
        }
    }

    fun keep(machines: List<FeedMachine>)
    {
        if (online.keys.removeAll { id -> machines.none { it.id == id && it.link == Link.Online && !it.outdated } }) {
            publish()
        }
    }

    private fun publish()
    {
        available.value = online.values.any { it.capable == true }
    }

    fun set(token: String, environment: String): Boolean
    {
        if (!token.matches(Regex("[a-fA-F0-9]{32,200}")) ||
            environment != "development" && environment != "production") {
            return false
        }
        if (store.get("alertToken") == token && store.get("alertEnvironment") == environment) {
            return true
        }
        return change(token, environment, emptySet())
    }

    fun off(machines: Set<String>): Boolean
    {
        if (!enabled) {
            return true
        }
        return change(null, null, machines)
    }

    private fun change(token: String?, environment: String?, remove: Set<String>): Boolean
    {
        try {
            store.put(mapOf("alertToken" to token, "alertEnvironment" to environment,
                "alertRemove" to remove.takeIf { it.isNotEmpty() }?.let { HostJson.encodeToString(it) }))
        } catch (_: Exception) {
            return false
        }
        version++
        pending = remove
        watching = true
        online.forEach { (id, connection) -> send(id, connection) }
        return true
    }

    private fun send(id: String, connection: Connection)
    {
        val before = sending[id]
        val wish = version
        fun current() = online[id] === connection && wish == version
        // Never let a slow register land after an unregister. Coalesce changes queued behind it.
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                before?.join()
                if (!current()) {
                    return@launch
                }
                val client = connection.client
                if (connection.capable == null) {
                    val host = client.describe()
                    if (online[id] !== connection ||
                        connection.environment != null && host.environmentId != connection.environment) {
                        return@launch
                    }
                    connection.capable = "push" in host.capabilities
                    publish()
                }
                if (!current()) {
                    return@launch
                }
                val token = store.get("alertToken")
                val environment = store.get("alertEnvironment")
                if (token != null && environment != null && connection.capable == true) {
                    client.ask("push.register", PushReceipt.serializer(), buildJsonObject {
                        put("token", token)
                        put("environment", environment)
                    })
                } else if (id in pending && client.ask("push.unregister", PushReceipt.serializer(),
                        buildJsonObject {}).ok && current()) {
                    val left = pending - id
                    store.put(mapOf("alertRemove" to left.takeIf { it.isNotEmpty() }?.let { HostJson.encodeToString(it) }))
                    pending = left
                }
            } catch (_: Exception) {
                // No host error or token goes to the UI or logs. The next connection tries again.
            } finally {
                if (sending[id] === coroutineContext[Job]) {
                    sending.remove(id)
                }
            }
        }
        sending[id] = job
        job.start()
    }
}
