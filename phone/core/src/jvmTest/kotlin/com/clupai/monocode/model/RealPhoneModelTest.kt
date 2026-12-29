package com.clupai.monocode.model

import com.clupai.monocode.core.DESCRIPTOR
import com.clupai.monocode.core.Decision
import com.clupai.monocode.core.DiskCache
import com.clupai.monocode.core.HostFile
import com.clupai.monocode.core.MODEL_CATALOG
import com.clupai.monocode.core.SessionSummary
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.HostProject
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.ProjectMachine
import com.clupai.monocode.core.json
import com.clupai.monocode.core.params
import com.clupai.monocode.core.parseObject
import com.clupai.monocode.core.result
import com.clupai.monocode.core.snapshot
import com.clupai.monocode.core.watchResult
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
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
class RealPhoneModelTest
{
    @get:Rule val folder = TemporaryFolder()

    private val main = StandardTestDispatcher()
    private val store = MemoryStore()
    private val token = "a".repeat(43)

    private suspend fun awaitIo(ready: () -> Boolean)
    {
        withTimeout(5_000) {
            while (!ready()) {
                main.scheduler.runCurrent()
                delay(5)
            }
        }
    }

    private val editable = DESCRIPTOR.replace("\"sessions\"", "\"sessions\",\"sessions.queueEdit\"")

