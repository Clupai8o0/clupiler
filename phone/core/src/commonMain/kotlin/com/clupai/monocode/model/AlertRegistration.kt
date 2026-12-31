package com.clupai.monocode.model

import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.Pairing
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
private class PushReceipt(val ok: Boolean)

/** The machine knows both as one phone, whatever each pairing is called here. */
private fun Pairing.samePhone(other: Pairing?): Boolean
{
    val mine = relay ?: return false
    return mine.phoneKey == other?.relay?.phoneKey && mine.machineKey == other.relay.machineKey
}

/** Main-thread state. A wish is saved before it is sent, and so is which machines may have the token. */
internal class AlertRegistration(
    private val store: PhoneStore,
    private val scope: CoroutineScope,
    private val kind: String = APPLE,
    private val connect: (Pairing) -> HostClient = ::HostClient,
) {
    private class Connection(val client: HostClient, val environment: String?, val pairing: Pairing?)
    {
        var capable: Boolean? = null
        /** It answered, or the question got nowhere. */
        var asked = false
    }

    private val capability: String? = when (kind) {
        APPLE -> "push"
        GOOGLE -> "push.google"
        else -> null
    }
    private val online = mutableMapOf<String, Connection>()
    // An in-flight command can outlive a pause or a lost watch. Its successor must still wait for it.
    private val sending = mutableMapOf<String, Job>()
    private var version = 0L
    private val available = MutableStateFlow(false)
    val canSend = available.asStateFlow()
    private val unanswered = MutableStateFlow(false)
    /** A connected machine has yet to say whether it can send alerts. */
    val asking = unanswered.asStateFlow()
    val enabled: Boolean
        get() {
            val token = store.get("alertToken") ?: return false
            val environment = store.get("alertEnvironment") ?: return false
            return valid(token, environment)
        }
    // The machines that may have this phone's token. Written before they get it, dropped once they say it is gone.
    private var holders = saved<Set<String>>("alertHolders").orEmpty()
    // Taken off this phone while they may have it. Each pairing is kept only to have the token removed.
    private var leaving = saved<List<Pairing>>("alertLeaving").orEmpty()
    private var watching = enabled || holders.isNotEmpty()
    private var telling: Job? = null

    /** The phone also looks for capable machines before it has permission to send alerts. */
    fun watch()
    {
        if (!watching) {
            watching = true
            online.forEach { (id, connection) -> send(id, connection) }
        }
    }

    fun connected(machine: BoardMachine, environment: String?, pairing: Pairing? = null)
    {
        val connection = Connection(machine.client, environment, pairing)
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

    private inline fun <reified T> saved(key: String): T? =
        runCatching { store.get(key)?.let { HostJson.decodeFromString<T>(it) } }.getOrNull()

    private fun remember(holders: Set<String>, leaving: List<Pairing> = this.leaving)
    {
        val next = mapOf(
            "alertHolders" to holders.takeIf { it.isNotEmpty() }?.let { HostJson.encodeToString(it) },
            "alertLeaving" to leaving.takeIf { it.isNotEmpty() }?.let { HostJson.encodeToString(it) },
        )
        if (next.any { (key, value) -> store.get(key) != value }) {
            store.put(next)
        }
        this.holders = holders
        this.leaving = leaving
    }

    /** Called after its pairing is gone, which may have cleared the store: this writes back who still has to hear it. */
    fun leave(id: String, pairing: Pairing)
    {
        online.remove(id)
        publish()
        val told = id !in holders
        val rest = holders - id
        val tell = if (told) leaving else leaving + pairing
        try {
            remember(rest, tell)
        } catch (_: Exception) {
            // Not saved, but it is still asked now and at each resume until the app closes.
            holders = rest
            leaving = tell
        }
        if (told) {
            return
        }
        val before = listOfNotNull(telling, sending[id])
        telling = scope.launch {
            before.joinAll()
            tell(listOf(pairing))
        }
    }

    /** One try for each machine that still has to hear it. */
    fun tellLeft()
    {
        if (leaving.isNotEmpty() && telling?.isActive != true) {
            telling = scope.launch { tell(leaving) }
        }
    }

    private suspend fun tell(machines: List<Pairing>)
    {
        for (pairing in machines) {
            val client = connect(pairing)
            try {
                val gone = try {
                    withTimeoutOrNull(20_000) {
                        client.ask("push.unregister", PushReceipt.serializer(), buildJsonObject {}).ok
                    } == true
                } catch (_: HostError.Unauthorized) {
                    // It no longer knows this phone, and its token went with that.
                    true
                }
                if (gone) {
                    remember(holders, leaving - pairing)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // Away, or it couldn't do it now. The next resume asks again.
            } finally {
                client.rest()
            }
        }
    }

    private fun publish()
    {
        available.value = online.values.any { it.capable == true }
        unanswered.value = online.values.any { it.capable == null && !it.asked }
    }

    private fun valid(token: String, environment: String): Boolean = when (kind) {
        APPLE -> (environment == "development" || environment == "production") && APPLE_TOKEN.matches(token)
        GOOGLE -> environment == GOOGLE && GOOGLE_TOKEN.matches(token)
        else -> false
    }

    fun set(token: String, environment: String): Boolean
    {
        if (!valid(token, environment)) {
            return false
        }
        if (store.get("alertToken") == token && store.get("alertEnvironment") == environment) {
            return true
        }
        return change(token, environment)
    }

    fun off(): Boolean =
        store.get("alertToken") == null && store.get("alertEnvironment") == null || change(null, null)

    private fun change(token: String?, environment: String?): Boolean
    {
        try {
            store.put(mapOf("alertToken" to token, "alertEnvironment" to environment))
        } catch (_: Exception) {
            return false
        }
        version++
        watching = true
        online.forEach { (id, connection) -> send(id, connection) }
        return true
    }

    /** A token can rotate with the app asleep. Only reconnect machines that already had it. */
    suspend fun renew(machines: List<SavedMachine>)
    {
        withTimeoutOrNull(12_000) {
            for (machine in machines) {
                if (machine.id in holders && machine.id !in online && machine.environment != null) {
                    val client = connect(machine.pairing)
                    send(machine.id, Connection(client, machine.environment, machine.pairing), this)
                }
            }
        }
    }

    private fun send(id: String, connection: Connection, temporary: CoroutineScope? = null)
    {
        val before = sending[id]
        val wish = version
        fun connected() = if (temporary == null) online[id] === connection else id in holders && id !in online
        fun current() = connected() && wish == version
        // Never let a slow register land after an unregister. Coalesce changes queued behind it.
        val job = (temporary ?: scope).launch(start = CoroutineStart.LAZY) {
            try {
                before?.join()
                if (!current()) {
                    return@launch
                }
                val client = connection.client
                if (connection.capable == null) {
                    val host = client.describe()
                    if (!connected() ||
                        connection.environment != null && host.environmentId != connection.environment) {
                        return@launch
                    }
                    connection.capable = capability != null && capability in host.capabilities
                    publish()
                }
                if (!current()) {
                    return@launch
                }
                val token = store.get("alertToken")
                val environment = store.get("alertEnvironment")
                if (token != null && environment != null && valid(token, environment) && connection.capable == true) {
                    // Paired again after it was taken off: a late goodbye would end the new registration.
                    if (leaving.any { it.samePhone(connection.pairing) }) {
                        telling?.join()
                        if (!current()) {
                            return@launch
                        }
                    }
                    remember(holders + id, leaving.filterNot { it.samePhone(connection.pairing) })
                    client.ask("push.register", PushReceipt.serializer(), buildJsonObject {
                        put("token", token)
                        put("environment", environment)
                    })
                } else if (token == null && id in holders &&
                    client.ask("push.unregister", PushReceipt.serializer(), buildJsonObject {}).ok && current()) {
                    remember(holders - id)
                }
            } catch (_: Exception) {
                // No host error or token goes to the UI or logs. The next connection tries again.
            } finally {
                if (current() && !connection.asked) {
                    connection.asked = true
                    publish()
                }
                if (temporary != null) {
                    connection.client.rest()
                }
                if (sending[id] === coroutineContext[Job]) {
                    sending.remove(id)
                }
            }
        }
        sending[id] = job
        job.start()
    }

    internal companion object
    {
        const val APPLE = "apple"
        const val GOOGLE = "google"
        private val APPLE_TOKEN = Regex("[a-fA-F0-9]{32,200}")
        private val GOOGLE_TOKEN = Regex("[A-Za-z0-9_:.~%-]{32,4096}")
    }
}
