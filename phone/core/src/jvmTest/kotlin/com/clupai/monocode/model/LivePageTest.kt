package com.clupai.monocode.model

import com.clupai.monocode.core.HostJson
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import kotlin.concurrent.thread
import kotlin.io.encoding.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.io.IOException
import kotlinx.serialization.json.jsonArray
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

private val loopback = InetAddress.getByName("127.0.0.1")
private fun listener(port: Int = 0) = ServerSocket(port, 10, loopback)
private fun freePort() = listener().use { it.localPort }

class LivePageTest
{
    /** A second local port stands in for the computer. Lose answers only after acting on the request. */
    private class Machine(val port: Int, val other: Int = port, val lose: Boolean = false, val target: Int? = null) : Closeable
    {
        val server = listener().apply { soTimeout = 8000 }
        val answers = Channel<Frame>(Channel.UNLIMITED)
        val sockets = ConcurrentHashMap<Int, Socket>()
        val windows = ConcurrentHashMap<Int, Semaphore>()
        @Volatile var ended = false
        private var last: Frame? = null
        private var at = 0L
        private var seq = 0L
        private var lostRead = false
        private var lostSend = false

        val hub = FakeHub { method, params ->
            when (method) {
                "tunnel.open" -> {
                    at = 0
                    seq = 0
                    last = null
                    ended = false
                    val id = params.text("commandId")
                    """{"id":"$id","ports":[$port,$other]}"""
                }
                "tunnel.read" -> {
                    if (ended) {
                        """{"ended":true}"""
                    } else {
                        if (params.text("from").toLong() == at) {
                            last = withTimeoutOrNull(params.text("timeoutMs").toLong()) { answers.receive() }
                            if (last != null) {
                                at++
                            }
                        }
                        if (lose && last != null && !lostRead) {
                            lostRead = true
                            throw IOException("lost read")
                        }
                        HostJson.encodeToString(TunnelReply.serializer(), TunnelReply(at, listOfNotNull(last)))
                    }
                }
                "tunnel.send" -> {
                    if (params.text("seq").toLong() > seq) {
                        seq++
                        for (item in params.getValue("frames").jsonArray) {
                            send(HostJson.decodeFromJsonElement(Frame.serializer(), item))
                        }
                    }
                    if (lose && !lostSend) {
                        lostSend = true
                        throw IOException("lost send")
                    }
                    "{}"
                }
                "tunnel.close" -> "{}"
                else -> error(method)
            }
        }

        private fun send(frame: Frame)
        {
            val c = frame.c
            if (frame.open != null) {
                val socket = Socket(loopback, target ?: server.localPort)
                sockets[c] = socket
                val credit = Semaphore(512 * 1024)
                windows[c] = credit
                thread(isDaemon = true) {
                    val bytes = ByteArray(32768)
                    try {
                        while (true) {
                            val n = socket.getInputStream().read(bytes)
                            if (n < 0) {
                                answers.trySend(Frame(c, end = true))
                                break
                            }
                            credit.acquire(n)
                            if (socket.isClosed) {
                                break
                            }
                            answers.trySend(Frame(c, data = Base64.encode(bytes, 0, n)))
                        }
                    } catch (_: java.io.IOException) {
                        answers.trySend(Frame(c, close = true))
                    }
                }
            }
            val socket = sockets.getValue(c)
            frame.got?.let { windows.getValue(c).release(it) }
            frame.data?.let {
                val bytes = Base64.decode(it)
                socket.getOutputStream().write(bytes)
                answers.trySend(Frame(c, got = bytes.size))
            }
            if (frame.end) {
                socket.shutdownOutput()
            }
            if (frame.close) {
                socket.close()
            }
        }

        override fun close()
        {
            server.close()
            sockets.values.forEach { it.close() }
            windows.values.forEach { it.release(512 * 1024) }
        }
    }

    private fun request(key: String) = "GET /hi HTTP/1.1\r\nHost: localhost\r\nuser-AGENT: Browser Clupiler/$key\r\n\r\n"

    private suspend fun LivePage.open(): LiveState.Open = withTimeout(8000) {
        val now = state.first { it is LiveState.Open || it is LiveState.Failed }
        check(now is LiveState.Open) { (now as LiveState.Failed).text }
        now
    }