    private fun withChat(descriptor: String = DESCRIPTOR, check: suspend (RealPhoneModel, MockWebServer) -> Unit) = runBlocking {
        Dispatchers.setMain(main)
        try {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setBody(result(descriptor)))
                val phone = RealPhoneModel(store, folder.root.path)
                phone.pair(server.url("/").toString(), token, "Phone")
                awaitIo { phone.screen.value == Screen.Projects }
                phone.openSession(SessionSummary("s", "p"))
                check(phone, server)
            }
        } finally {
            drain()
            Dispatchers.resetMain()
        }
    }

    private fun receipt() = MockResponse().setBody(result("""{"commandId":"c","sessionId":"s","revision":2}"""))

    private fun queuedSnapshot(revision: Long, ids: String = "ab"): MockResponse
    {
        val rows = ids.map { """{"id":"$it","text":"$it"}""" }
        val messages = """"queuedMessages":$rows"""
        return MockResponse().setBody(result(snapshot(revision).replace("\"busy\":true", messages)))
    }

    private suspend fun openQueue(phone: RealPhoneModel, server: MockWebServer, ids: String = "ab")
    {
        server.enqueue(queuedSnapshot(1, ids))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.resume()
        awaitIo { phone.link.value == Link.Online && phone.session.value != null && server.requestCount == 3 }
    }

    @Test fun olderMachinesCannotRemoveOrEdit() = withChat { phone, server ->
        openQueue(phone, server)
        assertFalse(phone.queueEdits.value)
        phone.removeQueued("b")
        assertTrue(phone.pendingQueued.value.isEmpty())
        assertEquals(3, server.requestCount)
        pauseAndWait(phone)
    }

    @Test fun anEditKeepsTheDraftAndRecoversInTheOriginalChatAfterLeaving() = withChat(editable) { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        assertTrue(phone.queueEdits.value)
        phone.saveDraft("s", "in progress")
        phone.editQueued("a", "a")
        assertTrue(phone.pendingQueued.value.isEmpty())
        val edit = " first\n" + "a".repeat(25_000) + " change "
        phone.editQueued("a", edit)
        phone.editQueued("a", edit)
        phone.removeQueued("a")
        assertEquals(setOf("a"), phone.pendingQueued.value)
        phone.openSession(SessionSummary("other", "p"))
        awaitIo { server.requestCount == 4 }
        repeat(3) { server.takeRequest() }
        val params = parseObject(server.takeRequest().body.readUtf8()).params()
        assertEquals("editQueued", params.text("type"))
        assertEquals(edit, params.text("text"))
        assertEquals("s", params.text("sessionId"))
        assertEquals("in progress", phone.draft("s"))
        assertEquals(edit, restart().takeUnsent("s"))
        server.enqueue(MockResponse().setBody("""{"error":"This message was already sent or removed"}"""))
        awaitIo { "s" in phone.unsent.value }
        assertNull(phone.takeUnsent("other"))
        assertNull(phone.notice.value)
        phone.openSession(SessionSummary("s", "p"))
        val back = phone.takeUnsent("s")
        assertEquals(edit, back)
        assertNull(phone.takeUnsent("s"))
        assertTrue(phone.pendingQueued.value.isEmpty())
        phone.saveDraft("s", "$back\n\n${phone.draft("s")}")
        phone.saveDraft("s", phone.draft("s") + "!")
        pauseAndWait(phone)
        assertEquals("$edit\n\nin progress!", restart().draft("s"))
    }

    @Test fun anUnsavedEditWaitsInItsOwnChat() = withChat(editable) { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        phone.keepEdit("half an edit")
        phone.openSession(SessionSummary("other", "p"))
        assertNull(phone.takeUnsent("other"))
        pauseAndWait(phone)
        assertEquals("half an edit", restart().takeUnsent("s"))
        assertTrue(phone.pendingQueued.value.isEmpty())
    }

    @Test fun aLongEditThatCameBackStaysWholeWhenSentAsANewMessage() = withChat(editable) { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        val edit = "a".repeat(25_000) + " end"
        phone.editQueued("gone", edit)
        assertEquals(edit, phone.takeUnsent("s"))
        phone.saveDraft("s", edit)
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.saveDraft("s", "")
        phone.send(edit)
        awaitIo { server.requestCount == 4 }
        assertEquals(edit, restart().takeUnsent("s"))
    }

    @Test fun queueFailuresGiveBackOnlyEditsAndNeverSendOffline() = withChat(editable) { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        server.enqueue(MockResponse().setBody("""{"error":"busy"}"""))
        phone.removeQueued("b")
        phone.removeQueued("b")
        awaitIo { phone.notice.value != null }
        assertEquals("Couldn't delete it: busy", phone.notice.value)
        assertTrue(phone.unsent.value.isEmpty())
        phone.dismissNotice()
        server.enqueue(MockResponse().setBody("""{"error":"denied"}"""))
        phone.editQueued("b", "fix")
        awaitIo { phone.notice.value != null }
        assertEquals("Couldn't save the change: denied", phone.notice.value)
        assertEquals("fix", phone.takeUnsent("s"))
        phone.editQueued("gone", "already delivered")
        assertEquals("already delivered", phone.takeUnsent("s"))
        phone.link.value = Link.Offline("offline")
        phone.editQueued("b", "keep this")
        assertEquals("keep this", phone.takeUnsent("s"))
        phone.link.value = Link.Online
        phone.projects.value = listOf(HostProject("p", "/p", "Project", ProjectMachine("mac", "Studio", false)))
        phone.removeQueued("a")
        phone.editQueued("b", "also this")
        assertEquals("also this", phone.takeUnsent("s"))
        assertTrue(phone.pendingQueued.value.isEmpty())
        assertEquals(5, server.requestCount)
    }

    @Test fun aSuccessfulEditAndRemovalSettleOnceWithoutRestoringText() = withChat(editable) { phone, server ->
        openQueue(phone, server)
        server.enqueue(receipt())
        server.enqueue(queuedSnapshot(2))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.editQueued("b", "updated")
        awaitIo { phone.pendingQueued.value.isEmpty() && server.requestCount == 6 }
        server.enqueue(receipt())
        server.enqueue(queuedSnapshot(3, "a"))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.removeQueued("b")
        awaitIo { phone.pendingQueued.value.isEmpty() && phone.session.value?.revision == 3L }
        assertNull(phone.takeUnsent("s"))
        pauseAndWait(phone)
        assertNull(restart().takeUnsent("s"))
    }

    @Test fun aMoveWaitsForItsReceiptEvenWhenAnotherClientChangesTheOrder() = withChat { phone, server ->
        openQueue(phone, server, "abc")
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.moveQueuedUp("c")
        awaitIo { server.requestCount == 4 }
        server.enqueue(queuedSnapshot(2, "bc"))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.refresh()
        awaitIo { phone.session.value?.revision == 2L && server.requestCount == 6 }
        assertEquals(setOf("c"), phone.pendingQueued.value)
        server.enqueue(queuedSnapshot(3, "acb"))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        phone.refresh()
        awaitIo { phone.session.value?.revision == 3L }
        assertEquals(setOf("c"), phone.pendingQueued.value)
        pauseAndWait(phone)
    }

    @Test fun aSyncedSendWinsOverALateFailure() = withChat { phone, server ->
        openQueue(phone, server)
        val release = CountDownLatch(1)
        val answered = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            var revision = 1L
            override fun dispatch(request: RecordedRequest): MockResponse
            {
                return when (parseObject(request.body.readUtf8())["method"]) {
                    json("\"commands.dispatch\"") -> {
                        release.await(5, TimeUnit.SECONDS)
                        answered.countDown()
                        MockResponse().setBody("""{"error":"late"}""")
                    }
                    json("\"sessions.sync\"") -> if (++revision == 2L) {
                        queuedSnapshot(2)
                    } else {
                        MockResponse().setBody(result(snapshot(3, "b")))
                    }
                    else -> MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
                }
            }
        }
        phone.sendQueued("b")
        awaitIo { server.requestCount == 4 }
        phone.refresh()
        awaitIo { phone.session.value?.revision == 2L && server.requestCount == 6 }
        assertEquals(setOf("b"), phone.pendingQueued.value)
        phone.refresh()
        awaitIo { phone.session.value?.revision == 3L }
        assertTrue(phone.pendingQueued.value.isEmpty())
        release.countDown()
        awaitIo { answered.count == 0L }
        drain()
        assertNull(phone.notice.value)
        pauseAndWait(phone)
    }

    @Test fun queueMovesOnceAndWaitsForTheRefreshEvenWhenItIsUnchanged() = withChat { phone, server ->
        openQueue(phone, server)
        phone.moveQueuedUp("a")
        phone.moveQueuedUp("b")
        phone.moveQueuedUp("b")
        phone.sendQueued("b")
        assertEquals(setOf("b"), phone.pendingQueued.value)
        server.enqueue(receipt())
        awaitIo { server.requestCount >= 5 }
        repeat(3) { server.takeRequest() }
        val move = parseObject(server.takeRequest().body.readUtf8()).params()
        assertEquals(json("\"moveQueued\""), move["type"])
        assertEquals(json("\"b\""), move["messageId"])
        assertNull(move["index"])
        assertEquals(json("\"sessions.sync\""), parseObject(server.takeRequest().body.readUtf8())["method"])
        assertEquals(setOf("b"), phone.pendingQueued.value)
        server.enqueue(MockResponse().setBody(result("""{"kind":"unchanged","revision":1}""")))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        awaitIo { phone.pendingQueued.value.isEmpty() && server.requestCount == 6 }
        pauseAndWait(phone)
    }

    @Test fun aFailedQueueActionCanBeRetriedAndAnOldHostNamesTheMachineToUpdate() = withChat { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        for ((error, notice) in listOf(
            "try again" to "Couldn't send it now: try again",
            "Unsupported command" to "Update Clupiler on Mac.local to do this from the phone",
            "Open it on the Mac" to "Update Clupiler on Studio to do this from the phone",
        )) {
            if (error == "Open it on the Mac") {
                phone.projects.value = listOf(HostProject("p", "/p", "Project", ProjectMachine("mac", "Studio")))
            }
            server.enqueue(MockResponse().setBody("""{"error":"$error"}"""))
            phone.sendQueued("b")
            assertEquals(setOf("b"), phone.pendingQueued.value)
            awaitIo { phone.notice.value != null }
            assertEquals(notice, phone.notice.value)
            assertTrue(phone.pendingQueued.value.isEmpty())
            phone.dismissNotice()
        }
        phone.link.value = Link.Offline("offline")
        phone.sendQueued("a")
        phone.moveQueuedUp("b")
        assertTrue(phone.pendingQueued.value.isEmpty())
        assertEquals(2, phone.session.value!!.meta.queuedMessages.size)
    }

    @Test fun aLateQueueFailureDoesNotAppearInAnotherChat() = withChat { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        phone.sendQueued("b")
        awaitIo { server.requestCount == 4 }
        phone.openSession(SessionSummary("other", "p"))
        server.enqueue(MockResponse().setBody("""{"error":"late"}"""))
        drain()
        assertNull(phone.notice.value)
        phone.openSession(SessionSummary("s", "p"))
        assertTrue(phone.pendingQueued.value.isEmpty())
    }

    @Test fun aPendingQueueActionBelongsToOneChatOnOneMachine() = withChat { phone, server ->
        openQueue(phone, server)
        pauseAndWait(phone)
        val machine = phone.machines.value.single().id
        phone.sendQueued("a")
        awaitIo { server.requestCount == 4 }
        phone.openSession(SessionSummary("other", "p"))
        assertTrue(phone.pendingQueued.value.isEmpty())
        phone.openSession(SessionSummary("s", "p"))
        assertEquals(setOf("a"), phone.pendingQueued.value)
        MockWebServer().use { other ->
            other.enqueue(MockResponse().setBody(result(DESCRIPTOR.replace("env-1", "env-2"))))
            phone.pair(other.url("/").toString(), token, "Second")
            awaitIo { phone.machines.value.size == 2 }
            phone.openSession(SessionSummary("s", "p"))
            assertTrue(phone.pendingQueued.value.isEmpty())
            phone.openMachine(machine)
            phone.openSession(SessionSummary("s", "p"))
            assertEquals(setOf("a"), phone.pendingQueued.value)
            server.enqueue(receipt())
            server.enqueue(MockResponse().setBody(result(snapshot(2))))
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
            phone.resume()
            awaitIo { phone.session.value?.revision == 2L && phone.pendingQueued.value.isEmpty() }
            pauseAndWait(phone)
        }
    }

    @Test fun theLastWordIsStillSavedWhenThePhoneGoesToSleepBetweenWrites() = withChat { phone, server ->
        val disk = DiskCache(File(folder.root, store.get("cacheId")!!))
        server.enqueue(MockResponse().setBody(result(snapshot(1))))
        phone.resume()
        awaitIo { phone.session.value?.revision == 1L && disk.session("s")?.revision == 1L }
        main.scheduler.advanceTimeBy(200)
        server.enqueue(MockResponse().setBody(result(watchResult(2, """[{"id":"s","revision":2}]"""))))
        server.enqueue(MockResponse().setBody(result(snapshot(2, "newest"))))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        awaitIo { phone.session.value?.revision == 2L }
        assertEquals(1L, disk.session("s")?.revision)
        pauseAndWait(phone)
        main.scheduler.advanceTimeBy(1_000)
        awaitIo { disk.session("s")?.revision == 2L }
        assertEquals("newest", disk.session("s")?.blocks?.single()?.text)
    }

    @Test fun decisionsShareOneFlightButOtherRequestsCanProceed() = withChat { phone, server ->
        repeat(3) { server.enqueue(receipt()) }
        phone.approve("r", 1, Decision.Allow)
        phone.approve("r", 1, Decision.Deny)
        phone.answer("r", 2, emptyMap(), emptyMap())
        phone.answer("r", 2, emptyMap(), emptyMap())
        phone.skipQuestion("r", 2)
        phone.skipQuestion("other", 1)
        phone.skipQuestion("other", 1)
        assertEquals(3, phone.pendingReplies.value.size)
        awaitIo { phone.pendingReplies.value.isEmpty() }
        assertEquals(4, server.requestCount)
    }

    @Test fun anApprovalAndAQuestionWithOneIdAreAnsweredApart() = withChat { phone, server ->
        repeat(2) { server.enqueue(receipt()) }
        phone.answer("r", 4, emptyMap(), emptyMap())
        phone.approve("r", 4, Decision.Allow)
        assertEquals(2, phone.pendingReplies.value.size)
        awaitIo { phone.pendingReplies.value.isEmpty() }
        assertEquals(3, server.requestCount)
    }

    @Test fun failedReplyCanBeRetried() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody("""{"error":"try again"}"""))
        server.enqueue(receipt())
        phone.skipQuestion("r", 1)
        awaitIo { phone.notice.value != null }
        assertTrue(phone.pendingReplies.value.isEmpty())
        phone.skipQuestion("r", 1)
        awaitIo { phone.pendingReplies.value.isEmpty() }
        assertEquals(3, server.requestCount)
    }

    private class MemoryStore : PhoneStore
    {
        val saved = mutableMapOf<String, String>()
        var locked = false

        override fun get(key: String) = saved[key]

        override fun put(values: Map<String, String?>)
        {
            check(!locked)
            for ((key, value) in values) {
                if (value == null) {
                    saved.remove(key)
                } else {
                    saved[key] = value
                }
            }
        }

        override fun clear() = saved.clear()
    }

    private fun restart() = RealPhoneModel(store, folder.root.path)

    @Test fun aRestoredMachineOpensAssetsAndRemovesOnlyAbandonedCopies() = withChat { _, server ->
        val id = store.get("cacheId")!!
        val old = File(folder.root, "$id/files/leftover/key/a.pdf")
        old.parentFile.mkdirs()
        old.writeText("old")
        val modern = DESCRIPTOR.replace("sessions", "files.asset")
        // The phone paired before the machine gained files.asset.
        assertFalse("files.asset" in store.get("host")!!)
        server.enqueue(MockResponse().setBody(result(modern)))
        server.enqueue(MockResponse().setBody(result("""
            {"path":"a.pdf","name":"a.pdf","kind":"pdf","mime":"application/pdf",
             "size":0,"offset":0,"data":"","stamp":"1"}
        """)))
        val phone = restart()
        val files = phone.files(id, "p", null, null)!!
        files.open(HostFile("a.pdf", "a.pdf"))
        awaitIo { files.state.value.file?.asset != null && !old.exists() }
        val asset = files.state.value.file!!.asset!!
        assertEquals(AssetKind.Pdf, asset.kind)
        val copy = File(asset.path)
        assertTrue(copy.isFile && copy.length() == 0L)
        assertEquals(File(folder.root, "$id/files"), copy.parentFile.parentFile.parentFile)
        server.takeRequest()
        server.takeRequest()
        val request = parseObject(server.takeRequest().body.readUtf8())
        assertEquals("files.asset", request.text("method"))
        assertFalse("sessionId" in request.params())
        files.close()
    }

    private fun draftFile() = File(folder.root, store.get("cacheId")!! + "/drafts.json")

    @Test fun askingBesideADraftSendsOnlyOnceAndRefusalLeavesNoUnsentMessage() = withChat { phone, server ->
        phone.link.value = Link.Online
        phone.saveDraft("s", "still typing")
        val draft = phone.attachments("s")
        assertTrue(draft.begin(1))
        val image = File(requireNotNull(draft.destination()))
        image.writeText("abc")
        draft.added("draft.png", "image/png")
        draft.finishImport()
        val before = draft.state.value
        phone.ask(SHOW_ME)
        phone.ask(SHOW_ME)
        awaitIo { server.requestCount >= 2 }
        server.takeRequest()
        val sent = parseObject(server.takeRequest().body.readUtf8()).params()
        assertEquals("s", sent.text("sessionId"))
        assertEquals("send", sent.text("type"))
        assertEquals(SHOW_ME, sent.text("text"))
        assertEquals("true", sent.text("keepDraft"))
        assertFalse("attachments" in sent)
        pauseAndWait(phone)
        assertNull(restart().takeUnsent("s"))
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        awaitIo { phone.notice.value != null }
        assertEquals("Couldn't send: refused", phone.notice.value)
        assertTrue(phone.unsent.value.isEmpty())
        assertEquals("still typing", phone.draft("s"))
        assertEquals(before, draft.state.value)
        assertEquals(2, server.requestCount)
        server.enqueue(receipt())
        phone.ask(SHOW_ME)
        awaitIo { server.requestCount == 3 }
        drain()
        assertEquals("still typing", phone.draft("s"))
        assertEquals(before, draft.state.value)
        assertTrue(image.isFile)
        assertNull(restart().takeUnsent("s"))
    }

    @Test fun askingNeedsAnOpenChatAndBothConnections() = withChat { phone, server ->
        phone.link.value = Link.Connecting
        phone.ask("connecting")
        phone.link.value = Link.Offline("offline")
        phone.ask("offline")
        phone.link.value = Link.Online
        phone.projects.value = listOf(HostProject("p", "/p", "Project", ProjectMachine("mac", "Studio", online = false)))
        phone.ask("machine offline")
        phone.projects.value = emptyList()
        phone.ask("  ")
        phone.back()
        phone.ask("no chat")
        drain()
        assertEquals(1, server.requestCount)
        assertNull(phone.notice.value)
    }

    @Test fun unpairCancelsAnOpenFileBeforeForgettingItsCache() = withChat { phone, server ->
        val id = store.get("cacheId")!!
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR.replace("sessions", "files.asset"))))
        server.enqueue(MockResponse().setBody(result("""
            {"path":"a.pdf","name":"a.pdf","kind":"pdf","mime":"application/pdf",
             "size":6,"offset":3,"data":"YWJj","stamp":"1"}
        """)))
        server.enqueue(MockResponse().setBody(result("""
            {"path":"a.pdf","name":"a.pdf","kind":"pdf","mime":"application/pdf",
             "size":6,"offset":6,"data":"YWJj","stamp":"1"}
        """)).setBodyDelay(400, TimeUnit.MILLISECONDS))
        val files = phone.files(id, "p", null, "s")!!
        files.openLink(FileLink("a.pdf"))
        awaitIo { server.requestCount == 4 }
        phone.unpair()
        awaitIo { phone.screen.value == Screen.Pair && !File(folder.root, id).exists() }
        delay(500)
        drain()
        assertNull(files.state.value.file?.asset)
        assertNull(files.state.value.file?.problem)
        assertFalse(File(folder.root, id).exists())
    }

    private suspend fun pauseAndWait(phone: RealPhoneModel)
    {
        var paused = false
        phone.pause { paused = true }
        awaitIo { paused }
    }

    /** Requests a test gave up finish on their own threads and still need the main dispatcher. */
    private fun drain()
    {
        repeat(40) {
            main.scheduler.runCurrent()
            Thread.sleep(5)
        }
    }

    @Test fun pendingSendsRestoreAfterOlderRefusalsWithoutResending() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        phone.send("older")
        awaitIo { phone.unsent.value.isNotEmpty() }
        phone.saveDraft("s", "one")
        phone.send("one")
        awaitIo { server.requestCount == 3 }
        phone.send("two")
        awaitIo { server.requestCount == 4 }
        assertEquals("older", phone.unsent.value["s"]?.text)
        assertEquals("", phone.draft("s"))
        pauseAndWait(phone)
        val restored = restart()
        assertEquals("", restored.draft("s"))
        assertEquals("older\n\none\n\ntwo", restored.takeUnsent("s"))
        server.enqueue(receipt())
        server.enqueue(receipt())
        awaitIo { !draftFile().readText().contains("outgoing") }
        assertEquals(4, server.requestCount)
    }

    @Test fun receiptsClearOnlyTheirOwnIdenticalSendAndKeepNewTyping() = withChat { phone, server ->
        phone.send("same")
        awaitIo { server.requestCount == 2 }
        phone.send("same")
        awaitIo { server.requestCount == 3 }
        assertTrue(phone.unsent.value.isEmpty())
        assertEquals("same\n\nsame", restart().takeUnsent("s"))
        phone.saveDraft("s", "new")
        server.enqueue(receipt())
        awaitIo { draftFile().readText().contains("new") }
        assertEquals("same", restart().takeUnsent("s"))
        server.enqueue(receipt())
        awaitIo { !draftFile().readText().contains("same") }
        assertEquals("new", restart().draft("s"))
        assertTrue(restart().unsent.value.isEmpty())
    }

    @Test fun aFullDiskDoesNotStopTheSend() = withChat { phone, server ->
        assertTrue(draftFile().mkdirs())
        server.enqueue(receipt())
        phone.send("keep me")
        awaitIo { server.requestCount == 2 }
        assertNull(phone.takeUnsent("s"))
    }

    @Test fun waitingSendsKeepTheirOrderAndLengthAcrossRestarts() = withChat { phone, server ->
        val first = "a".repeat(12_000)
        val second = "b".repeat(12_000)
        phone.send(first)
        phone.send(second)
        pauseAndWait(phone)
        val restored = restart()
        pauseAndWait(restored)
        assertEquals("$first\n\n$second", restart().takeUnsent("s"))
    }

    @Test fun retypingThePendingMessageKeepsOnlyOneDiskCopyUntilReceipt() = withChat { phone, server ->
        phone.send("same")
        awaitIo { server.requestCount == 2 }
        phone.saveDraft("s", "same")
        pauseAndWait(phone)
        val restored = restart()
        assertEquals("", restored.draft("s"))
        assertEquals("same", restored.takeUnsent("s"))
        assertEquals("same", phone.draft("s"))
        server.enqueue(receipt())
        awaitIo { !draftFile().readText().contains("outgoing") }
        assertEquals("same", restart().draft("s"))
    }

    @Test fun refusalAfterPauseReachesDiskWithoutAdvancingTheTypingTimer() = withChat { phone, server ->
        phone.send("late")
        awaitIo { server.requestCount == 2 }
        pauseAndWait(phone)
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        awaitIo { phone.unsent.value["s"]?.text == "late" }
        awaitIo { draftFile().isFile && draftFile().readText().contains("\"refused\":true") }
        assertEquals("late", restart().takeUnsent("s"))
    }

    @Test fun cachedCatalogIsProjectScopedAndWorksWithoutOpeningTheSheetAgain() = withChat { phone, server ->
        assertNull(phone.cachedCatalog("p"))
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
        server.enqueue(MockResponse().setBody(result(MODEL_CATALOG)))
        phone.openProject(HostProject("p", "/p", "Project"))
        phone.openNewSession()
        awaitIo { phone.newSession.value?.loading == false }
        val expected = requireNotNull(phone.newSession.value?.catalog)
        pauseAndWait(phone)
        val restored = restart()
        assertEquals(expected, restored.cachedCatalog("p"))
        assertNull(restored.cachedCatalog("other"))
        assertNull(restored.newSession.value)
        assertEquals(3, server.requestCount)
    }

    @Test fun modelNamesSurviveARenewedPairingButNotAnotherHost() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
        server.enqueue(MockResponse().setBody(result(MODEL_CATALOG.replace("Fake Codex", "Named by the host"))))
        phone.openProject(HostProject("p", "/p", "Project"))
        phone.openNewSession()
        awaitIo { phone.newSession.value?.loading == false }
        val (harness, models) = requireNotNull(phone.newSession.value?.catalog).models.entries.first { it.value.isNotEmpty() }
        val model = models.first()
        pauseAndWait(phone)
        for ((env, kept) in listOf("env-1" to true, "env-2" to false)) {
            server.enqueue(MockResponse().setBody(result(DESCRIPTOR.replace("env-1", env))))
            phone.pair(server.url("/").toString(), token, "Phone")
            awaitIo { !phone.pairingBusy.value && phone.host.value?.environmentId == env }
            // Any project on the host may use the name.
            val name = phone.modelDisplayName("other", harness, model.id)
            assertEquals(if (kept) model.name else modelDisplayName(null, harness, model.id), name)
            pauseAndWait(phone)
        }
        assertNotEquals(model.name, modelDisplayName(null, harness, model.id))
    }

    @Test fun firstMessageCanBeJustAPhotoAndRetryKeepsItInTheCreatedChat() = withChat { phone, server ->
        val modern = DESCRIPTOR.replace("sessions", "attachments.phone")
        fun answer(body: String) = server.enqueue(MockResponse().setBody(result(body)))
        answer(modern)
        answer(MODEL_CATALOG)
        phone.openProject(HostProject("p", "/p", "Project"))
        phone.openNewSession()
        awaitIo { phone.newSession.value?.loading == false }
        val sheet = phone.attachments("new-session:p")
        assertTrue(sheet.begin(1))
        val image = File(requireNotNull(sheet.destination()))
        image.writeText("abc")
        sheet.added("picture.png", "image/png")
        sheet.finishImport()
        server.enqueue(receipt())
        answer(modern)
        answer("""{"offset":0}""")
        answer("""{"offset":3}""")
        server.enqueue(MockResponse().setBody("""{"error":"The Mac didn't answer yet; it may still run it"}"""))
        phone.startNewSession("  \n ")
        awaitIo { phone.attachments("s").state.value.error != null }
        assertTrue(phone.screen.value is Screen.Chat)
        assertTrue(sheet.state.value.files.isEmpty())
        assertEquals(image.name, restart().attachments("s").state.value.files.single().id)
        repeat(7) { server.takeRequest() }
        val message = parseObject(server.takeRequest().body.readUtf8()).params()
        assertEquals(json("\"\""), message["text"])
        assertTrue(message["attachments"].toString().contains(image.name))
        assertEquals("", phone.draft("s"))
        answer(modern)
        answer("""{"offset":3}""")
        server.enqueue(MockResponse().setBody("""{"error":"The Mac couldn't save all the files."}"""))
        phone.send("")
        awaitIo { phone.attachments("s").state.value.error == "The Mac couldn't save all the files." }
        repeat(2) { server.takeRequest() }
        assertEquals(message, parseObject(server.takeRequest().body.readUtf8()).params())
        answer(modern)
        answer("""{"offset":3}""")
        server.enqueue(MockResponse().setBody("""{"error":"The Mac is offline."}"""))
        phone.send("revised")
        awaitIo { phone.attachments("s").state.value.error == "The Mac is offline." }
        assertEquals("revised", phone.draft("s"))
        pauseAndWait(phone)
        val restored = restart()
        assertEquals("revised", restored.draft("s"))
        assertEquals(image.name, restored.attachments("s").state.value.files.single().id)
        answer(modern)
        answer("""{"offset":3}""")
        server.enqueue(receipt())
        phone.send("revised")
        awaitIo { phone.attachments("s").state.value.sent == 1 }
        assertEquals(17, server.requestCount)
        assertTrue(phone.attachments("s").state.value.files.isEmpty())
        assertEquals("", phone.draft("s"))
    }

    @Test fun firstMessageMovesFromSheetToNewChatBeforeSend() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
        server.enqueue(MockResponse().setBody(result(MODEL_CATALOG)))
        phone.openProject(HostProject("p", "/p", "Project"))
        phone.openNewSession()
        awaitIo { phone.newSession.value?.loading == false }
        phone.saveDraft("new-session:p", "first")
        pauseAndWait(phone)
        server.enqueue(receipt())
        phone.startNewSession("first")
        awaitIo { server.requestCount == 5 }
        assertTrue(phone.unsent.value.isEmpty())
        val restored = restart()
        assertEquals("", restored.draft("new-session:p"))
        assertEquals("first", restored.takeUnsent("s"))
        server.enqueue(receipt())
        awaitIo { !draftFile().exists() }
    }

    @Test fun unpairDropsPendingSendAndIgnoresItsLateFailure() = withChat { phone, server ->
        phone.send("pending")
        awaitIo { server.requestCount == 2 }
        val file = draftFile()
        assertTrue(file.isFile)
        phone.unpair()
        awaitIo { phone.screen.value == Screen.Pair && !file.exists() }
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
        phone.pair(server.url("/").toString(), token, "Phone")
        awaitIo { phone.screen.value == Screen.Projects }
        pauseAndWait(phone)
        assertNull(phone.notice.value)
        assertTrue(phone.unsent.value.isEmpty())
        assertFalse(file.exists())
        assertFalse(draftFile().exists())
    }

    @Test fun oldDraftFileStillRestoresDraftAndRefusal() = withChat { _, _ ->
        val file = draftFile()
        file.parentFile.mkdirs()
        file.writeText("""[{"id":"s","text":"typed","refused":false},{"id":"s","text":"old","refused":true}]""")
        val restored = restart()
        assertEquals("typed", restored.draft("s"))
        assertEquals("old", restored.takeUnsent("s"))
    }

    @Test fun pendingAndRefusedMessagesOutlastNewerDraftsWithinDiskLimits() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        phone.send("old")
        awaitIo { phone.unsent.value.isNotEmpty() }
        phone.openSession(SessionSummary("other", "p"))
        phone.send("x".repeat(20_001))
        awaitIo { server.requestCount == 3 }
        repeat(50) { phone.saveDraft("id$it", "draft") }
        pauseAndWait(phone)
        val restored = restart()
        assertEquals("old", restored.takeUnsent("s"))
        assertEquals(20_000, restored.takeUnsent("other")?.length)
        assertEquals("", restored.draft("id1"))
        assertEquals("draft", restored.draft("id2"))
        server.enqueue(receipt())
        awaitIo { !draftFile().readText().contains("other") }
    }

    private suspend fun leaveMessages(phone: RealPhoneModel, server: MockWebServer)
    {
        server.enqueue(MockResponse().setBody("""{"error":"refused"}"""))
        phone.send("old")
        awaitIo { phone.unsent.value.isNotEmpty() }
        phone.saveDraft("s", "new")
        phone.saveDraft("new-session:p", "first")
        pauseAndWait(phone)
        assertTrue(draftFile().isFile)
    }

    @Test fun pauseFlushesWithoutWaitingForTimerAndRestoresBeforeFirstScreen() = withChat { phone, server ->
        leaveMessages(phone, server)
        val restored = restart()
        assertEquals("new", restored.draft("s"))
        assertEquals("first", restored.draft("new-session:p"))
        assertEquals("old", restored.takeUnsent("s"))
        restored.saveDraft("s", "")
        pauseAndWait(restored)
        val again = restart()
        assertEquals("", again.draft("s"))
        assertTrue(again.unsent.value.isEmpty())
    }

    @Test fun unpairClearsBothKindsOfMessage() = withChat { phone, server ->
        leaveMessages(phone, server)
        val file = draftFile()
        phone.unpair()
        awaitIo { phone.screen.value == Screen.Pair && !file.exists() }
        for (model in listOf(phone, restart())) {
            assertTrue(model.unsent.value.isEmpty())
            assertEquals("", model.draft("s"))
        }
    }

    @Test fun replacementAndRenewalClearBothKindsOfMessage() = withChat { phone, server ->
        for (env in listOf("env-1", "env-2")) {
            leaveMessages(phone, server)
            val file = draftFile()
            phone.saveDraft("s", "newer")
            server.enqueue(MockResponse().setBody(result(DESCRIPTOR.replace("env-1", env))))
            phone.pair(server.url("/").toString(), token, "Phone")
            awaitIo { !phone.pairingBusy.value && !file.exists() }
            main.scheduler.advanceTimeBy(600)
            pauseAndWait(phone)
            for (model in listOf(phone, restart())) {
                assertEquals(env, model.host.value?.environmentId)
                assertTrue(model.unsent.value.isEmpty())
                assertEquals("", model.draft("s"))
            }
            phone.openSession(SessionSummary("s", "p"))
        }
    }

    @Test fun corruptAndOversizedFilesAreIgnored() = withChat { phone, _ ->
        phone.saveDraft("s", "original")
        pauseAndWait(phone)
        val file = draftFile()
        val original = file.readText()
        for (bad in listOf("[{", original.replace("original", "x".repeat(20_001)), original + " ".repeat(6_500_000))) {
            file.writeText(bad)
            val model = restart()
            assertEquals("", model.draft("s"))
            assertTrue(model.unsent.value.isEmpty())
        }
    }

    @Test fun typingIsSampledAndKeepsMostRecentlyEditedFifty() = withChat { phone, _ ->
        phone.saveDraft("s", "a")
        main.scheduler.advanceTimeBy(499)
        assertFalse(draftFile().exists())
        phone.saveDraft("s", "b")
        main.scheduler.advanceTimeBy(2)
        awaitIo { draftFile().isFile }
        assertEquals("b", restart().draft("s"))
        repeat(49) { phone.saveDraft("id$it", "entry") }
        phone.saveDraft("s", "c")
        phone.saveDraft("large", "x".repeat(20_001))
        pauseAndWait(phone)
        val saved = restart()
        assertEquals("", saved.draft("id0"))
        assertEquals("entry", saved.draft("id1"))
        assertEquals("c", saved.draft("s"))
        assertEquals(20_000, saved.draft("large").length)
        assertEquals(20_001, phone.draft("large").length)
    }

    @Test fun failingHostMetadataWriteStillShowsModelsWithoutPairingWarning() = withChat { phone, server ->
        server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
        server.enqueue(MockResponse().setBody(result(MODEL_CATALOG)))
        store.locked = true
        phone.openProject(HostProject("p", "/p", "Project"))
        phone.openNewSession()
        awaitIo { phone.newSession.value?.loading == false }
        assertNotNull(phone.newSession.value?.pick)
        assertNull(phone.notice.value)
        pauseAndWait(phone)
    }

    @Test fun pairsRestoresProjectsBeforeNetworkAndUnpairs() = runBlocking {
        Dispatchers.setMain(main)
        try {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setBody(result(DESCRIPTOR)))
                server.enqueue(MockResponse().setBody(result("""[{"id":"p","cwd":"/p","name":"Project"}]""")))
                server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
                val url = server.url("/").toString().trimEnd('/')
                val projects = listOf(HostProject("p", "/p", "Project"))
                val first = RealPhoneModel(store, folder.root.path)
                first.resume()
                first.pair(url, token, "Phone")
                awaitIo { first.projects.value != null }
                assertEquals(Screen.Projects, first.screen.value)
                assertEquals(projects, first.projects.value)
                assertEquals(setOf("pairing", "host", "cacheId"), store.saved.keys)
                assertTrue(HostJson.decodeFromString<Pairing>(store.get("pairing")!!) == Pairing(url, token, "Phone"))
                val cacheId = store.get("cacheId")!!
                awaitIo { File(folder.root, "$cacheId/projects.json").isFile }
                first.pause()

                val restored = RealPhoneModel(store, folder.root.path)
                assertEquals(Screen.Projects, restored.screen.value)
                assertTrue(restored.pairing.value == first.pairing.value)
                assertEquals("Mac.local", restored.host.value?.name)
                assertEquals(projects, restored.projects.value)
                restored.resume()
                awaitIo { server.requestCount == 3 }
                assertEquals(projects, restored.projects.value)

                restored.unpair()
                awaitIo { restored.screen.value == Screen.Pair }
                assertTrue(store.saved.isEmpty())
                restored.pause()
            }
        } finally {
            drain()
            Dispatchers.resetMain()
        }
    }
}
