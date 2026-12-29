package com.clupai.monocode.model

import com.clupai.monocode.core.SESSION_WATCH_MAX_MS
import io.ktor.network.selector.SelectorManager
import io.ktor.network.sockets.ServerSocket
import io.ktor.network.sockets.Socket
import io.ktor.network.sockets.aSocket
import io.ktor.network.sockets.openReadChannel
import io.ktor.network.sockets.openWriteChannel
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readAvailable
import io.ktor.utils.io.writeFully
import kotlin.io.encoding.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.io.Buffer
import kotlinx.io.readByteArray

private const val WINDOW = 512 * 1024
private const val PIECE = 32 * 1024
internal class PortBusy : Exception()

/** Read only through the first header. Keep every byte, including any body we read along with it. */
private suspend fun ByteReadChannel.checked(key: String): ByteArray?
{
    val bytes = ByteArray(PIECE)
    var size = 0
    while (size < bytes.size) {
        val n = readAvailable(bytes, size, bytes.size - size)
        if (n < 0) {
            return null
        }
        val start = maxOf(0, size - 3)
        size += n
        for (i in start..size - 4) {
            if (bytes[i] == 13.toByte() && bytes[i + 1] == 10.toByte() &&
                bytes[i + 2] == 13.toByte() && bytes[i + 3] == 10.toByte()) {
                val fields = bytes.decodeToString(0, i).split("\r\n").drop(1)
                val agent = fields.singleOrNull { it.startsWith("User-Agent:", ignoreCase = true) }
                return if (agent?.contains(key) == true) bytes.copyOf(size) else null
            }
        }
    }
    return null
}