    @Test fun addresses()
    {
        val site = LiveSite(5173, "node", "web")
        assertEquals("node in web", site.detail)
        val urls = listOf(site.url, "http://[::1]:5173/", site.url + "a", site.url + "?q", "http://localhost:4000")
        val links = urls.map { ChatItem(it, it, "", ItemKind.Local, url = it) }
        val items = ChatItems(emptyList(), emptyList(), links, emptyList())
        assertEquals(links.drop(2), items.linksBesides(listOf(site)))
        for (name in listOf("localhost", "127.2.3.4", "0.0.0.0", "[::1]")) {
            assertEquals(5173 to "http://localhost:5173/a%20b?q=1#id", liveAddress("HTTP://$name:5173/a b?q=1#id"))
        }
        assertEquals(5173 to "http://shop.localhost:5173/", liveAddress("http://Shop.localhost:5173/"))
        for (url in listOf("https://localhost:5173", "http://localhost", "http://localhost:80",
            "http://localhost:65536", "http://localhost:5173@example.test", "http://127.0.0.999:8000")) {
            assertNull(livePort(url))
        }
    }

    @Test fun loadsHttpWithTheOriginalHostAndSkipsAnUnavailableExtraPort() = modelTest { scope ->
        MockWebServer().use { web ->
            web.start(loopback, 0)
            web.enqueue(MockResponse().setHeader("Connection", "close").setBody("running"))
            Machine(freePort(), web.port, target = web.port).use { machine ->
                val port = machine.port
                val page = LiveSites(scope).open(machine.hub.host, "one", "p", null, "http://0.0.0.0:$port/a?b=c")!!
                val request = URI(page.open().url).toURL().openConnection()
                assertFalse(page.isHere("http://localhost:${web.port}"))
                assertFalse(page.isHere("http://127.0.0.2:$port"))
                request.readTimeout = 5000
                request.setRequestProperty("User-Agent", "Browser Clupiler/${page.key}")
                assertEquals("running", request.getInputStream().bufferedReader().use { it.readText() })
                val seen = web.takeRequest()
                assertEquals("/a?b=c", seen.path)
                assertEquals("localhost:$port", seen.getHeader("Host"))
                page.close()
                until { machine.hub.calls("tunnel.close").isNotEmpty() }
            }
        }
    }

    @Test fun checksHeadersAndCarriesAnUpgradeAcrossLostAnswers() = modelTest { scope ->
        Machine(freePort(), lose = true).use { machine ->
            val port = machine.port
            val page = LiveSites(scope).open(machine.hub.host, "one", "p", "s", "http://[::1]:$port/hi")!!
            assertEquals("http://localhost:$port/hi", page.open().url)
            assertTrue(page.isHere("http://localhost:$port/again"))
            assertFalse(page.isHere("http://localhost:81"))
            Socket(loopback, port).use { client ->
                client.soTimeout = 5000
                client.getOutputStream().write(request("wrong").replace("Host: localhost", "X: " + page.key).toByteArray())
                assertTrue(client.getInputStream().bufferedReader().readLine().contains("403"))
            }
            assertTrue(machine.hub.calls("tunnel.send").isEmpty())
            Socket(loopback, port).use { client ->
                client.soTimeout = 8000
                val head = request(page.key).replace("Host:", "Upgrade: websocket\r\nHost:") + "first"
                val reply = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n"
                client.getOutputStream().write(head.toByteArray())
                machine.server.accept().use { server ->
                    server.soTimeout = 8000
                    assertEquals(head, server.getInputStream().readNBytes(head.length).decodeToString())
                    server.getOutputStream().write(reply.toByteArray())
                    assertEquals(reply, client.getInputStream().readNBytes(reply.length).decodeToString())
                    client.getOutputStream().write(byteArrayOf(0, -1, 10))
                    client.shutdownOutput()
                    assertArrayEquals(byteArrayOf(0, -1, 10), server.getInputStream().readBytes())
                    server.getOutputStream().write(123)
                    server.shutdownOutput()
                    assertArrayEquals(byteArrayOf(123), client.getInputStream().readBytes())
                }
            }
            val sends = machine.hub.calls("tunnel.send")
            assertEquals(sends[0], sends[1])
            val reads = machine.hub.calls("tunnel.read")
            assertEquals(reads[0].text("from"), reads[1].text("from"))
            page.close()
            until { machine.hub.calls("tunnel.close").isNotEmpty() }
        }
    }

