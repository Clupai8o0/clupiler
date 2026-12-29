package com.clupai.monocode.model

import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.WorkFolder
import com.clupai.monocode.core.ask
import com.clupai.monocode.core.retryDelay
import kotlin.concurrent.Volatile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.put

/** Whether the system may take the listening sockets of an app it suspends. */
internal expect val losesListeners: Boolean

@Serializable
data class LiveSite(val port: Int, val name: String, val folder: String)

@Serializable
private class Sites(val sites: List<LiveSite>)

class SiteList internal constructor(
    private val host: HostClient,
    private val scope: CoroutineScope,
    private val projectId: String,
    private val sessionId: String?,
    private val awake: StateFlow<Boolean> = MutableStateFlow(true),
)
{
    private val current = MutableStateFlow<List<LiveSite>?>(null)
    val sites: StateFlow<List<LiveSite>?> = current.asStateFlow()
    private var loading: Job? = null

    fun refresh()
    {
        if (loading?.isActive == true || !awake.value) {
            return
        }
        loading = scope.launch {
            current.value = try {
                host.ask("sites.list", Sites.serializer(), WorkFolder(projectId)) {
                    sessionId?.let { put("sessionId", it) }
                }.sites
            } catch (error: HostError) {
                // Without an answer, what ran a moment ago probably still does.
                current.value.takeIf { error.unsure } ?: emptyList()
            }
        }
    }
}

sealed interface LiveState
{
    data object Opening : LiveState
    /** A new instance means the browser needs to load the page again. */
    class Open(val url: String) : LiveState
    class Away(val url: String) : LiveState
    class Failed(val text: String, val request: String) : LiveState
}

internal class LiveSites(
    private val scope: CoroutineScope,
    private val rebind: Boolean = losesListeners,
    private val awake: StateFlow<Boolean> = MutableStateFlow(true),
)
{
    private val binding = Mutex()
    private var active: LivePage? = null

    fun open(host: HostClient, machine: String, projectId: String, sessionId: String?, url: String): LivePage?
    {
        val (port, address) = liveAddress(url) ?: return null
        close()
        return LivePage(scope, binding, host, machine, projectId, sessionId, port, address, rebind, awake).also {
            active = it
            it.retry()
        }
    }

    fun close()
    {
        active?.close()
        active = null
    }
}

@Serializable
internal class Tunnel(val id: String, val ports: List<Int>)

@Serializable
internal data class Frame(
    val c: Int,
    val open: Int? = null,
    val data: String? = null,
    val got: Int? = null,
    val end: Boolean = false,
    val close: Boolean = false,
)

@Serializable
internal class TunnelReply(val next: Long = 0, val frames: List<Frame> = emptyList(), val ended: Boolean = false)

internal class TunnelEnded : Exception()

/** One browser page, including sites on other ports it may call. */
class LivePage internal constructor(
    private val scope: CoroutineScope,
    private val binding: Mutex,
    private val host: HostClient,
    val machine: String,
    private val projectId: String,
    private val sessionId: String?,
    private val port: Int,
    private val url: String,
    private val rebind: Boolean,
    private val awake: StateFlow<Boolean>,
)
{
    /** The page sends this as `Clupiler/<key>` in its User-Agent, so another app can't use the ports. */
    val key = HostClient.newCommandId()
    private val current = MutableStateFlow<LiveState>(LiveState.Opening)
    val state: StateFlow<LiveState> = current.asStateFlow()
    @Volatile var ports: Set<Int> = emptySet()
        private set
    private var job: Job? = null
    private var closed = false
    private val resumed = Channel<Unit>(Channel.CONFLATED)

    fun isHere(url: String): Boolean
    {
        val port = livePort(url) ?: return false
        if (port !in ports) {
            return false
        }
        val host = url.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#')
            .substringBeforeLast(':').lowercase()
        return host == "localhost" || host.endsWith(".localhost") || host == "127.0.0.1" || host == "[::1]"
    }

    fun resume()
    {
        resumed.trySend(Unit)
    }

    fun retry()
    {
        if (closed) {
            return
        }
        job?.cancel()
        current.value = LiveState.Opening
        job = scope.launch(Dispatchers.Default.limitedParallelism(1)) {
            // A previous page may still be releasing the same listeners.
            binding.withLock {
                try {
                    while (isActive) {
                        current.value = LiveState.Opening
                        val command = HostClient.newCommandId()
                        val tunnel = connected(LiveState.Opening) {
                            host.ask("tunnel.open", Tunnel.serializer(), WorkFolder(projectId)) {
                                put("commandId", command)
                                put("port", port)
                                sessionId?.let { put("sessionId", it) }
                            }
                        }
                        try {
                            serve(tunnel)
                        } catch (_: TunnelEnded) {
                            continue
                        } finally {
                            ports = emptySet()
                            scope.launch {
                                try {
                                    if (awake.value) {
                                        host.ask("tunnel.close", JsonElement.serializer()) { put("id", tunnel.id) }
                                    }
                                } catch (_: HostError) {
                                    // Idle tunnels expire on the computer too.
                                }
                            }
                        }
                    }
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    currentCoroutineContext().ensureActive()
                    val text = when (error) {
                        is HostError -> inWords(error)
                        is PortBusy -> "Port $port is in use on this phone"
                        else -> "Couldn't open this page."
                    }
                    current.value = LiveState.Failed(text, askForSite(url))
                }
            }
        }
    }

    fun close()
    {
        closed = true
        job?.cancel()
    }

    private suspend fun <T> connected(online: LiveState, call: suspend () -> T): T
    {
        var failures = 0
        while (true) {
            try {
                if (!awake.value) {
                    awake.first { it }
                }
                val result = call()
                current.value = online
                return result
            } catch (error: HostError) {
                if (!error.unsure) {
                    throw error
                }
                if (!awake.value) {
                    continue
                }
                current.value = LiveState.Away(url)
                delay(retryDelay(failures++))
            }
        }
    }

    private suspend fun serve(tunnel: Tunnel)
    {
        val open = LiveState.Open(url)
        val sockets = SiteSockets(port, tunnel.ports, key, rebind, resumed)
        sockets.run(ready = {
            ports = it
            current.value = open
        }, send = { seq, frames ->
            val bytes = HostJson.encodeToJsonElement(ListSerializer(Frame.serializer()), frames)
            connected(open) {
                host.ask("tunnel.send", TunnelReply.serializer()) {
                    put("id", tunnel.id)
                    put("seq", seq)
                    put("frames", bytes)
                }
            }
        }, read = { from, timeout ->
            var wait = timeout
            connected(open) {
                host.ask("tunnel.read", TunnelReply.serializer()) {
                    put("id", tunnel.id)
                    put("from", from)
                    put("timeoutMs", wait)
                    // After a dropped call, learn at once whether the tunnel survived.
                    wait = 0
                }
            }
        })
    }
}