/** All the bookkeeping runs on one dispatcher, even while individual sockets wait for space. */
internal class SiteSockets(
    private val asked: Int,
    private val ports: List<Int>,
    private val key: String?,
    private val resumed: Channel<Unit>,
)
{
    private val selector = SelectorManager(Dispatchers.IO)
    private val listeners = mutableListOf<ServerSocket>()
    private val links = mutableMapOf<Int, Link>()
    private val outgoing = Channel<Frame>(256)
    private var serial = 0

    suspend fun run(
        ready: (Set<Int>) -> Unit,
        send: suspend (Long, List<Frame>) -> TunnelReply,
        read: suspend (Long, Long) -> TunnelReply,
    )
    {
        try {
            coroutineScope {
                ready(bind())
                launch { sendAll(send) }
                var from = 0L
                var check = false
                while (isActive) {
                    val pending = async { read(from, if (check) 0 else SESSION_WATCH_MAX_MS) }
                    val answer = select<TunnelReply?> {
                        resumed.onReceive { null }
                        pending.onAwait { it }
                    }
                    if (answer == null) {
                        pending.cancelAndJoin()
                        // A suspended iPhone may have lost the listening descriptors.
                        if (key == null) {
                            unbind()
                            ready(bind())
                        }
                        check = true
                        continue
                    }
                    check = false
                    if (answer.ended) {
                        throw TunnelEnded()
                    }
                    for (frame in answer.frames) {
                        links[frame.c]?.take(frame)
                    }
                    from = answer.next
                }
            }
        } finally {
            unbind()
            selector.close()
        }
    }

    private fun unbind()
    {
        listeners.forEach { it.dispose() }
        listeners.clear()
    }

    private suspend fun CoroutineScope.bind(): Set<Int>
    {
        val bound = mutableSetOf<Int>()
        for (port in (listOf(asked) + ports).distinct().filter { it in 1024..65535 }.take(16)) {
            val first = listeners.size
            if (!listen("127.0.0.1", port) || (!listen("::1", port) && ipv6Available())) {
                // Another app must not receive the page if localhost resolves to IPv6 first.
                if (listeners.size > first) {
                    listeners.removeLast().dispose()
                }
                if (port == asked) {
                    throw PortBusy()
                }
                continue
            }
            bound += port
        }
        return bound
    }

    private suspend fun ipv6Available(): Boolean
    {
        return try {
            aSocket(selector).tcp().bind("::1", 0).dispose()
            true
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            false
        }
    }

    private suspend fun CoroutineScope.listen(address: String, port: Int): Boolean
    {
        val server = try {
            aSocket(selector).tcp().bind(address, port) { reuseAddress = true }
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            return false
        }
        listeners.add(server)
        val owner = this
        launch {
            try {
                while (isActive) {
                    val socket = server.accept()
                    if (links.size >= 128) {
                        socket.dispose()
                        continue
                    }
                    val link = Link(++serial, port, socket)
                    links[link.c] = link
                    link.job = owner.launch(start = CoroutineStart.UNDISPATCHED) { link.carry() }
                }
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                if (server in listeners && key != null) {
                    throw TunnelEnded()
                }
                // A suspended iPhone listens again when it comes back. Any other failure has to recover by itself.
                delay(1_000)
                if (server in listeners) {
                    resumed.trySend(Unit)
                }
            }
        }
        return true
    }

    private suspend fun sendAll(send: suspend (Long, List<Frame>) -> TunnelReply)
    {
        var seq = 0L
        while (true) {
            val batch = mutableListOf(outgoing.receive())
            delay(3)
            // Each piece is at most 32 KiB before encoding.
            var pieces = batch.count { it.data != null }
            while (pieces < WINDOW / PIECE && batch.size < 256) {
                val next = outgoing.tryReceive().getOrNull() ?: break
                batch.add(next)
                if (next.data != null) {
                    pieces++
                }
            }
            if (send(++seq, batch).ended) {
                throw TunnelEnded()
            }
        }
    }

    private inner class Link(val c: Int, val port: Int, val socket: Socket)
    {
        lateinit var job: Job
        private val input = Channel<Unit>(Channel.CONFLATED)
        private val credit = Channel<Unit>(Channel.CONFLATED)
        private val buffer = Buffer()
        private var remoteEnd = false
        private var room = WINDOW
        private var received = 0

        fun take(frame: Frame)
        {
            if (frame.close) {
                job.cancel()
                return
            }
            frame.got?.let {
                require(it in 1..WINDOW - room)
                room += it
                credit.trySend(Unit)
            }
            frame.data?.let {
                val data = Base64.decode(it)
                require(!remoteEnd && data.size <= WINDOW - received)
                received += data.size
                buffer.write(data)
            }
            if (frame.end) {
                remoteEnd = true
            }
            input.trySend(Unit)
        }

        suspend fun carry()
        {
            var opened = false
            var finished = false
            try {
                val source = socket.openReadChannel()
                val sink = socket.openWriteChannel(autoFlush = true)
                val head = if (key == null) null else withTimeoutOrNull(10_000) { source.checked(key) }
                if (key != null && head == null) {
                    sink.writeFully("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encodeToByteArray())
                    sink.flushAndClose()
                    finished = true
                    return
                }
                room -= head?.size ?: 0
                outgoing.send(Frame(c, open = port, data = head?.let { Base64.encode(it) }))
                opened = true
                coroutineScope {
                    launch {
                        while (true) {
                            input.receive()
                            while (buffer.size > 0) {
                                val data = buffer.readByteArray(minOf(PIECE, buffer.size.toInt()))
                                sink.writeFully(data)
                                received -= data.size
                                outgoing.send(Frame(c, got = data.size))
                            }
                            if (remoteEnd) {
                                sink.flushAndClose()
                                break
                            }
                        }
                    }
                    val bytes = ByteArray(PIECE)
                    while (true) {
                        while (room == 0) {
                            credit.receive()
                        }
                        val n = source.readAvailable(bytes, 0, minOf(room, bytes.size))
                        if (n < 0) {
                            outgoing.send(Frame(c, end = true))
                            break
                        }
                        if (n > 0) {
                            room -= n
                            outgoing.send(Frame(c, data = Base64.encode(bytes, 0, n)))
                        }
                    }
                }
                finished = true
            } catch (_: Exception) {
                if (opened && currentCoroutineContext().isActive) {
                    outgoing.send(Frame(c, close = true))
                }
            } finally {
                links.remove(c)
                if (!finished) {
                    socket.socketContext.cancelChildren()
                }
                socket.dispose()
            }
        }
    }
}