    @Test fun transfersLargeBodiesWhileAnotherReaderStallsAndClosesBusySockets() = modelTest { scope ->
        Machine(freePort(), freePort()).use { machine ->
            val port = machine.port
            val page = LiveSites(scope).open(machine.hub.host, "one", "p", null, "http://localhost:$port")!!
            page.open()
            val head = request(page.key).toByteArray()
            val bytes = head + ByteArray(5 * 1024 * 1024 + 5) { (it * 7).toByte() }
            Socket(loopback, port).use { slow ->
                slow.receiveBufferSize = 4096
                slow.getOutputStream().write(head)
                machine.server.accept().use { blocked ->
                    val stuck = scope.async(Dispatchers.IO) {
                        runCatching { blocked.getOutputStream().write(bytes) }
                    }
                    delay(150)
                    Socket(loopback, machine.other).use { fast ->
                        fast.soTimeout = 10000
                        fast.getOutputStream().write(bytes, 0, head.size)
                        machine.server.accept().use { server ->
                            server.soTimeout = 10000
                            val echo = scope.async(Dispatchers.IO) {
                                val body = server.getInputStream().readBytes()
                                server.getOutputStream().write(body)
                                server.shutdownOutput()
                            }
                            fast.getOutputStream().write(bytes, head.size, bytes.size - head.size)
                            fast.shutdownOutput()
                            assertArrayEquals(bytes, fast.getInputStream().readBytes())
                            echo.await()
                        }
                    }
                    assertTrue(machine.windows.getValue(1).availablePermits() < 32768)
                    page.close()
                    until { machine.hub.calls("tunnel.close").isNotEmpty() }
                    blocked.close()
                    stuck.await()
                }
            }
            listener(port).close()
        }
    }

    @Test fun waitsForTheForegroundBeforeReconnecting() = modelTest { scope ->
        Machine(freePort()).use { machine ->
            val awake = MutableStateFlow(true)
            val sites = LiveSites(scope, rebind = true, awake = awake)
            val page = sites.open(machine.hub.host, "one", "p", null, "http://localhost:${machine.port}")!!
            val first = page.open()
            until { machine.hub.calls("tunnel.read").isNotEmpty() }
            awake.value = false
            machine.ended = true
            SiteList(machine.hub.host, scope, "p", null, awake).refresh()
            page.resume()
            delay(100)
            assertTrue(machine.hub.calls("sites.list").isEmpty())
            assertEquals(1, machine.hub.calls("tunnel.read").size)
            awake.value = true
            withTimeout(5000) { page.state.first { it is LiveState.Open && it !== first } }
            page.close()
            until { machine.hub.calls("tunnel.close").size == 2 }
        }
    }

    @Test fun busyPortRetryResumeAndReplacement() = modelTest { scope ->
        listener().use { busy ->
            Machine(busy.localPort).use { machine ->
                val sites = LiveSites(scope)
                val port = machine.port
                val url = "http://localhost:$port"
                val page = sites.open(machine.hub.host, "one", "p", null, url)!!
                val failed = withTimeout(5000) { page.state.first { it is LiveState.Failed } } as LiveState.Failed
                assertEquals("Port $port is in use on this phone", failed.text)
                assertEquals(askForSite(url), failed.request)
                busy.close()
                page.retry()
                val first = page.open()
                machine.ended = true
                page.resume()
                withTimeout(5000) { page.state.first { it is LiveState.Open && it !== first } }
                val replacement = sites.open(machine.hub.host, "one", "p", null, url)!!
                replacement.open()
                assertNotEquals(page.key, replacement.key)
                replacement.close()
                until { machine.hub.calls("tunnel.close").size == 4 }
            }
        }
    }

    @Test fun aLostAnswerKeepsTheSitesButARefusalClearsThem() = modelTest { scope ->
        var answer: () -> String = { """{"sites":[{"port":5173,"name":"node","folder":"web"}]}""" }
        val hub = FakeHub { _, _ -> answer() }
        val list = SiteList(hub.host, scope, "p", null)
        suspend fun refresh()
        {
            val calls = hub.calls("sites.list").size
            until {
                list.refresh()
                hub.calls("sites.list").size > calls
            }
        }
        refresh()
        val sites = withTimeout(3000) { list.sites.first { it != null } }
        assertEquals(5173, sites!!.single().port)
        answer = { throw IOException("lost") }
        refresh()
        // The next one starts only after the lost one ended.
        refresh()
        assertEquals(sites, list.sites.value)
        answer = { """{"sites":[]}""" }
        refresh()
        withTimeout(3000) { list.sites.first { it!!.isEmpty() } }
    }

    @Test fun demoServesItsOwnPage() = modelTest { scope ->
        val host = demoMachine()
        val list = SiteList(host, scope, "p", MOCKUP_CHAT)
        list.refresh()
        assertEquals(5173, withTimeout(3000) { list.sites.first { it != null } }!!.single().port)
        val page = LiveSites(scope).open(host, "demo", "p", MOCKUP_CHAT, "http://localhost:5173")!!
        page.open()
        Socket(loopback, 5173).use { client ->
            client.soTimeout = 5000
            client.getOutputStream().write(request(page.key).toByteArray())
            assertTrue(client.getInputStream().readBytes().decodeToString().contains("<title>The garden</title>"))
        }
        page.close()
    }
}
