package com.clupai.monocode.model

import com.clupai.monocode.core.Block
import com.clupai.monocode.core.DESCRIPTOR
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.HubAnswer
import com.clupai.monocode.core.HubTransport
import com.clupai.monocode.core.MAX_FILE_BYTES
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.parseObject
import com.clupai.monocode.core.relay.RelayPairing
import com.clupai.monocode.core.result
import java.io.File
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.io.encoding.Base64
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.io.files.Path
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class AttachmentDraftTest {
    @get:Rule val root = TemporaryFolder()
    @Before fun main() = Dispatchers.setMain(Dispatchers.Unconfined)
    @After fun reset() = Dispatchers.resetMain()

    private class Engine(relay: Boolean = false) : HubTransport {
        private val link = if (relay) RelayPairing("server", "room", "machine", "phone") else null
        val client = HostClient(Pairing("http://fake", "token", relay = link), this)
        val chunks = CopyOnWriteArrayList<Pair<Int, Int>>()
        val sends = CopyOnWriteArrayList<JsonObject>()
        val reads = CopyOnWriteArrayList<JsonObject>()
        val offsets = mutableMapOf<String, Int>()
        var old = false
        var loseResponse = false
        var onPart: suspend () -> Unit = {}
        var wrongSize = false

        override suspend fun post(url: String, token: String, body: String, readTimeoutMs: Long): HubAnswer
        {
            val request = parseObject(body)
            val params = request.getValue("params").jsonObject
            val id = params.text("id")
            val reply = when (request.text("method")) {
                "environment.describe" -> if (old) DESCRIPTOR else DESCRIPTOR.replace("sessions", "attachments.phone")
                "attachments.upload" -> {
                    val offset = offsets[id] ?: 0
                    if (params.text("probe") != "true") {
                        check(offset == params.text("offset").toInt())
                        val count = Base64.decode(params.text("data")).size
                        chunks += offset to count
                        offsets[id] = offset + count
                        onPart()
                    }
                    """{"offset":${offsets[id] ?: 0}}"""
                }
                "commands.dispatch" -> {
                    sends += params
                    if (loseResponse) throw IOException("lost")
                    """{"commandId":"${params.text("commandId")}","sessionId":"s","revision":2}"""
                }
                "attachments.read" -> {
                    reads += params
                    """{"size":${if (wrongSize) 2 else 3},"data":"YWJj","offset":3}"""
                }
                else -> error(body)
            }
            return HubAnswer(200, result(reply))
        }
    }

    private fun draft(engine: Engine, chat: String = "s") = AttachmentDraft(Path(root.root.path), chat) { engine.client }

    private fun AttachmentDraft.pick(size: Int = 3): File
    {
        assertTrue(begin(1))
        val file = File(requireNotNull(destination()))
        file.writeBytes(ByteArray(size) { it.toByte() })
        added("screenshot.png", "image/png")
        finishImport()
        return file
    }

    @Test fun restoredFilesArePerChatAndRemovalAndSuccessDeletePrivateCopies()
    {
        val engine = Engine()
        val first = draft(engine)
        val a = first.pick()
        val b = first.pick()
        assertTrue(draft(engine, "other").state.value.files.isEmpty())
        val restored = draft(engine)
        assertEquals(first.state.value.files, restored.state.value.files)
        restored.remove(a.name)
        assertFalse(a.exists())
        assertTrue(b.exists())
        assertEquals(1, draft(engine).state.value.files.size)
        restored.complete()
        assertFalse(b.exists())
        assertTrue(draft(engine).state.value.files.isEmpty())
    }

    @Test fun rejectsTooManyOrOversizeBeforeSendingAndAcceptsEmptyFiles()
    {
        val files = draft(Engine())
        assertFalse(files.begin(21))
        assertTrue(files.state.value.error!!.contains("20 files"))
        assertFalse(files.pick(MAX_FILE_BYTES + 1).exists())
        assertTrue(files.state.value.error!!.contains("20 MB"))
        files.pick(0)
        assertEquals(0L, files.state.value.files.single().size)
        assertFalse(files.begin(20))
        assertTrue(files.begin(19))
    }

    @Test fun relayCancellationResumesAtConfirmedOffsetAndNeverDispatchesHalfAMessage() = modelTest { scope ->
        val engine = Engine(relay = true)
        val files = draft(engine)
        files.pick(3)
        files.pick(270_000)
        val stuck = CompletableDeferred<Unit>()
        engine.onPart = {
            if (engine.chunks.size == 2) {
                stuck.complete(Unit)
                awaitCancellation()
            }
        }
        files.send(scope, engine.client, "") {}
        stuck.await()
        assertTrue(files.state.value.uploading)
        assertTrue(files.state.value.percent in 0..99)
        files.cancel()
        until { !files.state.value.busy }
        assertTrue(engine.sends.isEmpty())
        assertEquals(2, files.state.value.files.size)
        val restored = draft(engine)
        engine.onPart = {}
        restored.send(scope, engine.client, "") {}
        until { !restored.state.value.busy }
        assertEquals(listOf(0 to 3, 0 to 131072, 131072 to 131072, 262144 to 7856), engine.chunks.toList())
        val message = engine.sends.single()
        assertEquals("", message.text("text"))
        assertEquals(2, message.getValue("attachments").jsonArray.size)
        assertFalse(message.toString().contains(root.root.path))
        assertFalse(message.toString().contains("data"))
        assertTrue(restored.state.value.files.isEmpty())
    }

    @Test fun lostSendReplyReusesCommandAfterReopenAndSkipsAllUploadedBytes() = modelTest { scope ->
        val engine = Engine()
        val files = draft(engine)
        val path = files.pick(525_000)
        engine.loseResponse = true
        files.send(scope, engine.client, "text") {}
        files.send(scope, engine.client, "text") {}
        until { !files.state.value.busy }
        assertTrue(path.exists())
        assertNotNull(files.state.value.error)
        assertEquals(1, engine.sends.size)
        engine.loseResponse = false
        val retry = draft(engine)
        retry.send(scope, engine.client, "text") {}
        until { !retry.state.value.busy }
        assertEquals(listOf(0 to 524288, 524288 to 712), engine.chunks.toList())
        assertEquals(engine.sends.first(), engine.sends[1])
        assertFalse(path.exists())
    }

    @Test fun repeatsAVeryLongMessageWholeAfterItsDraftWasCutShort() = modelTest { scope ->
        val engine = Engine()
        val files = draft(engine)
        files.pick(10)
        engine.loseResponse = true
        val text = "a".repeat(MAX_TEXT - 2) + "\n\n" + "b".repeat(5_000)
        files.send(scope, engine.client, text) {}
        until { !files.state.value.busy }
        engine.loseResponse = false
        val retry = draft(engine)
        retry.send(scope, engine.client, cutDraft(text).trim()) {}
        until { !retry.state.value.busy }
        assertEquals(engine.sends.first(), engine.sends[1])
    }

    @Test fun shorteningAVeryLongMessageAfterAFailureSendsWhatWasTyped() = modelTest { scope ->
        val engine = Engine()
        val files = draft(engine)
        files.pick(10)
        engine.loseResponse = true
        val text = "a".repeat(MAX_TEXT + 5_000)
        files.send(scope, engine.client, text) {}
        until { !files.state.value.busy }
        engine.loseResponse = false
        files.send(scope, engine.client, text.dropLast(1_000)) {}
        until { !files.state.value.busy }
        assertEquals(text.dropLast(1_000), engine.sends[1].text("text"))
    }

    @Test fun oldEngineKeepsFilesAndNamesTheMachine() = modelTest { scope ->
        val engine = Engine().apply { old = true }
        val files = draft(engine)
        val path = files.pick()
        files.send(scope, engine.client, "text") {}
        until { !files.state.value.busy }
        assertEquals("Update Clupiler on Mac.local to send files from the phone", files.state.value.error)
        assertTrue(path.exists())
        assertTrue(engine.chunks.isEmpty())
        assertTrue(engine.sends.isEmpty())
    }

    @Test fun picturesAreSizeCheckedAndCachedPerChatAcrossViewersAndRestart() = modelTest { scope ->
        val engine = Engine(relay = true)
        val files = draft(engine, "node:mac:c")
        val file = RemoteAttachment("photo", "x.png", "image/png", "image", 3)
        val a = scope.async { files.image(file) }
        val b = scope.async { files.image(file) }
        val path = requireNotNull(a.await())
        assertEquals(path, b.await())
        assertEquals("abc", File(path).readText())
        assertEquals(path, draft(engine, "node:mac:c").image(file))
        assertEquals("node:mac:c", engine.reads.single().text("sessionId"))
        assertEquals("131072", engine.reads.single().text("limit"))
        engine.wrongSize = true
        assertTrue(runCatching { draft(engine, "other").image(file) }.isFailure)
        engine.wrongSize = false
        assertNotEquals(path, draft(engine, "other").image(file))
        assertEquals(3, engine.reads.size)
    }

    @Test fun thumbnailsAlsoRespectTheComputersAttachmentSupport() = modelTest {
        val engine = Engine()
        val picture = RemoteAttachment("drawing", "file.png", "image/png", "file", 3)
        assertNull(draft(engine).image(picture))
        assertTrue(engine.reads.isEmpty())
    }

    @Test fun demoShowsTheFirstAndNextPictureAfterClearingTheDraft() = modelTest {
        val demo = FakePhoneModel()
        demo.openNewChat(null)
        val first = demo.attachments("new-chat").pick()
        demo.startNewSession("")
        val chat = demo.attachments(requireNotNull(demo.session.value).meta.id)
        val next = chat.pick()
        demo.send("")
        assertTrue(chat.state.value.files.isEmpty())
        val pictures = requireNotNull(demo.session.value).blocks.flatMap { it.attachments }
        assertEquals(listOf(first.name, next.name), pictures.map { it.id })
        assertFalse(first.exists() || next.exists())
        for (picture in pictures) {
            val copy = File(requireNotNull(chat.image(picture)))
            assertArrayEquals(byteArrayOf(0, 1, 2), copy.readBytes())
        }
        demo.unpair()
        assertNull(chat.image(pictures.first()))
    }

    @Test fun demoAsksBesideTheDraftInBothAnIdleAndABusyChat()
    {
        val demo = FakePhoneModel()
        for (row in listOf(demo.feed.value.earlier.first(), demo.feed.value.working.first())) {
            demo.openChat(row)
            val id = row.row.id
            demo.saveDraft(id, "draft")
            val draft = demo.attachments(id)
            val photo = draft.pick()
            val before = draft.state.value
            demo.ask(SHOW_ME)
            val chat = demo.session.value!!
            if (row.row.running) {
                val queued = chat.meta.queuedMessages.last()
                assertEquals(SHOW_ME, queued.text)
                assertTrue(queued.attachments.isEmpty())
            } else {
                val sent = chat.blocks.last()
                assertEquals("user", sent.role)
                assertEquals(SHOW_ME, sent.text)
                assertTrue(sent.attachments.isEmpty())
            }
            assertEquals("draft", demo.draft(id))
            assertEquals(before, draft.state.value)
            assertTrue(photo.isFile)
            draft.complete()
        }
        demo.unpair()
    }

    @Test fun theLandingPageDemoStillOpensWhenTheThumbnailCannotBeWritten()
    {
        val blocks = mockupBlocks(Path(root.newFile().path))
        assertTrue(blocks.any { it.image != null })
    }

    @Test fun theLandingPageDemoOpensItsPictureAndTextFile() = modelTest {
        val demo = FakePhoneModel()
        val chat = demo.feed.value.earlier.single { it.row.title == "Landing page mockup" }
        demo.openChat(chat)
        val blocks = demo.session.value!!.blocks
        val items = chatItems(blocks, true)
        assertEquals(listOf("sample.html", "sample.png"), items.previews.map { it.file?.path })
        assertEquals(listOf("http://localhost:5173", "https://developer.apple.com/design"), items.links.map { it.url })
        val picture = items.pictures.single().attachment!!
        assertEquals(blocks.single { it.role == "image" }.id, picture.id)
        val file = items.files.single().attachment!!
        assertTrue(blocks.any { it.role == "user" && file in it.attachments })
        val thumbnail = demo.attachments(chat.row.id).image(picture)
        assertArrayEquals(demoIcon, File(requireNotNull(thumbnail)).readBytes())
        assertTrue("attachments.files" in demo.host.value!!.capabilities)
        val viewer = demo.files(chat.machineId, chat.row.projectId, null, chat.row.id)!!
        try {
            viewer.openAttachment(file)
            until { viewer.state.value.file?.lines != null }
            assertTrue(viewer.state.value.file!!.lines!!.first().isNotBlank())
            viewer.openAttachment(picture)
            until { viewer.state.value.file?.asset != null }
            assertArrayEquals(demoIcon, File(viewer.state.value.file!!.asset!!.path).readBytes())
        } finally {
            viewer.close()
            demo.unpair()
        }
    }

    @Test fun transcriptRetainsMetadataOnly()
    {
        val block = HostJson.decodeFromString<Block>("""{"id":"x","role":"user","attachments":[
            {"id":"f","kind":"file","name":"a.txt","mimeType":"text/plain","size":4,"path":"/private","data":"bytes"}
        ]}""")
        assertEquals("a.txt", block.attachments.single().name)
        val serialized = HostJson.encodeToString(block)
        assertFalse(serialized.contains("private"))
        assertFalse(serialized.contains("bytes"))
    }
}
