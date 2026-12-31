package com.clupai.monocode.model

import com.clupai.monocode.core.ChatRequest
import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.ChatsAnswer
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostDescriptor
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.HubAnswer
import com.clupai.monocode.core.HubTransport
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.Question
import com.clupai.monocode.core.params
import com.clupai.monocode.core.parseObject
import com.clupai.monocode.core.relay.RelayPairing
import com.clupai.monocode.core.result
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class AlertsTest
{
    @get:Rule val folder = TemporaryFolder()

    private class Store : PhoneStore
    {
        val values = mutableMapOf<String, String>()
        var locked = false
        override fun get(key: String) = values[key]
        override fun clear() = values.clear()

        override fun put(values: Map<String, String?>)
        {
            check(!locked)
            values.forEach { (key, value) ->
                if (value == null) {
                    this.values.remove(key)
                } else {
                    this.values[key] = value
                }
            }
        }
    }

    private val store = Store()
    private val approval = ChatRequest("approval", "run", 7, "Install?", "npm ci")
    private val shown = "Install?\nnpm ci"
    private val chat = ChatRow("s", "p", "Build", needsInput = true, request = approval)
    private val direct = Pairing("https://a", "a".repeat(43))
    private val relay = Pairing("https://b", "", relay = RelayPairing("https://b", "room", "key", "phone",
        environment = "b"))
    private val token = "a".repeat(64)

    private fun googleToken(fill: Char = 'A', length: Int = 64): String
    {
        val prefix = "${fill}z0_:.~%-"
        return prefix + fill.toString().repeat(length - prefix.length)
    }

    private inner class Host(val name: String) : HubTransport
    {
        var row: ChatRow? = chat
        var full = false
        var rights = setOf("chat")
        var push = true
        var googlePush = false
        var fail: String? = null
        var away = false
        var hold: CompletableDeferred<Unit>? = null
        var registrationGate: CompletableDeferred<Unit>? = null
        val calls = CopyOnWriteArrayList<Pair<String, JsonObject>>()
        var rests = 0
        fun params(method: String) = calls.filter { it.first == method }.map { it.second }

        override fun rest()
        {
            rests++
        }

        override suspend fun post(url: String, token: String, body: String, readTimeoutMs: Long): HubAnswer
        {
            val request = parseObject(body)
            val method = request.getValue("method").jsonPrimitive.content
            calls.add(method to request.params())
            hold?.let {
                it.complete(Unit)
                awaitCancellation()
            }
            if (away) {
                throw HostError.Network("offline")
            }
            if (method == fail) {
                return HubAnswer(500, """{"error":"unavailable"}""")
            }
            if (method == "push.register") {
                registrationGate?.await()
            }
            val reply = when (method) {
                "environment.describe" -> HostJson.encodeToString(HostDescriptor(1, name, name,
                    capabilities = listOfNotNull("push".takeIf { push }, "push.google".takeIf { googlePush })))
                "chats.list" -> {
                    val rows = if (full && "only" !in request.params()) {
                        List(100) { chat.copy(id = "other-$it") }
                    } else {
                        listOfNotNull(row)
                    }
                    HostJson.encodeToString(ChatsAnswer("boot", 1, ids = rows.map { it.id }, chats = rows, rights = rights))
                }
                "commands.dispatch" -> """{"commandId":"sent","sessionId":"s","revision":2}"""
                "push.register", "push.unregister" -> """{"ok":true}"""
                else -> error(method)
            }
            return HubAnswer(200, result(reply))
        }
    }

    private val first = Host("a")
    private val second = Host("b")
    private val current = BoardMachine("one", "A", HostClient(direct, first))
    private val other = BoardMachine("two", "B", HostClient(relay, second))
    private val alerts = ChatAlerts(store) { pairing ->
        when (pairing) {
            direct -> current.client
            relay -> other.client
            else -> error("Unknown pairing")
        }
    }

    init {
        store.put(mapOf(
            "cacheId" to "one", "pairing" to HostJson.encodeToString(direct),
            "host" to HostJson.encodeToString(HostDescriptor(1, "a", "A")),
            "others" to HostJson.encodeToString(listOf(SavedMachine("two", relay))),
        ))
    }

    @Test fun oneRowFromTheRightMachineAndExactApprovalCommand() = runBlocking {
        assertNull(alerts.fetch("missing", "s", "run", 7))
        assertTrue(first.calls.isEmpty())
        val text = alerts.fetch("b", "s", "run", 7)!!
        assertEquals("Build", text.title)
        assertEquals("Install?\nnpm ci", text.text)
        assertTrue(text.canAnswer)
        assertTrue(alerts.answer("b", "s", "run", 7, true, shown))
        assertEquals(listOf("chats.list", "chats.list", "commands.dispatch"), second.calls.map { it.first })
        second.params("chats.list").forEach { assertEquals(parseObject("""{"only":"s"}"""), it) }
        val command = second.params("commands.dispatch").single()
        assertEquals(parseObject("""{"type":"approve","sessionId":"s","runId":"run","requestId":7,"decision":"allow"}"""),
            command - "commandId")
        assertTrue(command.getValue("commandId").jsonPrimitive.content.isNotBlank())
        assertEquals(2, second.rests)
        assertTrue(alerts.answer("a", "s", "run", 7, false, shown))
        assertEquals(JsonPrimitive("deny"), first.params("commands.dispatch").single()["decision"])
        first.fail = "commands.dispatch"
        assertFalse(alerts.answer("a", "s", "run", 7, false, shown))
        alerts.close()
        assertNull(alerts.fetch("b", "s", "run", 7))
        assertEquals(2, second.rests)
    }

    @Test fun noAnswerWhenTheCardChangedOrWasIncomplete() = runBlocking {
        suspend fun fetch() = alerts.fetch("a", "s", "run", 7)
        suspend fun refuse() = assertFalse(alerts.answer("a", "s", "run", 7, true, shown))
        assertTrue(fetch()!!.canAnswer)
        for (row in listOf(null, chat.copy(id = "another"), chat.copy(needsInput = false),
            chat.copy(request = null), chat.copy(request = approval.copy(runId = "later")),
            chat.copy(request = approval.copy(requestId = 8)))) {
            first.row = row
            assertNull(fetch())
            refuse()
        }
        first.row = chat.copy(request = approval.copy(detail = "npm ci --force"))
        assertTrue(fetch()!!.canAnswer)
        refuse()
        for (request in listOf(approval.copy(cut = true), approval.copy(count = 2), approval.copy(title = ""),
            ChatRequest("question", "run", 7, question = Question("q", prompt = "Which branch?")))) {
            first.row = chat.copy(request = request)
            val result = fetch()!!
            assertFalse(result.canAnswer)
            if (result.kind == "question") {
                assertEquals("Which branch?", result.text)
            }
            refuse()
        }
        first.row = chat
        first.rights = setOf("read")
        assertFalse(fetch()!!.canAnswer)
        refuse()
        first.fail = "chats.list"
        assertNull(fetch())
        refuse()
        assertTrue(first.params("commands.dispatch").isEmpty())
    }

    @Test fun addressReassignedOrClosedInFlight() = runBlocking {
        store.put(mapOf("host" to HostJson.encodeToString(HostDescriptor(1, "moved", "A"))))
        assertNull(alerts.fetch("moved", "s", "run", 7))
        assertTrue(first.params("chats.list").isEmpty())
        val started = CompletableDeferred<Unit>()
        second.hold = started
        val pending = async { alerts.answer("b", "s", "run", 7, true, shown) }
        started.await()
        alerts.close()
        assertFalse(pending.await())
        assertEquals(1, second.rests)
        assertTrue(second.params("commands.dispatch").isEmpty())
    }

    private suspend fun waitFor(ready: () -> Boolean)
    {
        withTimeout(5_000) {
            while (!ready()) { delay(5) }
        }
    }

    @Test fun sendsOnlyOncePerConnectionAndChangeAndRetriesFailuresOnReconnect() = runBlocking {
        val registration = AlertRegistration(store, this)
        val register = "push.register"
        registration.watch()
        registration.connected(current, "a")
        waitFor { registration.canSend.value }
        assertFalse(registration.set("bad", "production"))
        assertTrue(registration.set(token, "development"))
        assertTrue(registration.set(token, "development"))
        waitFor { first.params(register).size == 1 }
        assertEquals(parseObject("""{"token":"$token","environment":"development"}"""), first.params(register).single())
        second.push = false
        registration.connected(other, "b")
        waitFor { second.params("environment.describe").isNotEmpty() }
        first.fail = register
        assertTrue(registration.set("b".repeat(64), "production"))
        waitFor { first.params(register).size == 2 }
        assertTrue(second.params(register).isEmpty())
        first.fail = null
        second.push = true
        registration.connected(other, "b")
        registration.connected(current, "a")
        waitFor { first.params(register).size == 3 && second.params(register).size == 1 }
        assertEquals(first.params(register).last(), second.params(register).single())
        assertEquals(JsonPrimitive("production"), first.params(register).last()["environment"])
    }

    @Test fun turningOffDuringARegisterSurvivesDisconnectAndSkipsSupersededTokens() = runBlocking {
        val registration = AlertRegistration(store, this)
        val gate = CompletableDeferred<Unit>()
        first.registrationGate = gate
        registration.set(token, "development")
        registration.connected(current, "a")
        try {
            waitFor { first.params("push.register").size == 1 }
            registration.set("e".repeat(64), "production")
            registration.keep(emptyList())
            registration.off()
            registration.connected(current, "a")
            delay(40)
            assertTrue(first.params("push.unregister").isEmpty())
        } finally {
            gate.complete(Unit)
        }
        waitFor { store.get("alertHolders") == null }
        assertEquals(1, first.params("push.register").size)
        assertEquals(1, first.params("push.unregister").size)
    }

    @Test fun unregistrationSurvivesRestartAndALockedStoreDoesNotLoseThePairing() = runBlocking {
        val saved = AlertRegistration(store, this)
        assertTrue(saved.set(token, "development"))
        val registration = AlertRegistration(store, this)
        registration.connected(current, "a")
        registration.connected(other, "b")
        waitFor { first.params("push.register").isNotEmpty() && second.params("push.register").isNotEmpty() }
        registration.keep(listOf(FeedMachine("one", "A", Link.Online, outdated = false, loaded = true)))
        store.locked = true
        val before = store.values.toMap()
        assertFalse(registration.off())
        assertEquals(before, store.values)
        store.locked = false
        assertTrue(registration.off())
        assertFalse(registration.enabled)
        waitFor { store.get("alertHolders") == """["two"]""" }
        assertEquals(emptyMap<String, String>(), first.params("push.unregister").single())
        second.fail = "push.unregister"
        val restarted = AlertRegistration(store, this)
        restarted.connected(current, "a")
        restarted.connected(other, "b")
        waitFor { second.params("push.unregister").size == 1 }
        assertNotNull(store.get("alertHolders"))
        second.fail = null
        restarted.connected(other, "b")
        waitFor { store.get("alertHolders") == null }
        assertEquals(2, second.params("push.unregister").size)
        assertEquals(1, first.params("push.unregister").size)
    }

    @Test fun aRemovedMachineIsToldToStopEvenWhenItWasAway() = runBlocking {
        fun registration() = AlertRegistration(store, this) { if (it == relay) other.client else current.client }
        val start = registration()
        val gate = CompletableDeferred<Unit>()
        second.registrationGate = gate
        first.push = false
        assertTrue(start.set(token, "production"))
        start.connected(current, "a")
        start.connected(other, "b")
        waitFor { second.params("push.register").size == 1 && first.calls.isNotEmpty() }
        // It never had the token, so nothing of it is kept.
        start.leave("one", direct)
        assertNull(store.get("alertLeaving"))
        second.away = true
        start.leave("two", relay)
        assertFalse(start.canSend.value)
        delay(40)
        // The register is still under way, and has to land first.
        assertTrue(second.params("push.unregister").isEmpty())
        gate.complete(Unit)
        waitFor { second.params("push.unregister").size == 1 }
        delay(40)
        assertNull(store.get("alertHolders"))
        assertNotNull(store.get("alertLeaving"))
        // Turning alerts off and removing the last machine, which clears the store, must not forget it.
        assertTrue(start.off())
        store.clear()
        start.leave("one", direct)
        assertNotNull(store.get("alertLeaving"))
        second.away = false
        second.fail = "push.unregister"
        val restarted = registration()
        restarted.tellLeft()
        waitFor { second.params("push.unregister").size == 2 }
        delay(40)
        assertNotNull(store.get("alertLeaving"))
        second.fail = null
        restarted.tellLeft()
        waitFor { store.get("alertLeaving") == null }
        restarted.tellLeft()
        delay(40)
        assertEquals(3, second.params("push.unregister").size)
        assertTrue(first.params("push.unregister").isEmpty())
    }

    @Test fun aMachinePairedAgainKeepsItsAlerts() = runBlocking {
        val registration = AlertRegistration(store, this) { other.client }
        assertTrue(registration.set(token, "production"))
        registration.connected(other, "b", relay)
        waitFor { second.params("push.register").size == 1 }
        second.away = true
        registration.leave("two", relay)
        waitFor { second.params("push.unregister").size == 1 }
        delay(40)
        assertNotNull(store.get("alertLeaving"))
        second.away = false
        // The same code scanned again: a new id here, the same phone there.
        registration.connected(BoardMachine("three", "B", other.client), "b", relay.copy(name = "Again"))
        waitFor { second.params("push.register").size == 2 }
        assertNull(store.get("alertLeaving"))
        registration.tellLeft()
        delay(40)
        assertEquals(1, second.params("push.unregister").size)
        assertEquals("""["three"]""", store.get("alertHolders"))
    }

    @Test fun aColdTapWaitsForItsMachineButExpiresOrYieldsToNavigation() = runBlocking {
        val main = StandardTestDispatcher()
        Dispatchers.setMain(main)
        try {
            MockWebServer().use { server ->
                server.dispatcher = object : Dispatcher() {
                    override fun dispatch(request: RecordedRequest): MockResponse
                    {
                        val body = request.body.readUtf8()
                        return when (parseObject(body).getValue("method").jsonPrimitive.content) {
                            "sessions.watch", "sessions.sync" -> MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
                            "environment.describe", "chats.list", "push.register", "push.unregister" ->
                                MockResponse().setBody(runBlocking { first.post("", "", body, 1000).text })
                            else -> MockResponse().setBody("""{"error":"unsupported"}""")
                        }
                    }
                }
                val local = direct.copy(baseUrl = server.url("/").toString().trimEnd('/'))
                store.put(mapOf("pairing" to HostJson.encodeToString(local), "others" to null))
                val phone = RealPhoneModel(store, folder.root.path, chatsFirst = true)
                suspend fun until(test: () -> Boolean) = waitFor {
                    main.scheduler.runCurrent()
                    test()
                }
                phone.openAlert("a", "s")
                phone.watchAlerts()
                phone.resume()
                until { phone.showingAlert("a", "s") && phone.canSendAlerts.value }
                assertFalse(phone.showingAlert("b", "s"))
                phone.back()
                assertTrue(phone.setAlerts(token, "production"))
                until { first.params("push.register").size == 1 }
                var fresh = false
                phone.refreshAlerts("a") { fresh = it.single().id == "s" }
                until { fresh }
                assertEquals(1, first.params("push.register").size)
                phone.openAlert("a", "late")
                main.scheduler.advanceTimeBy(10_001)
                first.row = chat.copy(id = "late")
                phone.refresh()
                until { phone.feed.value.chats.firstOrNull()?.row?.id == "late" }
                assertEquals(Screen.Chats, phone.screen.value)
                phone.openAlert("a", "s")
                main.scheduler.runCurrent()
                phone.openTab(Screen.Projects)
                first.row = chat
                phone.refresh()
                until { phone.feed.value.chats.firstOrNull()?.row?.id == "s" }
                assertEquals(Screen.Projects, phone.screen.value)
                first.full = true
                phone.openTab(Screen.Chats)
                phone.refresh()
                until { phone.feed.value.chats.size == 100 }
                phone.openAlert("a", "s")
                until { phone.showingAlert("a", "s") }
                assertTrue(first.params("chats.list").any { it["only"] == JsonPrimitive("s") })
                phone.alertsOff()
                until { store.get("alertHolders") == null }
                var paused = false
                phone.pause { paused = true }
                until { paused }
                repeat(20) {
                    delay(5)
                    main.scheduler.runCurrent()
                }
            }
        } finally {
            Dispatchers.resetMain()
        }
    }

    @Test fun lookupDistinguishesAnAnswerFromNoConnection() = runBlocking {
        assertFalse(alerts.lookup("removed", "s", "run", 7)!!.paired)
        assertTrue(first.calls.isEmpty())
        assertEquals(true, alerts.check("a", "s", "run", 7))
        first.row = null
        assertNull(alerts.lookup("a", "s", "run", 7)!!.text)
        assertEquals(false, alerts.check("a", "s", "run", 7))
        assertTrue(first.params("chats.list").all { it["only"] == JsonPrimitive("s") })
        first.away = true
        assertNull(alerts.lookup("a", "s", "run", 7))
        assertNull(alerts.check("a", "s", "run", 7))
    }

    @Test fun googleChecksCapabilityBeforeATokenAndPreservesCase() = runBlocking {
        val registration = AlertRegistration(store, this, "google")
        val register = "push.register"
        registration.watch()
        registration.connected(current, "a")
        assertTrue(registration.asking.value)
        waitFor { !registration.asking.value }
        assertEquals(1, first.params("environment.describe").size)
        assertFalse(registration.canSend.value)
        second.push = false
        second.googlePush = true
        registration.connected(other, "b")
        waitFor { registration.canSend.value }
        val mixed = googleToken('A', 32)
        assertFalse(registration.set(token, "production"))
        assertFalse(registration.set(token, "development"))
        assertFalse(registration.set(mixed, "production"))
        assertFalse(registration.set(googleToken('A', 31), "google"))
        assertFalse(registration.set(googleToken('A', 4097), "google"))
        for (bad in listOf("/", "+", "=", " ", "\n")) {
            assertFalse(registration.set(mixed + bad, "google"))
        }
        assertFalse(registration.enabled)
        val apple = AlertRegistration(store, this)
        assertFalse(apple.set(mixed, "google"))
        assertFalse(apple.set(token, "google"))
        assertFalse(apple.set(mixed, "production"))
        assertTrue(registration.set(mixed, "google"))
        assertTrue(registration.enabled)
        assertTrue(registration.set(mixed, "google"))
        waitFor { second.params(register).size == 1 }
        assertTrue(first.params(register).isEmpty())
        assertEquals(parseObject("""{"token":"$mixed","environment":"google"}"""), second.params(register).single())
        assertEquals("""["two"]""", store.get("alertHolders"))
        val lower = mixed.lowercase()
        assertTrue(registration.set(lower, "google"))
        waitFor { second.params(register).size == 2 }
        assertEquals(JsonPrimitive(lower), second.params(register).last()["token"])
        val longest = googleToken('Z', 4096)
        assertTrue(registration.set(longest, "google"))
        waitFor { second.params(register).size == 3 }
        assertEquals(JsonPrimitive(longest), second.params(register).last()["token"])
    }

    @Test fun aMachineThatNeverAnswersIsNotAskedForever() = runBlocking {
        first.away = true
        val registration = AlertRegistration(store, this)
        registration.watch()
        registration.connected(current, "a")
        assertTrue(registration.asking.value)
        waitFor { !registration.asking.value }
        assertFalse(registration.canSend.value)
    }

    @Test fun savedTokensAreNeverSentToTheWrongCapability() = runBlocking {
        store.put(mapOf("alertToken" to googleToken(), "alertEnvironment" to "google"))
        val apple = AlertRegistration(store, this)
        assertFalse(apple.enabled)
        apple.watch()
        apple.connected(current, "a")
        waitFor { apple.canSend.value }
        assertTrue(first.params("push.register").isEmpty())

        store.put(mapOf("alertToken" to token, "alertEnvironment" to "production"))
        second.googlePush = true
        val google = AlertRegistration(store, this, "google")
        assertFalse(google.enabled)
        google.watch()
        google.connected(other, "b")
        waitFor { google.canSend.value }
        assertTrue(second.params("push.register").isEmpty())
        assertNull(store.get("alertHolders"))
    }

    @Test fun aRotatedTokenReachesExistingHoldersWithoutStartingTheBoard() = runBlocking {
        val start = AlertRegistration(store, this, "google")
        second.googlePush = true
        start.set(googleToken(), "google")
        start.connected(other, "b", relay)
        waitFor { second.params("push.register").size == 1 }
        val cold = AlertRegistration(store, this, "google") { if (it == relay) other.client else current.client }
        cold.set(googleToken('R'), "google")
        cold.renew(listOf(SavedMachine("two", relay), SavedMachine("one", direct, HostDescriptor(1, "a", "A"))))
        assertEquals(JsonPrimitive(googleToken('R')), second.params("push.register").last()["token"])
        assertTrue(first.calls.isEmpty())
        assertEquals(1, second.rests)
        assertFalse(cold.canSend.value)
    }

    @Test fun googleOrdersRegistrationRemovalAndPairingAgain() = runBlocking {
        fun registration() = AlertRegistration(store, this, "google") { other.client }
        second.push = false
        second.googlePush = true
        val gate = CompletableDeferred<Unit>()
        second.registrationGate = gate
        val start = registration()
        assertTrue(start.set(googleToken(), "google"))
        start.connected(other, "b", relay)
        try {
            waitFor { second.params("push.register").size == 1 }
            assertEquals("""["two"]""", store.get("alertHolders"))
            assertTrue(start.set(googleToken('S'), "google"))
            second.away = true
            start.leave("two", relay)
            assertFalse(start.canSend.value)
            delay(40)
            assertTrue(second.params("push.unregister").isEmpty())
        } finally {
            gate.complete(Unit)
        }
        waitFor { second.params("push.unregister").size == 1 }
        assertEquals(1, second.params("push.register").size)
        assertNull(store.get("alertHolders"))
        assertNotNull(store.get("alertLeaving"))

        val restarted = registration()
        second.away = false
        restarted.connected(BoardMachine("three", "B", other.client), "b", relay.copy(name = "Again"))
        waitFor { second.params("push.register").size == 2 }
        assertEquals(JsonPrimitive(googleToken('S')), second.params("push.register").last()["token"])
        assertNull(store.get("alertLeaving"))
        assertEquals("""["three"]""", store.get("alertHolders"))
        restarted.tellLeft()
        assertTrue(restarted.off())
        waitFor { store.get("alertHolders") == null }
        assertEquals(2, second.params("push.unregister").size)
    }
}
